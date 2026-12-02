/** The release gate's frozen rules (configs/decision.json), on synthetic unit fixtures. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CompactionRecord } from "../src/collector.ts";
import { type DecisionFile, loadDecision } from "../src/config.ts";
import { sha256File } from "../src/util.ts";
import type { SessionFileCheck } from "../src/sessionfile.ts";
import { zFor } from "../src/stats.ts";
import { decide, keptPairView, lengthStopOutcomes, runSpan, requestReconciliation, PASS_WORDING, pairRows, REPORT_ONLY_VERDICT, pairStatus, reportedLines, silentTruncationWarnings, stepWallTimes, summarizeArm, summarizeRun } from "../src/summarize.ts";
import type { UnitResult } from "../src/unit.ts";
import { renderReport, reportRun } from "../src/report.ts";
import { arm, gatedRunInfo } from "./fixtures/units.ts";

const z = zFor(0.95);
const root = new URL("..", import.meta.url).pathname;
const decision = loadDecision(join(root, "configs/decision.json"));

function gate(candidate: UnitResult[], stock: UnitResult[], d: DecisionFile = decision) {
	const byArm = new Map([
		["candidate", candidate],
		["stock", stock],
	]);
	return decide(byArm, new Map([...byArm].map(([id, us]) => [id, summarizeArm(id, us, z)])), d)[0];
}
const invalid = (units: UnitResult[], ...idx: number[]) => units.map((u, i) => (idx.includes(i) ? { ...u, valid: false, invalidReasons: ["provider error"] } : u));

test("pairs: a pair is dropped when either unit is invalid or missing; 3 of 30 dropped is allowed", () => {
	assert.deepEqual(decision.pairs, { maxDroppedFraction: 0.1 });
	const c = invalid(arm("candidate", 30, 0), 0);
	const s = invalid(arm("stock", 30, 0), 1).filter((u) => u.session !== "s03");
	const ps = pairStatus(c, s);
	assert.equal(ps.pairs, 30);
	assert.deepEqual(
		ps.dropped.map((x) => [x.session, x.reasons.join("; ")]),
		[
			["s01", "candidate invalid: provider error"],
			["s02", "stock invalid: provider error"],
			["s03", "stock missing"],
		],
	);
	const r = gate(c, s);
	assert.notEqual(r.verdict, "REPEAT RUN");
	assert.match(r.detail.join("\n"), /pairs: 27 of 30 kept, 3 dropped/);
	assert.match(r.detail.join("\n"), /paired sessions: 27/);
});

test("pairs: more than 10% dropped means REPEAT RUN, and no gate is evaluated", () => {
	const r = gate(invalid(arm("candidate", 30, 0), 0, 1), invalid(arm("stock", 30, 0), 2, 3));
	assert.equal(r.verdict, "REPEAT RUN");
	assert.match(r.detail[0], /4 of 30 pairs dropped \(more than 10%\): the gate is not evaluated and the run must be repeated, not patched/);
	assert.equal(r.detail.filter((x) => x.startsWith("dropped ")).length, 4);
	assert.ok(!r.detail.some((x) => /fact recall/.test(x)), "no metric is evaluated on a run that must be repeated");
});

test("decision files: exactly one of pairs and the legacy minValidFraction", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-decision-"));
	try {
		const both = { ...decision, minValidFraction: 0.9 };
		writeFileSync(join(dir, "d.json"), JSON.stringify(both));
		assert.throws(() => loadDecision(join(dir, "d.json")), /exactly one of "pairs"/);
		const { pairs: _p, ...neither } = decision;
		writeFileSync(join(dir, "d.json"), JSON.stringify(neither));
		assert.throws(() => loadDecision(join(dir, "d.json")), /exactly one of "pairs"/);
		assert.equal(loadDecision(join(root, "results/reference-decision.json")).minValidFraction, 0.9, "the reference runs keep their own rules");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** The arm with its first `n` tasks failed (hidden cases not passed). */
function failTasks(units: UnitResult[], n: number): UnitResult[] {
	let left = n;
	return units.map((u) => ({
		...u,
		probes: u.probes.map((p) => (p.type === "task" && left-- > 0 ? { ...p, score: { ...p.score, success: false } } : p)),
	})) as UnitResult[];
}

test("task success: not worse means the paired point estimate at least stock's; one task fewer fails", () => {
	assert.equal(decision.shipGate.taskMargin, undefined);
	assert.equal(gate(arm("candidate", 30, 0), arm("stock", 30, 0)).verdict.startsWith("PASS"), true);
	const worse = gate(failTasks(arm("candidate", 30, 0), 1), arm("stock", 30, 0));
	assert.equal(worse.verdict, "FAIL");
	assert.match(worse.detail.join("\n"), /task success candidate 98\.3% \(59\/60\) vs stock 100\.0% \(60\/60\)/);
	assert.match(worse.detail.join("\n"), /failed: task success worse than baseline$/m);
	assert.equal(gate(failTasks(arm("candidate", 30, 0), 3), failTasks(arm("stock", 30, 0), 3)).verdict.startsWith("PASS"), true, "equal is not worse");
	assert.equal(gate(failTasks(arm("candidate", 30, 0), 2), failTasks(arm("stock", 30, 0), 3)).verdict.startsWith("PASS"), true);
	// The legacy rule (5-point margin) let one task fewer pass: the case "not worse" closes.
	assert.equal(gate(failTasks(arm("candidate", 30, 0), 1), arm("stock", 30, 0), { ...decision, shipGate: { ...decision.shipGate, taskMargin: 0.05 } }).verdict.startsWith("PASS"), true);
});

const usage0 = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0 };
/** The unit with one filler step carrying these compaction records, and an optional session-file check. */
function withCompactions(u: UnitResult, recs: Array<Partial<CompactionRecord>>, sessionFile?: Partial<SessionFileCheck>): UnitResult {
	const compactions = recs.map((r) => ({ reason: "threshold", ok: false, aborted: false, at: 0, afterRetrieval: false, ...r }));
	return { ...u, steps: [{ id: "w001", phase: "filler", compactions } as unknown as UnitResult["steps"][number]], ...(sessionFile ? { sessionFile: { ok: true, entries: 1, compactionEntries: 0, cutEntries: 3, detail: "", ...sessionFile } } : {}) };
}
const once = (units: UnitResult[], f: (u: UnitResult) => UnitResult) => units.map((u, i) => (i === 4 ? f(u) : u));

test("no summarization: 0 compaction events and 0 summarization requests in the candidate; cancelled attempts do not count", () => {
	assert.equal(decision.shipGate.noSummarization, true);
	const stock = arm("stock", 30, 0);
	// The engine cancels every compaction: Pi emits an aborted compaction_end with no usage. Reported, not a failure.
	const cancelled = gate(once(arm("candidate", 30, 0), (u) => withCompactions(u, [{ aborted: true, error: undefined }, { aborted: true }], { compactionEntries: 0 })), stock);
	assert.equal(cancelled.verdict.startsWith("PASS"), true, cancelled.detail.join("\n"));
	assert.match(cancelled.detail.join("\n"), /summarization in candidate: 0 compaction events, 0 summarization requests over 30 units \(2 compaction attempts cancelled before any request; 0 proxy requests not matched by an assistant message; 30 units without a proxy record; 29 units without a session-file check\)/);
	const cases: Array<[string, (u: UnitResult) => UnitResult, RegExp]> = [
		["a completed compaction", (u) => withCompactions(u, [{ ok: true, usage: { ...usage0, input: 9000, output: 400 } }]), /s05: 1 compaction events, 1 summarization requests/],
		["a compaction entry in the session file only", (u) => withCompactions(u, [], { compactionEntries: 1 }), /s05: 1 compaction events, 0 summarization requests/],
		["a failed summarization (error, not aborted)", (u) => withCompactions(u, [{ ok: false, error: "Auto-compaction failed: 500" }]), /s05: 0 compaction events, 1 summarization requests/],
		["a branch summary", (u) => withCompactions(u, [], { branchSummaryEntries: 1 }), /s05: 0 compaction events, 1 summarization requests/],
		["summary tokens billed with no event seen", (u) => ({ ...u, totals: { ...u.totals, summaryUsage: { ...usage0, input: 5000 } } }), /s05: 0 compaction events, 1 summarization requests/],
	];
	for (const [name, f, re] of cases) {
		const r = gate(once(arm("candidate", 30, 0), f), stock);
		assert.equal(r.verdict, "FAIL", name);
		assert.match(r.detail.join("\n"), re, name);
		assert.match(r.detail.join("\n"), /failed: candidate summarized/, name);
	}
	// A summarizing candidate unit in a dropped pair still fails the gate.
	const dropped = gate(once(arm("candidate", 30, 0), (u) => ({ ...withCompactions(u, [{ ok: true }]), valid: false, invalidReasons: ["timeout"] })), stock);
	assert.equal(dropped.verdict, "FAIL");
	// Stock compacts by design: never counted.
	assert.equal(gate(arm("candidate", 30, 0), once(stock, (u) => withCompactions(u, [{ ok: true }]))).verdict.startsWith("PASS"), true);
});

test("reported, not gated: fact recall by source, cost per pair with the token mix, wall time per step", () => {
	const kinds = ["exact", "exact", "constraint", "file", "toolnum"];
	const facts = (u: UnitResult, wrong: string[]) =>
		({ ...u, probes: [...kinds.map((kind, i) => ({ ...u.probes[0], id: `q${i}`, kind, score: { ...(u.probes[0] as { score: object }).score, exact: !wrong.includes(kind) } })), ...u.probes.slice(1)] }) as UnitResult;
	const c = arm("candidate", 2, 0).map((u) => facts(u, ["file"]));
	const s = arm("stock", 2, 0).map((u) => facts(u, ["file", "exact"]));
	const sc = summarizeArm("candidate", c, z);
	assert.deepEqual([sc.bySource.userStated.k, sc.bySource.userStated.n, sc.bySource.observed.k, sc.bySource.observed.n], [6, 6, 2, 4]);
	const ss = summarizeArm("stock", s, z);
	assert.deepEqual([ss.bySource.userStated.k, ss.bySource.observed.k], [2, 2]);
	const cost = (u: UnitResult, usd: number) => ({ ...u, totals: { ...u.totals, costUsd: usd, costSource: "billed", billing: { tokens: { input: 1000, cacheRead: 50_000, output: 2000, reasoning: 3000 } } } }) as unknown as UnitResult;
	const rows = pairRows([cost(c[0], 0.05), { ...cost(c[1], 0.04), valid: false, invalidReasons: ["timeout"] }], [cost(s[0], 0.1), cost(s[1], 0.08)]);
	assert.equal(rows[0].costRatio, 0.5);
	assert.deepEqual(rows[0].treatment?.tokens, { input: 1000, cacheRead: 50_000, output: 2000, reasoning: 3000 });
	assert.equal(rows[1].kept, false);
	assert.deepEqual(rows[1].dropped, ["candidate invalid: timeout"]);
	assert.equal(rows[1].costRatio, 0.5, "a dropped pair's cost is still listed");
	const timed = { ...c[0], steps: [{ phase: "filler", startedAt: 0, endedAt: 4000 }, { phase: "filler", startedAt: 0, endedAt: 2000 }, { phase: "probe", startedAt: 10, endedAt: 1010 }, { phase: "filler", startedAt: 5 }] } as unknown as UnitResult;
	const w = stepWallTimes([timed]);
	assert.deepEqual([w.filler.n, w.filler.mean, w.filler.max, w.probe.n, w.probe.mean], [2, 3000, 4000, 1, 1000]);
});

test("reported, not gated: each reasoning-only stop resolved, repeated or timed out; silent-truncation warnings with named turns", () => {
	const turn = (stop: string, text = false, toolCall = false) => ({ stop, text, toolCall });
	const u = { ...arm("candidate", 1, 0)[0], steps: [
		{ id: "w001", phase: "filler", turns: [turn("length"), turn("toolUse", false, true)] },
		{ id: "w002", phase: "filler", turns: [turn("length"), turn("length"), turn("stop", true)] },
		{ id: "w003", phase: "filler", timedOut: true, turns: [turn("length")] },
		{ id: "w004", phase: "filler", turns: [turn("length"), turn("error")] },
		{ id: "w005", phase: "filler", turns: [turn("length", true), turn("stop", true)] },
	] } as unknown as UnitResult;
	assert.deepEqual(lengthStopOutcomes([u]).reasoningOnlyResolution, { resolved: 2, repeated: 1, timedOut: 1, errorOrEnded: 1 });
	const dir = mkdtempSync(join(tmpdir(), "bench-silent-"));
	try {
		mkdirSync(join(dir, "units/candidate/s01"), { recursive: true });
		writeFileSync(
			join(dir, "units/candidate/s01/engine.log"),
			[
				"2026-10-14T04:30:29.000Z [a] cut #1 something",
				"2026-10-14T04:30:29.324Z [a] silent truncation: 16234 tokens appended, reported usage +27; largest usage ever reported 21477; window -> 21477 (this session only)",
				"2026-10-14T04:30:29.325Z [a] plateau: truncated answer entry=49406394 turn=12 at=2026-10-14T04:25:33.032Z expected~23536 processed=21450",
				"2026-10-14T04:40:00.000Z [a] plateau: truncated probe answer entry=? turn=? at=2026-10-14T04:39:00.000Z expected~30000 processed=21477",
			].join("\n"),
		);
		const units = [arm("candidate", 1, 0)[0], arm("stock", 1, 0)[0]];
		const sw = silentTruncationWarnings(dir, units);
		assert.equal(sw.length, 1, "a unit without engine.log or without warnings is not listed");
		assert.deepEqual(sw[0].named.map((n) => [n.turn, n.probe]), [[12, false], [undefined, true]]);
		assert.match(sw[0].detections[0], /window -> 21477/);
		const byArm = new Map([["candidate", [units[0]]], ["stock", [units[1]]]]);
		const md = reportedLines(dir, byArm, new Map([...byArm].map(([k, v]) => [k, summarizeArm(k, v, z)])), { treatment: "candidate", baseline: "stock" }).markdown.join("\n");
		for (const h of ["## Reported, not gated", "Fact recall by source", "Billed cost per pair", "Wall time per step", "Reasoning-only length stops (D15)", "Silent-truncation warnings"]) assert.ok(md.includes(h), h);
		assert.match(md, /- candidate\/s01: 1 detection\(s\) .*turns named: turn 12, turn \? \(probe\)/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("wording: a pass reads \"no sign of harm\", never non-inferior; the legacy reference gate keeps PASS", () => {
	const pass = gate(arm("candidate", 30, 2), arm("stock", 30, 3));
	assert.equal(pass.verdict, PASS_WORDING);
	assert.equal(PASS_WORDING, "PASS: no sign of harm");
	assert.match(pass.detail.join("\n"), /wording: no sign of harm on these 30 pairs; .* about \+-\d+ points\)/);
	assert.match(pass.rule, /A pass reads "PASS: no sign of harm"/);
	assert.equal(gate(failTasks(arm("candidate", 30, 0), 1), arm("stock", 30, 0)).verdict, "FAIL");
	const legacy = loadDecision(join(root, "results/reference-decision.json"));
	assert.equal(gate(arm("candidate", 30, 0), arm("stock", 30, 0), { ...legacy, shipGate: { ...legacy.shipGate, treatment: "candidate", baseline: "stock" } }).verdict, "PASS");
	// The whole summary of a passing run, markdown and json, never uses the word.
	const dir = mkdtempSync(join(tmpdir(), "bench-wording-"));
	try {
		for (const u of [...arm("candidate", 30, 2), ...arm("stock", 30, 3)]) {
			mkdirSync(join(dir, "units", u.arm, u.session), { recursive: true });
			writeFileSync(join(dir, "units", u.arm, u.session, "result.json"), JSON.stringify(u));
		}
		writeFileSync(join(dir, "run.json"), JSON.stringify(gatedRunInfo(sha256File(join(root, "configs/decision.json")))));
		const { markdown, json } = summarizeRun(dir, decision, { write: false, decisionPath: join(root, "configs/decision.json") });
		assert.match(markdown, /^### PASS: no sign of harm$/m);
		assert.match(markdown, /## Reported, not gated/);
		for (const text of [markdown, JSON.stringify(json)]) assert.doesNotMatch(text, /non-?inferior/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("high thinking: decision-high.json is reported only, never a gate, whatever the numbers", () => {
	const high = loadDecision(join(root, "configs/decision-high.json"));
	assert.equal(high.reportOnly, true);
	assert.equal(decision.reportOnly, undefined, "the release gate itself is a gate");
	const run = (c: UnitResult[], s: UnitResult[]) => {
		const byArm = new Map([
			["candidate-high", c.map((u) => ({ ...u, arm: "candidate-high" }))],
			["stock-high", s.map((u) => ({ ...u, arm: "stock-high" }))],
		]);
		return decide(byArm, new Map([...byArm].map(([id, us]) => [id, summarizeArm(id, us, z)])), high)[0];
	};
	for (const [c, s, would] of [
		[arm("candidate", 10, 0), arm("stock", 10, 0), PASS_WORDING],
		[failTasks(arm("candidate", 10, 0), 1), arm("stock", 10, 0), "FAIL"],
	] as Array<[UnitResult[], UnitResult[], string]>) {
		const r = run(c, s);
		assert.equal(r.verdict, REPORT_ONLY_VERDICT);
		assert.doesNotMatch(r.verdict, /PASS|FAIL/);
		assert.match(r.rule, /^Reported only, never a gate\. The release gate's rules, applied to describe this run: /);
		assert.equal(r.detail[0], `the rules would read: ${would}`);
	}
});

test("report: a failed compliance gate under the frozen rules offers no rerun of selected sessions", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-norerun-"));
	try {
		for (const u of [...arm("candidate", 30, 6), ...arm("stock", 30, 0)]) {
			mkdirSync(join(dir, "units", u.arm, u.session), { recursive: true });
			writeFileSync(join(dir, "units", u.arm, u.session, "result.json"), JSON.stringify(u));
		}
		writeFileSync(join(dir, "run.json"), JSON.stringify(gatedRunInfo(sha256File(join(root, "configs/decision.json")))));
		const frozen = reportRun(dir, { decisionPath: join(root, "configs/decision.json") });
		assert.equal(frozen.gate.verdict, "FAIL");
		assert.equal(frozen.contingency?.rerunAllowed, false);
		assert.match(frozen.contingency?.note ?? "", /no rerun of selected sessions: the result stands/);
		assert.doesNotMatch(renderReport(frozen), /Sessions to rerun/);
		const ref = loadDecision(join(root, "results/reference-decision.json"));
		writeFileSync(join(dir, "legacy.json"), JSON.stringify({ ...ref, shipGate: { ...ref.shipGate, treatment: "candidate", baseline: "stock" } }));
		const legacy = reportRun(dir, { decisionPath: join(dir, "legacy.json") });
		assert.equal(legacy.contingency?.rerunAllowed, true, "the reference runs keep their contingency");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** The unit with `messages` assistant messages (`errors` of them errors) in one step, and `proxy` requests through the billing proxy. */
function sent(u: UnitResult, messages: number, proxy: number, errors = 0): UnitResult {
	return {
		...u,
		steps: [{ id: "w001", phase: "filler", startedAt: 0, endedAt: 1, requests: messages, retries: errors, errors: Array(errors).fill("provider error"), compactions: [] } as unknown as UnitResult["steps"][number]],
		totals: { ...u.totals, requests: messages, billing: { requests: proxy } as unknown as NonNullable<UnitResult["totals"]["billing"]> },
	};
}

test("request reconciliation: a proxy request no assistant message explains fails the candidate's summarization gate", () => {
	assert.deepEqual(requestReconciliation(sent(arm("x", 1, 0)[0], 43, 50)), { proxyRequests: 50, assistantMessages: 43, errors: 0, retries: 0, unexplained: 7 });
	assert.equal(requestReconciliation(arm("x", 1, 0)[0]), undefined, "no proxy, no reconciliation");
	const stock = arm("stock", 30, 0).map((u) => sent(u, 46, 52)); // stock: compaction summaries, as in the mock run
	const ok = gate(arm("candidate", 30, 0).map((u) => sent(u, 58, 58)), stock);
	assert.equal(ok.verdict, PASS_WORDING, ok.detail.join("\n"));
	assert.match(ok.detail.join("\n"), /0 proxy requests not matched by an assistant message; 30 units without a session-file check\)/);
	// A failed attempt that never reached the proxy leaves an error message and no request: not unexplained.
	assert.equal(gate(arm("candidate", 30, 0).map((u) => sent(u, 53, 52, 1)), stock).verdict, PASS_WORDING);
	const stray = gate(once(arm("candidate", 30, 0).map((u) => sent(u, 58, 58)), (u) => sent(u, 58, 59)), stock);
	assert.equal(stray.verdict, "FAIL");
	assert.match(stray.detail.join("\n"), /summarized: s05: 0 compaction events, 1 summarization requests \(1 unexplained proxy requests: 59 sent, 58 assistant messages\)/);
	assert.match(stray.detail.join("\n"), /failed: candidate summarized/);
	// Units without a proxy record are named, not failed.
	assert.match(gate(arm("candidate", 30, 0), stock).detail.join("\n"), /30 units without a proxy record/);
	// Both arms are reconciled in the reported section; stock's unexplained requests are its compaction summaries.
	const byArm = new Map([
		["candidate", arm("candidate", 2, 0).map((u) => sent(u, 58, 58))],
		["stock", arm("stock", 2, 0).map((u) => sent(u, 46, 52))],
	]);
	const rep = reportedLines("/nonexistent", byArm, new Map([...byArm].map(([k, v]) => [k, summarizeArm(k, v, z)])), { treatment: "candidate", baseline: "stock" });
	const md = rep.markdown.join("\n");
	assert.match(md, /\*\*Request reconciliation\*\*/);
	assert.match(md, /\| candidate \| 2 of 2 \| 116 \| 116 \| 0 \| 0 \| 0 \| - \|/);
	assert.match(md, /\| stock \| 2 of 2 \| 104 \| 92 \| 0 \| 0 \| 12 \| s01 \(\+6\), s02 \(\+6\) \|/);
});

test("run span: first pair's start to last pair's end, flagged over 24 hours (reported, not gated)", () => {
	const at = (u: UnitResult, start: string, end: string) => ({ ...u, startedAt: start, endedAt: end });
	const c = arm("candidate", 2, 0);
	const s = arm("stock", 2, 0);
	const day = runSpan(
		[at(c[0], "2026-10-20T08:00:00.000Z", "2026-10-20T09:00:00.000Z"), at(c[1], "2026-10-20T10:00:00.000Z", "2026-10-20T11:30:00.000Z")],
		[at(s[0], "2026-10-20T07:30:00.000Z", "2026-10-20T08:10:00.000Z"), at(s[1], "2026-10-20T11:00:00.000Z", "2026-10-20T12:00:00.000Z")],
	);
	assert.deepEqual(day, { firstPair: "s01", firstPairStart: "2026-10-20T07:30:00.000Z", lastPair: "s02", lastPairEnd: "2026-10-20T12:00:00.000Z", spanMs: 4.5 * 3600_000, overOneDay: false });
	const long = runSpan([at(c[0], "2026-10-20T08:00:00.000Z", "2026-10-20T09:00:00.000Z")], [at(s[0], "2026-10-21T08:00:00.000Z", "2026-10-21T08:00:01.000Z")]);
	assert.equal(long?.overOneDay, true);
	const byArm = new Map([
		["candidate", [at(c[0], "2026-10-20T08:00:00.000Z", "2026-10-20T09:00:00.000Z")]],
		["stock", [at(s[0], "2026-10-21T08:00:00.000Z", "2026-10-21T09:00:00.000Z")]],
	]);
	const summaries = new Map([...byArm].map(([k, v]) => [k, summarizeArm(k, v, z)]));
	const md = reportedLines("/nonexistent", byArm, summaries, { treatment: "candidate", baseline: "stock" }).markdown.join("\n");
	assert.match(md, /First pair s01 started 2026-10-20T08:00:00.000Z; last pair s01 ended 2026-10-21T09:00:00.000Z; span 25.0 h. \*\*OVER 24 H: the pairs did not run on one day.\*\*/);
	assert.equal(decide(byArm, summaries, decision)[0].verdict, PASS_WORDING, "the span never enters the verdict");
	assert.match(reportedLines("/nonexistent", new Map([["candidate", c], ["stock", s]]), new Map([["candidate", summarizeArm("candidate", c, z)], ["stock", summarizeArm("stock", s, z)]]), { treatment: "candidate", baseline: "stock" }).markdown.join("\n"), /Not available/);
});

test("R1: reported per-arm lines count the gate's arms on the kept pairs and name their basis; the gate is unchanged", () => {
	// Candidate s01 invalid (pair s01 dropped); stock's s01 is valid but missed its fact.
	const c = invalid(arm("candidate", 30, 0), 0);
	const s = arm("stock", 30, 0).map((u) => (u.session === "s01" ? { ...u, probes: u.probes.map((p) => (p.type === "fact" ? { ...p, score: { ...p.score, exact: false, normalized: false } } : p)) } : u)) as UnitResult[];
	const byArm = new Map([
		["candidate", c],
		["stock", s],
	]);
	const summaries = new Map([...byArm].map(([k, v]) => [k, summarizeArm(k, v, z)]));
	const view = keptPairView(byArm, decision, z)!;
	assert.equal(view.kept, 29);
	assert.equal(view.byArm.get("stock")!.length, 29);
	// Each arm's own valid units: stock 29/30. On the kept pairs: 29/29, the same sessions as the candidate.
	assert.match(reportedLines("/nonexistent", byArm, summaries, { treatment: "candidate", baseline: "stock" }).markdown.join("\n"), /\| stock \| 96\.7% \[[^\]]+\] \(29\/30\)/);
	const md = reportedLines("/nonexistent", byArm, summaries, { treatment: "candidate", baseline: "stock" }, view).markdown.join("\n");
	assert.match(md, /Fact recall by source\*\* \(exact match; basis: the 29 kept pairs of 30, sessions valid in both arms\)/);
	assert.match(md, /\| stock \| 100\.0% \[[^\]]+\] \(29\/29\)/);
	for (const label of ["Wall time per step** (basis: the 29 kept pairs", "Reasoning-only length stops (D15)** in filler steps (basis: the 29 kept pairs", "Run span** (one day; basis: every pair", "Request reconciliation** (basis: every unit", "Silent-truncation warnings** (basis: every unit"])
		assert.ok(md.includes(label), label);
	// The gate reads the same with or without the view: decide() never sees it.
	assert.deepEqual(gate(c, s), decide(byArm, summaries, decision)[0]);
	assert.match(gate(c, s).detail.join("\n"), /fact recall candidate 100\.0% \(29\/29\) vs stock 100\.0% \(29\/29\)/);
});

test("R3: summarize --out writes a new file beside the run's own summary and never overwrites one", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-restate-"));
	try {
		for (const u of [...invalid(arm("candidate", 30, 0), 0), ...arm("stock", 30, 0)]) {
			mkdirSync(join(dir, "units", u.arm, u.session), { recursive: true });
			writeFileSync(join(dir, "units", u.arm, u.session, "result.json"), JSON.stringify(u));
		}
		writeFileSync(join(dir, "summary.md"), "the run's own summary\n");
		writeFileSync(join(dir, "probes.jsonl"), "original\n");
		const { markdown } = summarizeRun(dir, decision, { out: "summary-restated" });
		assert.equal(readFileSync(join(dir, "summary.md"), "utf8"), "the run's own summary\n");
		assert.equal(readFileSync(join(dir, "probes.jsonl"), "utf8"), "original\n");
		assert.equal(readFileSync(join(dir, "summary-restated.md"), "utf8"), `${markdown}\n`);
		assert.ok(existsSync(join(dir, "summary-restated.json")));
		assert.match(markdown, /\*\*Basis\.\*\* The tables after the Run table count the gate's arms \(candidate, stock\) on the 29 kept pairs of 30/);
		assert.throws(() => summarizeRun(dir, decision, { out: "summary-restated" }), /exists: a restated summary never overwrites a file/);
		for (const bad of ["summary", "probes", "../x"]) assert.throws(() => summarizeRun(dir, decision, { out: bad }), /give a new file name/);
		// Nit 1: a reading names its own rules, beside the run's pinned ones.
		writeFileSync(join(dir, "run.json"), JSON.stringify({ runName: "r", decisionSha256: "pinned-v3-sha" }));
		const v1 = join(root, "configs/decision.json");
		const own = summarizeRun(dir, decision, { out: "summary-v1-reading", decisionPath: v1 });
		const reading = own.json.reading as { decisionFile: string; decisionSha256: string; version: number; runPinnedDecisionSha256: string };
		assert.equal(reading.decisionFile, "decision.json");
		assert.equal(reading.decisionSha256, sha256File(v1));
		assert.equal(reading.version, 1);
		assert.equal(reading.runPinnedDecisionSha256, "pinned-v3-sha");
		assert.match(own.markdown, new RegExp(`rules of this summary: decision\\.json, version 1, sha256 ${sha256File(v1)}`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the reconciliation section says when request bodies were not scanned (no content check for that run)", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-scan-"));
	try {
		const c = arm("candidate", 2, 0);
		const s = arm("stock", 2, 0);
		const write = (scanned: boolean) => {
			for (const u of [...c, ...s]) {
				mkdirSync(join(dir, "units", u.arm, u.session), { recursive: true });
				writeFileSync(join(dir, "units", u.arm, u.session, "billing.json"), JSON.stringify({ rows: [{ startedAt: 1, status: 200, generationId: "g", ...(scanned ? { scanned: true, markers: [] } : {}) }] }));
			}
		};
		const byArm = new Map([
			["candidate", c],
			["stock", s],
		]);
		const summaries = new Map([...byArm].map(([k, v]) => [k, summarizeArm(k, v, z)]));
		const md = () => reportedLines(dir, byArm, summaries, { treatment: "candidate", baseline: "stock" }).markdown.join("\n");
		write(false);
		assert.match(md(), /\*\*Content check: not recorded for this run\.\*\* The proxy did not scan request bodies/);
		write(true);
		assert.match(md(), /\*\*Content check\*\* \(decision version 2\): request bodies scanned for Pi's summarization prompts in candidate 2 of 2 units, stock 2 of 2 units\./);
		assert.doesNotMatch(md(), /not recorded for this run/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
