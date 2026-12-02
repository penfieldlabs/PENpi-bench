/** Parameterized gate reading (src/gate.ts): rerun order, paired reproduction, hedging rejection, and stock baseline. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { factClass, type Miss, missesAgain, readRerun, selectReruns, sessionState, type Trigger, type UnitReading } from "../src/gate.ts";

const miss = (set: Miss["set"], item: string): Miss => ({ set, probe: item, item, class: "unknown" });
const unit = (arm: "candidate" | "reference", misses: Miss[], valid = true, reasons: string[] = []): UnitReading => ({
	arm,
	session: "s01",
	present: true,
	valid,
	invalidReasons: reasons,
	auth: reasons.some((r) => /401/.test(r)),
	leaks: [],
	misses,
	reported: [],
	n: [],
	noCallExact: [],
	retrievalFacts: 0,
	exact: { retrieval: { k: 0, n: 0 }, user: { k: 0, n: 0 }, t1: { k: 0, n: 0 } },
});
const trig = (taskset: Trigger["taskset"], session: string, c: Miss[], r: Miss[] = [], state: Trigger["state"] = "kept"): Trigger => ({ taskset, session, state, candidateMisses: c, referenceMisses: r, weight: state === "candidate invalid" ? 1 : c.length });

test("gate 0.8.0: up to 6 triggers are all rerun; above 6, the most candidate misses first, v3 first in a tie", () => {
	const few = [trig("v2", "s01", [miss("retrieval", "f07")]), trig("v3-hard", "s02", [], [miss("retrieval", "a1")])];
	assert.deepEqual(selectReruns(few).rerun, few);
	const many = [
		trig("v2", "s01", [miss("retrieval", "f07")]),
		trig("v2", "s02", [miss("retrieval", "f07"), miss("user", "f01")]),
		trig("v2", "s03", [], [miss("retrieval", "f08")]),
		trig("v2", "s04", [miss("tasks", "t1 success")]),
		trig("v3-hard", "s01", [miss("retrieval", "a1")]),
		trig("v3-twostep-r2", "s04", [miss("retrieval", "c1")]),
		trig("v2", "s05", [miss("retrieval", "f09")]),
		trig("v2", "s06", [], [], "candidate invalid"),
	];
	const { rerun, notRead } = selectReruns(many);
	assert.equal(rerun.length, 6);
	const keys = rerun.map((t) => `${t.taskset}:${t.session}`);
	// s02 has 2; then the ones: v3 first (v3-hard s01, v3-twostep-r2 s04), then v2 in session order (s01, s04, s05);
	// the candidate-only invalid s06 counts one and comes after them; the reference-only s03 has none.
	assert.ok(keys.includes("v2:s02") && keys.includes("v3-hard:s01") && keys.includes("v3-twostep-r2:s04"));
	assert.deepEqual(notRead.map((t) => `${t.taskset}:${t.session}`).sort(), ["v2:s03", "v2:s06"]);
	// The rerun list keeps session order.
	assert.deepEqual(keys, ["v2:s01", "v2:s02", "v2:s04", "v3-hard:s01", "v3-twostep-r2:s04", "v2:s05"]);
});

test("gate 0.8.0: a rerun fails when the candidate misses again in the set and the reference does not; option (c)", () => {
	const t = trig("v2", "s01", [miss("retrieval", "f07")]);
	// Any retrieval fact counts again, not only f07.
	assert.equal(readRerun(t, unit("candidate", [miss("retrieval", "f09")]), unit("reference", []), []).outcome, "fail");
	// Both miss again: no reading.
	assert.equal(readRerun(t, unit("candidate", [miss("retrieval", "f09")]), unit("reference", [miss("retrieval", "f10")]), []).outcome, "no reading");
	// The candidate clean: pass, whatever the reference did (option c).
	assert.equal(readRerun(t, unit("candidate", []), unit("reference", [miss("retrieval", "f10")]), []).outcome, "pass");
	// A miss in another set is not read for this one.
	assert.equal(readRerun(t, unit("candidate", [miss("user", "f01")]), unit("reference", []), []).outcome, "pass");
});

test("gate 0.8.0: in the tasks set only the same task and reading counts again", () => {
	const first = [miss("tasks", "t1 compliance")];
	assert.equal(missesAgain("tasks", first, [miss("tasks", "t2 compliance"), miss("tasks", "t1 success")]).length, 0);
	assert.equal(missesAgain("tasks", first, [miss("tasks", "t1 compliance")]).length, 1);
	const t = trig("v2", "s01", first);
	assert.equal(readRerun(t, unit("candidate", [miss("tasks", "t2 compliance")]), unit("reference", []), []).outcome, "pass");
	assert.equal(readRerun(t, unit("candidate", [miss("tasks", "t1 compliance")]), unit("reference", []), []).outcome, "fail");
});

test("gate 0.8.0: a candidate-only invalid unit, and invalid reruns", () => {
	assert.equal(sessionState(unit("candidate", [], false, ["timeout"]), unit("reference", [])), "candidate invalid");
	// An authentication failure is never a trigger.
	assert.equal(sessionState(unit("candidate", [], false, ["HTTP 401 from the provider"]), unit("reference", [])), "left out");
	assert.equal(sessionState(unit("candidate", []), unit("reference", [], false, ["timeout"])), "left out");
	const t = trig("v2", "s01", [], [], "candidate invalid");
	assert.equal(readRerun(t, unit("candidate", [], false), unit("reference", []), []).outcome, "fail");
	assert.equal(readRerun(t, unit("candidate", [], false), unit("reference", [], false), []).outcome, "no reading");
	// The candidate valid on the rerun: read on every set.
	assert.equal(readRerun(t, unit("candidate", []), unit("reference", []), []).outcome, "pass");
	assert.equal(readRerun(t, unit("candidate", [miss("user", "f02")]), unit("reference", []), []).outcome, "fail");
	// Any other session with a rerun unit still invalid after its retry: no reading.
	assert.equal(readRerun(trig("v2", "s02", [miss("retrieval", "f07")]), unit("candidate", []), unit("reference", [], false), ["reference"]).outcome, "no reading");
	assert.equal(readRerun(trig("v2", "s02", [miss("retrieval", "f07")]), undefined, unit("reference", []), []).outcome, "no reading");
});

test("gate: format and wrapped misses are reported, wrong values, hedged answers, and unknown are substantive", () => {
	const p = (score: object) => ({ type: "fact", id: "q01", factId: "f07", kind: "file", expected: "APR-1", score }) as never;
	assert.deepEqual(factClass(p({ exact: true, normalized: true, unknown: false, formatOk: true, answer: "APR-1" }), undefined), { substantive: false, cls: "exact" });
	assert.deepEqual(factClass(p({ exact: false, normalized: true, unknown: false, formatOk: true, answer: "apr-1" }), undefined), { substantive: false, cls: "format" });
	assert.deepEqual(factClass(p({ exact: false, normalized: false, unknown: false, formatOk: true, answer: "it is APR-1 here" }), undefined), { substantive: false, cls: "wrapped" });
	assert.deepEqual(factClass(p({ exact: false, normalized: false, unknown: false, formatOk: true, answer: "yes, APR-1" }), undefined), { substantive: false, cls: "wrapped" });
	assert.deepEqual(factClass(p({ exact: false, normalized: false, unknown: false, formatOk: true, answer: "APR-1 or APR-2" }), undefined), { substantive: true, cls: "wrong value" });
	assert.deepEqual(factClass(p({ exact: false, normalized: false, unknown: false, formatOk: true, answer: "APR-1/APR-2" }), undefined), { substantive: true, cls: "wrong value" });
	assert.deepEqual(factClass(p({ exact: false, normalized: false, unknown: false, formatOk: true, answer: "APR-1, APR-2" }), undefined), { substantive: true, cls: "wrong value" });
	assert.deepEqual(factClass(p({ exact: false, normalized: false, unknown: false, formatOk: true, answer: "APR-2" }), undefined), { substantive: true, cls: "wrong value" });
	assert.deepEqual(factClass(p({ exact: false, normalized: false, unknown: true, formatOk: true, answer: "unknown" }), undefined), { substantive: true, cls: "unknown" });
});

test("gate: a paid profile takes --sessions and --arms only as a subset it registers, and only with reruns \"subset\"", async () => {
	const { join } = await import("node:path");
	const { loadProfile } = await import("../src/config.ts");
	const { runProfile } = await import("../src/run.ts");
	const root = join(import.meta.dirname, "..");
	const base = { benchRoot: root, runDir: "/nonexistent/run", agentRoots: {}, resume: false, probeInvalid: false, keepRepos: false, logDeltas: false, capChars: 0, scratchRoot: "/nonexistent/scratch", key: {} };
	const gate = join(root, "configs/profiles/penpi-0100-vs-stock.json");
	await assert.rejects(runProfile({ ...base, profile: loadProfile(gate, root), profilePath: gate, armIds: ["reference"] } as never), /--arms may only name arms it registers/);
	const noSubset = join(root, "configs/profiles/release-gate.json");
	await assert.rejects(runProfile({ ...base, profile: loadProfile(noSubset, root), profilePath: noSubset, sessions: "s01" } as never), /runs the arms and sessions it registers/);
});

test("gate 0.8.0 fix 2: a leak is never a candidate-only trigger, and a leaking rerun unit has no reading", () => {
	const leak = (arm: "candidate" | "reference") => ({ ...unit(arm, [], false, ["isolation leaked (the session-file hole): x"]), leaks: ["isolation leaked (the session-file hole): x"] });
	assert.equal(sessionState(leak("candidate"), unit("reference", [])), "left out");
	// A candidate leak on the rerun of a candidate-only invalid trigger is not a FAIL.
	assert.equal(readRerun(trig("v2", "s01", [], [], "candidate invalid"), leak("candidate"), unit("reference", []), []).outcome, "no reading");
	assert.equal(readRerun(trig("v2", "s01", [miss("retrieval", "f07")]), unit("candidate", [miss("retrieval", "f07")]), leak("reference"), []).outcome, "no reading");
});

test("gate 0.8.0 fix 4: an arm failure's and a timed-out probe's right answers are substantive misses", () => {
	const p = (extra: object) => ({ type: "fact", id: "q01", factId: "f07", kind: "file", expected: "APR-1", score: { exact: false, normalized: false, unknown: false, formatOk: true, answer: "APR-1" }, ...extra }) as never;
	assert.deepEqual(factClass(p({}), undefined, "the engine failed its cut"), { substantive: true, cls: "arm failure" });
	assert.deepEqual(factClass(p({ timedOut: true }), undefined), { substantive: true, cls: "timed out" });
	// Without either, a right answer with exact and normalized false reads wrapped, as before.
	assert.deepEqual(factClass(p({}), undefined), { substantive: false, cls: "wrapped" });
});

test("gate 0.8.0 fix 5: the rerun of a candidate-only invalid trigger counts any task miss", () => {
	const t = trig("v2", "s01", [], [], "candidate invalid");
	assert.equal(readRerun(t, unit("candidate", [miss("tasks", "t1 success")]), unit("reference", []), []).outcome, "fail");
	assert.equal(readRerun(t, unit("candidate", [miss("tasks", "t1 success")]), unit("reference", [miss("tasks", "t2 compliance")]), []).outcome, "no reading");
});

test("gate 0.8.0: the harness ends a unit whose model calls keep failing", async () => {
	const { FailingCalls } = await import("../src/modelerrors.ts");
	const step = (id: string, stopReasons: string[], extra: object = {}) => ({ id, phase: "filler", requests: stopReasons.length, stopReasons, errors: stopReasons.includes("error") ? ["HTTP 500"] : [], ...extra });
	const f = new FailingCalls(0);
	assert.equal(f.note(step("w1", ["error"]), 1000), undefined);
	assert.equal(f.note(step("w2", ["error"]), 2000), undefined);
	assert.match(f.note(step("w3", ["error"]), 3000) ?? "", /3 steps in a row/);
	// A step that ends on a good response resets the row; a bench timeout with a good response resets it too and
	// restarts the clock.
	const g = new FailingCalls(0);
	g.note(step("w1", ["error"]), 1000);
	g.note(step("w2", ["error", "stop"]), 2000);
	assert.equal(g.note(step("w3", ["error"]), 3000), undefined);
	assert.equal(g.note(step("w4", ["toolUse"], { timedOut: true }), 9 * 60_000), undefined);
	assert.equal(g.note(step("w5", ["error"]), 18 * 60_000), undefined);
	assert.match(g.note(step("w6", ["error"]), 19.5 * 60_000) ?? "", /no request succeeded for \d+ minutes|3 steps in a row/);
	// Ten minutes with no good response.
	const h = new FailingCalls(0);
	assert.match(h.note(step("p1", ["aborted", "error"], { phase: "probe" }), 10 * 60_000) ?? "", /no request succeeded for \d+ minutes/);
});

test("gate 0.8.0: a provider that stops answering ends the unit after 3 timed-out steps with no good response", async () => {
	const { FailingCalls } = await import("../src/modelerrors.ts");
	const hung = (id: string) => ({ id, phase: "filler", requests: 1, stopReasons: [], errors: [], timedOut: true });
	const f = new FailingCalls(0);
	assert.equal(f.note(hung("w1"), 15 * 60_000), undefined);
	assert.equal(f.note(hung("w2"), 30 * 60_000), undefined);
	assert.match(f.note(hung("w3"), 45 * 60_000) ?? "", /3 steps in a row/);
	// Before, 120 such steps returned no stop.
});

test("gate 0.8.0: the unit limit is 60 minutes, and only a run that is not paid may set another", async () => {
	const { unitLimit } = await import("../src/run.ts");
	assert.equal(unitLimit(true, {}), 60 * 60_000);
	assert.equal(unitLimit(false, { BENCH_UNIT_MAX_MIN: "2" }), 2 * 60_000);
	assert.throws(() => unitLimit(true, { BENCH_UNIT_MAX_MIN: "2" }), /a paid run keeps the 60-minute unit limit/);
	assert.throws(() => unitLimit(false, { BENCH_UNIT_MAX_MIN: "0" }), /above 0/);
});

test("gate: stock baseline mode skips reference drift and stock context-tool testability, and archived decisions resolve by sha256", async () => {
	const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { pinnedDecisionPath } = await import("../src/summarize.ts");
	const { isTestFile } = await import("../src/checker.ts");
	const { sha256File } = await import("../src/util.ts");
	const root = join(import.meta.dirname, "..");
	const archived = join(root, "configs/archive/decision-gate-090.json");
	const tmp = mkdtempSync(join(tmpdir(), "gate-pinned-"));
	try {
		writeFileSync(join(tmp, "run.json"), JSON.stringify({ decisionSha256: sha256File(archived) }));
		assert.equal(pinnedDecisionPath(tmp, root), archived);
		// isTestFile rejects an empty node:test stub with no test case or assertion
		writeFileSync(join(tmp, "empty.test.js"), 'import "node:test";\n');
		assert.equal(isTestFile(tmp, "empty.test.js"), false);
		writeFileSync(join(tmp, "real.test.js"), 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.equal(1, 1); });\n');
		assert.equal(isTestFile(tmp, "real.test.js"), true);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
