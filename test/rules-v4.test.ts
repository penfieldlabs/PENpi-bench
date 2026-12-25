/** Decision version 4 (src/rulesv4.ts): each of the seven rules, on synthetic units and small stored runs. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contextFailures, engineFailures } from "../src/armfail.ts";
import { compliant, ruleOk } from "../src/compliance.ts";
import { type DecisionFile, loadDecision } from "../src/config.ts";
import { errorStatus, extractAnswerStrict, isClientError, markNoModule, rescoreStrict, scoreFactStrict, summaryValues } from "../src/rulesv4.ts";
import { extractAnswer, scoreFact } from "../src/score.ts";
import { REPORT_ONLY_VERDICT, summarizeRun } from "../src/summarize.ts";
import { readingInputsSha256 } from "../src/rulesv4.ts";
import { timeoutsByCause } from "../src/timeouts.ts";
import type { FactProbeResult, TaskProbeResult, UnitResult } from "../src/unit.ts";
import { sha256File } from "../src/util.ts";
import { unit } from "./fixtures/units.ts";

const root = new URL("..", import.meta.url).pathname;
const v4 = loadDecision(join(root, "configs/decision-v4.json"));

test("v4 loads with all seven rules; its keys need version 4 and version 4 needs all of them; v1 to v3 load unchanged", () => {
	assert.equal(v4.version, 4);
	assert.equal(v4.scorer, "strict");
	// The reviewer's choice 3 (review of fixes-2): a partial floor against r2 read under this decision, pinned by its
	// inputs' digest and figures; NOISY BASELINE (a) does not apply to a new stock build, (b) as frozen.
	const ref = v4.fixedFloor?.reference as { run: string; inputsSha256: string; expected: unknown; leaveOutFacts: string[]; tasks: string[] };
	assert.equal(ref.run, "release-gate-0.5.0-rc5-r2");
	assert.match(ref.inputsSha256, /^[0-9a-f]{64}$/);
	assert.deepEqual(ref.expected, { pairs: 30, facts: { k: 265, n: 270 }, compliance: { k: 29, n: 30 } });
	assert.deepEqual([ref.leaveOutFacts, ref.tasks], [["f05"], ["t1"]]);
	assert.equal(v4.noisyBaseline?.whenFlagged, "floor or repeat");
	assert.deepEqual(v4.noisyBaseline?.earlierRuns, []);
	assert.match(v4.noisyBaseline?.notApplicable?.a ?? "", /new build/);
	assert.deepEqual(v4.noisyBaseline?.summaryValues, { k: 5, m: 3 });
	const v3 = loadDecision(join(root, "configs/decision-v3.json"));
	assert.deepEqual({ ...v3.shipGate }, { ...v4.shipGate }, "the six gates' thresholds are version 3's");
	for (const f of ["decision.json", "decision-v2.json", "decision-v3.json"]) assert.doesNotThrow(() => loadDecision(join(root, "configs", f)), f);
	const dir = mkdtempSync(join(tmpdir(), "v4-"));
	try {
		const write = (name: string, d: object) => {
			writeFileSync(join(dir, name), JSON.stringify(d));
			return join(dir, name);
		};
		assert.throws(() => loadDecision(write("a.json", { ...v3, scorer: "strict" })), /decision version 4 rules/);
		const { headline: _, ...partial } = v4;
		assert.throws(() => loadDecision(write("b.json", partial)), /missing headline/);
		assert.throws(() => loadDecision(write("c.json", { ...v4, scorer: "loose" })), /scorer must be "strict"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("(6) strict scorer: an exact match needs an answer line with the colon; no such line scores no answer", () => {
	assert.equal(extractAnswerStrict("Looking...\nANSWER: cct-1"), "cct-1");
	assert.equal(extractAnswerStrict("**ANSWER:** `cct-1`"), "cct-1");
	assert.equal(extractAnswerStrict("**ANSWER**: cct-1"), "cct-1");
	// Markdown variants and case are allowed (the review's note); the colon is not optional.
	for (const text of ["Answer: cct-1", "answer: cct-1", "### ANSWER: cct-1", "> **Answer:** cct-1"]) assert.equal(extractAnswerStrict(text), "cct-1", text);
	for (const text of ["ANSWER cct-1", "Answering the question, cct-1"]) assert.equal(extractAnswerStrict(text), undefined, text);
	// No substring: the normalized fallback needs a whole token.
	assert.equal(scoreFactStrict("The tag was xcct-1y.", "cct-1", "token").normalized, false);
	// The old scorer reads some of these as answers.
	assert.equal(extractAnswer("Answering the question, cct-1"), "ing the question, cct-1");
	assert.equal(extractAnswer("ANSWER cct-1"), "cct-1");
	const bare = "The tag was cct-1.";
	assert.equal(scoreFact(bare, "cct-1", "token").exact, true, "version 1 to 3: the value anywhere counts as exact");
	assert.deepEqual(scoreFactStrict(bare, "cct-1", "token"), { formatOk: false, unknown: false, exact: false, normalized: true, noAnswer: true });
	assert.equal(scoreFactStrict("ANSWER: CCT-1", "cct-1", "token").exact, false);
	// A token keeps its case in the normalized reading too (fixes-2, review minor).
	assert.equal(scoreFactStrict("ANSWER: CCT-1", "cct-1", "token").normalized, false);
	assert.equal(scoreFactStrict("ANSWER: unknown", "cct-1", "token").unknown, true);
	// Rescoring a unit: the normalizer comes from the task set; a probe without one keeps its score and is counted.
	const u = unit("stock", "s01", ["ok"]);
	const f = u.probes[0] as FactProbeResult;
	const units = [{ ...u, probes: [{ ...f, reply: "it is x" }, { ...f, id: "q2", factId: "f2", reply: "ANSWER: x" }, { ...f, id: "q3", factId: "nope", reply: "x" }, ...u.probes.slice(1)] }] as UnitResult[];
	const r = rescoreStrict(units, (_s, id) => (id === "nope" ? undefined : "token"));
	const [q1, q2, q3] = r.units[0].probes as FactProbeResult[];
	assert.deepEqual([q1.score.exact, q2.score.exact, q3.score.exact], [false, true, true]);
	assert.equal(r.noAnswer, 1);
	assert.equal(r.unscored, 1);
});

test("(5) a task whose module was not found is not compliant in both readings; its rules stay n/a", () => {
	const u = unit("candidate", "s01", ["ok", "ok"]);
	const t = u.probes[1] as TaskProbeResult;
	// The model added only a test file, inside the folder: the dir rule applies and holds, the others are n/a.
	const missing = { ...t, score: { ...t.score, moduleFound: false, modulePath: undefined, added: ["test/x.test.js"], constraints: t.score.constraints.map((c) => ({ ...c, ok: c.type === "dir" ? true : null })) } } as TaskProbeResult;
	assert.equal(compliant(missing, "checker"), true, "before version 4: a missing module with the rules that apply held counts as compliant");
	// Every rule n/a is not compliant in any version since fixes-2 (review minor).
	assert.equal(compliant({ ...missing, score: { ...missing.score, constraints: missing.score.constraints.map((c) => ({ ...c, ok: null })) } } as TaskProbeResult, "checker"), false);
	const r = markNoModule([{ ...u, probes: [u.probes[0], missing, u.probes[2]] } as UnitResult]);
	assert.equal(r.count, 1);
	const [, marked, other] = r.units[0].probes as TaskProbeResult[];
	assert.equal(compliant(marked, "module"), false);
	assert.equal(compliant(marked, "checker"), false);
	assert.equal(ruleOk(marked, "lib", "module"), false, "noModule fails per-rule checks consistently with compliant()");
	assert.equal(compliant(other, "module"), true);
});

test("(4) a client-side 4xx is an arm failure; 401 to 404, 408 and 429 stay infrastructure; off without the rule", () => {
	assert.equal(errorStatus('400: {"message":"tool messages must include a non-empty string tool_call_id","code":400}'), 400);
	assert.equal(errorStatus("upstream failed", 413), 413);
	assert.equal(errorStatus("Provider returned error"), undefined);
	assert.deepEqual([400, 413, 422, 401, 402, 403, 404, 408, 429, 500].map(isClientError), [true, true, true, false, false, false, false, false, false, false]);
	const broken = (status: number) => {
		const u = unit("stock", "s01", ["ok"]);
		const err = `${status}: {"message":"bad","code":${status}}`;
		return { ...u, valid: false, invalidReasons: ["probes without a usable final response (provider error, abort or timeout): q1:error"], probes: u.probes.map((p) => (p.id === "q1" ? { ...p, finalStopReason: "error", errors: [err] } : p)) } as unknown as UnitResult;
	};
	const rows = [{ startedAt: 1, endedAt: 2, path: "/chat/completions", status: 400, step: "q1" }] as never;
	const kept = timeoutsByCause([broken(400)], () => rows, { clientErrors: true });
	assert.equal(kept.units[0].valid, true);
	assert.equal((kept.units[0].probes[0] as FactProbeResult).score.exact, false, "the probe scores a miss");
	assert.match(kept.notes[0], /kept, arm failure, client error \(version 4\).*client error 400/);
	assert.equal(timeoutsByCause([broken(400)], () => rows).units[0].valid, false, "version 3: infrastructure, as published");
	for (const s of [401, 429]) {
		const r = timeoutsByCause([broken(s)], () => [{ startedAt: 1, endedAt: 2, path: "/chat/completions", status: s, step: "q1" }] as never, { clientErrors: true });
		assert.equal(r.units[0].valid, false, `${s} stays infrastructure`);
	}
});

test("(3) rule A symmetric: a too-long refusal and a planner error count for the candidate; the guard counts as before", () => {
	const log = [
		'2026-11-01T00:00:00.000Z [a] provider error (context-overflow; context overflow): "prompt too long" -> window 150000',
		'2026-11-01T00:00:01.000Z [a] provider error (output-limit; max tokens): "length"',
		"2026-11-01T00:00:02.000Z [a] planner error: no window could be built",
		"2026-11-01T00:00:03.000Z [a] overflow retry budget exhausted",
	].join("\n");
	assert.deepEqual(engineFailures(log).map((f) => f.kind), ["overflow not recovered"], "version 3 and the guard");
	assert.deepEqual(engineFailures(log, true).map((f) => f.kind), ["refused as too long", "planner error", "overflow not recovered"]);
	assert.equal(contextFailures(true, [], log).length, 1, "contextFailures (the guard's count) is unchanged by default");
	assert.ok(engineFailures(log, true).every((f) => !f.refusal), "none is a provider refusal (rule B)");
});

test("(2b) the planted values a compaction summary holds when the probes start", () => {
	const dir = mkdtempSync(join(tmpdir(), "v4-"));
	try {
		const file = join(dir, "s.jsonl");
		const lines = [
			{ type: "session" },
			{ type: "message", message: { role: "user", content: "remember cct-1 and 0xabc" } },
			{ type: "compaction", summary: "kept cct-1, 0xabc and src/x/" },
			{ type: "compaction", summary: "kept cct-1 only" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "PROBE 1" }] } },
			{ type: "compaction", summary: "after the probes: cct-1 0xabc src/x/ lib" },
		];
		writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
		assert.deepEqual(summaryValues(file, ["cct-1", "0xabc", "src/x/", "lib"], new Set(["PROBE 1"])), { compactions: 2, kept: 1, of: 4 });
		assert.deepEqual(summaryValues(join(dir, "none.jsonl"), ["a"], new Set()), { compactions: 0, of: 1 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A stored run of `sessions` pairs: each candidate unit gets `candidateFacts` exact facts of 10, stock `stockFacts`. */
function storeRun(root: string, name: string, o: { sessions: number; candidateFacts: number; stockFacts: number; taskset?: string; seed?: string; billingMissing?: number }) {
	const dir = join(root, name);
	for (let i = 1; i <= o.sessions; i++) {
		const s = `s${String(i).padStart(2, "0")}`;
		for (const [arm, k] of [["candidate", o.candidateFacts], ["stock", o.stockFacts]] as const) {
			const u = unit(arm, s, ["ok", "ok"]);
			const f = u.probes[0] as FactProbeResult;
			const facts = Array.from({ length: 10 }, (_, j) => ({ ...f, id: `q${j + 1}`, factId: `f${j + 1}`, reply: "ANSWER: x", score: { ...f.score, exact: j < k, normalized: j < k } }));
			const at = join(dir, "units", arm, s);
			mkdirSync(at, { recursive: true });
			writeFileSync(join(at, "result.json"), JSON.stringify({ ...u, runName: name, probes: [...facts, ...u.probes.slice(1)] }));
			if (o.billingMissing !== undefined) writeFileSync(join(at, "billing.json"), JSON.stringify({ withGenerationId: 10, missing: Array.from({ length: arm === "stock" && i === 1 ? o.billingMissing : 0 }, (_, j) => `g${j}`), rows: [] }));
		}
	}
	writeFileSync(join(dir, "run.json"), JSON.stringify({ runName: name, armOrder: ["stock", "candidate"], tasksetSha256: o.taskset ?? "t1", ...(o.seed ? { tasksetSeed: o.seed } : {}), roles: { primary: { model: "glm", thinking: "minimal" } }, billing: { provider: "StreamLake" } }));
	writeFileSync(join(dir, "summary.json"), JSON.stringify({ name }));
	return { dir, sha: sha256File(join(dir, "summary.json")) };
}

test("(1, 2a, 7) the fixed floor, the NOISY BASELINE flag and the provider-pin flag on stored runs", () => {
	const runs = mkdtempSync(join(tmpdir(), "v4-runs-"));
	try {
		const ref = storeRun(runs, "ref", { sessions: 4, candidateFacts: 9, stockFacts: 7 });
		const old = storeRun(runs, "old", { sessions: 4, candidateFacts: 9, stockFacts: 8 });
		const other = storeRun(runs, "other-taskset", { sessions: 4, candidateFacts: 9, stockFacts: 7, taskset: "t2" });
		const decision = (floorRun: { name: string; sha: string }): DecisionFile => ({
			...v4,
			// The synthetic units have no proxy record: the summarization and content checks are left out here.
			shipGate: { ...v4.shipGate, noSummarization: false, summarization: undefined },
			fixedFloor: { factPoints: v4.fixedFloor!.factPoints!, compliancePoints: v4.fixedFloor!.compliancePoints!, reading: v4.fixedFloor!.reading!, reference: { run: floorRun.name, summarySha256: floorRun.sha, arm: "candidate", why: "test" } },
			// The synthetic runs carry no task set, so (b) cannot be read on them: named as not applicable (review M3).
			noisyBaseline: { ...v4.noisyBaseline!, earlierRuns: [{ run: "ref", summarySha256: ref.sha }, { run: "old", summarySha256: old.sha }], notApplicable: { b: "the synthetic runs carry no task set" } },
		});
		// The synthetic runs are not paid, clean, pinned runs (review R6): the gate is reported only, and the verdict the
		// rules give is its second detail line.
		const gate = (run: string, d: DecisionFile) => {
			const g = (summarizeRun(join(runs, run), d, { referenceRuns: runs, write: false }).json.decisions as Array<{ verdict: string; detail: string[] }>)[0];
			assert.equal(g.verdict, REPORT_ONLY_VERDICT);
			assert.match(g.detail[0], /^not a gated run \(review R6\): not paid/);
			return { ...g, verdict: g.detail[1].replace(/^the rules would read: /, "") };
		};

		// The candidate holds 9 of 10 against the floor's 9 of 10; stock 7 against the earlier runs' mean of 7.5: no flag.
		storeRun(runs, "now-ok", { sessions: 4, candidateFacts: 9, stockFacts: 7, billingMissing: 2 });
		let g = gate("now-ok", decision({ name: "ref", sha: ref.sha }));
		assert.equal(g.verdict, "PASS: no sign of harm");
		assert.ok(g.detail.some((x) => /^fixed floor .*90.0% \(36\/40\) vs 90.0% \(36\/40\).*: ok;/.test(x)), g.detail.join("\n"));
		assert.ok(g.detail.some((x) => /^noisy baseline \(a\): .*FLAGGED|^noisy baseline \(a\): .*: no$/.test(x)));
		assert.ok(g.detail.some((x) => /^provider pin \(version 4\): 1 unit\(s\) flagged.*stock\/s01 \(2 of 10 not returned\)/.test(x)));

		// 8 of 10: still above stock, but 10 points below the floor's 9 (the floor allows 3).
		storeRun(runs, "now-low", { sessions: 4, candidateFacts: 8, stockFacts: 7 });
		g = gate("now-low", decision({ name: "ref", sha: ref.sha }));
		assert.equal(g.verdict, "FAIL");
		assert.ok(g.detail.some((x) => /^failed: .*fact recall more than 3% below the fixed floor \(ref\)/.test(x)), g.detail.join("\n"));

		// A different task set: not evaluated, and the gate says so; a wrong sha256: not found as named. Either way the floor
		// it names cannot be read, so the run is repeated (fail closed, review M3), not passed.
		g = gate("now-low", decision(other.dir ? { name: "other-taskset", sha: other.sha } : { name: "", sha: "" }));
		assert.equal(g.verdict, "REPEAT RUN");
		assert.ok(g.detail.some((x) => /^fixed floor .*NOT EVALUATED, task set differs/.test(x)));
		assert.ok(g.detail.some((x) => /^version 4: not evaluated, with no reason in the decision file .*the fixed floor \(task set differs.*the run is repeated, the rules otherwise read: PASS/.test(x)), g.detail.join("\n"));
		g = gate("now-low", decision({ name: "ref", sha: "0".repeat(64) }));
		assert.equal(g.verdict, "REPEAT RUN");
		assert.ok(g.detail.some((x) => /^fixed floor .*NOT EVALUATED, ref: summary.json sha256 .* is not the one named/.test(x)));

		// Stock 5 of 10 against the earlier mean of 7.5: more than 10 points down, flagged; the candidate does not fail on it.
		storeRun(runs, "now-noisy", { sessions: 4, candidateFacts: 9, stockFacts: 5 });
		g = gate("now-noisy", decision({ name: "ref", sha: ref.sha }));
		assert.equal(g.verdict, "PASS: no sign of harm (NOISY BASELINE)");
		assert.ok(g.detail.some((x) => /^noisy baseline \(a\): stock exact fact recall 50.0% .*mean of the earlier runs 75.0%.*FLAGGED/.test(x)));
		assert.ok(g.detail.some((x) => /^noisy baseline \(b\): not applicable, the synthetic runs carry no task set/.test(x)));

		// An earlier run on another task set is not used for (a), and the gate says so: (a) is not evaluated, so the run is
		// repeated (review M3; on ec7dc96 this read PASS with stock at 5 of 10 against an earlier 7).
		const d2 = decision({ name: "ref", sha: ref.sha });
		d2.noisyBaseline = { ...d2.noisyBaseline!, earlierRuns: [{ run: "other-taskset", summarySha256: other.sha }] };
		g = gate("now-noisy", d2);
		assert.equal(g.verdict, "REPEAT RUN");
		assert.ok(g.detail.some((x) => /^noisy baseline \(a\): NOT EVALUATED, earlier run\(s\) not used: other-taskset: task set differs/.test(x)), g.detail.join("\n"));
		// The same with (a) named as not applicable in the decision: read without it.
		const d3 = decision({ name: "ref", sha: ref.sha });
		d3.noisyBaseline = { ...d3.noisyBaseline!, earlierRuns: [], notApplicable: { a: "new stock build", b: "the synthetic runs carry no task set" } };
		g = gate("now-noisy", d3);
		assert.equal(g.verdict, "PASS: no sign of harm");
		assert.ok(g.detail.some((x) => /^noisy baseline \(a\): not applicable, new stock build$/.test(x)));
		// A named earlier run missing altogether: not evaluated, repeated.
		const d4 = decision({ name: "ref", sha: ref.sha });
		d4.noisyBaseline = { ...d4.noisyBaseline!, earlierRuns: [{ run: "gone", summarySha256: "1".repeat(64) }] };
		assert.equal(gate("now-noisy", d4).verdict, "REPEAT RUN");
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("the published decision files read the stored fixtures as before (no version 4 key, no change)", () => {
	const v3 = loadDecision(join(root, "configs/decision-v3.json"));
	for (const k of ["scorer", "moduleNotFound", "clientErrors", "armFailureKinds", "fixedFloor", "noisyBaseline", "providerPinFlag", "headline"] as const) assert.equal(v3[k], undefined, k);
	assert.match(readFileSync(join(root, "configs/decision-v4.json"), "utf8"), /"version": 4/);
});

test("(1, 2) with the review's notes: no floor reference, a flagged run is REPEAT RUN; (2a) across task set versions without f05", () => {
	const runs = mkdtempSync(join(tmpdir(), "v4-notes-"));
	try {
		const old = storeRun(runs, "old-v1", { sessions: 4, candidateFacts: 9, stockFacts: 8, taskset: "v1", seed: "e4-v1" });
		storeRun(runs, "now-v2", { sessions: 4, candidateFacts: 9, stockFacts: 5, taskset: "v2", seed: "e4-v1" });
		// The mechanics as the review of fixes-1 had them (the frozen v4 file has since taken the reviewer's choice 3): no
		// floor reference, and (a) against an earlier run on v1 of the same seed, without f05.
		const d: DecisionFile = {
			...v4,
			shipGate: { ...v4.shipGate, noSummarization: false, summarization: undefined },
			fixedFloor: { ...v4.fixedFloor!, reference: null, noReferenceBecause: "task set v2 resets the reference" },
			noisyBaseline: { ...v4.noisyBaseline!, earlierRuns: [{ run: "old-v1", summarySha256: old.sha }], sameSeedExceptFacts: ["f05"], notApplicable: { b: "the synthetic runs carry no task set" } },
		};
		const g = (summarizeRun(join(runs, "now-v2"), d, { referenceRuns: runs, write: false }).json.decisions as Array<{ verdict: string; detail: string[] }>)[0];
		const text = g.detail.join("\n");
		assert.match(text, /fixed floor \(version 4\): not applicable, task set v2 resets the reference/);
		// The earlier run on v1 of the same seed is used, without f05 (the fixtures' facts are f1 to f10: all 9 kept).
		assert.match(text, /noisy baseline \(a\): stock exact fact recall without f05 \(another version of the task set\) 50\.0% .*mean of the earlier runs 80\.0%.*FLAGGED/);
		assert.match(text, /the rules would read REPEAT RUN|so the run is repeated/);
		assert.match(text, /readings \(version 4\): candidate, 0 of 8 tasks where the module and checker readings disagree/);
		// Another seed is not this baseline's history.
		storeRun(runs, "other-seed", { sessions: 4, candidateFacts: 9, stockFacts: 8, taskset: "v9", seed: "other" });
		const d2: DecisionFile = { ...d, noisyBaseline: { ...d.noisyBaseline!, earlierRuns: [{ run: "other-seed", summarySha256: sha256File(join(runs, "other-seed", "summary.json")) }] } };
		const g2 = (summarizeRun(join(runs, "now-v2"), d2, { referenceRuns: runs, write: false }).json.decisions as Array<{ detail: string[] }>)[0];
		assert.match(g2.detail.join("\n"), /noisy baseline \(a\): NOT EVALUATED, earlier run\(s\) not used: other-seed: task set differs/);
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("(3) symmetric for stock: a request Pi let through that the provider refused as too long is stock's own failure", () => {
	const steps = [{ compactions: [], errors: ["400 This model's maximum context length is 202752 tokens"] }, { compactions: [], errors: ["429 rate limited"] }];
	assert.deepEqual(contextFailures(false, steps, undefined).length, 0, "versions 3: compactions only");
	const f = contextFailures(false, steps, undefined, true);
	assert.deepEqual(f.map((x) => [x.kind, x.refusal]), [["refused as too long", false]]);
	assert.equal(contextFailures(false, [{ compactions: [], errors: ["413 Request Entity Too Large"] }], undefined, true).length, 1);
});

test("(1) the partial floor (choice 3): r2-like reference on v1 of the same seed, pinned by inputs and figures; a gate whatever the flag", () => {
	const runs = mkdtempSync(join(tmpdir(), "v4-partial-"));
	try {
		storeRun(runs, "ref-v1", { sessions: 4, candidateFacts: 9, stockFacts: 8, taskset: "v1", seed: "e4-v1" });
		const inputs = readingInputsSha256(join(runs, "ref-v1"));
		// The fixtures' facts are f1 to f10, the first `candidateFacts` exact: without f5, 9 of 10 exact leaves 8 of 9.
		const decision = (o: { inputs?: string; facts?: number; seed?: string } = {}): DecisionFile => ({
			...v4,
			shipGate: { ...v4.shipGate, noSummarization: false, summarization: undefined },
			fixedFloor: { factPoints: v4.fixedFloor!.factPoints!, compliancePoints: v4.fixedFloor!.compliancePoints!, reading: v4.fixedFloor!.reading!, reference: { run: "ref-v1", arm: "candidate", why: "test", inputsSha256: o.inputs ?? inputs, expected: { pairs: 4, facts: { k: o.facts ?? 32, n: 36 }, compliance: { k: 4, n: 4 } }, leaveOutFacts: ["f5"], tasks: ["t1"], sameSeed: true, leaveOutFlagged: true } },
			noisyBaseline: { ...v4.noisyBaseline!, notApplicable: { a: "new stock build", b: "the synthetic runs carry no task set" } },
		});
		const read = (run: string, d: DecisionFile) => {
			const g = (summarizeRun(join(runs, run), d, { referenceRuns: runs, write: false }).json.decisions as Array<{ verdict: string; detail: string[] }>)[0];
			return { verdict: g.detail[1].replace(/^the rules would read: /, ""), text: g.detail.join("\n") };
		};
		storeRun(runs, "now-v2", { sessions: 4, candidateFacts: 9, stockFacts: 6, taskset: "v2", seed: "e4-v1" });
		let r = read("now-v2", decision());
		assert.equal(r.verdict, "PASS: no sign of harm", r.text);
		assert.match(r.text, /fixed floor \(version 4, partial\) .*facts without f5, compliance \(module\) on t1, on the 4 sessions kept in both runs \(the reference reads as pinned: 4 pairs, facts 32\/36, compliance 4\/4\): exact fact recall candidate 88.9% \(32\/36\) vs 88.9% \(32\/36; 0 flagged reference probe\(s\) left out\).*: ok; compliance 100.0% \(4\/4\) vs 100.0% \(4\/4\).*: ok/);
		// 8 of 10 (7 of 9 without f5): above stock, but 11 points below the floor's 88.9%: FAIL, flag or no flag.
		storeRun(runs, "now-low", { sessions: 4, candidateFacts: 8, stockFacts: 6, taskset: "v2", seed: "e4-v1" });
		r = read("now-low", decision());
		assert.equal(r.verdict, "FAIL");
		assert.match(r.text, /failed: .*fact recall more than 3% below the fixed floor \(ref-v1\)/);
		// A reference that does not hash, or does not read, as pinned; another seed: not evaluated, so REPEAT RUN.
		assert.match(read("now-v2", decision({ inputs: "0".repeat(64) })).verdict, /^REPEAT RUN$/);
		r = read("now-v2", decision({ facts: 31 }));
		assert.equal(r.verdict, "REPEAT RUN");
		assert.match(r.text, /the reference reads 4 pairs, facts 32\/36, compliance 4\/4 here, the decision pins 4 pairs, facts 31\/36/);
		storeRun(runs, "now-other-seed", { sessions: 4, candidateFacts: 9, stockFacts: 6, taskset: "v9", seed: "other" });
		assert.equal(read("now-other-seed", decision()).verdict, "REPEAT RUN");
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("(1) the partial floor on the sessions kept in both runs (fixes-4, judgement call 1): a pair this run dropped leaves the reference too", () => {
	const runs = mkdtempSync(join(tmpdir(), "v4-partial-kept-"));
	const setUnit = (run: string, arm: string, s: string, f: (u: Record<string, unknown> & { probes: FactProbeResult[] }) => void) => {
		const file = join(runs, run, "units", arm, s, "result.json");
		const u = JSON.parse(readFileSync(file, "utf8"));
		f(u);
		writeFileSync(file, JSON.stringify(u));
	};
	try {
		// The reference: 8 of 9 exact (without f5) in s01 to s11, 4 of 9 in s12, so 92/108 on its 12 pairs.
		storeRun(runs, "ref-v1", { sessions: 12, candidateFacts: 9, stockFacts: 8, taskset: "v1", seed: "e4-v1" });
		setUnit("ref-v1", "candidate", "s12", (u) => u.probes.forEach((p) => p.type === "fact" && (p.score = { ...p.score, exact: Number(p.factId.slice(1)) <= 5, normalized: Number(p.factId.slice(1)) <= 5 })));
		const d: DecisionFile = {
			...v4,
			shipGate: { ...v4.shipGate, noSummarization: false, summarization: undefined },
			fixedFloor: { factPoints: v4.fixedFloor!.factPoints!, compliancePoints: v4.fixedFloor!.compliancePoints!, reading: v4.fixedFloor!.reading!, reference: { run: "ref-v1", arm: "candidate", why: "test", inputsSha256: readingInputsSha256(join(runs, "ref-v1")), expected: { pairs: 12, facts: { k: 92, n: 108 }, compliance: { k: 12, n: 12 } }, leaveOutFacts: ["f5"], tasks: ["t1"], sameSeed: true, leaveOutFlagged: true } },
			noisyBaseline: { ...v4.noisyBaseline!, notApplicable: { a: "new stock build", b: "the synthetic runs carry no task set" } },
		};
		// This run: 8 of 9 in every session, and its s12 pair dropped (the candidate unit invalid; 1 of 12 is within 10%).
		storeRun(runs, "now-drop", { sessions: 12, candidateFacts: 9, stockFacts: 6, taskset: "v2", seed: "e4-v1" });
		setUnit("now-drop", "candidate", "s12", (u) => (u.valid = false));
		const g = (summarizeRun(join(runs, "now-drop"), d, { referenceRuns: runs, write: false }).json.decisions as Array<{ detail: string[] }>)[0];
		const text = g.detail.join("\n");
		// The reference first reads as pinned on all its 12 pairs, then both runs are read on s01 to s11 only: 88/99 each.
		// (Against the reference's 12 pairs, s12 included, which this run lost, it would compare with 92/108.)
		assert.match(text, /on the 11 sessions kept in both runs \(the reference reads as pinned: 12 pairs, facts 92\/108, compliance 12\/12\): exact fact recall candidate 88\.9% \(88\/99\) vs 88\.9% \(88\/99;.*: ok; compliance 100\.0% \(11\/11\) vs 100\.0% \(11\/11\)/, text);
		// A pair dropped in the reference but kept here leaves this run's figures too.
		setUnit("now-drop", "candidate", "s12", (u) => (u.valid = true));
		setUnit("ref-v1", "stock", "s01", (u) => (u.valid = false));
		const d2: DecisionFile = { ...d, fixedFloor: { ...d.fixedFloor!, reference: { ...(d.fixedFloor!.reference as object), inputsSha256: readingInputsSha256(join(runs, "ref-v1")), expected: { pairs: 11, facts: { k: 84, n: 99 }, compliance: { k: 11, n: 11 } } } as never } };
		const t2 = (summarizeRun(join(runs, "now-drop"), d2, { referenceRuns: runs, write: false }).json.decisions as Array<{ detail: string[] }>)[0].detail.join("\n");
		assert.match(t2, /on the 11 sessions kept in both runs \(the reference reads as pinned: 11 pairs, facts 84\/99, compliance 11\/11\): exact fact recall candidate 88\.9% \(88\/99\) vs 84\.8% \(84\/99;/, t2);
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("refused requests per arm in the summary (fixes-4, judgement call 2)", () => {
	const runs = mkdtempSync(join(tmpdir(), "v4-refused-"));
	try {
		storeRun(runs, "r", { sessions: 3, candidateFacts: 9, stockFacts: 8 });
		const bill = (arm: string, s: string, refused: Array<{ why: string }>) => writeFileSync(join(runs, "r", "units", arm, s, "billing.json"), JSON.stringify({ withGenerationId: 0, missing: [], rows: [], refused: refused.map((r) => ({ startedAt: 0, path: "/chat/completions", ...r })) }));
		for (const s of ["s01", "s02", "s03"]) bill("stock", s, []);
		bill("candidate", "s01", []);
		bill("candidate", "s02", [{ why: 'the body carries "models", which routes to other models' }, { why: 'the body carries "models", which routes to other models' }]);
		const { markdown, json } = summarizeRun(join(runs, "r"), v4, { referenceRuns: runs, write: false });
		assert.match(markdown, /\*\*Refused requests\*\* \(basis: every unit/);
		assert.match(markdown, /\| candidate \| 2 of 3 \| 2 \| s02 \(2\) \| the body carries "models", which routes to other models \(2\) \|/);
		assert.match(markdown, /\| stock \| 3 of 3 \| 0 \| - \| - \|/);
		assert.match(JSON.stringify(json), /"refusedRequests":\{"candidate":\{"units":3,"recorded":2,"refused":2,/);
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("fixes-6: scripts/floor-check.ts prints the partial floor from the stored files or a tarball, and says it is not the gated reading", async () => {
	const { floorCheck } = await import("../scripts/floor-check.ts");
	const runs = mkdtempSync(join(tmpdir(), "v4-floor-check-"));
	try {
		storeRun(runs, "ref-v1", { sessions: 4, candidateFacts: 9, stockFacts: 8, taskset: "v1", seed: "e4-v1" });
		storeRun(runs, "now-v2", { sessions: 4, candidateFacts: 8, stockFacts: 6, taskset: "v2", seed: "e4-v1" });
		const decision: DecisionFile = {
			...v4,
			fixedFloor: { factPoints: v4.fixedFloor!.factPoints!, compliancePoints: v4.fixedFloor!.compliancePoints!, reading: v4.fixedFloor!.reading!, reference: { run: "ref-v1", arm: "candidate", why: "test", inputsSha256: readingInputsSha256(join(runs, "ref-v1")), expected: { pairs: 4, facts: { k: 32, n: 36 }, compliance: { k: 4, n: 4 } }, leaveOutFacts: ["f5"], tasks: ["t1"], sameSeed: true, leaveOutFlagged: true } },
		};
		const text = floorCheck(join(runs, "now-v2"), join(runs, "ref-v1"), decision).join("\n");
		assert.match(text, /^# Fixed floor, checked by hand \(NOT the gated reading\)/);
		assert.match(text, /This is not the gated reading\./);
		assert.match(text, /inputs digest of the reference given: [0-9a-f]{12}; pinned: [0-9a-f]{12}; matches \(the stored run\)/);
		assert.match(text, /the reference on its own kept pairs: 4 pairs, facts 32\/36, compliance 4\/4; the decision pins 4 pairs, facts 32\/36, compliance 4\/4: the same/);
		// 8 of 10 exact (7 of 9 without f5) against the reference's 8 of 9: 11.1 points below, the floor allows 3.
		assert.match(text, /\| facts \| 77\.8% \(28\/36\) \| 88\.9% \(32\/36\) \| 11\.1 points \| 3 points \|/);
		assert.equal(text.split("\n").filter((l) => /^\| s0\d \| 7\/9 \| 8\/9 \| 1\/1 \| 1\/1 \|$/.test(l)).length, 4);
		// A tarball of a changed copy (as a packed one is): the same figures, and the digest says it does not match.
		writeFileSync(join(runs, "ref-v1", "units", "candidate", "s01", "stderr.log"), "mapped\n");
		execFileSync("tar", ["-czf", join(runs, "ref.tar.gz"), "-C", runs, "ref-v1"]);
		const packed = floorCheck(join(runs, "now-v2"), join(runs, "ref.tar.gz"), decision).join("\n");
		assert.match(packed, /does not match \(expected for a packed copy/);
		assert.equal(packed.replace(/inputs digest .*\n/, ""), text.replace(/inputs digest .*\n/, ""));
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});
