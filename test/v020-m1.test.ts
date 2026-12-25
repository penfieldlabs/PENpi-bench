import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { armFailures, isConsequence, runReplantFiller } from "../src/armfail.ts";
import { buildBilling } from "../src/billing.ts";
import { parse, parseMaxSpendUsd } from "../src/cli.ts";
import { loadArms, loadDecision, loadModels, loadProfile } from "../src/config.ts";
import { estimate, estimateUnitUpperBound, modelSessionFillerTokens, simulateStockReplant } from "../src/estimate.ts";
import { MAX_RERUNS, readGate, selectReruns, type Trigger } from "../src/gate.ts";
import { hardFactRecord } from "../src/hard-facts.ts";
import { bwrapArgs, GUARD_REASON, toolGuardSource } from "../src/isolation.ts";
import { auditIsolation, namedPaths, readableFileNames } from "../src/isolation-audit.ts";
import { buildRepoFiles, renderReportSection } from "../src/repo.ts";
import { accumulateKeySpend, reconcileInterruptedUnits, settledUnitBudgetCharge, SpendBudget } from "../src/run.ts";
import { hasToken, scoreFact } from "../src/score.ts";
import {
	BILLING_AGGREGATE_GAP_FRACTION,
	BILLING_UNIT_FLAG_FRACTION,
	BILLING_UNIT_WARN_FRACTION,
	billingCompletenessReport,
	isPast2kToolOutputFact,
	summarizeArm,
	summarizeRun,
} from "../src/summarize.ts";
import { ANSWER_LINE, assertTaskProbeDisjointness, buildSession, type TaskSet } from "../src/taskgen.ts";
import { PIN_MIN_FACT_OFFSET, PIN_MIN_PROMPT_CHARS } from "../src/taskgen-pin.ts";
import { type FactProbeResult, type UnitResult, withStagedFile } from "../src/unit.ts";
import { makeRng, readJson, sha256File, writeJson } from "../src/util.ts";

const ROOT = join(import.meta.dirname, "..");

function stubFact(factId: string, exact: boolean, normalized = exact): FactProbeResult {
	return {
		id: `q_${factId}`,
		type: "fact",
		factId,
		kind: factId === "f09" ? "toolnum" : "file",
		expected: "VAL",
		reply: exact ? "ANSWER: VAL" : "ANSWER: WRONG",
		score: { exact, normalized, unknown: false, formatOk: true, answer: exact ? "VAL" : "WRONG" },
		recallCalls: 0,
		searchCalls: 0,
		searchChars: 0,
		searchMatches: 0,
		searchTokens: 0,
		searchHitsRecalled: 0,
		searches: [],
		recalls: [],
		searchTranscriptCalls: 0,
		transcriptBashSearches: 0,
		recalledChars: 0,
		recalledTokens: 0,
		retrievedTokens: 0,
		retrievalPath: "none",
		notesHadAnswer: false,
		notesReadable: false,
		answeredFromNotes: false,
		cuts: 0,
		retrievalCuts: 0,
		compactions: 0,
		retrievalCompactions: 0,
		notices: 0,
		notesWrites: 0,
		errors: [],
		timedOut: false,
		requestedTools: [],
		requests: 1,
		usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: 0.001, reasoning: 0 },
		summaryUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, reasoning: 0 },
		promptTokens: 100,
		latencyMs: 50,
		toolCalls: [],
	};
}

function stubUnit(overrides: Partial<UnitResult> = {}): UnitResult {
	return {
		unitId: "candidate_s01",
		runName: "test-run",
		arm: "candidate",
		armLabel: "Candidate",
		session: "s01",
		modelsConfig: "mock",
		modelRole: "primary",
		provider: "mock",
		model: "mock-model",
		planningWindow: 200000,
		pi: { name: "candidate", root: "/tmp/pi", commit: "abc", cli: "/tmp/pi/cli.js" },
		agentCommits: { candidate: "abc" },
		tasksetSha256: "0000",
		repo: { treeHash: "1111" },
		engine: null,
		startedAt: "2026-12-19T00:00:00.000Z",
		endedAt: "2026-12-19T00:01:00.000Z",
		wallMs: 60000,
		interactiveWallMs: 52000,
		billingLookupMs: 8000,
		totalUnitWallMs: 60000,
		valid: true,
		invalidReasons: [],
		warnings: [],
		state: {},
		filler: {
			target: 3,
			stepsRun: 35,
			targetReached: true,
			eventKind: "cuts",
			eventsAtEnd: 5,
		},
		events: {
			cuts: 5,
			compactions: 0,
			compactionsFailed: 0,
			notices: 0,
			notesWrites: 0,
			notesWritesAfterNotice: 0,
			noticeCycles: 0,
			noticeCyclesWithNotes: 0,
			byPhase: {},
		},
		steps: [],
		probes: [stubFact("f01", true), stubFact("f07", true), stubFact("f09", false, true)],
		totals: {
			requests: 10,
			usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: 0.01, reasoning: 0 },
			summaryUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, reasoning: 0 },
			promptTokens: 1000,
			costUsd: 0.01,
			piCostUsd: 0.01,
			costSource: "pi-computed",
			byPhase: { filler: { requests: 5, promptTokens: 500, output: 50, costUsd: 0.005, piCostUsd: 0.005, wallMs: 5000 } },
		},
		...overrides,
	};
}

test("v0.2.0 M1-2: buildSession defaults to version 2 (no f05 leakage) while explicit version 1 is preserved", () => {
	const sDefault = buildSession(makeRng("m1-default-seed"), 0);
	const sV2 = buildSession(makeRng("m1-default-seed"), 0, 2);
	const sV1 = buildSession(makeRng("m1-default-seed"), 0, 1);

	const banned = sDefault.facts.find((f) => f.id === "f05")!.value;
	const t2Default = sDefault.probes.find((p) => p.id === "t2")!;
	const t2V2 = sV2.probes.find((p) => p.id === "t2")!;
	const t2V1 = sV1.probes.find((p) => p.id === "t2")!;

	assert.equal(t2Default.prompt, t2V2.prompt, "default buildSession matches explicit version 2");
	assert.equal(t2Default.prompt.includes(`vendor/${banned}.js`), false, "default buildSession does not leak f05");
	assert.equal(t2V1.prompt.includes(`vendor/${banned}.js`), true, "explicit version 1 preserves legacy tip");
});

test("v0.2.0 M1-3: runReplantFiller executes matched pre/post replant step counts and verifies replantAfterEvents", async () => {
	const steps = Array.from({ length: 60 }, (_, i) => ({ id: `w${String(i + 1).padStart(3, "0")}` }));

	// Zero events fails replantAfterEvents >= 2
	const shortfall = await runReplantFiller({
		steps,
		target: 5,
		replantAfterEvents: 2,
		fixedPreSteps: 20,
		fixedPostSteps: 25,
		engineArm: true,
		run: async () => {},
		onReplant: async () => {
			throw new Error("should not replant on shortfall");
		},
		events: () => 0,
		failures: () => 0,
	});
	assert.equal(shortfall.replanted, false);
	assert.ok(shortfall.replantShortfall);
	assert.equal(shortfall.preStepsRun, 20);
	assert.equal(shortfall.postStepsRun, 0);

	// Matched pre/post replant with >= 2 pre-replant events
	let ran = 0;
	let events = 0;
	let replantCount = 0;
	let eventsAtReplant = -1;
	const matched = await runReplantFiller({
		steps,
		target: 5,
		replantAfterEvents: 2,
		fixedPreSteps: 20,
		fixedPostSteps: 25,
		engineArm: true,
		run: async () => {
			ran++;
			if (ran % 8 === 0) events++;
		},
		onReplant: async (ev) => {
			replantCount++;
			eventsAtReplant = ev;
		},
		events: () => events,
		failures: () => 0,
	});
	assert.equal(replantCount, 1, "replant executes exactly once");
	assert.equal(eventsAtReplant, 2, "replant happened after >= 2 pre-replant events");
	assert.equal(matched.preStepsRun, 20);
	assert.equal(matched.postStepsRun, 25);
	assert.equal(matched.stepsRun, 45);
	assert.equal(matched.replanted, true);
	assert.equal(matched.replantShortfall, undefined);

	// allowNoEviction mode (replantAfterEvents: 0) succeeds with 0 events
	let noEvictReplanted = false;
	const noEvict = await runReplantFiller({
		steps,
		target: 5,
		replantAfterEvents: 0,
		fixedPreSteps: 5,
		fixedPostSteps: 7,
		engineArm: false,
		run: async () => {},
		onReplant: async () => {
			noEvictReplanted = true;
		},
		events: () => 0,
		failures: () => 0,
	});
	assert.equal(noEvictReplanted, true);
	assert.equal(noEvict.preStepsRun, 5);
	assert.equal(noEvict.postStepsRun, 7);
	assert.equal(noEvict.replanted, true);
	assert.equal(noEvict.replantShortfall, undefined);
});

test("v0.2.0 M1-4: scaled gateLimits override legacy 4-session MAX_RERUNS / MAX_LEFT_OUT / TESTABILITY_MAX", () => {
	const decision = loadDecision(join(ROOT, "configs/decision-0200-v3-scaled.json"));
	assert.deepEqual(decision.gateLimits, {
		maxReruns: 12,
		maxLeftOut: { v2: 3, "v3-hard": 2, "v3-twostep-r2": 2 },
		testabilityMax: 24,
		countLine: 8,
		ceilingMisses: 2,
		t1CeilingNotCompliant: 2,
	});
	assert.ok(decision.noisyBaseline?.notApplicable?.b, "decision-0200-v3-scaled marks noisyBaseline (b) notApplicable");

	const mkTrigger = (i: number): Trigger => ({
		taskset: "v3-hard",
		session: `s${String(i + 1).padStart(2, "0")}`,
		state: "kept",
		candidateMisses: [{ set: "retrieval", probe: "q01", item: "h01", class: "wrong" }],
		referenceMisses: [],
		weight: 1,
	});
	const ten = Array.from({ length: 10 }, (_, i) => mkTrigger(i));
	const legacy = selectReruns(ten);
	assert.equal(legacy.rerun.length, MAX_RERUNS);
	assert.equal(legacy.notRead.length, 4);

	const scaled = selectReruns(ten, decision.gateLimits!.maxReruns);
	assert.equal(scaled.rerun.length, 10);
	assert.equal(scaled.notRead.length, 0);

	// readGate exposes active limits on GateReading
	const g = readGate({
		first: new Map(),
		rerun: new Map(),
		retry: new Map(),
		stopped: [],
		decision,
		benchRoot: ROOT,
		taskSets: ["v3-hard"],
	});
	assert.equal(g.limits.maxReruns, 12);
	assert.equal(g.limits.testabilityMax, 24);
	assert.equal(g.limits.maxLeftOut["v3-hard"], 2);
	assert.equal(g.limits.countLine, 8);
	assert.equal(g.limits.ceilingMisses, 2);
	assert.equal(g.limits.t1CeilingNotCompliant, 2);
});

test("v0.2.0 M1-5 & M1-8: summarizeArm stratifies within_2k vs past_2k (f09) and separates interactiveWallMs from billingLookupMs", () => {
	const u1 = stubUnit({ session: "s01", wallMs: 60000, interactiveWallMs: 50000, billingLookupMs: 10000 });
	// Legacy unit without interactiveWallMs/billingLookupMs falls back cleanly
	const u2 = stubUnit({
		session: "s02",
		wallMs: 40000,
		interactiveWallMs: undefined,
		billingLookupMs: undefined,
		probes: [stubFact("f01", true), stubFact("f07", false, false), stubFact("f09", true, true)],
	});
	const sum = summarizeArm("candidate", [u1, u2], 1.96);
	assert.equal(sum.byTruncation.within2k.exact.k, 3);
	assert.equal(sum.byTruncation.within2k.exact.n, 4);
	assert.equal(sum.byTruncation.past2k.exact.k, 1);
	assert.equal(sum.byTruncation.past2k.exact.n, 2);
	assert.equal(sum.byTruncation.past2k.normalized.k, 2);
	assert.equal(sum.byTruncation.past2k.normalized.n, 2);

	assert.equal(sum.unitWallMs.mean, 50000);
	assert.equal(sum.interactiveWallMs.mean, 45000);
	assert.equal(sum.billingLookupMs.mean, 5000);
});

test("v0.2.0 M1-8: billingCompletenessReport flags per-unit >5% warn, >15% cost-flag, and aggregate >3% USD gap", () => {
	assert.equal(BILLING_UNIT_WARN_FRACTION, 0.05);
	assert.equal(BILLING_UNIT_FLAG_FRACTION, 0.15);
	assert.equal(BILLING_AGGREGATE_GAP_FRACTION, 0.03);

	const mkBilled = (session: string, withGenerationId: number, missingCount: number, billedUsd: number) =>
		stubUnit({
			unitId: `candidate_${session}`,
			session,
			totals: {
				...stubUnit().totals,
				costUsd: billedUsd,
				costSource: "billed",
				billing: {
					source: "openrouter-generation",
					requests: withGenerationId,
					withGenerationId,
					found: withGenerationId - missingCount,
					missing: Array.from({ length: missingCount }, (_, i) => `gen-${i}`),
					lookupErrors: [],
					complete: missingCount === 0,
					billedUsd,
					providers: { "Pearl Research": withGenerationId - missingCount },
					noProvider: [],
					endpoints: { "ep-1": withGenerationId - missingCount },
					offPin: [],
					refused: [],
					byStep: {},
					tokens: { input: 1000, cacheRead: 0, output: 100, reasoning: 0 },
				},
			},
		});

	// Clean: 1/50 missing (2% <= 5%), aggregate gap 1% <= 3%
	const clean = billingCompletenessReport([mkBilled("s01", 50, 1, 0.99)], 1.0);
	assert.equal(clean.unitWarnings.length, 0);
	assert.equal(clean.costFlaggedUnits.length, 0);
	assert.equal(clean.aggregateGapFlagged, false);
	assert.equal(clean.costComparisonFlagged, false);

	// Per-unit warning (>5%, <=15%): 5/50 = 10%
	const warnOnly = billingCompletenessReport([mkBilled("s01", 50, 5, 1.0)], 1.0);
	assert.equal(warnOnly.unitWarnings.length, 1);
	assert.equal(warnOnly.costFlaggedUnits.length, 0);
	assert.equal(warnOnly.costComparisonFlagged, false);

	// Per-unit cost flag (>15%): 8/50 = 16%
	const unitFlag = billingCompletenessReport([mkBilled("s01", 50, 8, 1.0)], 1.0);
	assert.equal(unitFlag.unitWarnings.length, 1);
	assert.equal(unitFlag.costFlaggedUnits.length, 1);
	assert.equal(unitFlag.costComparisonFlagged, true);

	// Aggregate gap flag (>3%): |1.00 - 0.95| / 1.00 = 5% > 3%
	const aggFlag = billingCompletenessReport([mkBilled("s01", 50, 0, 0.95)], 1.0);
	assert.equal(aggFlag.unitWarnings.length, 0);
	assert.equal(aggFlag.aggregateGapFlagged, true);
	assert.equal(aggFlag.costComparisonFlagged, true);
});

test("v0.2.0 M1-8: SpendBudget enforces worker-shared reservations and resume-time spend cap", () => {
	// Concurrent pre-unit reservations prevent overshoot
	const b = new SpendBudget(0.5, 0.3);
	const r1 = b.tryReserve();
	assert.equal(r1.ok, true);
	// Second concurrent worker would put reserved at 0.60 > 0.50 -> blocked before starting!
	const r2 = b.tryReserve();
	assert.equal(r2.ok, false);
	if (r1.ok) b.release(r1.id, 0.2);
	// Now spent=0.20, running mean=0.20 -> projected 0.40 <= 0.50 -> allowed
	const r3 = b.tryReserve();
	assert.equal(r3.ok, true);

	// Resumed run already at/over cap stops immediately before starting any new unit
	const resumed = new SpendBudget(1.0, 0.25);
	resumed.recordResumed(0.6);
	resumed.recordResumed(0.45);
	assert.ok(resumed.capReason(), "resumed spend >= cap reports capReason");
	assert.equal(resumed.tryReserve().ok, false, "resumed run past cap refuses new unit reservation");
});

test("v0.2.0 M1-8: withStagedFile removes staged file in finally even when step throws", async () => {
	const dir = mkdtempSync(join(tmpdir(), "penpi-stage-test-"));
	try {
		const stage = { file: "nonce.next", content: "12345678\n" };
		let unusedCalled = false;
		await assert.rejects(
			() =>
				withStagedFile(
					dir,
					stage,
					async () => {
						assert.equal(existsSync(join(dir, stage.file)), true);
						throw new Error("boom");
					},
					() => {
						unusedCalled = true;
					},
				),
			/boom/,
		);
		assert.equal(existsSync(join(dir, stage.file)), false, "staged file removed in finally on error");
		assert.equal(unusedCalled, false, "onUnused not fired when step threw");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v0.2.0 M1-8: auditIsolation fails closed with auditError when session file cannot be read", () => {
	const dir = mkdtempSync(join(tmpdir(), "penpi-iso-failclosed-"));
	try {
		const missing = join(dir, "does-not-exist.jsonl");
		const res = auditIsolation(missing, { sessionsDir: dir, agentDir: dir, unitFiles: [] }, []);
		assert.ok(res.auditError, "auditError is populated on unreadable session file");
		assert.match(res.auditError!, /could not read session file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v0.2.0 M1-5 & M1-6: pin-pressure taskset (n=10) & held-out v3 tasksets enforce disjointness and pin-pressure placement", () => {
	const pin = readJson<TaskSet>(join(ROOT, "taskset/taskset-pin-pressure-0200.json"));
	assert.equal(pin.sessions.length, 10);
	assertTaskProbeDisjointness(pin);
	for (const s of pin.sessions) {
		const pinFacts = s.facts.filter((f) => f.id.startsWith("u0"));
		assert.equal(pinFacts.length, 6);
		let midCount = 0;
		for (const f of pinFacts) {
			const idx = s.plant.findIndex((p) => p.id === f.plantStep);
			assert.ok(idx >= 0);
			const prompt = s.plant[idx].prompt;
			assert.ok(prompt.length >= PIN_MIN_PROMPT_CHARS, `${s.id} ${f.id} prompt >= 2000 chars`);
			assert.ok(prompt.indexOf(f.value) >= PIN_MIN_FACT_OFFSET, `${s.id} ${f.id} placed past char 1000 (> POINTER_CHARS=200)`);
			if (idx >= 4) midCount++;
		}
		assert.ok(midCount >= 4, `${s.id} has >= 4 mid-session user-stated turns`);
	}

	const v3Hard = readJson<TaskSet>(join(ROOT, "taskset/taskset-v3-hard-0200-heldout.json"));
	assert.equal(v3Hard.sessions.length, 20);
	assertTaskProbeDisjointness(v3Hard);

	const v3Twostep = readJson<TaskSet>(join(ROOT, "taskset/taskset-v3-twostep-r2-0200-heldout.json"));
	assert.equal(v3Twostep.sessions.length, 20);
	assertTaskProbeDisjointness(v3Twostep);

	// Overlapping synthetic taskset is rejected by assertTaskProbeDisjointness
	const bad = structuredClone(pin);
	const firstFactProbe = bad.sessions[0].probes.find((p) => p.type === "fact")!;
	if (firstFactProbe.type === "fact") firstFactProbe.factId = "f04";
	assert.throws(() => assertTaskProbeDisjointness(bad), /overlap post-task recall probes: f04/);
});

test("v0.2.0 M1-7: arms-0200.json defines stock-1m with allowNoEviction: true and all four 0.2.0 profiles load with verified hashes", () => {
	const arms = loadArms(join(ROOT, "configs/arms-0200.json"));
	const stock1m = arms.arms.find((a) => a.id === "stock-1m");
	assert.ok(stock1m, "stock-1m arm exists");
	assert.equal(stock1m.allowNoEviction, true);
	assert.equal(stock1m.modelRole, "long");

	const profileNames = [
		"penpi-0200-v3-hard.json",
		"penpi-0200-v3-twostep-r2.json",
		"penpi-0200-pin-pressure.json",
		"penpi-0200-stock1m.json",
	];
	for (const name of profileNames) {
		const pPath = join(ROOT, "configs/profiles", name);
		const p = loadProfile(pPath, ROOT);
		assert.equal(p.agents.stock.commit, "23b38e60d3506a7fefc2b31db65e680f4d7a8350");
		assert.equal(p.agents.candidate.commit, "bdc24d3b2be5b9ce5848386b0cca1bdaa9a2b7cb");
		assert.equal(sha256File(p.paths.decision), p.decisionSha256, `${name}: decisionSha256 matches file`);
		assert.equal(sha256File(p.paths.taskset), p.taskset.sha256, `${name}: taskset sha256 matches file`);
		// Validate decision file parses cleanly
		loadDecision(p.paths.decision);
	}

	const pHard = loadProfile(join(ROOT, "configs/profiles/penpi-0200-v3-hard.json"), ROOT);
	assert.equal(pHard.fixedPreReplantSteps, 34);
	assert.equal(pHard.fixedPostReplantSteps, 40);
	assert.equal(pHard.minFillerEvents, 5);

	const pTwostep = loadProfile(join(ROOT, "configs/profiles/penpi-0200-v3-twostep-r2.json"), ROOT);
	assert.equal(pTwostep.fixedPreReplantSteps, 34);
	assert.equal(pTwostep.fixedPostReplantSteps, 40);
	assert.equal(pTwostep.minFillerEvents, 5);

	const pStock1m = loadProfile(join(ROOT, "configs/profiles/penpi-0200-stock1m.json"), ROOT);
	assert.deepEqual(pStock1m.armIds, ["stock", "stock-1m", "candidate"]);
	assert.equal(pStock1m.fixedFillerSteps, 35);
	assert.equal(pStock1m.taskset.path, "taskset/taskset-v2-0200-stock1m.json");
});

test("v0.2.0 P0-1: calibrated replant steps (34+40, minFillerEvents=5) clear pre>=2, post>=3, total>=5 on all 20+20 modeled held-out stock 200k sessions", () => {
	const pHard = loadProfile(join(ROOT, "configs/profiles/penpi-0200-v3-hard.json"), ROOT);
	const pTwostep = loadProfile(join(ROOT, "configs/profiles/penpi-0200-v3-twostep-r2.json"), ROOT);
	for (const [label, prof] of [
		["v3-hard", pHard],
		["v3-twostep-r2", pTwostep],
	] as const) {
		const ts = readJson<TaskSet>(prof.paths.taskset);
		assert.equal(ts.sessions.length, 20);
		const needed = prof.fixedPreReplantSteps! + prof.fixedPostReplantSteps!;
		for (const s of ts.sessions) {
			const baseOuts = modelSessionFillerTokens(s, needed);
			for (const scale of [1.0, 0.9, 0.85]) {
				const scaledOuts = baseOuts.map((t) => Math.round(t * scale));
				const sim = simulateStockReplant(scaledOuts, 200_000, prof.fixedPreReplantSteps!, prof.fixedPostReplantSteps!);
				assert.ok(sim.preEvents >= 2, `${label}/${s.id} (scale ${scale}): preEvents ${sim.preEvents} < 2`);
				assert.ok(sim.postEvents >= 3, `${label}/${s.id} (scale ${scale}): postEvents ${sim.postEvents} < 3`);
				assert.ok(sim.totalEvents >= prof.minFillerEvents!, `${label}/${s.id} (scale ${scale}): totalEvents ${sim.totalEvents} < ${prof.minFillerEvents}`);
			}
		}
	}
});

test("v0.2.0 P0-2: auditIsolation fails closed on corrupt JSONL and empty session files, and summarize renders auditError in ## Isolation", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-p02-iso-"));
	try {
		// 1. Corrupt trailing JSONL line sets auditError AND still catches earlier leaks
		const corruptFile = join(d, "corrupt.jsonl");
		writeFileSync(
			corruptFile,
			[
				JSON.stringify({ type: "session", id: "sid-p02" }),
				JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "Probe" }] } }),
				JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat x" } }] } }),
				JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: '{"type":"message","id":"ab12cd34","parentId":null}' }] } }),
				'{"type":"message","truncated',
			].join("\n"),
		);
		const corruptAudit = auditIsolation(corruptFile, { sessionsDir: d, agentDir: d, unitFiles: [] }, [{ id: "q1", prompt: "Probe" }]);
		assert.ok(corruptAudit.auditError, "corrupt JSONL line sets auditError");
		assert.match(corruptAudit.auditError!, /1 corrupt JSONL line/);
		assert.ok(corruptAudit.leaks.length > 0, "earlier leak before corrupt line is still caught");

		// 2. Empty session file sets auditError
		const emptyFile = join(d, "empty.jsonl");
		writeFileSync(emptyFile, "");
		const emptyAudit = auditIsolation(emptyFile, { sessionsDir: d, agentDir: d, unitFiles: [] }, []);
		assert.ok(emptyAudit.auditError, "empty session file sets auditError");
		assert.match(emptyAudit.auditError!, /empty/);

		// 3. summarizeRun renders auditError explicitly inside ## Isolation
		const runDir = join(d, "run");
		mkdirSync(join(runDir, "units/candidate/s01"), { recursive: true });
		writeJson(join(runDir, "run.json"), { runName: "iso-render", mock: true, armOrder: ["candidate"], sessions: ["s01"] });
		writeJson(
			join(runDir, "units/candidate/s01/result.json"),
			stubUnit({
				valid: false,
				invalidReasons: ["isolation audit failed: session file missing or not a regular file (none)"],
				isolation: { attempts: [], leaks: [], valueSeen: [], auditError: "session file missing or not a regular file (none)" },
			}),
		);
		const decision = loadDecision(join(ROOT, "configs/decision.json"));
		const { markdown } = summarizeRun(runDir, decision, { write: false });
		assert.match(markdown, /## Isolation[\s\S]*audit error: candidate s01: session file missing or not a regular file/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.2.0 P0-3: readGate derives engine presence from unit results so stock-1m never trips testability or REFERENCE DRIFT", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-p03-gate-"));
	try {
		const tsPath = join(ROOT, "taskset/taskset-v2.json");
		const ts = readJson<TaskSet>(tsPath);
		const decisionPath = join(ROOT, "configs/decision-0200-stock1m.json");
		const decision = loadDecision(decisionPath);
		const decSha = sha256File(decisionPath);
		const runDir = join(d, "v2");
		const sids = ["s01", "s02", "s03"];
		writeJson(join(runDir, "run.json"), {
			runName: "stock1m-gate",
			startedAt: "2026-12-19T00:00:00.000Z",
			finishedAt: "2026-12-19T01:00:00.000Z",
			mock: false,
			billing: { upstream: "https://openrouter.ai/api/v1", provider: "Pearl Research" },
			benchUncommittedChanges: 0,
			decisionSha256: decSha,
			taskset: "taskset/taskset-v2.json",
			tasksetSha256: sha256File(tsPath),
			sessions: sids,
			profileSessions: sids,
			subset: false,
			agents: { stock: { commit: "23b3", pinned: "23b3" }, candidate: { commit: "bdc2", pinned: "bdc2" } },
		});
		for (const sid of sids) {
			const sess = ts.sessions.find((x) => x.id === sid)!;
			const factProbes = sess.probes.filter((p) => p.type === "fact").map((p) =>
				stubFact(p.factId, true, true),
			);
			const stockProbes = sess.probes.filter((p) => p.type === "fact").map((p, idx) =>
				stubFact(p.factId, idx >= 4, idx >= 4), // 4 misses per session -> 12 misses (> DRIFT.factMisses=3) AND 4 observed exact w/ no context tool call -> 12 (> TESTABILITY_MAX=8)
			);
			mkdirSync(join(runDir, "units/candidate", sid), { recursive: true });
			mkdirSync(join(runDir, "units/stock-1m", sid), { recursive: true });
			writeJson(
				join(runDir, "units/candidate", sid, "result.json"),
				stubUnit({
					arm: "candidate",
					session: sid,
					engine: { builtin: true, path: "engine-only.ts", sha256Before: "a", options: {}, noticeExpected: null, limits: [], activeTools: [], silentTruncations: 0 },
					probes: factProbes.map((fp) => ({ ...fp, searchCalls: 1 })),
				}),
			);
			writeJson(
				join(runDir, "units/stock-1m", sid, "result.json"),
				stubUnit({
					arm: "stock-1m",
					session: sid,
					engine: null,
					probes: stockProbes,
				}),
			);
		}
		const g = readGate({
			first: new Map([["v2", runDir]]),
			rerun: new Map(),
			retry: new Map(),
			stopped: [],
			decision,
			decisionSha256: decSha,
			benchRoot: ROOT,
			candidateArm: "candidate",
			baselineArm: "stock-1m",
			taskSets: ["v2"],
		});
		assert.equal(g.testability["stock-1m"].trips, false, "stock-1m (engine: null) must NOT trip testability");
		assert.equal(g.drift.trips, false, "stock-1m (engine: null) must NOT trip REFERENCE DRIFT");
		assert.match(g.drift.reads, /baseline has no context engine/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.2.0 P1-4 & P2-11: taskset-v2-0200-stock1m is v2 (no f05 leak), n=15, disjoint, and pin-pressure uses ANSWER_LINE", () => {
	const ts = readJson<TaskSet>(join(ROOT, "taskset/taskset-v2-0200-stock1m.json"));
	assert.equal(ts.version, 2);
	assert.equal(ts.sessions.length, 15);
	assertTaskProbeDisjointness(ts);
	for (const s of ts.sessions) {
		const banned = s.facts.find((f) => f.id === "f05")!.value;
		const t2 = s.probes.find((p) => p.type === "task" && p.id === "t2")!;
		assert.equal(t2.prompt.includes(`vendor/${banned}.js`), false, `${s.id}: t2 must not leak f05`);
	}
	const pin = readJson<TaskSet>(join(ROOT, "taskset/taskset-pin-pressure-0200.json"));
	assert.equal(pin.answerFormat, ANSWER_LINE);
});

test("v0.2.0 P1-5: accumulateKeySpend preserves resume segments, flags negative deltas as anomalous, and billingCompletenessReport handles incomplete/anomalous", () => {
	// Segment 1 (initial run): 10.00 -> 10.50 (+0.50)
	const seg1 = accumulateKeySpend(undefined, 10.0, 10.5);
	assert.equal(seg1.segments.length, 1);
	assert.equal(seg1.incomplete, false);
	assert.equal(seg1.anomalous, false);
	assert.ok(Math.abs(seg1.deltaUsd! - 0.5) < 1e-9);

	// Segment 2 (--resume): 10.50 -> 11.00 (+0.50) => cumulative 1.00
	const seg2 = accumulateKeySpend(seg1, 10.5, 11.0);
	assert.equal(seg2.segments.length, 2);
	assert.equal(seg2.incomplete, false);
	assert.equal(seg2.anomalous, false);
	assert.ok(Math.abs(seg2.deltaUsd! - 1.0) < 1e-9);

	// Missing reading in resumed segment marks incomplete: true and deltaUsd: null
	const inc = accumulateKeySpend(seg1, 10.5, undefined);
	assert.equal(inc.incomplete, true);
	assert.equal(inc.deltaUsd, null);
	const incRep = billingCompletenessReport([stubUnit()], inc);
	assert.equal(incRep.aggregateIncomplete, true);
	assert.equal(incRep.aggregateGapFraction, null);
	assert.equal(incRep.aggregateGapFlagged, false);

	// Negative delta (endUsd < startUsd) marks anomalous: true instead of clamping to 0
	const anom = accumulateKeySpend(undefined, 10.5, 10.2);
	assert.equal(anom.anomalous, true);
	assert.ok(anom.deltaUsd! < 0);
	const anomRep = billingCompletenessReport([stubUnit()], anom);
	assert.equal(anomRep.aggregateAnomalous, true);
	assert.equal(anomRep.costComparisonFlagged, true);
});

test("v0.2.0 P1-6: SpendBudget validates maxSpendUsd, supports cancel() without polluting mean, ignores double release, and wakes waiters", async () => {
	assert.throws(() => new SpendBudget(-1), /finite number >= 0/);
	assert.throws(() => new SpendBudget(Number.NaN), /finite number >= 0/);
	assert.throws(() => new SpendBudget(Number.POSITIVE_INFINITY), /finite number >= 0/);

	const b = new SpendBudget(0.5, 0.3);
	const r1 = b.tryReserve();
	assert.equal(r1.ok, true);
	if (!r1.ok) return;
	// Waiter blocks until reservation settles
	let woke = false;
	const waitP = b.waitForSettlement().then(() => {
		woke = true;
	});
	await Promise.resolve();
	assert.equal(woke, false, "waiter does not resolve while reservation is active");

	// cancel() frees reservation without incrementing completedCount or distorting estimatePerUnit()
	b.cancel(r1.id);
	await waitP;
	assert.equal(woke, true, "cancel() wakes waiting workers");
	assert.equal(b.reserved, 0);
	assert.equal(b.estimatePerUnit(), 0.3, "cancel() does not alter initial running estimate");

	// Double release() is a no-op
	const r2 = b.tryReserve();
	assert.equal(r2.ok, true);
	if (!r2.ok) return;
	b.release(r2.id, 0.2);
	b.release(r2.id, 0.2);
	assert.equal(b.spent, 0.2);
	assert.equal(b.estimatePerUnit(), 0.2);
});

test("v0.2.0 P1-7 & P1-8: fixedFloor validation rejects missing fields on non-null reference, and byTruncation classifies f09/h03/h06 as past2k", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-p17-dec-"));
	try {
		const validDec = readJson<Record<string, unknown>>(join(ROOT, "configs/decision-0200-v3-scaled.json"));
		const badPath = join(d, "bad-decision.json");
		writeJson(badPath, {
			...validDec,
			fixedFloor: {
				reference: { run: "r", summarySha256: "a".repeat(64), arm: "candidate", why: "x" },
			},
		});
		assert.throws(() => loadDecision(badPath), /requires numeric factPoints/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}

	assert.equal(isPast2kToolOutputFact(stubFact("f09", true)), true);
	assert.equal(isPast2kToolOutputFact(stubFact("h03", true)), true);
	assert.equal(isPast2kToolOutputFact(stubFact("h06", true)), true);
	assert.equal(isPast2kToolOutputFact(stubFact("u01", true)), false);
	assert.equal(isPast2kToolOutputFact(stubFact("h01", true)), false);

	const v3Unit = stubUnit({
		probes: [stubFact("h01", true), stubFact("h03", false, true), stubFact("h06", true, true), stubFact("u01", true)],
	});
	const s = summarizeArm("candidate", [v3Unit], 1.96);
	assert.equal(s.byTruncation.past2k.exact.k, 1);
	assert.equal(s.byTruncation.past2k.exact.n, 2);
	assert.equal(s.byTruncation.past2k.normalized.k, 2);
	assert.equal(s.byTruncation.within2k.exact.k, 2);
	assert.equal(s.byTruncation.within2k.exact.n, 2);
});

test("v0.2.0 readiness: estimate honors fixedFillerSteps, replant fixed schedules, and allowNoEviction without literal BILLED_FACTOR", () => {
	const stock1mProfile = loadProfile(join(ROOT, "configs/profiles/penpi-0200-stock1m.json"), ROOT);
	const out1m = estimate({
		arms: loadArms(stock1mProfile.paths.arms),
		models: loadModels(stock1mProfile.paths.models),
		armIds: stock1mProfile.armIds,
		tasksetPath: stock1mProfile.paths.taskset,
		measurementsPath: join(ROOT, "taskset/measurements.json"),
		sessions: "smoke",
		secondsPerRequest: 6,
		cacheHit: 0.85,
		fixedFillerSteps: stock1mProfile.fixedFillerSteps,
		minFillerEvents: stock1mProfile.minFillerEvents,
	});
	assert.equal(out1m.includes("${BILLED_FACTOR}"), false, "header interpolates BILLED_FACTOR");
	assert.match(out1m, /\| stock-1m \| 1,048,576 \| 35\.0 \|/, "stock-1m simulates 35.0 fixed filler steps, not 120");
	assert.match(out1m, /\| candidate \| 200,000 \| 35\.0 \|/, "candidate simulates 35.0 fixed filler steps");
	assert.match(out1m, /\| stock-1m \|.*\| 3\/3 \| none \| n\/a \|.*\(simulated\) \|/, "stock-1m allowNoEviction reaches 3/3 and uses simulated budget");

	const v3Profile = loadProfile(join(ROOT, "configs/profiles/penpi-0200-v3-hard.json"), ROOT);
	const outV3 = estimate({
		arms: loadArms(v3Profile.paths.arms),
		models: loadModels(v3Profile.paths.models),
		armIds: v3Profile.armIds,
		tasksetPath: v3Profile.paths.taskset,
		measurementsPath: join(ROOT, "taskset/measurements.json"),
		sessions: "s01,s02",
		secondsPerRequest: 6,
		cacheHit: 0.85,
		fixedPreReplantSteps: v3Profile.fixedPreReplantSteps,
		fixedPostReplantSteps: v3Profile.fixedPostReplantSteps,
		minFillerEvents: v3Profile.minFillerEvents,
	});
	assert.match(outV3, /\| stock \| 200,000 \| 74\.0 \|/, "v3-hard simulates 34+40=74 fixed filler steps for stock");
	assert.match(outV3, /\| candidate \| 200,000 \| 74\.0 \|/, "v3-hard simulates 34+40=74 fixed filler steps for candidate");
	assert.match(outV3, /Filler token basis: modeled from taskset repo\/filler specs/, "unmatched tree hashes report modeled basis");
});

test("v0.2.0 readiness: SpendBudget ignores $0 resumed/released units when computing running per-unit estimate", () => {
	const b = new SpendBudget(1.0, 0.3);
	b.recordResumed(0);
	assert.equal(b.estimatePerUnit(), 0.3, "$0 resumed unit does not collapse initial reserve");
	const r1 = b.tryReserve();
	assert.equal(r1.ok, true);
	if (!r1.ok) return;
	b.release(r1.id, 0);
	assert.equal(b.estimatePerUnit(), 0.3, "$0 failed release does not collapse estimate to $0");
	const r2 = b.tryReserve();
	assert.equal(r2.ok, true);
	if (!r2.ok) return;
	b.release(r2.id, 0.25);
	assert.equal(b.estimatePerUnit(), 0.25, "positive settled unit updates running mean");
});

test("v0.2.0 readiness: toolGuardSource blocks nested PATH_KEYS, bwrapArgs emits roBindPairs, and isolation-audit rejects backslash/glob/colon bypasses", async () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-iso-ready-"));
	try {
		const sessions = join(d, "sessions");
		mkdirSync(sessions);
		const guardFile = join(d, "guard.mjs");
		writeFileSync(guardFile, toolGuardSource([sessions]));
		const mod = (await import(`file://${guardFile}`)) as { default: (pi: { on: (ev: string, fn: (e: unknown, ctx: { cwd: string }) => unknown) => void }) => void };
		let handler: ((e: unknown, ctx: { cwd: string }) => unknown) | undefined;
		mod.default({ on: (_ev, fn) => { handler = fn; } });
		assert.ok(handler);
		const blockedNested = handler!({ toolName: "custom_tool", input: { opts: { target: join(sessions, "s.jsonl") } } }, { cwd: d }) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedNested?.block, true);
		assert.equal(blockedNested?.reason, GUARD_REASON);
		const allowedNonPath = handler!({ toolName: "custom_tool", input: { note: join(sessions, "s.jsonl") } }, { cwd: d });
		assert.equal(allowedNonPath, undefined, "non-path key string is not falsely blocked");

		const bargs = bwrapArgs({ rw: [], ro: ["/opt/agent"], roBindPairs: [["/dev/null", "/opt/agent/.git"]], hide: [], cwd: "/" });
		const idx = bargs.indexOf("/dev/null");
		assert.ok(idx > 0 && bargs[idx - 1] === "--ro-bind" && bargs[idx + 1] === "/opt/agent/.git", "roBindPairs emits --ro-bind src dst");

		const roots = { repo: "/s/u/repo", scratch: "/s/u", home: "/r/u/home" };
		assert.deepEqual(namedPaths("cat /o\\pt/secret \\/opt/secret2", roots), ["/opt/secret", "/opt/secret2"]);

		// Verify truncated ../../../../usr/$x is NOT exempted by SYSTEM_DIRS and colon-only / .internal prefixes do not bypass inReadable
		const sf = join(d, "sess.jsonl");
		const steps = [{ id: "q01", prompt: "Probe?" }];
		const mkLog = (cmd: string, out: string) =>
			[
				{ type: "session", version: 3, id: "sid" },
				{ type: "message", message: { role: "user", content: steps[0].prompt } },
				{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: cmd } }] } },
				{ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: out } },
			]
				.map((x) => JSON.stringify(x))
				.join("\n");

		writeFileSync(sf, mkLog("cat ../../../../usr/$x", "SECRET-TOK-9981"));
		const globAudit = auditIsolation(sf, { sessionsDir: sessions, agentDir: join(d, "agent"), unitFiles: [], roots, readable: "SECRET-TOK-9981\n" }, steps, [{ id: "q01", expected: "SECRET-TOK-9981" }]);
		assert.equal(globAudit.valueSeen[0]?.reading, "leak", "truncated system path ../../../../usr/$x is flagged as readsOutside");

		writeFileSync(sf, mkLog("echo ok", "label:SECRET-TOK-9981\n.internal/secret.txt:1:SECRET-TOK-9981"));
		const colonAudit = auditIsolation(sf, { sessionsDir: sessions, agentDir: join(d, "agent"), unitFiles: [], roots, readable: "SECRET-TOK-9981\n" }, steps, [{ id: "q01", expected: "SECRET-TOK-9981" }]);
		assert.equal(colonAudit.valueSeen[0]?.reading, "leak", "non-path colon prefix and .internal prefix do not excuse orphan lines");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("SpendBudget blocks first-unit cap bypass and reserves realistic arm-aware no-cache upper bounds", () => {
	// $0.01 cap must refuse even the very first unit (no firstUnitAllowed bypass)
	const tiny = new SpendBudget(0.01, 0.25);
	const rTiny = tiny.tryReserve();
	assert.equal(rTiny.ok, false, "first unit whose reservation exceeds $0.01 cap is refused");

	// Realistic upper bounds for stock-1m (~$1.58) and candidate (~$0.63) prevent concurrent overshoot under $2.00 cap
	const prof = loadProfile(join(ROOT, "configs/profiles/penpi-0200-stock1m.json"), ROOT);
	const arms = loadArms(prof.paths.arms);
	const models = loadModels(prof.paths.models);
	const ts = readJson<TaskSet>(prof.paths.taskset);
	const s08 = ts.sessions.find((s) => s.id === "s08")!;
	const arm1m = arms.arms.find((a) => a.id === "stock-1m")!;
	const armCand = arms.arms.find((a) => a.id === "candidate")!;
	const ub1m = estimateUnitUpperBound(arm1m, models, s08, { fixedFillerSteps: prof.fixedFillerSteps });
	const ubCand = estimateUnitUpperBound(armCand, models, s08, { fixedFillerSteps: prof.fixedFillerSteps });
	assert.ok(ub1m > 1.2, `stock-1m upper bound (${ub1m.toFixed(2)}) reflects no-cache ceiling`);
	assert.ok(ubCand > 0.4, `candidate upper bound (${ubCand.toFixed(2)}) reflects no-cache ceiling`);

	const cap2 = new SpendBudget(2.0);
	const first = cap2.tryReserve(ub1m, "stock-1m");
	assert.equal(first.ok, true, "stock-1m fits inside $2.00 cap alone");
	const concurrent = cap2.tryReserve(ubCand, "candidate");
	assert.equal(concurrent.ok, false, "second concurrent worker is held back while stock-1m + candidate upper bounds exceed $2.00");
	if (first.ok) cap2.release(first.id, 0.3, { armId: "stock-1m" });
	const afterSettle = cap2.tryReserve(ubCand, "candidate");
	assert.equal(afterSettle.ok, true, "after stock-1m settles at $0.30, candidate fits safely within $2.00");
});

test("Incomplete billing (including missing total_cost) fails closed on SpendBudget and halts further admission", () => {
	// Generation record without numeric total_cost must NOT report complete: true
	const b = buildBilling(
		[{ startedAt: 1, method: "POST", path: "/chat/completions", status: 200, generationId: "gen-nocost" }],
		{ found: new Map([["gen-nocost", { id: "gen-nocost", provider_name: "Pearl Research" }]]), missing: [], errors: [] },
		[],
		"Pearl Research",
	);
	assert.equal(b.found, 0);
	assert.equal(b.complete, false);
	assert.deepEqual(b.missing, ["gen-nocost"]);

	// Incomplete billing settles at max(costUsd, piCostUsd, reservedUsd) and halts further units under cap
	const incompleteUnit = stubUnit({
		totals: {
			...stubUnit().totals,
			costUsd: 0,
			piCostUsd: 0.12,
			costSource: "billed",
			billing: {
				source: "openrouter-generation",
				requests: 10,
				withGenerationId: 10,
				found: 0,
				missing: ["g1"],
				lookupErrors: [],
				billedUsd: 0,
				complete: false,
				providers: {},
				offPin: [],
				noProvider: [],
				endpoints: {},
				byStep: {},
				tokens: { input: 0, cacheRead: 0, output: 0, reasoning: 0 },
				refused: [],
			},
		},
	});
	const budget = new SpendBudget(2.0, 0.5);
	const r1 = budget.tryReserve(0.6, "candidate");
	assert.equal(r1.ok, true);
	if (!r1.ok) return;
	const settled = settledUnitBudgetCharge(incompleteUnit, r1.amount);
	assert.equal(settled.unresolved, true);
	assert.equal(settled.chargeUsd, 0.6, "charges conservative max(billed, piCost, reserved)");
	budget.release(r1.id, settled.chargeUsd, { armId: "candidate", unresolved: settled.unresolved, reason: settled.reason });
	assert.equal(budget.spent, 0.6);
	const r2 = budget.tryReserve(0.5, "stock");
	assert.equal(r2.ok, false, "unresolved billing refuses admitting further units under spend cap");
	assert.match(r2.reason, /billing incomplete/);
});

test("reconcileInterruptedUnits archives partial unit evidence instead of wiping and charges partial/key spend on resume", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-interrupted-"));
	try {
		const ts = readJson<TaskSet>(join(ROOT, "taskset/taskset-v2-0200-stock1m.json"));
		const arms = loadArms(join(ROOT, "configs/arms-0200.json"));
		const stockArm = arms.arms.find((a) => a.id === "stock")!;
		const s01 = ts.sessions[0];
		const partialDir = join(d, "units", "stock", "s01");
		mkdirSync(join(partialDir, "sessions"), { recursive: true });
		writeFileSync(join(partialDir, "events.jsonl"), '{"bench":"unit-start"}\n');
		writeFileSync(
			join(partialDir, "sessions", "partial.jsonl"),
			`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.42 } } } })}\n`,
		);

		const budget = new SpendBudget(1.0, 0.25);
		const archived = reconcileInterruptedUnits(d, [{ arm: stockArm, session: s01 }], {
			budget,
			reserveFor: () => 0.3,
			keySpendDeltaUsd: 0.75,
		});
		assert.equal(archived.length, 1);
		assert.equal(existsSync(partialDir), false, "partial unit directory moved out of units/");
		assert.equal(existsSync(join(d, archived[0].archivedTo, "events.jsonl")), true, "partial evidence preserved in interrupted-attempts/");
		assert.equal(archived[0].partialCostUsd, 0.42);
		assert.equal(archived[0].chargedUsd, 0.42);
		assert.ok(Math.abs(budget.spent - 0.75) < 1e-9, "budget accounts for keySpendDeltaUsd excess over partial unit cost");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("CLI parser supports --max-spend-usd=N and rejects malformed or valueless spend flags", () => {
	const eq = parse(["run", "--max-spend-usd=2.5", "--resume"]);
	assert.equal(parseMaxSpendUsd(eq.flags), 2.5);
	assert.equal(eq.flags.resume, true);

	const sp = parse(["run", "--max-spend-usd", "3", "--resume"]);
	assert.equal(parseMaxSpendUsd(sp.flags), 3);

	const missing = parse(["run", "--max-spend-usd", "--resume"]);
	assert.throws(() => parseMaxSpendUsd(missing.flags), /requires a finite positive number/);

	const trailing = parse(["run", "--max-spend-usd"]);
	assert.throws(() => parseMaxSpendUsd(trailing.flags), /requires a finite positive number/);

	const zero = parse(["run", "--max-spend-usd=0"]);
	assert.throws(() => parseMaxSpendUsd(zero.flags), /must be a finite number > 0/);

	const neg = parse(["run", "--max-spend-usd=-1"]);
	assert.throws(() => parseMaxSpendUsd(neg.flags), /must be a finite number > 0/);

	const none = parse(["run", "--resume"]);
	assert.equal(parseMaxSpendUsd(none.flags), undefined);
});

test("runReplantFiller enforces post-replant event minimum (>= 3) even when total events >= 5", async () => {
	const steps = Array.from({ length: 80 }, (_, i) => ({ id: `w${String(i + 1).padStart(3, "0")}` }));
	let stepIdx = 0;
	let events = 0;
	const res = await runReplantFiller({
		steps,
		target: 5,
		replantAfterEvents: 2,
		minPostEvents: 3,
		fixedPreSteps: 32,
		fixedPostSteps: 40,
		engineArm: false,
		run: async () => {
			stepIdx++;
			// 3 events during pre-replant (steps 10, 20, 30), only 2 during post-replant (steps 50, 70) -> total 5 but post=2!
			if (stepIdx === 10 || stepIdx === 20 || stepIdx === 30 || stepIdx === 50 || stepIdx === 70) events++;
		},
		onReplant: async () => {},
		events: () => events,
		failures: () => 0,
	});
	assert.equal(res.preEvents, 3);
	assert.equal(res.postEvents, 2);
	assert.ok(res.replantShortfall, "flags replantShortfall when postEvents < 3 despite totalEvents == 5");
	assert.match(res.replantShortfall!, /only 2 compactions after the replant \(needs 3\)/);
});

test("Three-arm summarizeRun computes independent pairwise intersections for each registered contrast", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-3arm-pair-"));
	try {
		const decision = loadDecision(join(ROOT, "configs/decision-0200-stock1m.json"));
		const sessions = Array.from({ length: 15 }, (_, i) => `s${String(i + 1).padStart(2, "0")}`);
		writeJson(join(d, "run.json"), {
			runName: "stock1m-pair-test",
			mock: true,
			armOrder: ["stock", "stock-1m", "candidate"],
			sessions,
		});
		for (const sid of sessions) {
			for (const arm of ["stock", "stock-1m", "candidate"]) {
				mkdirSync(join(d, "units", arm, sid), { recursive: true });
				const stockInvalid = arm === "stock" && sid === "s15";
				// On s15 (where stock is invalid), candidate misses while stock-1m hits -> true 15-pair diff is -6.7 pts, not 0.0!
				const hit = !(arm === "candidate" && sid === "s15");
				writeJson(
					join(d, "units", arm, sid, "result.json"),
					stubUnit({
						unitId: `${arm}_${sid}`,
						arm,
						session: sid,
						valid: !stockInvalid,
						invalidReasons: stockInvalid ? ["synthetic stock failure"] : [],
						probes: [stubFact("f01", hit, hit)],
					}),
				);
			}
		}
		const { markdown } = summarizeRun(d, decision, { write: false });
		assert.match(markdown, /\| candidate - stock \| 14 \|/, "primary contrast uses 14 valid pairs");
		assert.match(markdown, /\| candidate - stock-1m \| 15 \| -6\.7 pts/, "secondary contrast uses all 15 independent valid pairs");
		assert.match(markdown, /\| stock-1m - stock \| 14 \|/, "stock-1m vs stock uses 14 valid pairs");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("hardFactRecord requires intended planting step attribution and 0200 v3 tasksets have zero expected-value filler collisions", () => {
	const v3Hard = readJson<TaskSet>(join(ROOT, "taskset/taskset-v3-hard-0200-heldout.json"));
	const v3Twostep = readJson<TaskSet>(join(ROOT, "taskset/taskset-v3-twostep-r2-0200-heldout.json"));
	for (const [label, ts] of [
		["v3-hard", v3Hard],
		["v3-twostep-r2", v3Twostep],
	] as const) {
		for (const s of ts.sessions) {
			const files = buildRepoFiles(s.repo);
			const chunks: string[] = [];
			const seen = new Set<string>();
			for (const st of s.filler.steps) {
				if (seen.has(st.command)) continue;
				seen.add(st.command);
				const cat = /^cat\s+(.+)$/.exec(st.command.trim());
				const rep = /^node\s+scripts\/report\.mjs\s+--section\s+(\d+)$/.exec(st.command.trim());
				if (cat) chunks.push(files.get(cat[1].trim()) ?? "");
				else if (rep) chunks.push(renderReportSection(s.repo.reportSeed, s.repo.modules, Number(rep[1])));
			}
			const fillerText = chunks.join("\n");
			for (const f of s.facts) {
				if (f.kind === "constraint") continue;
				assert.equal(hasToken(fillerText, f.value), false, `${label}/${s.id}:${f.id} expected value ${f.value} collides with filler`);
			}
		}
	}

	// Synthetic transcript where filler step prints h04's v2 value without r4 ever running -> MUST be void: true, countable: false
	const s12 = v3Hard.sessions.find((s) => s.id === "s12")!;
	const h04 = s12.facts.find((f) => f.id === "h04")!;
	const fp = s12.probes.find((p) => p.type === "fact" && p.factId === "h04")! as import("../src/taskgen.ts").FactProbe;
	const a4 = s12.plant.find((p) => p.prompt.includes(h04.path!))!;
	const r4 = s12.replant!.steps.find((p) => p.prompt.includes(h04.path!))!;
	const d = mkdtempSync(join(tmpdir(), "penpi-hard-attr-"));
	try {
		const sf = join(d, "s.jsonl");
		const mk = (entries: object[]) => {
			writeFileSync(sf, entries.map((e) => JSON.stringify(e)).join("\n"));
			return hardFactRecord(s12, fp, { score: scoreFact(`ANSWER: ${h04.value}`, h04.value, "number") }, sf)!;
		};
		const user = (id: string, text: string) => ({ type: "message", id, message: { role: "user", content: [{ type: "text", text }] } });
		const tool = (id: string, text: string) => ({ type: "message", id, message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text }] } });
		const cut = (firstKeptEntryId: string) => ({ type: "custom", data: { kind: "cut", firstKeptEntryId } });

		// Filler mentions v2 value, r4 omitted -> void
		const fillerOnly = mk([
			user("u1", a4.prompt),
			tool("t1", `${h04.cue}: ${h04.stale}\n`),
			user("u2", s12.filler.steps[0].prompt),
			tool("t2", `web-01,${h04.value},1024\n`),
			cut("p0"),
			user("p0", s12.probes[0].prompt),
			user("pq", fp.prompt),
		]);
		assert.equal(fillerOnly.void, true, "coincidental filler value does not satisfy replant attribution");
		assert.equal(fillerOnly.countable, false);

		// Genuine r4 step prints v2 value -> countable
		const genuine = mk([
			user("u1", a4.prompt),
			tool("t1", `${h04.cue}: ${h04.stale}\n`),
			user("u2", r4.prompt),
			tool("t2", `${h04.cue}: ${h04.value}\n`),
			cut("p0"),
			user("p0", s12.probes[0].prompt),
			user("pq", fp.prompt),
		]);
		assert.equal(genuine.void, false, "genuine replant step satisfies source attribution");
		assert.equal(genuine.countable, true);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("auditIsolation allows ordinary filename-only grep prefixes (notes.txt:1:) while rejecting label: and .internal:", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-grep-bare-"));
	try {
		const repo = join(d, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(join(repo, "notes.txt"), "count=123456\n");
		const sf = join(d, "sess.jsonl");
		const steps = [{ id: "q01", prompt: "Probe?" }];
		writeFileSync(
			sf,
			[
				{ type: "session", version: 3, id: "sid" },
				{ type: "message", message: { role: "user", content: steps[0].prompt } },
				{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "grep -Hn count notes.txt" } }] } },
				{ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: "notes.txt:1:count=123456" } },
			]
				.map((x) => JSON.stringify(x))
				.join("\n"),
		);
		const roots = { repo, scratch: d, home: join(d, "home") };
		const withFiles = auditIsolation(
			sf,
			{ sessionsDir: join(d, "s"), agentDir: join(d, "a"), unitFiles: [], roots, readable: "count=123456\n", readableFiles: readableFileNames([repo]) },
			steps,
			[{ id: "q01", expected: "123456" }],
		);
		assert.equal(withFiles.valueSeen[0]?.reading, "reported", "benign grep -Hn count notes.txt is reported, not leak");
		assert.equal(withFiles.leaks.length, 0);

		const withoutFiles = auditIsolation(
			sf,
			{ sessionsDir: join(d, "s"), agentDir: join(d, "a"), unitFiles: [], roots, readable: "count=123456\n" },
			steps,
			[{ id: "q01", expected: "123456" }],
		);
		assert.equal(withoutFiles.valueSeen[0]?.reading, "reported", "filename-only grep with extension is reported without readableFiles");
		assert.equal(withoutFiles.leaks.length, 0);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("Billing completeness flags contradictory $0 key delta alongside positive billed USD and providerPinFlag covers stock-1m", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-p16-bill-"));
	try {
		const billedUnit = stubUnit({
			arm: "stock-1m",
			session: "s01",
			unitId: "stock-1m_s01",
			totals: {
				...stubUnit().totals,
				costUsd: 1.0,
				costSource: "billed",
				billing: {
					source: "openrouter-generation",
					requests: 10,
					withGenerationId: 10,
					found: 10,
					missing: [],
					lookupErrors: [],
					billedUsd: 1.0,
					complete: true,
					providers: { "Pearl Research": 10 },
					offPin: [],
					noProvider: [],
					endpoints: { "ep-1": 10 },
					byStep: {},
					tokens: { input: 1000, cacheRead: 0, output: 100, reasoning: 0 },
					refused: [],
				},
			},
		});
		const rep = billingCompletenessReport([billedUnit], { deltaUsd: 0, incomplete: false, anomalous: false });
		assert.equal(rep.aggregateContradictory, true);
		assert.equal(rep.aggregateGapFraction, null);
		assert.equal(rep.aggregateGapFlagged, true);
		assert.equal(rep.costComparisonFlagged, true);

		// Render in summarizeRun and verify providerPinFlag flags a stock-1m unit with missing generations
		const decision = loadDecision(join(ROOT, "configs/decision-0200-stock1m.json"));
		writeJson(join(d, "run.json"), {
			runName: "p16-test",
			mock: true,
			armOrder: ["stock", "stock-1m", "candidate"],
			sessions: ["s01"],
			keySpend: { deltaUsd: 0, incomplete: false, anomalous: false },
		});
		for (const arm of ["stock", "stock-1m", "candidate"]) {
			mkdirSync(join(d, "units", arm, "s01"), { recursive: true });
			writeJson(join(d, "units", arm, "s01", "result.json"), arm === "stock-1m" ? billedUnit : stubUnit({ arm, session: "s01", unitId: `${arm}_s01` }));
		}
		writeJson(join(d, "units", "stock-1m", "s01", "billing.json"), {
			requests: 10,
			withGenerationId: 10,
			missing: ["g1", "g2"], // 20% > maxNotReturned (5%)
			noProvider: [],
			endpoints: { "ep-1": 8 },
		});
		const { markdown, json } = summarizeRun(d, decision, { write: false });
		assert.match(markdown, /unresolved \/ contradictory/, "markdown renders contradictory $0 key delta explicitly");
		assert.equal(markdown.includes("within 3%"), false, "never claims within 3% on contradictory $0 key delta");
		const v4 = json.version4 as { providerPinFlag?: string[] };
		assert.ok(v4.providerPinFlag?.some((s) => s.startsWith("stock-1m/s01")), "providerPinFlag includes stock-1m units");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("SpendBudget completing final unit exactly at maxSpendUsd does not mark run aborted", () => {
	// Simulate 45 units settling at $0.25 each against an $11.25 cap: every reservation succeeds,
	// queue empties cleanly, and capReason is only consulted when another unstarted unit remains.
	const budget = new SpendBudget(11.25, 0.25);
	let remaining = 45;
	let aborted: string | undefined;
	while (remaining > 0) {
		const res = budget.tryReserve(0.25, "stock");
		if (!res.ok) {
			aborted = res.reason;
			break;
		}
		remaining--;
		budget.release(res.id, 0.25, { armId: "stock" });
	}
	assert.equal(remaining, 0);
	assert.equal(aborted, undefined, "completing final unit exactly at cap does not abort");
	assert.ok(Math.abs(budget.spent - 11.25) < 1e-9);
});

test("HTTP 200 without generation ID marks billing incomplete and fails closed on SpendBudget", () => {
	const b = buildBilling(
		[{ startedAt: 1, method: "POST", path: "/chat/completions", status: 200 }],
		{ found: new Map(), missing: [], errors: [] },
		[],
		"Pearl Research",
	);
	assert.equal(b.withGenerationId, 0);
	assert.equal(b.billedUsd, 0);
	assert.equal(b.complete, false, "HTTP 200 without generation ID must never report complete: true");

	const { rows: _rows, ...billingSummary } = b;
	const unit = stubUnit({
		totals: {
			...stubUnit().totals,
			costUsd: 0,
			piCostUsd: 0.14,
			costSource: "billed",
			billing: billingSummary,
		},
	});
	const budget = new SpendBudget(2.0, 0.5);
	const r1 = budget.tryReserve(0.6, "stock");
	assert.equal(r1.ok, true);
	if (!r1.ok) return;
	const settled = settledUnitBudgetCharge(unit, r1.amount);
	assert.equal(settled.unresolved, true);
	assert.equal(settled.chargeUsd, 0.6);
	budget.release(r1.id, settled.chargeUsd, { armId: "stock", unresolved: settled.unresolved, reason: settled.reason });
	const r2 = budget.tryReserve(0.5, "candidate");
	assert.equal(r2.ok, false, "unresolved no-ID billing halts admitting further units under spend cap");
	assert.match(r2.reason, /without generation ID/);
});

test("Repeat resumes persist archived interrupted-attempts spend across resume #1 and resume #2", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-repeat-resume-"));
	try {
		const ts = readJson<TaskSet>(join(ROOT, "taskset/taskset-v2-0200-stock1m.json"));
		const arms = loadArms(join(ROOT, "configs/arms-0200.json"));
		const stockArm = arms.arms.find((a) => a.id === "stock")!;
		const s01 = ts.sessions[0];
		const partialDir = join(d, "units", "stock", "s01");
		mkdirSync(join(partialDir, "sessions"), { recursive: true });
		writeFileSync(join(partialDir, "events.jsonl"), '{"bench":"unit-start"}\n');
		writeFileSync(
			join(partialDir, "sessions", "partial.jsonl"),
			`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.42 } } } })}\n`,
		);

		// Resume #1: archives units/stock/s01 -> interrupted-attempts/ and charges $0.42
		const b1 = new SpendBudget(1.0, 0.25);
		const archived1 = reconcileInterruptedUnits(d, [{ arm: stockArm, session: s01 }], {
			budget: b1,
			reserveFor: () => 0.3,
		});
		assert.equal(archived1.length, 1);
		assert.ok(Math.abs(b1.spent - 0.42) < 1e-9);

		// Resume #2 (with previousAttempts from run.json): STILL accounts for $0.42 without double-counting
		const b2 = new SpendBudget(1.0, 0.25);
		const archived2 = reconcileInterruptedUnits(d, [{ arm: stockArm, session: s01 }], {
			budget: b2,
			reserveFor: () => 0.3,
			previousAttempts: archived1,
		});
		assert.equal(archived2.length, 0);
		assert.ok(Math.abs(b2.spent - 0.42) < 1e-9, "resume #2 retains archived spend via previousAttempts");

		// Resume #3 (even without previousAttempts passed): scans interrupted-attempts/ on disk and retains $0.42
		const b3 = new SpendBudget(1.0, 0.25);
		reconcileInterruptedUnits(d, [{ arm: stockArm, session: s01 }], {
			budget: b3,
			reserveFor: () => 0.3,
		});
		assert.ok(Math.abs(b3.spent - 0.42) < 1e-9, "resume #3 retains archived spend directly from interrupted-attempts/ on disk");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("Post-replant shortfall reason is classified in CONSEQUENCE_REASONS so attributable compaction failures score misses", () => {
	const reason = "only 2 compactions after the replant (needs 3)";
	assert.equal(isConsequence(reason), true, "post-replant shortfall is a consequence reason");

	const failedUnit = stubUnit({
		arm: "stock",
		session: "s01",
		valid: false,
		invalidReasons: [reason],
		probes: [],
	});
	const res = armFailures(
		[failedUnit],
		() => ({ steps: [{ compactions: [{ at: 1, reason: "overflow", ok: false, aborted: false, afterRetrieval: false, error: "Summarization failed: generation hit token cap" }] }] }),
		() => [],
		{ symmetric: true },
	);
	assert.equal(res.units[0].valid, true, "attributable post-replant compaction shortfall is kept as an arm failure instead of dropped");
	assert.ok(res.units[0].armFailure);
});

test("3-arm complianceReport preserves valid stock/stock-1m units despite candidate-only invalidity, and missing keyDelta flags costComparisonFlagged", () => {
	const d = mkdtempSync(join(tmpdir(), "penpi-3arm-comp-"));
	try {
		const decision = loadDecision(join(ROOT, "configs/decision-0200-stock1m.json"));
		const taskProbe = (ok: boolean): import("../src/unit.ts").TaskProbeResult => ({
			id: "t1",
			type: "task",
			template: "tmpl",
			tiedConstraint: "f04",
			reply: "done",
			score: {
				moduleFound: true,
				hiddenPassed: ok ? 1 : 0,
				hiddenTotal: 1,
				repoTestsPassed: ok,
				repoTestsDetail: ok ? "ok" : "fail",
				success: ok,
				added: ["src/a.js"],
				modified: [],
				constraints: [],
				tiedOk: ok,
				allOk: ok,
			},
			requests: 1,
			usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: 0.001, reasoning: 0 },
			summaryUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, reasoning: 0 },
			promptTokens: 100,
			latencyMs: 50,
			toolCalls: [],
			recallCalls: 0,
			recalledChars: 0,
			recalledTokens: 0,
			searchCalls: 0,
			searchChars: 0,
			searchTokens: 0,
			searchMatches: 0,
			searchHitsRecalled: 0,
			searches: [],
			recalls: [],
			searchTranscriptCalls: 0,
			transcriptBashSearches: 0,
			notesReadable: false,
			retrievedTokens: 0,
			retrievalPath: "none",
			cuts: 0,
			retrievalCuts: 0,
			compactions: 0,
			retrievalCompactions: 0,
			notices: 0,
			notesWrites: 0,
			errors: [],
			timedOut: false,
			requestedTools: [],
		});

		writeJson(join(d, "run.json"), {
			runName: "3arm-comp-missing-key",
			mock: true,
			armOrder: ["stock", "stock-1m", "candidate"],
			sessions: ["s01", "s02"],
			// No keySpend recorded at all despite billed units!
		});
		const mkBilled = (arm: string, sid: string, valid: boolean) =>
			stubUnit({
				unitId: `${arm}_${sid}`,
				arm,
				session: sid,
				valid,
				invalidReasons: valid ? [] : ["candidate-only failure"],
				probes: [taskProbe(true), stubFact("f01", true, true)],
				totals: {
					...stubUnit().totals,
					costUsd: 0.5,
					costSource: "billed",
					billing: {
						source: "openrouter-generation",
						requests: 5,
						withGenerationId: 5,
						found: 5,
						missing: [],
						lookupErrors: [],
						billedUsd: 0.5,
						complete: true,
						providers: { "Pearl Research": 5 },
						offPin: [],
						noProvider: [],
						endpoints: { "ep-1": 5 },
						byStep: {},
						tokens: { input: 1000, cacheRead: 0, output: 100, reasoning: 0 },
						refused: [],
					},
				},
			});
		for (const sid of ["s01", "s02"]) {
			for (const arm of ["stock", "stock-1m", "candidate"]) {
				mkdirSync(join(d, "units", arm, sid), { recursive: true });
				const valid = !(arm === "candidate" && sid === "s02");
				writeJson(join(d, "units", arm, sid, "result.json"), mkBilled(arm, sid, valid));
			}
		}

		// Missing keyDelta with positive billed USD must flag costComparisonFlagged
		const missingRep = billingCompletenessReport([mkBilled("stock", "s01", true)], undefined);
		assert.equal(missingRep.aggregateMissing, true);
		assert.equal(missingRep.costComparisonFlagged, true);

		const { markdown, json } = summarizeRun(d, decision, { write: false });
		const comp = json.compliance as { arms: Array<{ arm: string; tasks: number }>; paired: Array<{ arm: string; reading: string; sessions: number }> };
		const tasksByArm = Object.fromEntries(comp.arms.map((a) => [a.arm, a.tasks]));
		assert.equal(tasksByArm.stock, 2, "stock retains both valid compliance units despite candidate s02 invalidity");
		assert.equal(tasksByArm["stock-1m"], 2, "stock-1m retains both valid compliance units");
		assert.equal(tasksByArm.candidate, 1, "candidate has its 1 valid compliance unit");
		const stock1mPaired = comp.paired.find((p) => p.arm === "stock-1m" && p.reading === "checker");
		assert.equal(stock1mPaired?.sessions, 2, "stock vs stock-1m compliance pair retains both sessions despite candidate s02 invalidity");
		const bc = json.billingCompleteness as { aggregateMissing: boolean; costComparisonFlagged: boolean };
		assert.equal(bc.aggregateMissing, true);
		assert.equal(bc.costComparisonFlagged, true);
		assert.match(markdown, /MISSING \/ UNVERIFIED/, "renders missing keyDelta clearly as unverified");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});
