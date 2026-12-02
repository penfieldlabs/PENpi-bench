/**
 * Local OpenAI-compatible mock model for the harness's own tests and the free mock mode. Implements POST /v1/chat/completions
 * (streaming SSE and plain JSON), GET /v1/models, and GET /v1/generation?id=... in OpenRouter's shape, so mock
 * runs exercise the billing proxy and lookup (billing.ts). Answers come from mock/policy.ts. Response ids are
 * `gen-mock-<n>`; a generation's "billed" cost is MOCK_BILLED_FACTOR x the list price of its tokens, so billed and
 * Pi-computed cost visibly differ, as they do on OpenRouter.
 *
 * Token accounting is a BPE-like estimate (estimateTokens) over message text, tool-call arguments
 * and tool declarations.
 * Prompt caching is emulated per unit (header X-Bench-Unit): cached tokens are the longest common
 * prefix with that unit's previous request, reported as usage.prompt_tokens_details.cached_tokens.
 * A request above the model's window gets the OpenAI-style 400 context_length_exceeded error.
 *
 * Usage: node mock/server.ts [--port 0] [--host 127.0.0.1] [--windows '{"mock-64k":65536}']
 *                            [--log requests.jsonl] [--dump dir] [--port-file path] [--delay-ms 0]
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { type ChatMessage, type ChatTool, decide, textOf } from "./policy.ts";
import { estimateTokens } from "./tokens.ts";

const args = process.argv.slice(2);
const opt = (name: string, fallback?: string) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : fallback;
};
const DEFAULT_WINDOWS: Record<string, number> = { "mock-64k": 65_536, "mock-deepseek-v4.1-flash-64k": 65_536, "mock-200k": 200_000, "mock-1m": 1_048_576 };
const windows: Record<string, number> = { ...DEFAULT_WINDOWS, ...JSON.parse(opt("--windows", "{}")!) };
const logPath = opt("--log");
const dumpDir = opt("--dump");
const delayMs = Number(opt("--delay-ms", "0"));
if (dumpDir) mkdirSync(dumpDir, { recursive: true });

interface UnitState {
	previous: string;
	calls: number;
	requests: number;
}
const units = new Map<string, UnitState>();
let requestCounter = 0;

function serialize(messages: ChatMessage[]): string {
	return messages
		.map((m) => `${m.role}\u0001${textOf(m.content)}\u0001${(m.tool_calls ?? []).map((c) => `${c.function.name}(${c.function.arguments})`).join(";")}\u0001${m.tool_call_id ?? ""}`)
		.join("\u0000");
}

function commonPrefix(a: string, b: string): number {
	const n = Math.min(a.length, b.length);
	let i = 0;
	while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

function promptTokenCount(messages: ChatMessage[], tools: ChatTool[] | undefined): number {
	let tokens = tools ? estimateTokens(JSON.stringify(tools)) : 0;
	for (const m of messages) {
		tokens += 4 + estimateTokens(textOf(m.content));
		for (const c of m.tool_calls ?? []) tokens += 4 + estimateTokens(c.function.name) + estimateTokens(c.function.arguments ?? "");
	}
	return tokens;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function log(record: Record<string, unknown>): void {
	if (logPath) appendFileSync(logPath, `${JSON.stringify(record)}\n`);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
	res.end(text);
}

/** List prices (USD per million tokens) of the mock models, as in configs/models.mock.json. */
const LIST = { input: 0.15, output: 0.5, cacheRead: 0.03 };
const MOCK_BILLED_FACTOR = 1.5;
const generations = new Map<string, Record<string, unknown>>();

/**
 * Fault runs (the 0.8.0 gate's stop for failing model calls): BENCH_MOCK_FAULT="<unit id text>=<all|N>:<status>,..."
 * makes every request (all) or the first N requests of each unit whose id holds the text (for example
 * "first-v2.candidate.s03", or "first-v2." for every unit of that run) fail with that HTTP status, or, with "hang", go unanswered (a provider that stops answering). Off
 * without the variable.
 */
const FAULTS = (process.env.BENCH_MOCK_FAULT ?? "")
	.split(",")
	.filter(Boolean)
	.map((f) => {
		const m = /^([^=]+)=(all|\d+):(\d{3}|hang)$/.exec(f.trim());
		if (!m) throw new Error(`BENCH_MOCK_FAULT: ${f} is not <unit suffix>=<all|N>:<status|hang>`);
		return { suffix: m[1], count: m[2] === "all" ? Number.POSITIVE_INFINITY : Number(m[2]), status: m[3] === "hang" ? ("hang" as const) : Number(m[3]) };
	});
function faultFor(unit: string, request: number): number | "hang" | undefined {
	return FAULTS.find((f) => unit.includes(f.suffix) && request <= f.count)?.status;
}

async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
	const started = Date.now();
	const raw = await readBody(req);
	const body = JSON.parse(raw) as { model: string; messages: ChatMessage[]; tools?: ChatTool[]; stream?: boolean };
	const unit = String(req.headers["x-bench-unit"] ?? "default");
	const state = units.get(unit) ?? { previous: "", calls: 0, requests: 0 };
	units.set(unit, state);
	state.requests++;
	const seq = ++requestCounter;
	const fault = faultFor(unit, state.requests);
	if (fault) {
		log({ seq, ts: new Date().toISOString(), unit, model: body.model, fault });
		if (fault === "hang") return;
		sendJson(res, fault, { error: { message: `mock fault: HTTP ${fault} for this unit`, type: fault >= 500 ? "server_error" : "invalid_request_error", code: fault } });
		return;
	}
	if (dumpDir) writeFileSync(join(dumpDir, `${String(seq).padStart(6, "0")}-${unit.replace(/[^\w.-]/g, "_")}.json`), raw);

	const window = windows[body.model] ?? 1_048_576;
	const promptTokens = promptTokenCount(body.messages, body.tools);
	const toolList = (body.tools ?? []).map((t) => t.function?.name ?? "");
	if (promptTokens > window) {
		log({ seq, ts: new Date().toISOString(), unit, model: body.model, fields: Object.keys(body), promptTokens, window, overflow: true, tools: toolList, messages: body.messages.length });
		sendJson(res, 400, {
			error: {
				message: `This model's maximum context length is ${window} tokens. However, your messages resulted in ${promptTokens} tokens. Please reduce the length of the messages.`,
				type: "invalid_request_error",
				param: "messages",
				code: "context_length_exceeded",
			},
		});
		return;
	}

	const serialized = serialize(body.messages);
	const prefix = commonPrefix(serialized, state.previous);
	const cachedTokens = Math.min(promptTokens, Math.floor((promptTokens * (prefix / Math.max(1, serialized.length))) / 64) * 64);
	state.previous = serialized;

	const decision = decide(body.messages, body.tools, { unit });
	const calls = (decision.toolCalls ?? []).map((c) => ({ id: `call_${unit.replace(/[^\w]/g, "").slice(-12)}_${++state.calls}`, name: c.name, args: JSON.stringify(c.arguments) }));
	const text = decision.text ?? "";
	const completionTokens = Math.max(1, estimateTokens(text) + calls.reduce((s, c) => s + 4 + estimateTokens(c.name) + estimateTokens(c.args), 0));
	const usage = {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: promptTokens + completionTokens,
		prompt_tokens_details: { cached_tokens: cachedTokens },
	};
	const finish = calls.length > 0 ? "tool_calls" : "stop";
	if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
	log({
		seq,
		ts: new Date().toISOString(),
		unit,
		model: body.model,
		// The body's top-level field names (fixes-5: the dry run's check of the proxy's allowlist), never their values.
		fields: Object.keys(body),
		promptTokens,
		cachedTokens,
		completionTokens,
		messages: body.messages.length,
		tools: toolList,
		action: decision.action,
		noticeSeen: decision.noticeSeen,
		toolCalls: calls.map((c) => c.name),
		ms: Date.now() - started,
	});

	const id = `gen-mock-${seq}`;
	const uncached = promptTokens - cachedTokens;
	generations.set(id, {
		id,
		model: body.model,
		provider_name: "Mock",
		total_cost: (MOCK_BILLED_FACTOR * (uncached * LIST.input + cachedTokens * LIST.cacheRead + completionTokens * LIST.output)) / 1e6,
		finish_reason: finish,
		native_tokens_prompt: promptTokens,
		native_tokens_completion: completionTokens,
		native_tokens_cached: cachedTokens,
		provider_responses: [{ endpoint_id: "mock-endpoint-0001", provider_name: "Mock", status: 200 }],
	});
	const base = { id, object: "chat.completion.chunk", created: Math.floor(started / 1000), model: body.model };
	if (!body.stream) {
		sendJson(res, 200, {
			id,
			object: "chat.completion",
			created: base.created,
			model: body.model,
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: text || null,
						...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })) } : {}),
					},
					finish_reason: finish,
				},
			],
			usage,
		});
		return;
	}
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
	const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
	send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
	if (text) {
		const parts = Math.min(4, Math.max(1, Math.ceil(text.length / 200)));
		const size = Math.ceil(text.length / parts);
		for (let i = 0; i < text.length; i += size) send({ ...base, choices: [{ index: 0, delta: { content: text.slice(i, i + size) }, finish_reason: null }] });
	}
	calls.forEach((c, index) => {
		send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, id: c.id, type: "function", function: { name: c.name, arguments: "" } }] }, finish_reason: null }] });
		const half = Math.ceil(c.args.length / 2);
		send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: c.args.slice(0, half) } }] }, finish_reason: null }] });
		send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: c.args.slice(half) } }] }, finish_reason: null }] });
	});
	send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
	send({ ...base, choices: [], usage });
	res.write("data: [DONE]\n\n");
	res.end();
}

/**
 * Review R4: with BENCH_MOCK_KEY set (scripts/mock.sh draws one per run), the mock requires it as a bearer token, as
 * OpenRouter does: the unit's proxy adds it, and an agent that skips the proxy, or sends its placeholder, gets a 401.
 */
const MOCK_KEY = process.env.BENCH_MOCK_KEY;

const server = createServer((req, res) => {
	const url = req.url ?? "/";
	if (MOCK_KEY && !url.endsWith("/health") && req.headers.authorization !== `Bearer ${MOCK_KEY}`) {
		sendJson(res, 401, { error: { message: "mock: no auth credentials found", code: 401 } });
		return;
	}
	if (req.method === "GET" && url.endsWith("/models")) {
		sendJson(res, 200, { object: "list", data: Object.keys(windows).map((id) => ({ id, object: "model", owned_by: "bench-mock" })) });
		return;
	}
	if (req.method === "GET" && /\/models\/.+\/endpoints$/.test(url)) {
		sendJson(res, 200, { data: { endpoints: [{ provider_name: "Mock", tag: "mock", quantization: "unknown" }] } });
		return;
	}
	if (req.method === "GET" && /\/generation\?/.test(url)) {
		const g = generations.get(new URL(url, "http://mock").searchParams.get("id") ?? "");
		if (g) sendJson(res, 200, { data: g });
		else sendJson(res, 404, { error: { message: "generation not found" } });
		return;
	}
	if (req.method === "GET" && url.endsWith("/health")) {
		sendJson(res, 200, { ok: true, requests: requestCounter, units: units.size });
		return;
	}
	if (req.method === "POST" && url.endsWith("/chat/completions")) {
		handleChat(req, res).catch((error) => {
			console.error("[mock] request failed:", error);
			if (!res.headersSent) sendJson(res, 500, { error: { message: String(error), type: "server_error" } });
			else res.end();
		});
		return;
	}
	sendJson(res, 404, { error: { message: `no route ${req.method} ${url}` } });
});

server.listen(Number(opt("--port", "0")), opt("--host", "127.0.0.1"), () => {
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const url = `http://${opt("--host", "127.0.0.1")}:${port}/v1`;
	const portFile = opt("--port-file");
	if (portFile) writeFileSync(portFile, `${url}\n`);
	console.log(`BENCH_MOCK_LISTENING ${url}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close(() => process.exit(0)));
