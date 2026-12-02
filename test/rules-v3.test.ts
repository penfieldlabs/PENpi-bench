/** Decision version 3 (arm failures, provider refusals, the per-unit guard), on copies of real units and synthetic data. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type ArmFailureEvidence, armFailures, contextFailures, engineFailures, GUARD_FAILURES, isRefusal, NOT_RUN, probeInvalidProblem, runFiller } from "../src/armfail.ts";
import type { StepRecord } from "../src/collector.ts";
import { compliant, ruleOk } from "../src/compliance.ts";
import { loadDecision } from "../src/config.ts";
import { zFor } from "../src/stats.ts";
import { decide, type RulesV2Evidence, summarizeArm } from "../src/summarize.ts";
import type { Probe, TaskSet } from "../src/taskgen.ts";
import { type Row } from "../src/requests.ts";
import { timeoutsByCause } from "../src/timeouts.ts";
import type { TaskProbeResult, UnitResult } from "../src/unit.ts";
import { arm, unit } from "./fixtures/units.ts";

const z = zFor(0.95);
const root = new URL("..", import.meta.url).pathname;
const v2 = loadDecision(join(root, "configs/decision-v2.json"));
const v3 = loadDecision(join(root, "configs/decision-v3.json"));
const taskset = JSON.parse(readFileSync(join(root, "taskset/taskset.json"), "utf8")) as TaskSet;
const probesOf = (session: string): Probe[] | undefined => taskset.sessions.find((s) => s.id === session)?.probes;

/** Three units of the stopped Oct 25 run (stock s28, candidate s05 and s23), trimmed to what the rules read. */
interface Real {
	arm: string;
	session: string;
	valid: boolean;
	invalidReasons: string[];
	filler: UnitResult["filler"];
	engine: { builtin: boolean } | null;
	probes: UnitResult["probes"];
	steps: Array<Pick<StepRecord, "compactions">>;
	rows: Row[];
	engineLog?: string;
}
const fixture = JSON.parse(readFileSync(join(root, "test/fixtures/oct25-units.json"), "utf8")) as { units: Real[] };
const real = (id: string) => {
	const r = fixture.units.find((u) => `${u.arm}/${u.session}` === id)!;
	const u = { ...unit(r.arm, r.session, ["ok", "ok"]), valid: r.valid, invalidReasons: r.invalidReasons, filler: r.filler, engine: r.engine, probes: r.probes, steps: r.steps } as unknown as UnitResult;
	return { u, rows: r.rows, evidence: { steps: r.steps, engineLog: r.engineLog ?? undefined } as ArmFailureEvidence };
};
const s28 = real("stock/s28");
const s05 = real("candidate/s05");
const s23 = real("candidate/s23");
const evidence = new Map<UnitResult, ArmFailureEvidence>([s28, s05, s23].map((x) => [x.u, x.evidence]));
const rows = new Map<UnitResult, Row[]>([s28, s05, s23].map((x) => [x.u, x.rows]));

/** Version 2's timeouts, then version 3's arm failures, as summarizeRun applies them. */
function asV3(units: UnitResult[], ev = (u: UnitResult) => evidence.get(u) ?? { steps: [] }) {
	const t = timeoutsByCause(units, (u) => rows.get(u) ?? []);
	return { timeouts: t.notes, ...armFailures(t.units, ev, probesOf) };
}

test("v3 loads as version 2 plus the arm-failure rule; armFailures needs version 3", () => {
	assert.equal(v3.version, 3);
	assert.equal(v3.armFailures, true);
	assert.deepEqual({ ...v3, notes: undefined, version: undefined, armFailures: undefined }, { ...v2, notes: undefined, version: undefined, armFailures: undefined }, "every other rule is version 2's");
	assert.equal(v2.armFailures, undefined, "version 2 is unchanged");
	const profile = JSON.parse(readFileSync(join(root, "configs/profiles/release-gate.json"), "utf8"));
	assert.equal(profile.decision, "configs/decision-v3.json", "the r2 gate is version 3");
});

test("real unit: stock s28 (Oct 25) is invalid under v2 and an arm failure under v3", () => {
	// v2: its only reason is the missed filler target, which the timeout rule does not touch.
	const t = timeoutsByCause([s28.u], () => s28.rows);
	assert.equal(t.units[0].valid, false);
	assert.deepEqual(t.units[0].invalidReasons, ["only 2 compactions after 120 filler steps (target 3)"]);
	assert.deepEqual(t.notes, []);
	// Its failures: 106 compactions that ended with the token-cap error, none of them a refusal.
	const fs = contextFailures(false, s28.evidence.steps, undefined);
	assert.equal(fs.length, 106);
	assert.equal(fs.filter((f) => f.refusal).length, 0);
	// v3: kept, every probe of the session a miss or a failure.
	const r = asV3([s28.u]);
	const kept = r.units[0];
	assert.equal(kept.valid, true);
	assert.equal(kept.probes.length, 12);
	assert.ok(kept.probes.every((p) => p.notRun === NOT_RUN && (p.type === "fact" ? !p.score.exact && !p.score.normalized : !p.score.success)));
	assert.equal(r.armFailures.length, 1);
	assert.match(r.armFailures[0], /^stock\/s28: only 2 compactions after 120 filler steps \(target 3\); 106 of 106 failures the arm's own \(106 x compaction failed: Context overflow recovery failed: Summarization failed: generation hit the token cap/);
});

test("real units: candidate s05 and s23 (the 429 drops) are infrastructure under v2 and v3", () => {
	for (const x of [s05, s23]) {
		const t = timeoutsByCause([x.u], () => x.rows);
		assert.equal(t.units[0].valid, false, `${x.u.session} v2`);
		assert.match(t.notes[0], /still invalid, infrastructure \(q\d\d provider error\): the pair is dropped/);
		const r = asV3([x.u]);
		assert.equal(r.units[0].valid, false, `${x.u.session} v3`);
		assert.deepEqual(r.armFailures, []);
		// Every failed attempt of the unit was a 429, or OpenRouter's bare "Provider returned error" (no response): a refusal (rule B).
		const errors = (x.evidence.steps as Array<{ errors?: string[] }>).flatMap((s) => s.errors ?? []);
		assert.ok(errors.length > 10 && errors.every((e) => isRefusal(e)), `${x.u.session}: every error a refusal`);
		assert.deepEqual(engineFailures(x.evidence.engineLog ?? ""), [], "the engine reported no failure of its own");
	}
});

const short = (u: UnitResult): UnitResult => ({ ...u, valid: false, invalidReasons: ["only 1 compactions after 120 filler steps (target 3)"], probes: [] }) as UnitResult;
const failedCompaction = (error: string) => ({ compactions: [{ reason: "overflow", ok: false, aborted: false, error, at: 0, afterRetrieval: false }] });

test("synthetic: a unit that missed its target with no failure stays invalid under v3", () => {
	const u = short(unit("stock", "s01", ["ok", "ok"]));
	const r = asV3([u], () => ({ steps: [{ compactions: [{ reason: "threshold", ok: true, aborted: false, at: 0, afterRetrieval: false }] }] }));
	assert.equal(r.units[0].valid, false);
	assert.deepEqual(r.armFailures, []);
	assert.match(r.notes[0], /stock\/s01: still invalid, the filler ran short with no failure/);
});

test("synthetic: a unit whose every failure is a refusal is infrastructure; one own failure makes it an arm failure", () => {
	const u = short(unit("stock", "s01", ["ok", "ok"]));
	const refused = [failedCompaction('429: {"message":"Provider returned error","code":429}'), failedCompaction("503 Service Unavailable"), failedCompaction("upstream timeout")];
	const r = asV3([u], () => ({ steps: refused }));
	assert.equal(r.units[0].valid, false);
	assert.match(r.notes[0], /still invalid, infrastructure \(.*3 failures, every one a provider refusal\)/);
	const mixed = asV3([u], () => ({ steps: [...refused, failedCompaction("Summarization failed: generation hit the token cap and the summary is incomplete")] }));
	assert.equal(mixed.units[0].valid, true);
	assert.match(mixed.armFailures[0], /1 of 4 failures the arm's own/);
	// Any other invalid reason keeps the unit invalid, failures or not.
	const other = { ...u, invalidReasons: [...u.invalidReasons, "pi selected x/y, expected a/b"] } as UnitResult;
	assert.equal(asV3([other], () => ({ steps: [failedCompaction("token cap")] })).units[0].valid, false);
});

test("candidate failures come from the engine log: unrecovered overflow, refused run, failed cut; not an output-limit stop", () => {
	const log = [
		"2026-10-25T10:00:00.000Z [a] overflow retry budget exhausted",
		"2026-10-25T10:00:01.000Z [a] PENpi: the system prompt and the context header (about 9000 tokens) do not fit this model's input budget (8000 tokens); nothing was sent. Choose a model with a larger window.",
		"2026-10-25T10:00:02.000Z [a] context_with_system error: Error: boom",
		"2026-10-25T10:00:03.000Z [a] output-limit retry stopped (2/2 retries)",
		"2026-10-25T10:00:04.000Z [a] provider error (unknown; rate limit): [...]",
	].join("\n");
	assert.deepEqual(engineFailures(log).map((f) => [f.kind, f.refusal]), [["overflow not recovered", false], ["refused run", false], ["failed cut", false]]);
	const u = { ...short(unit("candidate", "s02", ["ok", "ok"])), engine: { builtin: true } } as unknown as UnitResult;
	const r = asV3([u], () => ({ steps: [], engineLog: log }));
	assert.equal(r.units[0].valid, true);
	assert.match(r.armFailures[0], /candidate\/s02: .*3 of 3 failures the arm's own \(1 x overflow not recovered/);
});

test("rule B: what counts as a provider refusal", () => {
	for (const e of ['429: {"message":"Provider returned error","code":429}', "500 Internal Server Error", "502 Bad Gateway", '{"code": 503}', "upstream request timed out", "idle timeout", "no response", "fetch failed", "terminated", "Provider returned error"])
		assert.equal(isRefusal(e), true, e);
	for (const e of ["Context overflow recovery failed: Summarization failed: generation hit the token cap and the summary is incomplete", "Summarization failed: no summary in the response", "prompt is too long: 210000 tokens > 200000"])
		assert.equal(isRefusal(e), false, e);
});

test("rule B: Pi's prefixed compaction error ending in OpenRouter's bare provider error is a refusal, not the arm's own", () => {
	for (const e of ["Context overflow recovery failed: Summarization failed: Provider returned error", "Auto-compaction failed: Summarization failed: Provider returned error"]) assert.equal(isRefusal(e), true, e);
	assert.equal(isRefusal("Summarization failed: Provider returned error details were empty"), false, "only at the end");
	const u = short(unit("stock", "s04", ["ok", "ok"]));
	const r = asV3([u], () => ({ steps: [failedCompaction("Context overflow recovery failed: Summarization failed: Provider returned error")] }));
	assert.equal(r.units[0].valid, false);
	assert.match(r.notes[0], /stock\/s04: still invalid, infrastructure \(.*1 failures, every one a provider refusal\)/);
});

test("--probe-invalid is refused under decision v3, allowed under v2", () => {
	assert.match(probeInvalidProblem(v3, true) ?? "", /--probe-invalid is not allowed under decision version 3/);
	assert.equal(probeInvalidProblem(v3, false), undefined);
	assert.equal(probeInvalidProblem(v2, true), undefined);
});

test("a task that never ran breaks every rule in both readings", () => {
	const r = asV3([s28.u]);
	const t = r.units[0].probes.find((p) => p.type === "task") as TaskProbeResult;
	for (const reading of ["checker", "module"] as const) {
		assert.equal(compliant(t, reading), false);
		assert.equal(ruleOk(t, "dir", reading), false);
	}
});

test("the gate: s28 drops its pair under v2 and is kept, as an arm failure, under v3", () => {
	const stock = arm("stock", 30, 0).map((u) => (u.session === "s28" ? s28.u : u));
	const candidate = arm("candidate", 30, 0);
	const gate = (units: UnitResult[], d: typeof v2, ev: RulesV2Evidence) => {
		const byArm = new Map([
			["candidate", candidate],
			["stock", units],
		]);
		const clean = new Map(candidate.map((u) => [u.session, { recorded: true, scanned: true, counted: 0, allowlisted: {}, summaryPrompts: {} }]));
		return decide(byArm, new Map([...byArm].map(([id, us]) => [id, summarizeArm(id, us, z)])), d, { requests: clean, ...ev })[0];
	};
	const g2 = gate(stock, v2, { timeoutNotes: [] });
	assert.match(g2.detail.join("\n"), /pairs: 29 of 30 kept, 1 dropped/);
	assert.match(g2.detail.join("\n"), /dropped s28: stock invalid: only 2 compactions after 120 filler steps/);
	const r = asV3(stock);
	const g3 = gate(r.units, v3, { timeoutNotes: r.timeouts, armFailures: r.armFailures, armFailureNotes: r.notes });
	const d = g3.detail.join("\n");
	assert.match(d, /pairs: 30 of 30 kept, 0 dropped/);
	assert.match(d, /arm failures: stock\/s28: only 2 compactions after 120 filler steps \(target 3\); 106 of 106 failures the arm's own/);
	assert.match(g3.rule, /Arm failures \(version 3\)/);
	// The kept unit's 10 fact probes count as misses (the other 29 fixture units have one correct fact probe each).
	const s = summarizeArm("stock", r.units, z);
	assert.equal(s.factExact.n, 39);
	assert.equal(s.factExact.k, 29);
	assert.equal(s.taskSuccess.n, 60);
	assert.equal(s.taskSuccess.k, 58);
	assert.equal(s.retrievedTokensPerFactProbe.n, 29, "probes that never ran are not in the tool-use figures");
	// Without any arm failure the line says so.
	assert.match(gate(arm("stock", 30, 0), v3, { timeoutNotes: [], armFailures: [], armFailureNotes: [] }).detail.join("\n"), /arm failures: none/);
});

test("rule C: the guard ends the filler at the 10th failure, records why, and leaves the event target unmet", async () => {
	assert.equal(GUARD_FAILURES, 10);
	let failures = 0;
	let ran = 0;
	const r = await runFiller({
		steps: Array.from({ length: 120 }, (_, i) => i),
		target: 3,
		events: () => 0,
		failures: () => failures,
		engineArm: false,
		run: async () => {
			ran++;
			failures += 2; // like s28: about one failed compaction per step, here two
		},
	});
	assert.equal(r.stepsRun, 5);
	assert.equal(ran, 5);
	assert.equal(r.stoppedBy, "filler stopped: 10 failed compactions");
	// The engine arm's words.
	failures = 0;
	const e = await runFiller({ steps: [1, 2, 3], target: 3, events: () => 0, failures: () => failures, engineArm: true, run: async () => void (failures += 10) });
	assert.deepEqual(e, { stepsRun: 1, stoppedBy: "filler stopped: 10 context failures" });
	// Under the limit, or the target met first: no stop.
	let events = 0;
	failures = 0;
	const ok = await runFiller({ steps: Array.from({ length: 20 }, (_, i) => i), target: 3, events: () => events, failures: () => failures, engineArm: false, run: async () => void ((events += 1), (failures += 3)) });
	assert.deepEqual(ok, { stepsRun: 3 });
	failures = 0;
	const few = await runFiller({ steps: [1, 2, 3, 4], target: 3, events: () => 0, failures: () => failures, engineArm: false, run: async () => void (failures += 1) });
	assert.deepEqual(few, { stepsRun: 4 }, "9 failures or fewer: the filler runs out as before");
	// A guard-stopped unit is classified by A and B like a missed target.
	const stopped = { ...short(unit("stock", "s03", ["ok", "ok"])), invalidReasons: [r.stoppedBy!, "only 0 compactions after 5 filler steps (target 3)"] } as UnitResult;
	const own = asV3([stopped], () => ({ steps: Array.from({ length: 10 }, () => failedCompaction("generation hit the token cap")) }));
	assert.equal(own.units[0].valid, true);
	assert.match(own.armFailures[0], /stock\/s03: filler stopped: 10 failed compactions; only 0 compactions/);
	const infra = asV3([stopped], () => ({ steps: Array.from({ length: 10 }, () => failedCompaction("429 Too Many Requests")) }));
	assert.equal(infra.units[0].valid, false);
});
