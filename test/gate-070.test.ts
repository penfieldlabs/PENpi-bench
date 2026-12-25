/**
 * The 0.7.0 gate (decision version 4, amendment 1; configs/decision-v4.1.json): three arms in one run, the fixed floor
 * against the same-run reference arm (f05 in), REFERENCE DRIFT against the stored r2 floor, and the report-only
 * DeepSeek run of the next series. On synthetic units and small stored runs, as the version 4 tests are.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type DecisionFile, loadDecision, loadProfile } from "../src/config.ts";
import { unitOrder } from "../src/order.ts";
import { readingInputsSha256 } from "../src/rulesv4.ts";
import { REPORT_ONLY_VERDICT, setStatus, summarizeRun } from "../src/summarize.ts";
import type { FactProbeResult } from "../src/unit.ts";
import { sha256File } from "../src/util.ts";
import { unit } from "./fixtures/units.ts";

const root = new URL("..", import.meta.url).pathname;
const v41 = loadDecision(join(root, "configs/decision-v4.1.json"));
const v4 = loadDecision(join(root, "configs/decision-v4.json"));

/**
 * A stored run: `arms` maps an arm to its exact facts per unit (of f1 to f10); `invalid` lists "<arm>/<session>" units
 * stored invalid. run.json names the arms (all on role primary) and the role's model.
 */
function storeRun(dir: string, o: { sessions: number; arms: Record<string, number>; invalid?: string[]; model?: string; models?: Record<string, string | null>; taskset?: string; seed?: string }) {
	for (let i = 1; i <= o.sessions; i++) {
		const s = `s${String(i).padStart(2, "0")}`;
		for (const [arm, k] of Object.entries(o.arms)) {
			const u = unit(arm, s, ["ok", "ok"]);
			const f = u.probes[0] as FactProbeResult;
			const facts = Array.from({ length: 10 }, (_, j) => ({ ...f, id: `q${j + 1}`, factId: `f${String(j + 1).padStart(2, "0")}`, reply: "ANSWER: x", score: { ...f.score, exact: j < k, normalized: j < k } }));
			const at = join(dir, "units", arm, s);
			mkdirSync(at, { recursive: true });
			const valid = !(o.invalid ?? []).includes(`${arm}/${s}`);
			writeFileSync(join(at, "result.json"), JSON.stringify({ ...u, valid, invalidReasons: valid ? [] : ["provider error"], probes: [...facts, ...u.probes.slice(1)] }));
		}
	}
	// One role for every arm, or (models) one role per arm, null for an arm with no model recorded.
	const arms = Object.keys(o.arms).map((id) => ({ id, modelRole: o.models ? `role-${id}` : "primary" }));
	const roles = o.models
		? Object.fromEntries(Object.keys(o.arms).map((id) => [`role-${id}`, o.models![id] === null ? { thinking: "minimal" } : { model: o.models![id] ?? o.model ?? "z-ai/glm-5.3-flash", thinking: "minimal" }]))
		: { primary: { model: o.model ?? "z-ai/glm-5.3-flash", thinking: "minimal" } };
	writeFileSync(join(dir, "run.json"), JSON.stringify({ runName: dir.split("/").at(-1), armOrder: Object.keys(o.arms), arms, tasksetSha256: o.taskset ?? "v2", tasksetSeed: o.seed ?? "e4-v1", roles, billing: { provider: "StreamLake" } }));
	writeFileSync(join(dir, "summary.json"), "{}");
}

/** The amendment's rules on the synthetic runs: no proxy records (no summarization check), no task set (b not read). */
function decision(o: { inputs?: string; expected?: { pairs: number; facts: { k: number; n: number }; compliance: { k: number; n: number } }; base?: DecisionFile } = {}): DecisionFile {
	const b = o.base ?? v41;
	return {
		...b,
		shipGate: { ...b.shipGate, noSummarization: false, summarization: undefined },
		referenceDrift: { ...b.referenceDrift!, against: { ...b.referenceDrift!.against, run: "r2-like", inputsSha256: o.inputs ?? "0".repeat(64), expected: o.expected ?? b.referenceDrift!.against.expected, leaveOutFacts: ["f05"] } },
		noisyBaseline: { ...b.noisyBaseline!, notApplicable: { ...b.noisyBaseline!.notApplicable, b: "the synthetic runs carry no task set" } },
	};
}

/** The gate as the rules read it (the synthetic runs are not paid, so the verdict is its second detail line). */
function read(runs: string, run: string, d: DecisionFile) {
	const json = summarizeRun(join(runs, run), d, { referenceRuns: runs, write: false }).json as { decisions: Array<{ verdict: string; detail: string[] }>; version4?: Record<string, unknown> };
	const g = json.decisions[0];
	assert.equal(g.verdict, REPORT_ONLY_VERDICT);
	return { verdict: g.detail[1].replace(/^the rules would read: /, ""), text: g.detail.join("\n"), json };
}

test("decision v4.1: version 4 amendment 1; same-run floor with f05 in; REFERENCE DRIFT pinned as r2's floor; v4 stays frozen", () => {
	assert.equal(v41.version, 4);
	assert.equal(v41.amendment, 1);
	const ref = v41.fixedFloor?.reference as { sameRun: true; arm: string; leaveOutFacts: string[]; tasks: string[] };
	assert.deepEqual([ref.sameRun, ref.arm, ref.leaveOutFacts, ref.tasks], [true, "reference", [], ["t1"]], "f05 is back in: both arms run task set v2");
	assert.deepEqual([v41.fixedFloor?.factPoints, v41.fixedFloor?.compliancePoints, v41.fixedFloor?.reading], [0.03, 0.05, "module"]);
	// REFERENCE DRIFT: the stored r2 floor exactly as version 4 pinned it, with its margins and without f05.
	const r2 = v4.fixedFloor?.reference as { inputsSha256: string; expected: unknown; leaveOutFacts: string[]; tasks: string[] };
	const drift = v41.referenceDrift!;
	assert.deepEqual([drift.against.inputsSha256, drift.against.expected, drift.against.leaveOutFacts, drift.against.tasks], [r2.inputsSha256, r2.expected, ["f05"], ["t1"]]);
	assert.deepEqual([drift.factPoints, drift.compliancePoints, drift.reading, drift.whenFailed, drift.appliesTo.models], [0.03, 0.05, "module", "repeat run", ["z-ai/glm-5.3-flash"]]);
	// The ship gate and the other rules are version 4's; (a) does not apply to the new stock build.
	assert.deepEqual(v41.shipGate, v4.shipGate);
	for (const k of ["scorer", "moduleNotFound", "clientErrors", "armFailureKinds", "providerPinFlag", "headline", "pairs", "timeouts"] as const) assert.deepEqual(v41[k], v4[k], k);
	assert.match(v41.noisyBaseline?.notApplicable?.a ?? "", /new build \(Pi v1\.5\.0\)/);
	assert.deepEqual(v41.noisyBaseline?.summaryValues, v4.noisyBaseline?.summaryValues);
	assert.equal(sha256File(join(root, "configs/decision-v4.json")), "d719540bebe22dafdf1d8b080269c4439f663bf715409768f970ca2d593f478c", "decision-v4.json is frozen");
	// The amendment's keys need version 4 amendment 1, which needs both; seriesStart only in a report-only file.
	const dir = mkdtempSync(join(tmpdir(), "v41-"));
	try {
		const write = (name: string, d: object) => {
			writeFileSync(join(dir, name), JSON.stringify(d));
			return join(dir, name);
		};
		const { amendment: _, ...noAmendment } = v41;
		assert.throws(() => loadDecision(write("a.json", noAmendment)), /amendment 1 of decision version 4/);
		const { referenceDrift: __, ...noDrift } = v41;
		assert.throws(() => loadDecision(write("b.json", noDrift)), /has a same-run floor reference .* and referenceDrift/);
		assert.throws(() => loadDecision(write("c.json", { ...v41, referenceDrift: { ...v41.referenceDrift, arm: "other" } })), /must be the same-run floor reference's arm/);
		assert.throws(() => loadDecision(write("d.json", { ...v41, fixedFloor: { ...v41.fixedFloor, reference: { ...ref, arm: "stock" } } })), /must be a third arm/);
		assert.throws(() => loadDecision(write("e.json", { ...v41, seriesStart: "x" })), /seriesStart is for a report-only amendment 1 file/);
		assert.throws(() => loadDecision(write("f.json", { ...v41, referenceDrift: { ...v41.referenceDrift, whenFailed: "fail" } })), /whenFailed must be "repeat run"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the 0.7.0 profiles: three arms, the reference configured as the candidate, the same task set, seed and concurrency", () => {
	const gate = loadProfile(join(root, "configs/archive/profiles/release-gate-070.json"), root);
	const old = loadProfile(join(root, "configs/profiles/release-gate-060.json"), root);
	assert.deepEqual(gate.armIds, ["stock", "candidate", "reference"]);
	assert.equal(gate.agents.stock.commit, "f9a26365568127461c47a07a37dcb42c140a3ac5");
	assert.deepEqual(gate.agents.stock.build, { kind: "pi-release", version: "1.5.0" });
	assert.equal(gate.agents.candidate.commit, "b93bca2c500a99a5318cbbb0e7d1c42f90d939bd", "release/v0.7.0 on the clean main");
	// Both paid profiles pin their decision files as they are now, and run the same candidate.
	for (const [name, file, diskFile] of [
		["release-gate-070", "configs/decision-v4.1.json", "configs/decision-v4.1.json"],
		["deepseek-070", "configs/archive/decision-v4.1-deepseek.json", "configs/archive/decision-v4.1-deepseek.json"],
	]) {
		const p = JSON.parse(readFileSync(join(root, `configs/archive/profiles/${name}.json`), "utf8")) as { decision: string; decisionSha256: string; agents: { candidate: { commit: string } } };
		assert.deepEqual([p.decision, p.decisionSha256, p.agents.candidate.commit], [file, sha256File(join(root, diskFile)), gate.agents.candidate.commit], name);
	}
	assert.equal(gate.agents.reference.commit, "5decde4ba38d90f4f7a25196d03485143808ac89");
	assert.deepEqual([gate.taskset, gate.orderSeed, gate.concurrency, gate.models], [old.taskset, old.orderSeed, old.concurrency, old.models]);
	assert.equal(gate.decision, "configs/decision-v4.1.json");
	const arms = JSON.parse(readFileSync(join(root, "configs/archive/arms-release-gate-070.json"), "utf8")) as { arms: Array<Record<string, unknown>>; common: unknown };
	const r2 = JSON.parse(readFileSync(join(root, "configs/arms-release-gate-r2.json"), "utf8")) as { arms: Array<Record<string, unknown>>; common: unknown };
	const byId = (a: Array<Record<string, unknown>>, id: string) => a.find((x) => x.id === id)!;
	assert.deepEqual(arms.common, r2.common, "the same common settings (Pi's retry setting)");
	for (const id of ["stock", "candidate"]) assert.deepEqual(byId(arms.arms, id), byId(r2.arms, id), id);
	const { id: _a, label: _b, agent, why: _c, ...reference } = byId(arms.arms, "reference");
	const { id: _d, label: _e, agent: _f, why: _g, ...candidate } = byId(arms.arms, "candidate");
	assert.equal(agent, "reference");
	assert.deepEqual(reference, candidate, "the reference arm is configured exactly as the candidate");
	// The DeepSeek run: the same three arms and builds, Morph fp8, report only, its own seed.
	const ds = loadProfile(join(root, "configs/archive/profiles/deepseek-070.json"), root);
	assert.deepEqual([ds.armIds, ds.arms, ds.agents, ds.taskset, ds.concurrency], [gate.armIds, gate.arms, gate.agents, gate.taskset, gate.concurrency]);
	assert.equal(ds.models, "configs/archive/models.openrouter-deepseek-morph-fp8.json");
	const dsd = loadDecision(join(root, "configs/archive/decision-v4.1-deepseek.json"));
	assert.equal(dsd.reportOnly, true);
	assert.match(dsd.seriesStart ?? "", /starting thresholds of NOISY BASELINE for the next series/);
});

test("three-arm order: every session's three units run back to back, each arm once; two arms keep their order", () => {
	const sessions = Array.from({ length: 30 }, (_, i) => ({ id: `s${String(i + 1).padStart(2, "0")}` }));
	const three = unitOrder(sessions, [{ id: "stock" }, { id: "candidate" }, { id: "reference" }], "release-gate-0.5.0");
	assert.equal(three.length, 90);
	for (let i = 0; i < 90; i += 3) {
		const block = three.slice(i, i + 3);
		assert.equal(new Set(block.map((u) => u.session.id)).size, 1, `units ${i} to ${i + 2} are one session`);
		assert.deepEqual(block.map((u) => u.arm.id).sort(), ["candidate", "reference", "stock"]);
	}
	// Every arm order occurs: the arms are interleaved, not run in one fixed order.
	assert.ok(new Set(Array.from({ length: 30 }, (_, i) => three.slice(3 * i, 3 * i + 3).map((u) => u.arm.id).join())).size >= 4);
	// The session order is the two-arm run's: a third arm does not move the sessions.
	const two = unitOrder(sessions, [{ id: "stock" }, { id: "candidate" }], "release-gate-0.5.0");
	assert.deepEqual(three.filter((_, i) => i % 3 === 0).map((u) => u.session.id), two.filter((_, i) => i % 2 === 0).map((u) => u.session.id));
	// The 0.6.0 gate's recorded order (its run.json unitOrder: the first six units, and the sha256 of all 60 joined by
	// commas) is unchanged.
	const recorded = two.map((u) => `${u.arm.id}/${u.session.id}`);
	assert.deepEqual(recorded.slice(0, 6), ["candidate/s10", "stock/s10", "stock/s28", "candidate/s28", "candidate/s11", "stock/s11"]);
	assert.equal(createHash("sha256").update(recorded.join(",")).digest("hex"), "ce759c193f7508eb6ca8c37c8bee4fbb15d18aca2b2b5d560264deb253ee2f76");
	// A pair status over three arms leaves a session out when any of its units is invalid or missing.
	const s = setStatus([{ arm: "a", units: [{ session: "s01", valid: true } as never, { session: "s02", valid: true } as never] }, { arm: "b", units: [{ session: "s01", valid: true } as never] }], ["s01", "s02"]);
	assert.deepEqual([[...s.kept], s.dropped], [["s01"], [{ session: "s02", reasons: ["b missing"] }]]);
});

test("the fixed floor against this run's reference arm: on the sessions valid in all three arms, f05 in", () => {
	const runs = mkdtempSync(join(tmpdir(), "v41-floor-"));
	try {
		// The candidate at 9 of 10 against the reference's 9: equal, PASS. Every fact counts (f05 in): 120 of 12 sessions.
		storeRun(join(runs, "even"), { sessions: 12, arms: { stock: 7, candidate: 9, reference: 9 }, model: "other/model" });
		let r = read(runs, "even", decision());
		assert.equal(r.verdict, "PASS: no sign of harm", r.text);
		assert.match(r.text, /fixed floor \(version 4, amendment 1\) against this run's reference arm .*facts all \(none left out\), compliance \(module\) on t1, on the 12 sessions valid in all three arms \(0 of 12 left out\): exact fact recall candidate 90\.0% \(108\/120\) vs reference 90\.0% \(108\/120\).*: ok; compliance 100\.0% \(12\/12\) vs 100\.0% \(12\/12\).*: ok/);
		// 8 of 10 against 9: above stock, but 10 points below the reference: FAIL.
		storeRun(join(runs, "low"), { sessions: 12, arms: { stock: 7, candidate: 8, reference: 9 }, model: "other/model" });
		r = read(runs, "low", decision());
		assert.equal(r.verdict, "FAIL");
		assert.match(r.text, /failed: .*fact recall more than 3% below the fixed floor \(this run's reference\)/);
		// A session invalid in the reference only leaves the floor (1 of 12 is within 10%); the ship gate keeps its pair.
		storeRun(join(runs, "one-out"), { sessions: 12, arms: { stock: 7, candidate: 9, reference: 9 }, invalid: ["reference/s03"], model: "other/model" });
		r = read(runs, "one-out", decision());
		assert.equal(r.verdict, "PASS: no sign of harm", r.text);
		assert.match(r.text, /on the 11 sessions valid in all three arms \(1 of 12 left out: s03 \(reference invalid: provider error\)\): exact fact recall candidate 90\.0% \(99\/110\)/);
		// Two of 12 left out is more than 10%: not evaluated, so REPEAT RUN; with no reference arm, the same.
		storeRun(join(runs, "two-out"), { sessions: 12, arms: { stock: 7, candidate: 9, reference: 9 }, invalid: ["reference/s03", "reference/s04"], model: "other/model" });
		r = read(runs, "two-out", decision());
		assert.equal(r.verdict, "REPEAT RUN", r.text);
		assert.match(r.text, /NOT EVALUATED, 2 of 12 sessions are not valid in all three arms \(more than 10%\)/);
		storeRun(join(runs, "no-ref"), { sessions: 12, arms: { stock: 7, candidate: 9 }, model: "other/model" });
		r = read(runs, "no-ref", decision());
		assert.equal(r.verdict, "REPEAT RUN");
		assert.match(r.text, /NOT EVALUATED, this run has no reference unit/);
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("REFERENCE DRIFT: passing, failing and not evaluated; the last two make the verdict REPEAT RUN, but a FAIL stands", () => {
	const runs = mkdtempSync(join(tmpdir(), "v41-drift-"));
	try {
		// The stored floor: task set v1 of the same seed, its candidate at 9 of 10 (8 of 9 without f05) in 4 pairs.
		storeRun(join(runs, "r2-like"), { sessions: 4, arms: { stock: 8, candidate: 9 }, taskset: "v1" });
		const pinned = { inputs: readingInputsSha256(join(runs, "r2-like")), expected: { pairs: 4, facts: { k: 32, n: 36 }, compliance: { k: 4, n: 4 } } };
		storeRun(join(runs, "steady"), { sessions: 4, arms: { stock: 7, candidate: 9, reference: 9 } });
		let r = read(runs, "steady", decision(pinned));
		assert.equal(r.verdict, "PASS: no sign of harm", r.text);
		assert.match(r.text, /REFERENCE DRIFT \(version 4, amendment 1\): this run's reference against r2-like's candidate .*facts without f05, compliance \(module\) on t1, on the 4 sessions valid in all three arms here and kept in r2-like \(it reads as pinned: 4 pairs, facts 32\/36, compliance 4\/4\): exact fact recall reference 88\.9% \(32\/36\) vs 88\.9% \(32\/36;.*: ok; compliance 100\.0% \(4\/4\) vs 100\.0% \(4\/4\).*: ok/);
		// The reference arm 7 of 9 without f05: 11 points below r2: the night drifted, so the run is repeated, even though
		// the candidate passes against stock and against the floor.
		storeRun(join(runs, "drifted"), { sessions: 4, arms: { stock: 6, candidate: 8, reference: 8 } });
		r = read(runs, "drifted", decision(pinned));
		assert.equal(r.verdict, "REPEAT RUN", r.text);
		assert.match(r.text, /REFERENCE DRIFT \(version 4, amendment 1\): reference's fact recall more than 3% below r2-like's candidate; the run is repeated \(pre-registered, a FAIL excepted\), the rules otherwise read: PASS: no sign of harm/);
		// A FAIL stands (v4 is fail-closed: a failing candidate gets no rerun), and the drift result is still printed.
		storeRun(join(runs, "drifted-fail"), { sessions: 4, arms: { stock: 9, candidate: 7, reference: 8 } });
		r = read(runs, "drifted-fail", decision(pinned));
		assert.equal(r.verdict, "FAIL", r.text);
		assert.match(r.text, /REFERENCE DRIFT \(version 4, amendment 1\): reference's fact recall more than 3% below r2-like's candidate; the FAIL stands/);
		// Not evaluated: the stored run does not hash as pinned, or does not read as pinned.
		r = read(runs, "steady", decision({ ...pinned, inputs: "1".repeat(64) }));
		assert.equal(r.verdict, "REPEAT RUN");
		assert.match(r.text, /REFERENCE DRIFT .*NOT EVALUATED, r2-like: its run\.json and units\/ hash to/);
		r = read(runs, "steady", decision({ ...pinned, expected: { ...pinned.expected, facts: { k: 31, n: 36 } } }));
		assert.equal(r.verdict, "REPEAT RUN");
		assert.match(r.text, /NOT EVALUATED, r2-like reads 4 pairs, facts 32\/36, compliance 4\/4 here, the decision pins 4 pairs, facts 31\/36/);
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("REFERENCE DRIFT fails closed on the model: a variant suffix, mixed arms or no model recorded is NOT EVALUATED, so REPEAT RUN", () => {
	const runs = mkdtempSync(join(tmpdir(), "v41-models-"));
	try {
		// No stored floor is needed: each case stops at the model check, before the stored run is read.
		const arms = { stock: 7, candidate: 9, reference: 9 };
		const cases: Array<[string, { model?: string; models?: Record<string, string | null> }, RegExp]> = [
			// Review case H: every arm on a variant of the listed id. r2 ran the plain id, so it is not the same measurement.
			["variant", { model: "z-ai/glm-5.3-flash:nitro" }, /candidate z-ai\/glm-5\.3-flash:nitro, stock z-ai\/glm-5\.3-flash:nitro, reference z-ai\/glm-5\.3-flash:nitro/],
			// The reference arm on another model, the gate's two on GLM.
			["mixed", { models: { reference: "deepseek/deepseek-v4.1-flash-1017" } }, /candidate z-ai\/glm-5\.3-flash, stock z-ai\/glm-5\.3-flash, reference deepseek\/deepseek-v4\.1-flash-1017/],
			// No model recorded for the reference arm.
			["unrecorded", { models: { reference: null } }, /reference no model recorded in run\.json/],
		];
		for (const [name, m, ran] of cases) {
			storeRun(join(runs, name), { sessions: 4, arms, ...m });
			const r = read(runs, name, decision());
			assert.equal(r.verdict, "REPEAT RUN", `${name}: ${r.text}`);
			assert.match(r.text, /REFERENCE DRIFT .*: NOT EVALUATED, it applies when every arm the gate reads ran exactly z-ai\/glm-5\.3-flash, and does not apply only when every one ran another model; this run: /, name);
			assert.match(r.text, ran, name);
			assert.match(r.text, /the run is repeated \(pre-registered, a FAIL excepted\), the rules otherwise read: PASS: no sign of harm/, name);
			assert.deepEqual((r.json.version4 as { referenceDrift?: { applies: boolean; evaluated: boolean } }).referenceDrift, { applies: true, evaluated: false, why: (r.json.version4 as { referenceDrift: { why: string } }).referenceDrift.why }, name);
		}
		// A variant of a model that is not listed is still another model: not applicable, the verdict unaffected.
		storeRun(join(runs, "other-variant"), { sessions: 4, arms, model: "deepseek/deepseek-v4.1-flash-1017:nitro" });
		const r = read(runs, "other-variant", decision());
		assert.equal(r.verdict, "PASS: no sign of harm", r.text);
		assert.match(r.text, /REFERENCE DRIFT .*: not applicable, .*\(this run: deepseek\/deepseek-v4\.1-flash-1017:nitro\)/);
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("a report-only decision's \"the rules would read\" line carries the floor: a floor failure reads FAIL (review case K)", () => {
	const runs = mkdtempSync(join(tmpdir(), "v41-report-only-"));
	try {
		// The candidate passes the ship gate against stock (8 of 10 against 7) and is 10 points below the reference arm.
		storeRun(join(runs, "below-floor"), { sessions: 4, arms: { stock: 7, candidate: 8, reference: 9 }, model: "deepseek/deepseek-v4.1-flash-1017" });
		const ds = decision({ base: loadDecision(join(root, "configs/archive/decision-v4.1-deepseek.json")) });
		const json = summarizeRun(join(runs, "below-floor"), ds, { referenceRuns: runs, write: false }).json as { decisions: Array<{ verdict: string; detail: string[] }> };
		const g = json.decisions[0];
		assert.equal(g.verdict, REPORT_ONLY_VERDICT);
		assert.equal(g.detail[0], "the rules would read: FAIL", g.detail.join("\n"));
		assert.match(g.detail.join("\n"), /failed: .*fact recall more than 3% below the fixed floor \(this run's reference\)/);
		// The same run under the gate's own decision reads FAIL too: the two files differ only in standing.
		assert.equal(read(runs, "below-floor", decision()).verdict, "FAIL");
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("REFERENCE DRIFT does not apply on a model other than GLM-5.3-Flash, and the summary says so; the DeepSeek decision opens a series", () => {
	const runs = mkdtempSync(join(tmpdir(), "v41-model-"));
	try {
		// No stored floor at all: on another model the check is not applicable, so nothing is left unevaluated.
		storeRun(join(runs, "deepseek"), { sessions: 4, arms: { stock: 7, candidate: 9, reference: 9 }, model: "deepseek/deepseek-v4.1-flash-1017" });
		const r = read(runs, "deepseek", decision());
		assert.equal(r.verdict, "PASS: no sign of harm", r.text);
		assert.match(r.text, /REFERENCE DRIFT .*: not applicable, the stored r2 floor was measured on GLM-5\.3-Flash; .*\(this run: deepseek\/deepseek-v4\.1-flash-1017\)/);
		assert.equal((r.json.version4 as { referenceDrift: { applies: boolean } }).referenceDrift.applies, false);
		// The DeepSeek run's decision: the same rules, report only, and the series line in its summary.
		const ds = decision({ base: loadDecision(join(root, "configs/archive/decision-v4.1-deepseek.json")) });
		const json = summarizeRun(join(runs, "deepseek"), ds, { referenceRuns: runs, write: false }).json as { decisions: Array<{ verdict: string; detail: string[] }> };
		assert.equal(json.decisions[0].verdict, REPORT_ONLY_VERDICT);
		const text = json.decisions[0].detail.join("\n");
		assert.match(text, /series \(version 4, amendment 1\): this run sets the starting thresholds of NOISY BASELINE for the next series/);
		assert.match(text, /REFERENCE DRIFT .*not applicable/);
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});

test("pre-registration on the paid 0.7.0 profile, without spending: a dirty tree is refused; a clean one starts the checks", () => {
	// A copy of this repository's tracked files at HEAD, committed; the run is started with no key and no agents, so it
	// stops at the first check that needs them, before anything is built, started or spent.
	const dir = mkdtempSync(join(tmpdir(), "v41-prereg-"));
	try {
		const repo = join(dir, "bench");
		// This checkout's files as they stand (tracked and new, not ignored), committed in a fresh repository.
		const files = execFileSync("git", ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
		for (const f of files) {
			mkdirSync(join(repo, f, ".."), { recursive: true });
			try {
				writeFileSync(join(repo, f), readFileSync(join(root, f)));
			} catch {
				// a deleted tracked file
			}
		}
		const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@e4.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
		git("init", "--quiet");
		git("add", "-A");
		git("commit", "--quiet", "-m", "fixture");
		const run = (extra: string[] = []) => {
			try {
				execFileSync(process.execPath, [join(repo, "src/cli.ts"), "check", "--profile", join(repo, "configs/profiles/penpi-0100-vs-stock.json"), ...extra], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, OPENROUTER_API_KEY: "" } });
				return { code: 0, out: "" };
			} catch (e) {
				const x = e as { status: number; stdout: string; stderr: string };
				return { code: x.status, out: `${x.stdout}${x.stderr}` };
			}
		};
		// Clean: the checks run, the decision pin holds, and they name what a paid run still needs (the builds).
		let r = run();
		assert.match(r.out, /profile penpi-0100-vs-stock \(paid: /);
		assert.match(r.out, /this repository: [0-9a-f]{40}, 0 uncommitted change\(s\)/);
		assert.match(r.out, /pins: NOT OK/);
		assert.doesNotMatch(r.out, /uncommitted changes|is not committed/);
		assert.match(r.out, /agent stock commit: unknown \(pinned faac585884ae2c013a6b1400f3e9e77f10b34bac\)/);
		assert.doesNotMatch(r.out, /does not pin the decision rules|decision file sha256 .* differs/);
		// Dirty: the same checks refuse the tree.
		writeFileSync(join(repo, "configs/decision-0100.json"), `${readFileSync(join(repo, "configs/decision-0100.json"), "utf8")} `);
		r = run();
		assert.match(r.out, /this repository: [0-9a-f]{40}, 1 uncommitted change\(s\)/);
		assert.match(r.out, /this repository has uncommitted changes \(.*configs\/decision-0100\.json/);
		assert.match(r.out, /decision file sha256 [0-9a-f]{64} differs from the pinned cfd387f3c2eb/);
		assert.notEqual(r.code, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("amendment 2 (decision v4.2), withdrawn as a gate: the frozen file still loads, and a reading under it is not gated, the DeepSeek run's included", () => {
	const file = join(root, "configs/decision-v4.2.json");
	const v42 = loadDecision(file);
	const dsFile = join(root, "configs/archive/decision-v4.1-deepseek.json");
	assert.deepEqual([v42.version, v42.amendment, v42.reportOnly, v42.seriesStart], [4, 2, undefined, undefined]);
	assert.deepEqual([v42.readsRun?.run, v42.readsRun?.pinnedSha256], ["deepseek-0.7.0", sha256File(dsFile)]);
	// Everything else is the report-only file's, value for value.
	const strip = (d: DecisionFile) => { const { notes: _n, amendment: _a, reportOnly: _r, seriesStart: _s, readsRun: _w, ...rest } = d; return rest; };
	assert.deepEqual(strip(v42), strip(loadDecision(dsFile)));
	// The loader: readsRun is amendment 2's key alone.
	const tmp = mkdtempSync(join(tmpdir(), "bench-v42-"));
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		const bad: Array<[Record<string, unknown>, RegExp]> = [
			[{ ...raw, readsRun: undefined }, /amendment 2 names the run it reads/],
			[{ ...raw, amendment: 1 }, /readsRun is amendment 2's/],
		];
		for (const [d, why] of bad) {
			writeFileSync(join(tmp, "d.json"), JSON.stringify(d));
			assert.throws(() => loadDecision(join(tmp, "d.json")), why);
		}
		// A run that reads as gated in every other way (paid, clean, its agents pinned), pinned to the report-only file.
		const gated = (dir: string) => {
			const info = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
			writeFileSync(join(dir, "run.json"), JSON.stringify({ ...info, finishedAt: "2026-12-01T00:00:00.000Z", billing: { provider: "Morph", upstream: "https://openrouter.ai/api/v1" }, benchUncommittedChanges: 0, decisionSha256: sha256File(dsFile), agents: { candidate: { commit: "c".repeat(40), pinned: "c".repeat(40) } } }));
		};
		const arms = { stock: 7, candidate: 9, reference: 9 };
		storeRun(join(tmp, "deepseek-0.7.0"), { sessions: 4, arms, model: "deepseek/deepseek-v4.1-flash-1017" });
		gated(join(tmp, "deepseek-0.7.0"));
		const d = decision({ base: v42 });
		const r = summarizeRun(join(tmp, "deepseek-0.7.0"), d, { referenceRuns: tmp, decisionPath: file, write: false });
		const json = r.json as { decisions: Array<{ verdict: string; detail: string[] }>; gateStanding: string[]; reading: { decisionSha256: string; runPinnedDecisionSha256: string } };
		// The run readsRun names, with the pin it names, is read like any run under a later file: report only.
		assert.equal(json.decisions[0].verdict, REPORT_ONLY_VERDICT);
		assert.match(json.gateStanding.join("; "), /is not the one the run pinned/);
		assert.match(json.decisions[0].detail[1], /^the rules would read: PASS/);
		assert.deepEqual([json.reading.decisionSha256, json.reading.runPinnedDecisionSha256], [sha256File(file), sha256File(dsFile)], "the summary shows both sha256s");
		assert.match(r.markdown, /^- gated run \(paid, clean, pinned; review R6\): no: this reading's decision/m);
		// Under the file it pinned, the run is gated by that file: report only, as pinned.
		const own = summarizeRun(join(tmp, "deepseek-0.7.0"), decision({ base: loadDecision(dsFile) }), { referenceRuns: tmp, decisionPath: dsFile, write: false }).json as { decisions: Array<{ verdict: string }>; gateStanding: string[] };
		assert.deepEqual(own.gateStanding, []);
		assert.equal(own.decisions[0].verdict, REPORT_ONLY_VERDICT);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
