/**
 * 0.9.0: the gate's paths the 0.8.0 run took none of, in the reading (src/gate080.ts readGate) on synthetic run
 * folders (test/fixtures/gate-runs.ts). The driver's paths are in test/gate-driver.test.ts.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { GATE_SETS, readGate, type TaskSetKey } from "../src/gate.ts";
import { clean, DECISION, DECISION_SHA256, type FixtureUnit, gateBench, removeBench, writeRun } from "./fixtures/gate-runs.ts";

const root = gateBench();
after(() => removeBench(root));

let n = 0;
/** The three first-pass runs, every set clean but for `over` in the set named. */
function firstPass(over: Partial<Record<TaskSetKey, FixtureUnit[]>> = {}, opts: Partial<Record<TaskSetKey, { runJson?: boolean; drop?: string[] }>> = {}) {
	const dir = join(root, `case-${++n}`);
	const first = new Map<TaskSetKey, string>();
	for (const set of GATE_SETS) {
		const units = clean(over[set]).filter((u) => !(opts[set]?.drop ?? []).includes(`${u.arm}/${u.session}`));
		first.set(set, writeRun(join(dir, `first-${set}`), units, { runJson: opts[set]?.runJson }));
	}
	return { dir, first };
}
const read = (first: Map<TaskSetKey, string>, rerun = new Map<TaskSetKey, string>(), stopped: string[] = []) =>
	readGate({ first, rerun, retry: new Map(), stopped, decision: DECISION, decisionSha256: DECISION_SHA256, benchRoot: root });

test("gate reading fixture: clean first-pass runs read PASS, with nothing to rerun", () => {
	const g = read(firstPass().first);
	assert.equal(g.verdict, "PASS", g.reasons.join(" | "));
	assert.deepEqual(g.rerun, []);
});

test("gate reading: a missing unit (a planned unit with no result) reads REPEAT RUN, not finished", () => {
	const { first } = firstPass({}, { v2: { drop: ["candidate/s02"] } });
	const g = read(first);
	assert.equal(g.verdict, "REPEAT RUN");
	assert.ok(g.reasons.some((r) => r.startsWith("not finished: v2 has 2 of its 2 sessions and 1 planned units with no result (candidate/s02)")), g.reasons.join(" | "));
	// The session is left out, not a candidate-only trigger: a missing unit is never read as invalid.
	assert.deepEqual(g.triggers, []);
	assert.deepEqual(g.sets.find((s) => s.taskset === "v2")?.leftOut, ["s02"]);
});

test("gate reading: the run.json guard: a run folder with no run.json is no run, and its set is not evaluated", () => {
	const { first } = firstPass({}, { "v3-hard": { runJson: false } });
	const g = read(first);
	assert.equal(g.verdict, "REPEAT RUN");
	assert.ok(g.reasons.includes("v3-hard not evaluated (no run)"), g.reasons.join(" | "));
	assert.equal(g.sets.find((s) => s.taskset === "v3-hard")?.run, "");
	// The other two sets are still read.
	assert.equal(g.sets.find((s) => s.taskset === "v2")?.evaluated, true);
});

test("gate reading: summarization on a rerun unit fails the ship gate, though the first pass was clean of it", () => {
	const miss: FixtureUnit = { arm: "candidate", session: "s01", miss: true };
	const { dir, first } = firstPass({ v2: [miss] });
	const before = read(first);
	assert.equal(before.verdict, "RERUNS PENDING");
	assert.deepEqual(before.rerun, [{ taskset: "v2", session: "s01" }]);
	// The rerun: the candidate's miss does not come back (a pass for the rule), but its unit summarized once.
	const rerunDir = writeRun(join(dir, "rerun-v2"), [{ arm: "candidate", session: "s01", compactions: 1 }, { arm: "reference", session: "s01" }], { sessions: ["s01"] });
	const after = read(first, new Map([["v2", rerunDir]]));
	assert.equal(after.reruns?.[0].outcome, "pass");
	assert.equal(after.verdict, "FAIL");
	assert.ok(after.reasons.some((r) => r === "ship gate, v2: the candidate summarized: 1 compaction events, 1 summarization requests"), after.reasons.join(" | "));
	// The same rerun without the compaction passes.
	rmSync(rerunDir, { recursive: true });
	writeRun(rerunDir, [{ arm: "candidate", session: "s01" }, { arm: "reference", session: "s01" }], { sessions: ["s01"] });
	assert.equal(read(first, new Map([["v2", rerunDir]])).verdict, "PASS");
});

test("gate reading: thrash that can't be measured (no valid candidate unit in a set) reads REPEAT RUN", () => {
	// Every v3-hard session has both units invalid: left out, so no trigger, and no valid candidate unit to measure.
	const bad = (["candidate", "reference"] as const).flatMap((arm) => ["s01", "s02"].map((session): FixtureUnit => ({ arm, session, valid: false })));
	const g = read(firstPass({ "v3-hard": bad }).first);
	assert.equal(g.verdict, "REPEAT RUN");
	assert.ok(g.reasons.includes("ship gate, v3-hard: thrash not measurable (no valid candidate unit in the first pass)"), g.reasons.join(" | "));
	const ship = g.ship.find((s) => s.taskset === "v3-hard")!;
	assert.ok(Number.isNaN(ship.retrievedPerFactProbe));
	// Unmeasured thrash adds no FAIL of its own.
	assert.equal(ship.ok, true);
});
