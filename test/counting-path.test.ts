/**
 * 0.9.0: the candidate's counting path. The engine's line is assumed until its own lands (src/counting-path.ts,
 * "UNTIL THE ENGINE'S LINE"); the reading's side is tested here: a candidate unit on another path than the gate's is a bench
 * fault, its session left out and the run REPEAT RUN, never a candidate-only trigger.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { readCountingPath } from "../src/counting-path.ts";
import { GATE_SETS, readGate, type TaskSetKey } from "../src/gate.ts";
import { clean, DECISION, DECISION_SHA256, type FixtureUnit, gateBench, removeBench, SESSIONS, writeRun } from "./fixtures/gate-runs.ts";

const root = gateBench();
after(() => removeBench(root));

test("counting path: the engine log's counting line, and fallback wins over exact in one log", () => {
	const ex = '2026-11-26T00:00:00.000Z telemetry {"k":"counting","path":"exact","entry":"ds-v41flash"}';
	const fb = '2026-11-26T00:00:01.000Z telemetry {"k":"counting","path":"fallback","reason":"offline"}';
	const other = '2026-11-26T00:00:02.000Z telemetry {"k":"req","n":1,"cuts":0}';
	assert.deepEqual(readCountingPath([ex, other].join("\n")), { lines: 1, path: "exact", entry: "ds-v41flash", reason: undefined });
	assert.deepEqual(readCountingPath([ex, fb, ex].join("\n")), { lines: 3, path: "fallback", entry: undefined, reason: "offline" });
	assert.deepEqual(readCountingPath(`${other}\n[a] run prompt\ntelemetry {not json`), { lines: 0 });
});

let n = 0;
/** Every candidate unit on `counting` unless overridden. */
function first(over: Partial<Record<TaskSetKey, FixtureUnit[]>> = {}, counting: FixtureUnit["counting"] = "exact") {
	const dir = join(root, `case-${++n}`);
	const m = new Map<TaskSetKey, string>();
	for (const set of GATE_SETS) {
		const units = clean(over[set]).map((u) => (u.arm === "candidate" && u.counting === undefined ? { ...u, counting } : u));
		m.set(set, writeRun(join(dir, `first-${set}`), units));
	}
	return m;
}
const read = (f: Map<TaskSetKey, string>, countingPath?: "exact") =>
	readGate({ first: f, rerun: new Map(), retry: new Map(), stopped: [], decision: DECISION, decisionSha256: DECISION_SHA256, benchRoot: root, countingPath });

test("counting path: every candidate unit on the exact path reads as without the check", () => {
	assert.equal(read(first(), "exact").verdict, "PASS");
});

test("counting path: a candidate unit on the fallback is a bench fault, REPEAT RUN, not a trigger", () => {
	// The fallback unit also missed its fact: without the check that would be a trigger and a rerun.
	const f = first({ v2: [{ arm: "candidate", session: "s01", miss: true, counting: "fallback" }] });
	const g = read(f, "exact");
	assert.equal(g.verdict, "REPEAT RUN");
	assert.deepEqual(g.triggers, []);
	assert.deepEqual(g.rerun, []);
	assert.ok(g.reasons.includes("counting path, a bench fault: v2:s01 candidate (first pass): counted on the fallback path (offline), not the exact path"), g.reasons.join(" | "));
	assert.deepEqual(g.sets.find((s) => s.taskset === "v2")?.leftOut, ["s01"]);
	// The 0.8.0 reading, with no counting path given, is unchanged: the miss triggers its rerun.
	const plain = read(f);
	assert.equal(plain.verdict, "RERUNS PENDING");
	assert.deepEqual(plain.rerun, [{ taskset: "v2", session: "s01" }]);
});

test("counting path: a candidate log with no counting line, or no engine log, is a fault too", () => {
	const g = read(first({}, "none"), "exact");
	assert.equal(g.verdict, "REPEAT RUN");
	assert.equal(g.reasons.filter((r) => r.includes("the engine log names no counting path (expected exact)")).length, GATE_SETS.length * SESSIONS.length);
	const f2 = first();
	rmSync(join(f2.get("v3-hard")!, "units", "candidate", "s02", "engine.log"));
	const noLog = read(f2, "exact");
	assert.ok(noLog.reasons.some((r) => r.includes("no engine log, so no counting path")), noLog.reasons.join(" | "));
});

test("counting path: a rerun unit on the fallback is not read", () => {
	const f = first({ v2: [{ arm: "candidate", session: "s01", miss: true }] });
	assert.deepEqual(read(f, "exact").rerun, [{ taskset: "v2", session: "s01" }]);
	// Its rerun: the candidate misses again (a FAIL if read), but counted on the fallback.
	const rerun = writeRun(join(root, `rerun-${++n}`), [{ arm: "candidate", session: "s01", miss: true, counting: "fallback" }, { arm: "reference", session: "s01" }], { sessions: ["s01"] });
	const g = readGate({ first: f, rerun: new Map([["v2", rerun]]), retry: new Map(), stopped: [], decision: DECISION, decisionSha256: DECISION_SHA256, benchRoot: root, countingPath: "exact" });
	assert.notEqual(g.verdict, "FAIL");
	assert.equal(g.reruns?.[0].outcome, "no reading");
	assert.ok(g.reasons.some((r) => r.startsWith("counting path, a bench fault: v2:s01 candidate (rerun)")), g.reasons.join(" | "));
});
