/** R4: decision version 2 (timeouts by cause, task margin, content check, allowlist), on synthetic data. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadDecision } from "../src/config.ts";
import { markerScanner, requestMarkers, SUMMARY_MARKERS } from "../src/markers.ts";
import { startRecordingProxy } from "../src/proxy.ts";
import { requestEvidence } from "../src/requests.ts";
import { zFor } from "../src/stats.ts";
import { decide, type RulesV2Evidence, summarizeArm } from "../src/summarize.ts";
import { PROBE_REASON, timeoutsByCause } from "../src/timeouts.ts";
import type { UnitResult } from "../src/unit.ts";
import { arm } from "./fixtures/units.ts";

const z = zFor(0.95);
const root = new URL("..", import.meta.url).pathname;
const v1 = loadDecision(join(root, "configs/decision.json"));
const v2 = loadDecision(join(root, "configs/decision-v2.json"));

function gate(candidate: UnitResult[], stock: UnitResult[], d = v2, ev: RulesV2Evidence = clean(candidate)) {
	const byArm = new Map([
		["candidate", candidate],
		["stock", stock],
	]);
	return decide(byArm, new Map([...byArm].map(([id, us]) => [id, summarizeArm(id, us, z)])), d, ev)[0];
}
/** Every candidate unit recorded, scanned, nothing unmatched or flagged. */
const clean = (units: UnitResult[]): RulesV2Evidence => ({ requests: new Map(units.map((u) => [u.session, { recorded: true, scanned: true, counted: 0, allowlisted: {}, summaryPrompts: {} }])), timeoutNotes: [] });

/** Probe t1 of the unit timed out (or failed): the unit invalid for its probes, as unit.ts records it. */
function brokenProbe(u: UnitResult, how: "timeout" | "error"): UnitResult {
	return {
		...u,
		valid: false,
		invalidReasons: [`${PROBE_REASON} (provider error, abort or timeout): t1:${how}`],
		probes: u.probes.map((p) => (p.id === "t1" ? { ...p, timedOut: how === "timeout", finalStopReason: how === "timeout" ? "aborted" : "error" } : p)),
	} as UnitResult;
}
const row = (step: string, s: number, generationId?: string, status = 200) => ({ startedAt: 1000 * s, endedAt: 1000 * s + 500, step, status, generationId });

test("R4 timeouts: a probe timed out still generating keeps the unit, scored as a failure; no response, an error or another reason keeps it invalid", () => {
	const [u1, u2, u3, u4] = arm("candidate", 4, 0);
	const generating = brokenProbe(u1, "timeout");
	const silent = brokenProbe(u2, "timeout");
	const error = brokenProbe(u3, "error");
	const filler = { ...brokenProbe(u4, "timeout"), invalidReasons: [`${PROBE_REASON}: t1:timeout`, "only 1 cuts after 120 filler steps (target 3)"] } as UnitResult;
	const rows: Record<string, ReturnType<typeof row>[]> = {
		s01: [row("t1", 1, "gen-a"), row("t1", 2, "gen-b")], // the last request had a response: still generating
		s02: [row("t1", 1, "gen-a"), row("t1", 2, undefined, 429)], // the last request got nothing
		s03: [row("t1", 1, undefined, 500)],
		s04: [row("t1", 1, "gen-a")],
	};
	const { units, notes } = timeoutsByCause([generating, silent, error, filler], (u) => rows[u.session]);
	assert.deepEqual(units.map((u) => u.valid), [true, false, false, false]);
	const t1 = units[0].probes.find((p) => p.id === "t1")!;
	assert.equal(t1.type === "task" && t1.score.success, false, "scored as a failure for that arm");
	assert.match(notes[0], /candidate\/s01: kept, model-side \(t1 timed out still generating/);
	assert.match(notes[1], /candidate\/s02: still invalid, infrastructure \(t1 timed out with no response/);
	assert.match(notes[2], /candidate\/s03: still invalid, infrastructure \(t1 provider error\)/);
	assert.equal(notes.length, 3, "a unit with another invalid reason (the filler target) is not reconsidered");
	// The gate under version 2: s01 is a kept pair; under the frozen rules it is dropped.
	const stock = arm("stock", 30, 0);
	const cand = [...units, ...arm("candidate", 30, 0).slice(4)];
	const r2 = gate(cand, stock, v2, { ...clean(cand), timeoutNotes: notes });
	assert.match(r2.detail.join("\n"), /pairs: 27 of 30 kept, 3 dropped/);
	assert.match(r2.detail.join("\n"), /timeouts by cause: candidate\/s01: kept, model-side/);
	// Under the frozen rules s01 is dropped too: 4 of 30, a repeat.
	assert.equal(gate([generating, ...cand.slice(1)], stock, v1, {}).verdict, "REPEAT RUN");
});

test("R4 filler timeouts stay a D15 outcome: a timed-out filler step alone never invalidates a unit", () => {
	const [u] = arm("candidate", 1, 0);
	const withFillerTimeout = { ...u, warnings: ["w005 timed out after 900000 ms and was aborted"] } as UnitResult;
	const { units, notes } = timeoutsByCause([withFillerTimeout], () => []);
	assert.equal(units[0], withFillerTimeout);
	assert.deepEqual(notes, []);
});

test("R4 task success: at most 5 points below stock and the interval not entirely below 0", () => {
	const failTask = (us: UnitResult[], n: number) =>
		us.map((u, i) => (i < n ? ({ ...u, probes: u.probes.map((p) => (p.type === "task" && p.id === "t1" ? { ...p, score: { ...p.score, success: false } } : p)) } as UnitResult) : u));
	const one = failTask(arm("candidate", 30, 0), 1);
	assert.equal(gate(one, arm("stock", 30, 0), v1, {}).verdict, "FAIL", "the frozen rules fail 59/60 against 60/60");
	assert.equal(gate(one, arm("stock", 30, 0)).verdict, "PASS: no sign of harm", "version 2: 1.7 points below, interval includes 0");
	const four = failTask(arm("candidate", 30, 0), 4);
	assert.match(gate(four, arm("stock", 30, 0)).detail.join("\n"), /failed: .*task success worse than baseline/, "6.7 points below fails");
	assert.match(gate(one, arm("stock", 30, 0)).rule, /point estimate at most 5% below stock, and the 95% CI of the difference not entirely below 0/);
});

test("R4 content check: a summarization prompt in any candidate request fails, matched or not; an unscanned unit fails too", () => {
	const c = arm("candidate", 30, 0);
	const s = arm("stock", 30, 0);
	assert.equal(gate(c, s).verdict, "PASS: no sign of harm");
	const hit = clean(c);
	hit.requests!.set("s04", { recorded: true, scanned: true, counted: 0, allowlisted: {}, summaryPrompts: { summarization: 1, "summary-system": 1 } });
	const r = gate(c, s, v2, hit);
	assert.equal(r.verdict, "FAIL");
	assert.match(r.detail.join("\n"), /content check: 2 candidate requests carried a summarization prompt \(summarization 1, summary-system 1\)/);
	const unscanned = clean(c);
	unscanned.requests!.set("s09", { recorded: true, scanned: false, counted: 0, allowlisted: {}, summaryPrompts: {} });
	assert.match(gate(c, s, v2, unscanned).detail.join("\n"), /failed: .*content check not recorded in 1 candidate units \(the proxy did not scan request bodies: s09\)/);
});

test("R4 allowlist: an unmatched request of an allowlisted kind is not counted; any other still fails", () => {
	const c = arm("candidate", 30, 0);
	const s = arm("stock", 30, 0);
	const ev = clean(c);
	ev.requests!.set("s02", { recorded: true, scanned: true, counted: 0, allowlisted: { "title-request": 2 }, summaryPrompts: {} });
	const ok = gate(c, s, v2, ev);
	assert.equal(ok.verdict, "PASS: no sign of harm");
	assert.match(ok.detail.join("\n"), /allowlisted auxiliary requests in candidate \(not counted\): title-request 2/);
	ev.requests!.set("s03", { recorded: true, scanned: true, counted: 1, allowlisted: {}, summaryPrompts: {} });
	const bad = gate(c, s, v2, ev);
	assert.equal(bad.verdict, "FAIL");
	assert.match(bad.detail.join("\n"), /summarized: s03: 0 compaction events, 1 summarization requests/);
	// Allowlisted kinds come from the decision file, and a summarization kind can never be one.
	assert.throws(() => requestMarkers({ shipGate: { summarization: { auxiliary: [{ kind: "summarization", marker: "x".repeat(20) }] } } }), /cannot be allowlisted/);
	assert.throws(() => requestMarkers({ shipGate: { summarization: { auxiliary: [{ kind: "k", marker: 'has a "quote" inside it' }] } } }), /without quotes/);
	assert.deepEqual(Object.keys(requestMarkers(v2)).sort(), Object.keys(SUMMARY_MARKERS).sort(), "version 2 allowlists nothing for 0.5.0");
});

test("R4 request evidence from a stored unit: allowlisted and summary-prompt requests are told apart from the rest", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-v2-"));
	try {
		mkdirSync(join(dir, "sessions"));
		const rows = [
			{ startedAt: 1000, status: 200, generationId: "g1", scanned: true, markers: [] }, // matched
			{ startedAt: 2000, status: 200, generationId: "g2", scanned: true, markers: ["title-request"] }, // unmatched, allowlisted
			{ startedAt: 3000, status: 200, generationId: "g3", scanned: true, markers: ["turn-prefix"] }, // unmatched, summary prompt
		];
		writeFileSync(join(dir, "billing.json"), JSON.stringify({ rows }));
		writeFileSync(join(dir, "sessions", "s.jsonl"), JSON.stringify({ type: "message", message: { role: "assistant", responseId: "g1", timestamp: 1000 } }));
		assert.deepEqual(requestEvidence(dir, ["title-request"]), { recorded: true, scanned: true, counted: 1, allowlisted: { "title-request": 1 }, summaryPrompts: { "turn-prefix": 1 } });
		assert.equal(requestEvidence(join(dir, "missing"), []).recorded, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R4 proxy: request bodies are scanned for Pi's summarization prompts, across chunk boundaries, and never stored", async () => {
	const scan = markerScanner(SUMMARY_MARKERS);
	const body = JSON.stringify({ messages: [{ role: "user", content: `older text\n\n${SUMMARY_MARKERS["turn-prefix"]}\n\nmore` }] });
	for (let i = 0; i < body.length; i += 7) scan.push(Buffer.from(body.slice(i, i + 7)));
	assert.deepEqual(scan.found(), ["turn-prefix"]);
	const upstream = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"id":"gen-1"}');
		});
	});
	await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
	const proxy = await startRecordingProxy(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api/v1`);
	try {
		await (await fetch(`${proxy.url}/chat/completions`, { method: "POST", body })).text();
		await (await fetch(`${proxy.url}/chat/completions`, { method: "POST", body: '{"messages":[]}' })).text();
		assert.deepEqual(proxy.records.map((r) => [r.scanned, r.markers]), [
			[true, ["turn-prefix"]],
			[true, undefined],
		]);
		assert.ok(!JSON.stringify(proxy.records).includes("older text"), "the body is never stored");
	} finally {
		await proxy.close();
		upstream.close();
	}
});

test("R4 decision files: version 2 exists beside the frozen files, which are unchanged; its rules need version 2", () => {
	assert.equal(v1.version, undefined);
	assert.equal(v1.timeouts, undefined);
	assert.equal(v2.version, 2);
	assert.equal(v2.timeouts, "by-cause");
	assert.equal(v2.shipGate.taskMargin, 0.05);
	assert.deepEqual(v2.shipGate.summarization, { contentCheck: true, auxiliary: [] });
	const high = loadDecision(join(root, "configs/decision-high-v2.json"));
	assert.equal(high.reportOnly, true);
	assert.equal(high.shipGate.treatment, "candidate-high");
	const dir = mkdtempSync(join(tmpdir(), "bench-v2-decision-"));
	try {
		const f = join(dir, "d.json");
		writeFileSync(f, JSON.stringify({ ...v2, version: undefined }));
		assert.throws(() => loadDecision(f), /decision version 2 rules: set "version": 2/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
