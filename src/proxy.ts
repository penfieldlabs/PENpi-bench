/**
 * Recording pass-through proxy between Pi and OpenRouter, one per unit.
 *
 * Why: the billed cost of a request is only known to OpenRouter. Each response carries its generation
 * id (`"id": "gen-..."` in the first stream chunk or the JSON body); after the unit, the billing step
 * (billing.ts) looks every id up on OpenRouter's generation endpoint. Pi records the id on assistant
 * messages, but not on compaction-summary calls or on requests that failed, and those are billed too.
 * The proxy sees every request the agent makes, so nothing billed is missed.
 *
 * It forwards the method, the body (read whole) and the headers unchanged (except `host`, which names the upstream,
 * the body's length, and `authorization`, below) and streams the response back unchanged. It never stores request headers or bodies.
 * Per request it records the start and end time, the path, the status, the generation id, and which request-body
 * markers (src/markers.ts) the body carried.
 *
 * The key (review R4): the proxy holds the upstream's API key and sets the Authorization header itself. The agent
 * gets a placeholder in its place, so the key is never in the agent's environment, its shell, its session or the
 * unit's files, and a call that skips the proxy (straight to OpenRouter) fails authentication.
 *
 * What a proxy that holds the key forwards (fixes-3, review B1): only the request Pi makes, `POST /chat/completions`
 * in origin form (the path exactly, no query), sent to the upstream's own origin and base path, carrying this unit's
 * own placeholder (one per unit, so a unit cannot spend through another unit's proxy), for one of the unit's models
 * with its provider pin and no fallbacks (fixes-4, review N2: a provider block of exactly {order: [pin],
 * allow_fallbacks: false}, as Pi sends it), in a body of the form Pi sends (fixes-5: the raw bytes equal
 * JSON.stringify of their parsed value, so no duplicate key) whose top-level fields are all on BODY_FIELDS, the fields
 * Pi's request builder can send. Anything else (an absolute-form target such as `POST https://host/...`, another path,
 * another model or route, a field such as "models", "route" or "plugins", another unit's placeholder) is refused with
 * 403 and recorded as refused; it never leaves the machine. A proxy without a key (tests)
 * forwards any origin-form request to the upstream's origin.
 */
import { createServer, type IncomingMessage, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { markerScanner, SUMMARY_MARKERS } from "./markers.ts";

export interface ProxyRecord {
	/** Request start and end (ms since epoch). */
	startedAt: number;
	endedAt?: number;
	method: string;
	path: string;
	status?: number;
	/** OpenRouter generation id, when the response carried one. */
	generationId?: string;
	/** The request body was scanned for markers (src/markers.ts); `markers` = the kinds found in it. */
	scanned?: boolean;
	markers?: string[];
	error?: string;
	/** The agent closed the connection before the upstream response ended; the proxy then aborted the upstream request. */
	clientAborted?: boolean;
	/** The proxy refused the request and sent nothing upstream (fixes-3, review B1): why. */
	refused?: string;
}

export interface RecordingProxy {
	/** Base URL to give Pi in place of the upstream base URL (or unix:// path when bound to a Unix socket). */
	url: string;
	/** Host Unix domain socket path when started with `opts.socketPath`. */
	socketPath?: string;
	records: ProxyRecord[];
	close(): Promise<void>;
}

const GEN_ID = /"id"\s*:\s*"(gen-[A-Za-z0-9_-]+)"/;
/** A placeholder in the shape the agent gets (fixed; tests). A run gives each unit its own (`unitPlaceholder`). */
export const AGENT_KEY_PLACEHOLDER = "bench-placeholder-not-a-key-the-proxy-holds-it";

/** A unit's own placeholder (fixes-3, review minor): random, so a unit cannot use another unit's proxy. Not a key. */
export function unitPlaceholder(): string {
	return `bench-placeholder-not-a-key-${randomBytes(12).toString("hex")}`;
}

/** The id comes in the first chunk; stop scanning after this many bytes. */
const SCAN_BYTES = 65_536;
/** The largest request body the proxy reads (a 1M-token window is about 4 MB of JSON). */
const MAX_BODY = 64 * 1024 * 1024;

/** The one path the proxy forwards with the key, relative to the upstream's base. */
export const CHAT_PATH = "/chat/completions";

export interface ProxyOptions {
	/** The header value the proxy sends upstream in place of the agent's own (the key, review R4). */
	authorization?: string;
	/** The placeholder the unit's agent was given; with `authorization`, a request must carry exactly this one. */
	placeholder?: string;
	/** With `authorization`: the models a request may name, each with its provider pin (`provider.order[0]`). */
	models?: Array<{ model: string; pin?: string }>;
	/** When set, listen on this Unix domain socket (mode 0600) instead of host 127.0.0.1 for `--unshare-net` units. */
	socketPath?: string;
}

/**
 * The top-level fields a request body may carry (fixes-5, review: an allowlist, not a denylist): every field Pi's
 * request builder can send, `buildParams` in packages/ai/src/api/openai-completions.ts of Pi v1.4.0 (4a080252f, the
 * stock arm), on every compat branch. The candidate, PENpi at 8918c0c7e, has the same file and the same builder
 * (no PENpi patch to it in docs/UPSTREAM_PATCHES.txt); its one payload hook (.pi/extensions/penpi/engine/limits.ts,
 * before_provider_request) only lowers max_tokens or max_completion_tokens. Left out on purpose: `providerOptions`,
 * which the builder sends only for a model with compat.vercelGatewayRouting (no bench models file sets it), and the
 * keys of a model's samplingParams (none set in the bench's models files). Never forwarded: OpenRouter's `models`,
 * `route`, `plugins`, `transforms`, `preset`, and anything OpenRouter adds later. `provider` is checked on its own
 * (`providerProblem`).
 */
export const BODY_FIELDS: ReadonlySet<string> = new Set([
	// always, or from the model, the options and the cache settings
	"model", "messages", "stream", "stream_options", "store", "prompt_cache_key", "prompt_cache_retention",
	"max_tokens", "max_completion_tokens", "temperature", "tools", "tool_stream", "tool_choice", "priority",
	// thinking, by compat.thinkingFormat (zai, qwen, qwen-chat-template, chat-template, baseten, deepseek, openrouter,
	// ant-ling, together, string-thinking, OpenAI-style) and the thinking budget field
	"thinking", "reasoning", "reasoning_effort", "enable_thinking", "chat_template_kwargs", "chat_template_args",
	"thinking_token_budget", "thinking_budget", "thinking_budget_tokens",
	// compat.openRouterRouting
	"provider",
]);

/** Why a request's provider block is not exactly the pin without fallbacks (undefined: it is; no pin: no block). */
function providerProblem(provider: unknown, pin: string | undefined): string | undefined {
	if (pin === undefined) return provider === undefined ? undefined : "the body carries a provider block, and this unit's model has no pin";
	const want = `{"order":[${JSON.stringify(pin)}],"allow_fallbacks":false}`;
	if (!provider || typeof provider !== "object" || Array.isArray(provider)) return `the provider block is not ${want}`;
	const p = provider as Record<string, unknown>;
	const extra = Object.keys(p).filter((k) => k !== "order" && k !== "allow_fallbacks");
	if (extra.length) return `the provider block carries ${extra.map((k) => `"${k}"`).join(", ")}; only ${want} is forwarded`;
	if (!Array.isArray(p.order) || p.order.length !== 1 || p.order[0] !== pin || p.allow_fallbacks !== false) return `the provider route is not the pin ${pin} without fallbacks (${want})`;
	return undefined;
}

/**
 * Why a proxy that holds the key does not forward this request (undefined: it does). `body` is the request body read
 * whole.
 */
export function refusal(req: { method?: string; url?: string; authorization?: string }, body: Buffer, opts: ProxyOptions): string | undefined {
	if (req.method !== "POST" || req.url !== CHAT_PATH) return `only POST ${CHAT_PATH} is forwarded (got ${req.method ?? "?"} ${String(req.url).slice(0, 120)})`;
	if (opts.placeholder !== undefined && req.authorization !== `Bearer ${opts.placeholder}`) return "the request does not carry this unit's placeholder";
	if (opts.models) {
		let json: Record<string, unknown>;
		try {
			json = JSON.parse(body.toString("utf8"));
		} catch {
			return "the body is not JSON";
		}
		if (!json || typeof json !== "object" || Array.isArray(json)) return "the body is not a JSON object";
		// fixes-5: the bytes forwarded are the bytes checked. Pi sends JSON.stringify(params) (the openai SDK's encoder),
		// so its body is canonical; a body that is not (a duplicate key, whose first copy OpenRouter might read while
		// JSON.parse keeps the last, other spacing, other escapes) did not come from Pi as it is.
		if (!body.equals(Buffer.from(JSON.stringify(json), "utf8"))) return "the body is not in the form Pi sends (JSON.stringify of its own value: no duplicate keys, spacing or other escapes)";
		const extra = Object.keys(json).filter((k) => !BODY_FIELDS.has(k));
		if (extra.length) return `the body carries ${extra.slice(0, 5).map((k) => `"${k.slice(0, 40)}"`).join(", ")}, not a field Pi's request builder sends`;
		const m = opts.models.find((x) => x.model === json.model);
		if (!m) return `model ${JSON.stringify(json.model)} is not this unit's (${opts.models.map((x) => x.model).join(", ")})`;
		// Review N2: the provider block must be exactly what Pi sends from the models file, {order: [pin],
		// allow_fallbacks: false}: a longer order, only, ignore or sort route to other providers.
		const why = providerProblem(json.provider, m.pin);
		if (why) return why;
	}
	return undefined;
}

/**
 * Starts a proxy on 127.0.0.1 (free port) that forwards to `upstream` (e.g. https://openrouter.ai/api/v1). Each request
 * body is scanned for `markers` as it passes (Pi's summarization prompts by default) and only the kinds found are kept.
 * With `opts.authorization`, the proxy holds the key and forwards only what `refusal` allows.
 */
export function startRecordingProxy(upstream: string, markers: Record<string, string> = SUMMARY_MARKERS, opts: ProxyOptions = {}): Promise<RecordingProxy> {
	const base = new URL(upstream.endsWith("/") ? upstream : `${upstream}/`);
	const send = base.protocol === "https:" ? httpsRequest : httpRequest;
	const records: ProxyRecord[] = [];
	const refuse = (res: ServerResponse, rec: ProxyRecord, why: string) => {
		rec.refused = why;
		rec.scanned ??= true;
		rec.status = 403;
		rec.endedAt = Date.now();
		if (!res.headersSent) res.writeHead(403, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: `bench proxy: refused: ${why}` } }));
	};
	const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const rec: ProxyRecord = { startedAt: Date.now(), method: req.method ?? "GET", path: (req.url ?? "/").slice(0, 200) };
		records.push(rec);
		// Review B1: origin form only. An absolute-form target ("POST https://anyhost/...") or a "//host" path would
		// otherwise resolve to another host; the target is always the upstream's own origin and base path.
		const url = req.url ?? "";
		if (!url.startsWith("/") || url.startsWith("//")) return refuse(res, rec, "the request target is not in origin form (a path starting with one /)");
		const target = new URL(`${base.pathname.replace(/\/$/, "")}${url}`, base.origin);
		if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) return refuse(res, rec, "the target leaves the upstream's origin or base path");
		// Review minor: when the agent aborts (a timeout, a cancelled turn), the upstream request is aborted too, so the
		// provider stops generating and billing; the record says so.
		let up: ReturnType<typeof send> | undefined;
		let reqEnded = false;
		const chunks: Buffer[] = [];
		let size = 0;
		const finishScan = () => {
			if (rec.scanned) return;
			const scan = markerScanner(markers);
			for (const c of chunks) scan.push(c);
			rec.scanned = true;
			const found = scan.found();
			if (found.length) rec.markers = found;
		};
		req.on("error", (error) => {
			rec.clientAborted = true;
			rec.error ??= error.message;
			rec.endedAt ??= Date.now();
			finishScan();
			up?.destroy();
		});
		res.on("close", () => {
			if (rec.endedAt !== undefined) return;
			rec.clientAborted = true;
			rec.endedAt = Date.now();
			if (!reqEnded) finishScan();
			up?.destroy();
		});
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size <= MAX_BODY) chunks.push(chunk);
		});
		req.on("end", () => {
			reqEnded = true;
			const body = Buffer.concat(chunks);
			finishScan();
			if (size > MAX_BODY) return refuse(res, rec, `the body is larger than ${MAX_BODY} bytes`);
			if (rec.clientAborted) return;
			const why = opts.authorization ? refusal({ method: req.method, url, authorization: req.headers.authorization }, body, opts) : undefined;
			if (why) return refuse(res, rec, why);
			// The key goes only on a request `refusal` let through; a proxy without a key forwards the agent's own header.
			// Force identity encoding upstream so response bytes are never compressed when scanning for generation ids.
			const { authorization: _agentAuth, "accept-encoding": _ae, "transfer-encoding": _te, ...rest } = req.headers;
			const headers: Record<string, string | string[] | undefined> = {
				...rest,
				...(opts.authorization ? { authorization: opts.authorization } : req.headers.authorization ? { authorization: req.headers.authorization } : {}),
				"accept-encoding": "identity",
				host: target.host,
				"content-length": String(body.length),
			};
			up = send(target, { method: req.method, headers }, (upRes) => {
				rec.status = upRes.statusCode;
				res.writeHead(upRes.statusCode ?? 502, upRes.headers);
				let scanned = "";
				upRes.on("data", (chunk: Buffer) => {
					if (!rec.generationId && scanned.length < SCAN_BYTES) {
						scanned += chunk.toString("utf8");
						const m = GEN_ID.exec(scanned);
						if (m) rec.generationId = m[1];
					}
					res.write(chunk);
				});
				upRes.on("end", () => {
					rec.endedAt ??= Date.now();
					res.end();
				});
				upRes.on("error", (error) => {
					rec.error = error.message;
					rec.endedAt = Date.now();
					res.destroy(error);
				});
			});
			up.on("error", (error) => {
				// The abort the proxy made itself after the agent went away is not an upstream error.
				if (rec.clientAborted) return;
				rec.error = error.message;
				rec.endedAt = Date.now();
				if (res.headersSent) res.destroy(error);
				else {
					res.writeHead(502, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: `bench proxy: upstream error: ${error.message}` } }));
				}
			});
			if (rec.clientAborted) return up.destroy();
			up.end(body);
		});
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		if (opts.socketPath) {
			const sock = opts.socketPath;
			rmSync(sock, { force: true });
			server.listen(sock, () => {
				try {
					chmodSync(sock, 0o600);
				} catch {}
				resolve({
					url: `unix://${sock}`,
					socketPath: sock,
					records,
					close: () =>
						new Promise<void>((done) => {
							server.closeAllConnections();
							server.close(() => {
								rmSync(sock, { force: true });
								done();
							});
						}),
				});
			});
			return;
		}
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				// Pi appends its paths (/chat/completions) to this; they resolve against the upstream base path.
				url: `http://127.0.0.1:${port}`,
				records,
				close: () =>
					new Promise<void>((done) => {
						server.closeAllConnections();
						server.close(() => done());
					}),
			});
		});
	});
}
