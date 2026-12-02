// The request bodies Pi's own request builder sends for a models file's models (fixes-5): for each model, thinking off,
// minimal and high, with a tool and a tool call in the history. Nothing is sent: a fetch in Pi's place keeps the body
// and answers 400. The bodies are the fixture of the proxy's positive test (test/fixes-5.test.ts).
//
//   node scripts/pi-request-bodies.mjs <agent build>/packages/ai/dist <models file> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
const [dist, modelsFile, out] = process.argv.slice(2);
const { streamSimple } = await import(`${dist}/api/openai-completions.js`);
const mf = JSON.parse(readFileSync(modelsFile, "utf8"));
const now = Date.now();
const tool = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const results = [];
for (const [provider, p] of Object.entries(mf.piModelsJson.providers)) {
	for (const m of p.models) {
		const model = { ...m, api: p.api, provider, baseUrl: "http://127.0.0.1:41234/api/v1" };
		// Pi 1.4.0 takes the system prompt and the tools from the transcript's leading system message.
		const messages = [
			{ role: "system", content: "You are a coding agent.", toolsAdded: [tool], timestamp: now },
			{ role: "user", content: "Read src/a.ts", timestamp: now },
			{ role: "assistant", content: [{ type: "thinking", thinking: "look" }, { type: "toolCall", id: "call_1", name: "read", arguments: { path: "src/a.ts" } }], api: p.api, provider, model: m.id, usage, stopReason: "toolUse", timestamp: now },
			{ role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "export const a = \"é\";" }], isError: false, timestamp: now },
			{ role: "user", content: "ANSWER: what is a?", timestamp: now },
		];
		for (const reasoning of [undefined, "minimal", "high"]) {
			let body;
			const fetch = async (_url, init) => { body = String(init.body); return new Response("{}", { status: 400 }); };
			const s = streamSimple(model, { messages }, { apiKey: "placeholder", reasoning, fetch, sessionId: "s1", maxRetries: 0 });
			for await (const _ of s) {}
			results.push({ provider, model: m.id, reasoning: reasoning ?? "off", body });
		}
	}
}
writeFileSync(out, `${JSON.stringify(results, null, 1)}\n`);
for (const r of results) console.log(r.provider, r.reasoning, Object.keys(JSON.parse(r.body)).join(","));
