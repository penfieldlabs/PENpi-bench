/**
 * Minimal Pi RPC client (docs/rpc.md, docs/rpc-commands.md, docs/json.md):
 *   - spawns `node <pi>/packages/coding-agent/dist/cli.js --mode rpc ...`;
 *   - writes one JSON command per line on stdin, with a unique `id`;
 *   - reads stdout as bytes and splits records on LF only (rpc.md "Framing": Node's readline also
 *     splits on U+2028/U+2029, which are valid inside JSON strings), stripping an optional CR;
 *   - correlates `{"type":"response","id":...}` records with commands and hands every other record
 *     (session events, extension UI requests) to listeners;
 *   - answers extension UI dialog requests (select/confirm/input/editor) with `cancelled: true`
 *     (rpc-extension-ui.md) so an unexpected dialog can never stall a run;
 *   - a prompt is done at `agent_settled`, not `agent_end` (rpc.md "Run lifecycle"), unless its
 *     response disposition is "handled" (no run started).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";

export type RpcRecord = Record<string, unknown> & { type: string };
export type Listener = (record: RpcRecord, at: number) => void;

export interface RpcOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	stderrPath: string;
	/** Called for every record in both directions, before dispatch. */
	onRecord?: (record: RpcRecord, at: number, direction: "in" | "out") => void;
}

export interface PromptOutcome {
	accepted: boolean;
	disposition?: string;
	error?: string;
	settled?: RpcRecord;
	timedOut: boolean;
	exited: boolean;
	startedAt: number;
	endedAt: number;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

export class PiRpc {
	private child?: ChildProcess;
	private buffer: Buffer = Buffer.alloc(0);
	private pending = new Map<string, { resolve: (r: RpcRecord) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
	private listeners = new Set<Listener>();
	private seq = 0;
	private stderr?: WriteStream;
	exitInfo?: { code: number | null; signal: NodeJS.Signals | null };
	private exitWaiters: Array<() => void> = [];

	private readonly opts: RpcOptions;

	constructor(opts: RpcOptions) {
		this.opts = opts;
	}

	start(): void {
		this.stderr = createWriteStream(this.opts.stderrPath, { flags: "a" });
		const child = spawn(this.opts.command, this.opts.args, { cwd: this.opts.cwd, env: this.opts.env, stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		child.stdout!.on("data", (chunk: Buffer) => this.onData(chunk));
		child.stderr!.on("data", (chunk: Buffer) => this.stderr?.write(chunk));
		child.on("exit", (code, signal) => {
			this.exitInfo = { code, signal };
			for (const [, p] of this.pending) {
				clearTimeout(p.timer);
				p.reject(new Error(`pi exited (code ${code}, signal ${signal})`));
			}
			this.pending.clear();
			for (const w of this.exitWaiters.splice(0)) w();
			this.stderr?.end();
		});
		child.on("error", (error) => {
			this.stderr?.write(`[bench] spawn error: ${error.message}\n`);
		});
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	private onData(chunk: Buffer): void {
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
		let nl = this.buffer.indexOf(0x0a);
		while (nl >= 0) {
			let line = this.buffer.subarray(0, nl);
			this.buffer = this.buffer.subarray(nl + 1);
			if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
			if (line.length) this.onLine(line.toString("utf8"));
			nl = this.buffer.indexOf(0x0a);
		}
	}

	private onLine(line: string): void {
		const at = Date.now();
		let record: RpcRecord;
		try {
			record = JSON.parse(line) as RpcRecord;
		} catch {
			this.stderr?.write(`[bench] non-JSON stdout line: ${line.slice(0, 500)}\n`);
			return;
		}
		this.opts.onRecord?.(record, at, "out");
		if (record.type === "response" && typeof record.id === "string" && this.pending.has(record.id)) {
			const p = this.pending.get(record.id)!;
			this.pending.delete(record.id);
			clearTimeout(p.timer);
			p.resolve(record);
			return;
		}
		if (record.type === "extension_ui_request" && DIALOG_METHODS.has(String(record.method))) {
			this.write({ type: "extension_ui_response", id: record.id, cancelled: true });
		}
		for (const l of this.listeners) l(record, at);
	}

	private write(command: Record<string, unknown>): void {
		if (!this.child?.stdin || this.exitInfo) throw new Error("pi is not running");
		this.opts.onRecord?.(command as RpcRecord, Date.now(), "in");
		this.child.stdin.write(`${JSON.stringify(command)}\n`);
	}

	on(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Send a command and wait for its response record. */
	send(command: Record<string, unknown>, timeoutMs = 60_000): Promise<RpcRecord> {
		const id = `bench-${++this.seq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`timeout waiting for response to ${String(command.type)}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.write({ ...command, id });
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error as Error);
			}
		});
	}

	/** Wait for the first record matching `predicate`, the process exit, or the timeout. */
	waitFor(predicate: (r: RpcRecord) => boolean, timeoutMs: number): { promise: Promise<RpcRecord | "timeout" | "exit">; cancel: () => void } {
		let finish: (value: RpcRecord | "timeout" | "exit") => void = () => {};
		const promise = new Promise<RpcRecord | "timeout" | "exit">((resolve) => {
			if (this.exitInfo) return resolve("exit");
			let done = false;
			let off = () => {};
			const timer = setTimeout(() => finish("timeout"), timeoutMs);
			finish = (value) => {
				if (done) return;
				done = true;
				off();
				clearTimeout(timer);
				resolve(value);
			};
			off = this.on((r) => {
				if (predicate(r)) finish(r);
			});
			this.exitWaiters.push(() => finish("exit"));
		});
		return { promise, cancel: () => finish("timeout") };
	}

	/**
	 * Send a prompt and wait until Pi settles. The settle listener is installed before the prompt is
	 * written (rpc.md: subscribe before sending to avoid missing a fast completion). On timeout the
	 * run is aborted and the outcome is marked timedOut.
	 */
	async prompt(message: string, timeoutMs: number): Promise<PromptOutcome> {
		const startedAt = Date.now();
		const settled = this.waitFor((r) => r.type === "agent_settled", timeoutMs);
		let response: RpcRecord;
		try {
			response = await this.send({ type: "prompt", message }, Math.min(timeoutMs, 120_000));
		} catch (error) {
			settled.cancel();
			return { accepted: false, error: (error as Error).message, timedOut: false, exited: !!this.exitInfo, startedAt, endedAt: Date.now() };
		}
		const data = (response.data ?? {}) as { disposition?: string };
		if (response.success !== true) {
			settled.cancel();
			return { accepted: false, error: String(response.error ?? "rejected"), timedOut: false, exited: false, startedAt, endedAt: Date.now() };
		}
		if (data.disposition === "handled") {
			settled.cancel();
			return { accepted: true, disposition: "handled", timedOut: false, exited: false, startedAt, endedAt: Date.now() };
		}
		const result = await settled.promise;
		if (result === "timeout") {
			const after = this.waitFor((r) => r.type === "agent_settled", 60_000);
			try {
				await this.send({ type: "abort" }, 60_000);
			} catch {}
			await after.promise;
			return { accepted: true, disposition: data.disposition, timedOut: true, exited: !!this.exitInfo, startedAt, endedAt: Date.now() };
		}
		if (result === "exit") return { accepted: true, disposition: data.disposition, timedOut: false, exited: true, startedAt, endedAt: Date.now() };
		return { accepted: true, disposition: data.disposition, settled: result, timedOut: false, exited: false, startedAt, endedAt: Date.now() };
	}

	/** Close stdin (orderly shutdown, rpc.md "Shutdown"), then escalate to signals. */
	async close(timeoutMs = 15_000): Promise<void> {
		if (!this.child || this.exitInfo) return;
		const exited = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
		this.child.stdin?.end();
		const t1 = setTimeout(() => this.child?.kill("SIGTERM"), timeoutMs);
		const t2 = setTimeout(() => this.child?.kill("SIGKILL"), timeoutMs + 5_000);
		await exited;
		clearTimeout(t1);
		clearTimeout(t2);
	}
}
