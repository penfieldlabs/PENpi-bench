/**
 * 0.9.0: the FailingCalls replay the 0.8.0 criteria record (src/failing-replay.ts). The replay over the stored
 * runs is outside the suite (the runs are not in the repository); this pins how it reads steps, and the criteria's line.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ReplayStep, replayRuns, replayUnit } from "../src/failing-replay.ts";

const MIN = 60_000;
const step = (id: string, endMin: number, over: Partial<ReplayStep> = {}): ReplayStep => ({ id, requests: 1, stopReasons: ["stop"], errors: [], timedOut: false, startedAt: (endMin - 1) * MIN, endedAt: endMin * MIN, ...over }) as ReplayStep;
const err = (id: string, endMin: number) => step(id, endMin, { stopReasons: ["error"], errors: ["429 rate limited"] });

test("failing-calls replay: good steps end no unit", () => {
	assert.deepEqual(replayUnit([step("p1", 1), step("w001", 2), step("q01", 3)]), { badSteps: 0, longestRow: 0 });
});

test("failing-calls replay: 3 bad steps in a row end the unit at the third; a good step between resets the row", () => {
	const r = replayUnit([err("w001", 1), err("w002", 2), err("w003", 3), step("w004", 4)]);
	assert.match(r.reason ?? "", /^model calls failing: 3 steps in a row .*the last, w003: 429 rate limited/);
	assert.equal(r.longestRow, 3);
	assert.equal(replayUnit([err("w001", 1), err("w002", 2), step("w003", 3), err("w004", 4), err("w005", 5)]).reason, undefined);
	// A step that made no request ends badly too.
	assert.match(replayUnit([step("a", 1, { requests: 0, stopReasons: [] }), err("b", 2), err("c", 3)]).reason ?? "", /3 steps in a row/);
});

test("failing-calls replay: a timed-out step with a good response resets the row; one with none adds to it", () => {
	const cut = (id: string, m: number) => step(id, m, { timedOut: true, stopReasons: ["stop", "aborted"] });
	assert.equal(replayUnit([err("a", 1), err("b", 2), cut("c", 3), err("d", 4), err("e", 5)]).reason, undefined);
	const dead = (id: string, m: number) => step(id, m, { timedOut: true, stopReasons: [] });
	assert.match(replayUnit([dead("a", 15), dead("b", 30), dead("c", 45)]).reason ?? "", /the last, c: timed out/);
});

test("failing-calls replay: 10 minutes with no good response ends the unit, at the step's end time", () => {
	// Two bad steps, then one that ends 11 minutes after the last good one.
	const r = replayUnit([step("a", 1), err("b", 5), step("c", 12, { stopReasons: ["error"], errors: ["timeout"] })]);
	assert.match(r.reason ?? "", /^model calls failing: no request succeeded for 11 minutes \(at c: timeout\)/);
});

test("failing-calls replay: replayRuns counts every unit and step under each run folder", () => {
	const root = mkdtempSync(join(tmpdir(), "replay-"));
	try {
		const put = (arm: string, s: string, steps: ReplayStep[]) => {
			mkdirSync(join(root, "run", "units", arm, s), { recursive: true });
			writeFileSync(join(root, "run", "units", arm, s, "result.json"), JSON.stringify({ steps }));
		};
		put("candidate", "s01", [step("a", 1), step("b", 2)]);
		put("reference", "s01", [err("a", 1), err("b", 2), err("c", 3)]);
		mkdirSync(join(root, "run", "units", "reference", "s02"), { recursive: true }); // no result: not read
		const r = replayRuns([join(root, "run")]);
		assert.equal(r.units, 2);
		assert.equal(r.steps, 5);
		assert.equal(r.badSteps, 3);
		assert.deepEqual(r.ended.map((x) => x.unit), ["run/reference/s01"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("failing-calls replay: the 0.8.0 criteria state the figure the replay re-derives", () => {
	const c = readFileSync(join(import.meta.dirname, "../configs/archive/gate-080-criteria.md"), "utf8").replace(/\s+/g, " ");
	assert.match(c, /replayed over every stored step of the DeepSeek and GLM gate runs and the v3 checks \(201 units, 8,900 steps\), the stop ends no unit/);
});
