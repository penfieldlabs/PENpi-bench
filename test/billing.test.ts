/** Billed cost: the recording proxy and the generation lookup, against a recorded reference unit and fake upstreams. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { buildBilling, type GenerationRecord, keepFields, lookupGenerations } from "../src/billing.ts";
import { startRecordingProxy } from "../src/proxy.ts";
import { readJson } from "../src/util.ts";

const fixture = readJson<{ records: Array<GenerationRecord & { piCostUsd: number }> }>(new URL("./fixtures/openrouter-generations.json", import.meta.url).pathname).records;

test("reference unit: billed $0.127 against Pi's computed $0.0736 (86 generations, all StreamLake)", async () => {
	const byId = new Map(fixture.map((g) => [g.id, g]));
	const records = fixture.map((g, i) => ({ startedAt: 1000 + i * 10, endedAt: 1005 + i * 10, method: "POST", path: "/chat/completions", status: 200, generationId: g.id }));
	const lookup = await lookupGenerations([...byId.keys()], async (id) => byId.get(id), { wait: async () => {} });
	const b = buildBilling(records, lookup, [{ id: "w001", startedAt: 0, endedAt: 1500 }, { id: "q01", startedAt: 1501 }], "StreamLake");
	assert.equal(b.requests, 86);
	assert.equal(b.found, 86);
	assert.equal(b.complete, true);
	assert.equal(b.billedUsd.toFixed(6), "0.126956");
	const pi = fixture.reduce((s, g) => s + g.piCostUsd, 0);
	assert.equal(pi.toFixed(6), "0.073635");
	assert.ok(b.billedUsd / pi > 1.7 && b.billedUsd / pi < 1.75, `billed / Pi-computed = ${b.billedUsd / pi}`);
	assert.deepEqual(b.providers, { StreamLake: 86 });
	const sum = (k: keyof GenerationRecord) => fixture.reduce((s, g) => s + Number(g[k] ?? 0), 0);
	assert.deepEqual(b.tokens, {
		input: sum("native_tokens_prompt") - sum("native_tokens_cached"),
		cacheRead: sum("native_tokens_cached"),
		output: sum("native_tokens_completion") - sum("native_tokens_reasoning"),
		reasoning: sum("native_tokens_reasoning"),
	});
	assert.ok(b.tokens.cacheRead > b.tokens.input, "most of the prompt is read from cache");
	assert.deepEqual(b.offPin, []);
	// Attribution by time: the first 51 requests start within w001, the rest within q01.
	assert.equal(b.rows.filter((r) => r.step === "w001").length, 51);
	assert.ok(Math.abs(b.byStep.w001 + b.byStep.q01 - b.billedUsd) < 1e-12);
});

test("a generation served by another provider is flagged off-pin; missing generations make billing incomplete", async () => {
	const recs = [
		{ startedAt: 1, method: "POST", path: "/chat/completions", status: 200, generationId: "gen-a" },
		{ startedAt: 2, method: "POST", path: "/chat/completions", status: 200, generationId: "gen-b" },
		{ startedAt: 3, method: "POST", path: "/chat/completions", status: 200, generationId: "gen-c" },
		{ startedAt: 4, method: "POST", path: "/chat/completions", status: 502, error: "upstream error" },
	];
	const known: Record<string, GenerationRecord> = {
		"gen-a": { id: "gen-a", provider_name: "StreamLake", total_cost: 0.001 },
		"gen-b": { id: "gen-b", provider_name: "OtherHost", total_cost: 0.002 },
	};
	let calls = 0;
	const lookup = await lookupGenerations(["gen-a", "gen-b", "gen-c"], async (id) => (calls++, known[id]), { attempts: 3, wait: async () => {} });
	assert.deepEqual(lookup.missing, ["gen-c"]);
	assert.equal(calls, 2 + 1 + 1 + 1, "found ids are not looked up again; gen-c is retried every attempt");
	const b = buildBilling(recs, lookup, [], "StreamLake");
	assert.equal(b.complete, false);
	assert.deepEqual(b.offPin, ["gen-b"]);
	assert.equal(b.withGenerationId, 3);
	assert.equal(b.requests, 4);
	assert.equal(b.billedUsd.toFixed(3), "0.003");
});

test("generation lookup retries until the record appears", async () => {
	let n = 0;
	const waits: number[] = [];
	const lookup = await lookupGenerations(["gen-x"], async (id) => (++n < 3 ? undefined : { id, total_cost: 0.5 }), { delayMs: 100, wait: async (ms) => void waits.push(ms) });
	assert.equal(lookup.found.get("gen-x")?.total_cost, 0.5);
	assert.deepEqual(waits, [100, 200]);
});

test("keepFields drops account and host identifiers", () => {
	const kept = keepFields({ id: "gen-1", total_cost: 1, provider_name: "StreamLake", workspace_id: "w", user_agent: "pi (linux)", session_id: "s", request_id: "r", provider_responses: [] });
	assert.deepEqual(Object.keys(kept).sort(), ["id", "provider_name", "total_cost"]);
});

test("recording proxy: forwards request and streamed response unchanged, records the generation id, never the headers", async () => {
	let seen: { url?: string; auth?: string; host?: string; body?: string } = {};
	const upstream = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			seen = { url: req.url, auth: req.headers.authorization, host: req.headers.host, body };
			res.writeHead(200, { "content-type": "text/event-stream", "x-up": "1" });
			res.write('data: {"id":"gen-17-AbC_d","choices":[{"delta":{"content":"hi"}}]}\n\n');
			setTimeout(() => res.end("data: [DONE]\n\n"), 20);
		});
	});
	await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
	const port = (upstream.address() as AddressInfo).port;
	const proxy = await startRecordingProxy(`http://127.0.0.1:${port}/api/v1`);
	try {
		const res = await fetch(`${proxy.url}/chat/completions`, { method: "POST", headers: { authorization: "Bearer sk-test-not-a-key", "content-type": "application/json" }, body: '{"model":"m"}' });
		const text = await res.text();
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-up"), "1");
		assert.equal(text, 'data: {"id":"gen-17-AbC_d","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
		assert.equal(seen.url, "/api/v1/chat/completions");
		assert.equal(seen.auth, "Bearer sk-test-not-a-key");
		assert.equal(seen.host, `127.0.0.1:${port}`);
		assert.equal(seen.body, '{"model":"m"}');
		assert.equal(proxy.records.length, 1);
		assert.equal(proxy.records[0].generationId, "gen-17-AbC_d");
		assert.equal(proxy.records[0].status, 200);
		assert.ok(!JSON.stringify(proxy.records).includes("sk-test"), "the key is never recorded");
	} finally {
		await proxy.close();
		upstream.close();
	}
});

test("recording proxy: an unreachable upstream answers 502 and is recorded without an id", async () => {
	const proxy = await startRecordingProxy("http://127.0.0.1:9/api/v1");
	try {
		const res = await fetch(`${proxy.url}/chat/completions`, { method: "POST", body: "{}" });
		assert.equal(res.status, 502);
		assert.equal(proxy.records[0].generationId, undefined);
		assert.ok(proxy.records[0].error);
	} finally {
		await proxy.close();
	}
});
