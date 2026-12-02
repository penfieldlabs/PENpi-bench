/** The ship gate's rule-compliance check, on synthetic unit fixtures. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { complianceGate } from "../src/compliance.ts";
import type { DecisionFile } from "../src/config.ts";
import { zFor } from "../src/stats.ts";
import { decide, lengthStopOutcomes, PASS_WORDING, summarizeArm, thinkingLevels, tokenMix } from "../src/summarize.ts";
import type { UnitResult } from "../src/unit.ts";
import { readJson } from "../src/util.ts";
import { arm } from "./fixtures/units.ts";

const z = zFor(0.95);
test("compliance gate: equal arms pass; counts are tasks following all rules", () => {
	const g = complianceGate(arm("engine", 30, 6), arm("stock", 30, 6), "module", 0.05, z);
	assert.equal(g.sessions, 30);
	assert.deepEqual([g.treatment.k, g.treatment.n, g.baseline.k, g.baseline.n], [54, 60, 54, 60]);
	assert.equal(g.diff.d, 0);
	assert.equal(g.ok, true);
});

test("compliance gate: exactly 5 points below passes (no floating-point failure); more than 5 fails", () => {
	const at5 = complianceGate(arm("engine", 30, 9), arm("stock", 30, 6), "module", 0.05, z); // 51/60 vs 54/60
	assert.ok(Math.abs(at5.diff.d + 0.05) < 1e-12);
	assert.ok(at5.diff.hi >= 0);
	assert.equal(at5.ok, true);
	const over = complianceGate(arm("engine", 30, 10), arm("stock", 30, 6), "module", 0.05, z); // 50/60 vs 54/60
	assert.equal(over.ok, false);
});

test("compliance gate: a CI entirely below 0 fails even within the margin", () => {
	// 1,000 sessions: 86% vs 90% is 4 points (inside the margin) but the interval excludes 0.
	const g = complianceGate(arm("engine", 1000, 280), arm("stock", 1000, 200), "module", 0.05, z);
	assert.ok(g.diff.d > -0.05);
	assert.ok(g.diff.hi < 0);
	assert.equal(g.ok, false);
});

test("compliance gate: module reading gated, checker reading reported beside it", () => {
	// The treatment breaks the header rule in its test files only: compliant under module, not under checker.
	const g = complianceGate(arm("engine", 30, 20, "test"), arm("stock", 30, 0), "module", 0.05, z);
	assert.equal(g.reading, "module");
	assert.equal(g.treatment.k, 60);
	assert.equal(g.ok, true);
	assert.equal(g.other.reading, "checker");
	assert.equal(g.other.treatment.k, 40);
	assert.ok(g.other.diff.d < -0.05);
	// The same arms gated on the checker reading fail.
	assert.equal(complianceGate(arm("engine", 30, 20, "test"), arm("stock", 30, 0), "checker", 0.05, z).ok, false);
});

test("compliance gate: only sessions valid in both arms count; none paired is not ok", () => {
	const S = arm("engine", 30, 0);
	const A = arm("stock", 30, 0);
	S[0] = { ...S[0], valid: false };
	A[1] = { ...A[1], valid: false };
	const g = complianceGate(S, A, "module", 0.05, z);
	assert.equal(g.sessions, 28);
	assert.equal(g.treatment.n, 56);
	assert.equal(g.baseline.n, 56);
	assert.equal(complianceGate(arm("engine", 3, 0), [], "module", 0.05, z).ok, false);
});

test("ship gate (decision.json): a rule-ignoring arm with 100% task success fails on compliance only", () => {
	const decision = readJson<DecisionFile>(new URL("../configs/decision.json", import.meta.url).pathname);
	assert.deepEqual(decision.shipGate.compliance, { reading: "module", margin: 0.05 });
	assert.equal(decision.shipGate.treatment, "candidate");
	assert.equal(decision.shipGate.baseline, "stock");
	const run = (S: UnitResult[], A: UnitResult[]) => {
		const byArm = new Map([
			["candidate", S],
			["stock", A],
		]);
		const summaries = new Map([...byArm].map(([id, us]) => [id, summarizeArm(id, us, z)]));
		return decide(byArm, summaries, decision)[0];
	};
	const ignored = run(arm("candidate", 30, 60), arm("stock", 30, 6)); // the candidate follows no rule; every task still succeeds
	assert.equal(ignored.verdict, "FAIL");
	assert.match(ignored.detail.join("\n"), /failed: rule compliance worse than baseline$/m);
	assert.match(ignored.detail.join("\n"), /task success candidate 100\.0%/);
	assert.match(ignored.detail.join("\n"), /tasks following all rules \(module, gated\) candidate 0\.0%/);
	assert.match(ignored.detail.join("\n"), /tasks following all rules \(checker, reported\)/);
	assert.match(ignored.rule, /module reading/);
	const same = run(arm("candidate", 30, 6), arm("stock", 30, 6));
	assert.equal(same.verdict, PASS_WORDING, same.detail.join("\n"));
	// Without the compliance setting the old gate passes the rule-ignoring arm: the case the compliance check closes.
	const old = { ...decision, shipGate: { ...decision.shipGate, compliance: undefined } };
	const byArm = new Map([
		["candidate", arm("candidate", 30, 60)],
		["stock", arm("stock", 30, 6)],
	]);
	assert.equal(decide(byArm, new Map([...byArm].map(([id, us]) => [id, summarizeArm(id, us, z)])), old)[0].verdict, PASS_WORDING);
});

const at = (units: UnitResult[], level: string) => units.map((u) => ({ ...u, state: { thinkingLevel: level } }) as UnitResult);

test("an arm is only compared with a stock arm at the same thinking level", () => {
	const decision = readJson<DecisionFile>(new URL("../configs/decision.json", import.meta.url).pathname);
	const run = (E: UnitResult[], S: UnitResult[]) => {
		const byArm = new Map([
			["candidate", E],
			["stock", S],
		]);
		const summaries = new Map([...byArm].map(([k, v]) => [k, summarizeArm(k, v, z)]));
		return decide(byArm, summaries, decision)[0];
	};
	const mixed = run(at(arm("candidate", 10, 0), "high"), at(arm("stock", 10, 0), "minimal"));
	assert.equal(mixed.verdict, "NOT EVALUATED");
	assert.match(mixed.detail[0], /thinking differs: candidate ran at high, stock at minimal/);
	assert.equal(run(at(arm("candidate", 10, 0), "high"), at(arm("stock", 10, 0), "high")).verdict, PASS_WORDING);
	assert.deepEqual(thinkingLevels(at(arm("x", 2, 0), "minimal")), ["minimal"]);
});

test("length stops in filler steps: what followed each, reasoning-only counted apart", () => {
	const u = arm("engine-high", 1, 0)[0] as unknown as { steps: unknown[] };
	const turn = (stop: string, text = false, toolCall = false) => ({ stop, text, toolCall });
	u.steps = [
		{ id: "w001", phase: "filler", stopReasons: [], turns: [turn("toolUse", false, true), turn("length"), turn("toolUse", false, true), turn("stop", true)] },
		{ id: "w002", phase: "filler", stopReasons: [], turns: [turn("length"), turn("length"), turn("stop", true)] },
		{ id: "w003", phase: "filler", stopReasons: [], turns: [turn("length", true)] },
		{ id: "w004", phase: "filler", stopReasons: [], turns: [turn("toolUse", false, true), turn("stop", true)] },
		{ id: "q01", phase: "probe", stopReasons: [], turns: [turn("length")] },
		// A unit from before per-response detail: only the stop reasons.
	];
	const old = arm("engine-high", 1, 0)[0] as unknown as { steps: unknown[] };
	old.steps = [{ id: "w001", phase: "filler", stopReasons: ["toolUse", "length", "error"] }];
	const o = lengthStopOutcomes([u, old] as unknown as UnitResult[]);
	assert.equal(o.fillerSteps, 5);
	assert.equal(o.stepsWithStop, 4);
	assert.equal(o.stops, 5);
	assert.deepEqual(o.after, { toolUse: 1, length: 1, stop: 1, "step ended": 1, "error/aborted": 1 });
	assert.equal(o.reasoningOnlyKnown, 4);
	assert.equal(o.reasoningOnly, 3, "w003's stop held text");
	assert.deepEqual(o.afterReasoningOnly, { toolUse: 1, length: 1, stop: 1 });
});

test("token mix: billed generations' counts when billed, else Pi's usage", () => {
	const billed = arm("engine", 1, 0)[0] as unknown as { totals: Record<string, unknown> };
	billed.totals = { ...billed.totals, billing: { tokens: { input: 100, cacheRead: 900, output: 50, reasoning: 200 } } };
	assert.deepEqual(tokenMix([billed] as unknown as UnitResult[]), { input: 100, cacheRead: 900, output: 50, reasoning: 200, source: "billed" });
	const pi = arm("stock", 1, 0)[0] as unknown as { totals: Record<string, unknown> };
	const u = { input: 10, output: 30, cacheRead: 5, cacheWrite: 0, totalTokens: 45, reasoning: 20, cost: 0 };
	pi.totals = { ...pi.totals, usage: u, summaryUsage: { ...u, reasoning: 0 } };
	assert.deepEqual(tokenMix([pi] as unknown as UnitResult[]), { input: 20, cacheRead: 10, output: 40, reasoning: 20, source: "pi" });
});
