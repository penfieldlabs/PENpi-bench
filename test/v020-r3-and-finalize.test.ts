import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadDecision, loadProfile, type DecisionFile } from "../src/config.ts";
import { probeCause } from "../src/timeouts.ts";
import { readGate, type TaskSetKey } from "../src/gate.ts";
import { checkPhaseExposure, checkStepExposure, exposureRetryPrompt, hardFactRecord } from "../src/hard-facts.ts";
import { buildAttemptLedger, buildPast2kFactIndex, finalizeRun, isPast2kToolOutputFact, rotatePreResumeArtifacts, summarizeArm, summarizeRun, summaryWriteProblem } from "../src/summarize.ts";
import { zFor } from "../src/stats.ts";
import { modelSessionFillerTokens, simulateStockReplant } from "../src/estimate.ts";
import {
	generateTwostepTaskSet,
	R3_VERBATIM_READ_INSTRUCTION,
	R3_VERBATIM_RUN_INSTRUCTION,
	TASKSET_V3_TWOSTEP_R3_0200_SEED,
	verifyTwostepTaskSet,
} from "../src/taskgen-twostep.ts";
import type { FactProbe, Session, TaskSet } from "../src/taskgen.ts";
import { runUnit, type FactProbeResult, type UnitResult } from "../src/unit.ts";
import { readJson, sha256File, writeJson } from "../src/util.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DECISION_SCALED_PATH = join(ROOT, "configs/decision-0200-v3-scaled.json");
const DECISION_R3_PATH = join(ROOT, "configs/decision-0200-v3-twostep-r3.json");

function makeFactProbe(overrides: Partial<FactProbeResult> = {}): FactProbeResult {
	return {
		id: "q01",
		type: "fact",
		factId: "c1",
		kind: "file",
		expected: "VAL-1",
		reply: "ANSWER: VAL-1",
		score: { exact: true, normalized: true, unknown: false, formatOk: true, answer: "VAL-1" },
		notesHadAnswer: false,
		answeredFromNotes: false,
		requests: 1,
		usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, reasoning: 0, cost: 0.001 },
		summaryUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, reasoning: 0, cost: 0 },
		promptTokens: 100,
		latencyMs: 500,
		toolCalls: ["context_search", "context_recall"],
		recallCalls: 1,
		recalledChars: 100,
		recalledTokens: 30,
		searchCalls: 1,
		searchChars: 100,
		searchTokens: 30,
		searchMatches: 1,
		searchHitsRecalled: 1,
		searches: [],
		recalls: [],
		searchTranscriptCalls: 0,
		transcriptBashSearches: 0,
		notesReadable: false,
		retrievedTokens: 60,
		retrievalPath: "search+recall",
		cuts: 0,
		retrievalCuts: 0,
		compactions: 0,
		retrievalCompactions: 0,
		notices: 0,
		notesWrites: 0,
		errors: [],
		timedOut: false,
		requestedTools: ["context_search", "context_recall"],
		...overrides,
	};
}

function makeUnit(arm: string, session: string, opts: { valid?: boolean; costUsd?: number; invalidReasons?: string[]; probes?: UnitResult["probes"]; engine?: boolean } = {}): UnitResult {
	const isEngine = opts.engine ?? arm === "candidate";
	const costUsd = opts.costUsd ?? 0.1;
	return {
		unitId: `test-run.${arm}.${session}`,
		runName: "test-run",
		arm,
		armLabel: arm,
		modelRole: "main",
		provider: "mock",
		model: "mock-model",
		modelsConfig: "mock",
		session,
		startedAt: "2026-12-23T00:00:00.000Z",
		endedAt: "2026-12-23T00:01:00.000Z",
		wallMs: 60_000,
		interactiveWallMs: 55_000,
		billingLookupMs: 5_000,
		totalUnitWallMs: 60_000,
		valid: opts.valid ?? true,
		invalidReasons: opts.invalidReasons ?? [],
		warnings: [],
		planningWindow: 200_000,
		engine: isEngine
			? {
					builtin: true,
					path: "engine-only.ts",
					sha256Before: "a".repeat(64),
					options: {},
					noticeExpected: false,
					limits: [],
					activeTools: ["context_search", "context_recall", "context_notes"],
					silentTruncations: 0,
				}
			: null,
		pi: { name: arm, root: "/tmp/pi", commit: "1".repeat(40), cli: "/tmp/pi/cli.js" },
		agentCommits: { stock: "1".repeat(40), candidate: "2".repeat(40) },
		tasksetSha256: "b".repeat(64),
		repo: { treeHash: "c".repeat(40) },
		state: { thinkingLevel: "off" },
		filler: { target: 5, eventKind: isEngine ? "cuts" : "compactions", stepsRun: 35, eventsAtEnd: 5, targetReached: true },
		events: {
			cuts: isEngine ? 5 : 0,
			compactions: isEngine ? 0 : 3,
			compactionsFailed: 0,
			notices: 0,
			notesWrites: 0,
			notesWritesAfterNotice: 0,
			noticeCycles: 0,
			noticeCyclesWithNotes: 0,
			byPhase: {},
		},
		sessionFile: { ok: true, entries: 100, cutEntries: isEngine ? 5 : 0, compactionEntries: isEngine ? 0 : 3, branchSummaryEntries: 0, plantsOutOfView: true, detail: "ok" },
		probes: opts.probes ?? [makeFactProbe()],
		totals: {
			requests: 40,
			usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0, totalTokens: 1700, reasoning: 0, cost: costUsd },
			summaryUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, reasoning: 0, cost: 0 },
			promptTokens: 1500,
			costUsd,
			costSource: "billed",
			piCostUsd: costUsd,
			byPhase: { filler: { requests: 35, promptTokens: 1000, output: 150, costUsd: costUsd * 0.8, piCostUsd: costUsd * 0.8, wallMs: 40_000 } },
		},
		steps: [],
	};
}

function writeSyntheticRun(
	runDir: string,
	decisionPath: string,
	units: UnitResult[],
	extraRunInfo: Record<string, unknown> = {},
): void {
	mkdirSync(runDir, { recursive: true });
	const arms = [...new Set(units.map((u) => u.arm))];
	const sessions = [...new Set(units.map((u) => u.session))].sort();
	writeJson(join(runDir, "run.json"), {
		runName: "test-run",
		decisionSha256: sha256File(decisionPath),
		armOrder: arms,
		sessions,
		isolation: { mode: "bwrap", toolShell: ["bwrap"] },
		...extraRunInfo,
	});
	for (const u of units) {
		const uDir = join(runDir, "units", u.arm, u.session);
		mkdirSync(uDir, { recursive: true });
		writeJson(join(uDir, "result.json"), u);
		// Record empty billing proxy rows with body scan enabled so noSummarization contentCheck passes.
		writeJson(join(uDir, "billing.json"), {
			provider: "test",
			requests: 1,
			withGenerationId: 1,
			found: 1,
			missing: [],
			offPin: [],
			noProvider: [],
			providers: { test: 1 },
			endpoints: { fp4: 1 },
			refused: [],
			complete: true,
			billedUsd: u.totals.costUsd,
			tokens: { input: 1000, cacheRead: 500, output: 200, reasoning: 0 },
			byStep: {},
			rows: [{ step: "q01", markers: {}, scanned: true, matched: true, generationId: "gen-1" }],
		});
	}
}

test("Workstream 1: summarizeRun(..., { out }) emits matching <out>.probes.jsonl and keeps summaryWriteProblem strict", () => {
	const dir = mkdtempSync(join(tmpdir(), "penpi-ws1-out-"));
	try {
		const decision = loadDecision(DECISION_SCALED_PATH);
		const units = [
			makeUnit("stock", "s01", { probes: [makeFactProbe({ id: "q01", factId: "h01" }), makeFactProbe({ id: "q02", factId: "h02" })] }),
			makeUnit("candidate", "s01", { probes: [makeFactProbe({ id: "q01", factId: "h01" }), makeFactProbe({ id: "q02", factId: "h02" })] }),
		];
		writeSyntheticRun(dir, DECISION_SCALED_PATH, units);

		// First write via --out writes .md, .json, AND .probes.jsonl, leaving root untouched.
		summarizeRun(dir, decision, { decisionPath: DECISION_SCALED_PATH, out: "recheck" });
		assert.ok(existsSync(join(dir, "recheck.md")));
		assert.ok(existsSync(join(dir, "recheck.json")));
		assert.ok(existsSync(join(dir, "recheck.probes.jsonl")));
		assert.ok(!existsSync(join(dir, "summary.md")));
		assert.ok(!existsSync(join(dir, "probes.jsonl")));

		const rows = readFileSync(join(dir, "recheck.probes.jsonl"), "utf8").trim().split("\n");
		assert.equal(rows.length, 4, "2 arms x 2 probes = 4 probe rows");
		assert.deepEqual(
			rows.map((r) => JSON.parse(r).probe),
			["q01", "q02", "q01", "q02"],
		);

		// Refuses to overwrite existing --out files (including .probes.jsonl).
		assert.throws(() => summarizeRun(dir, decision, { decisionPath: DECISION_SCALED_PATH, out: "recheck" }), /exists: a restated summary never overwrites/);

		// Write canonical root once, then confirm summaryWriteProblem blocks any unauthorized ad-hoc overwrite.
		summarizeRun(dir, decision, { decisionPath: DECISION_SCALED_PATH });
		assert.ok(existsSync(join(dir, "summary.md")));
		assert.ok(existsSync(join(dir, "probes.jsonl")));
		const prob = summaryWriteProblem(dir, readJson(join(dir, "run.json")), DECISION_SCALED_PATH);
		assert.match(prob ?? "", /summary\.md exists/);
		assert.throws(() => summarizeRun(dir, decision, { decisionPath: DECISION_SCALED_PATH }), /summary\.md exists/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Workstream 1: rotatePreResumeArtifacts, buildAttemptLedger, and finalize-run preserve history and reconcile archives", () => {
	const rootTmp = mkdtempSync(join(tmpdir(), "penpi-ws1-finalize-"));
	try {
		const runDir = join(rootTmp, "run-main");
		const archiveDir = join(rootTmp, "run-main-keylimit-archive");
		const units = [
			makeUnit("stock", "s01", { costUsd: 0.15 }),
			makeUnit("candidate", "s01", { costUsd: 0.18 }),
			makeUnit("stock", "s02", { costUsd: 0.14 }),
			makeUnit("candidate", "s02", { costUsd: 0.19 }),
		];
		writeSyntheticRun(runDir, DECISION_SCALED_PATH, units);

		// Plant stale pre-resume root summary + abort/resume snapshots.
		writeFileSync(join(runDir, "summary.md"), "# stale 2-unit summary\n");
		writeJson(join(runDir, "summary.json"), { stale: true });
		writeFileSync(join(runDir, "probes.jsonl"), '{"stale":true}\n');
		writeFileSync(join(runDir, "summary-at-abort-2026-12-22T21-15-11Z.md"), "# abort snapshot\n");
		writeJson(join(runDir, "summary-at-abort-2026-12-22T21-15-11Z.json"), { aborted: true });
		writeFileSync(join(runDir, "summary-after-resume-2026-12-23T07-01-08Z.md"), "# resume snapshot\n");

		// Plant external archived invalid attempt (HTTP 403 key limit) + matching units.jsonl lines.
		const archivedInvalid = makeUnit("stock", "s02", {
			valid: false,
			costUsd: 0.012345,
			invalidReasons: ["403 Key limit exceeded"],
		});
		mkdirSync(join(archiveDir, "stock", "s02"), { recursive: true });
		writeJson(join(archiveDir, "stock", "s02", "result.json"), archivedInvalid);

		const unitsJsonl = [
			{ unit: archivedInvalid.unitId, arm: "stock", session: "s02", valid: false, invalidReasons: ["403 Key limit exceeded"], costUsd: 0.012345, piCostUsd: 0.012345 },
			...units.map((u) => ({ unit: u.unitId, arm: u.arm, session: u.session, valid: u.valid, invalidReasons: u.invalidReasons, costUsd: u.totals.costUsd, piCostUsd: u.totals.piCostUsd })),
		];
		writeFileSync(join(runDir, "units.jsonl"), `${unitsJsonl.map((x) => JSON.stringify(x)).join("\n")}\n`);

		// Refuses when aborted flag is set.
		const runJson = readJson<Record<string, unknown>>(join(runDir, "run.json"));
		writeJson(join(runDir, "run.json"), { ...runJson, aborted: "interrupted" });
		assert.throws(() => finalizeRun(runDir, { archiveDirs: [archiveDir], benchRoot: ROOT }), /cannot finalize an aborted run/);
		writeJson(join(runDir, "run.json"), runJson);

		// Refuses when a scheduled unit is missing.
		writeJson(join(runDir, "run.json"), { ...runJson, sessions: ["s01", "s02", "s03"] });
		assert.throws(() => finalizeRun(runDir, { archiveDirs: [archiveDir], benchRoot: ROOT }), /missing unit/);
		writeJson(join(runDir, "run.json"), runJson);

		// Run CLI `finalize-run` end-to-end.
		const cliOut = execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "finalize-run", runDir, "--archive-dir", archiveDir], { encoding: "utf8" });
		assert.match(cliOut, /archived 6 pre-resume file\(s\)/);
		assert.match(cliOut, /probes\.jsonl \(4 rows\)/);

		// Verify history/pre-resume-* preserved all 6 prior files intact.
		const histEntries = readdirSync(join(runDir, "history"));
		assert.equal(histEntries.length, 1);
		assert.match(histEntries[0], /^pre-resume-/);
		const histDir = join(runDir, "history", histEntries[0]);
		assert.equal(readFileSync(join(histDir, "summary.md"), "utf8"), "# stale 2-unit summary\n");
		assert.ok(existsSync(join(histDir, "probes.jsonl")));
		assert.ok(existsSync(join(histDir, "summary-at-abort-2026-12-22T21-15-11Z.md")));
		assert.ok(existsSync(join(histDir, "summary-after-resume-2026-12-23T07-01-08Z.md")));

		// Verify canonical root artifacts regenerated cleanly.
		assert.ok(!existsSync(join(runDir, "summary-at-abort-2026-12-22T21-15-11Z.md")));
		const probeRows = readFileSync(join(runDir, "probes.jsonl"), "utf8").trim().split("\n");
		assert.equal(probeRows.length, 4);
		const summaryJson = readJson<{ arms: Record<string, { valid: number }> }>(join(runDir, "summary.json"));
		assert.equal(summaryJson.arms.stock.valid, 2);
		assert.equal(summaryJson.arms.candidate.valid, 2);

		// Verify attempt-ledger.json reconciliation and zero absolute host paths.
		const ledgerRaw = readFileSync(join(runDir, "attempt-ledger.json"), "utf8");
		assert.ok(!ledgerRaw.includes("/home/"), "attempt-ledger.json must not contain absolute /home/ paths");
		const ledger = JSON.parse(ledgerRaw) as ReturnType<typeof buildAttemptLedger>;
		assert.equal(ledger.scheduledUnits, 4);
		assert.equal(ledger.finalValidUnits, 4);
		assert.equal(ledger.totalAttempts, 5);
		assert.equal(ledger.archivedInvalidAttempts, 1);
		assert.ok(Math.abs(ledger.archivedBilledUsd - 0.012345) < 1e-9);
		assert.ok(Math.abs(ledger.finalBilledUsd - 0.66) < 1e-9);
		const archEntry = ledger.attempts.find((a) => a.disposition === "archived-invalid");
		assert.ok(archEntry);
		assert.equal(archEntry.archivePath, "../run-main-keylimit-archive/stock/s02/result.json");

		// Second call to rotatePreResumeArtifacts if invoked again creates a non-colliding sibling dir.
		const rot2 = rotatePreResumeArtifacts(runDir, "fixed-stamp");
		assert.equal(rot2.moved.length, 3);
		assert.ok(existsSync(join(runDir, "history", "pre-resume-fixed-stamp", "summary.json")));
	} finally {
		rmSync(rootTmp, { recursive: true, force: true });
	}
});

test("Workstream 2: v3-twostep-r3 profile, decision, non-truncation verification, collision-free check, and 34+42 calibration", () => {
	const decision = loadDecision(DECISION_R3_PATH);
	assert.equal(decision.maxVoidFacts, 0);
	assert.equal(decision.gateLimits?.maxLeftOut?.["v3-twostep-r3"], 2);

	const profile = loadProfile(join(ROOT, "configs/profiles/penpi-0200-v3-twostep-r3.json"), ROOT);
	assert.equal(profile.enforcePlantExposure, true);
	assert.equal(profile.fixedPreReplantSteps, 34);
	assert.equal(profile.fixedPostReplantSteps, 42);
	assert.equal(profile.minFillerEvents, 5);
	assert.equal(sha256File(profile.paths.decision), profile.decisionSha256);
	assert.equal(sha256File(profile.paths.taskset), profile.taskset.sha256);

	const ts = readJson<TaskSet>(profile.paths.taskset);
	assert.equal(ts.variant, "r3");
	assert.equal(ts.seed, TASKSET_V3_TWOSTEP_R3_0200_SEED);
	assert.equal(ts.sessions.length, 20);

	const readStepIds = new Set(["a2", "a3", "a6", "a8", "a11"]);
	for (const s of ts.sessions) {
		for (const st of [...s.plant, ...s.replant!.steps]) {
			if (st.id === "p1") continue;
			if (readStepIds.has(st.id)) {
				assert.ok(st.prompt.includes(R3_VERBATIM_READ_INSTRUCTION), `${s.id}/${st.id} missing r3 full-read instruction`);
			} else {
				assert.ok(st.prompt.includes(R3_VERBATIM_RUN_INSTRUCTION), `${s.id}/${st.id} missing r3 verbatim-run instruction`);
			}
		}
		// Verify 34+42 calibration clears pre>=2, post>=3, total>=5 across 1.0/0.9/0.85 scales.
		const baseOuts = modelSessionFillerTokens(s, 76);
		for (const scale of [1.0, 0.9, 0.85]) {
			const sim = simulateStockReplant(
				baseOuts.map((t) => Math.round(t * scale)),
				200_000,
				34,
				42,
			);
			assert.ok(sim.preEvents >= 2, `r3/${s.id} (scale ${scale}): preEvents ${sim.preEvents} < 2`);
			assert.ok(sim.postEvents >= 3, `r3/${s.id} (scale ${scale}): postEvents ${sim.postEvents} < 3`);
			assert.ok(sim.totalEvents >= 5, `r3/${s.id} (scale ${scale}): totalEvents ${sim.totalEvents} < 5`);
		}
	}

	// Verify fresh mini r3 set passes verifyTwostepTaskSet, and oversized file triggers non-truncation failure.
	const work = mkdtempSync(join(tmpdir(), "penpi-r3-verify-"));
	try {
		const mini = generateTwostepTaskSet("v3-twostep-r3-unit-test", 2, "r3", true);
		const lines = verifyTwostepTaskSet(mini, work);
		assert.equal(lines.length, 2);
		assert.ok(lines.every((l) => l.includes("pinned filler collisions: none")));

		const oversized = structuredClone(mini);
		const targetFile = oversized.sessions[0].plantFiles.find((f) => !f.path.endsWith(".mjs"))!;
		targetFile.content = `${targetFile.content}\n${"x".repeat(45 * 1024)}`;
		assert.throws(() => verifyTwostepTaskSet(oversized, work), /non-truncation bound exceeded/);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});

test("Workstream 2: checkStepExposure / checkPhaseExposure handle 1-shot verbatim retry and detect staged nth double-prints", () => {
	const dir = mkdtempSync(join(tmpdir(), "penpi-ws2-exp-"));
	try {
		const ts = generateTwostepTaskSet("v3-twostep-r3-exp-test", 1, "r3", true);
		const s = ts.sessions[0];
		const c1 = s.facts.find((f) => f.id === "c1")!;
		const n1 = s.facts.find((f) => f.id === "n1")!;
		const a2 = s.plant.find((p) => p.id === "a2")!;
		const sessionFile = join(dir, "session.jsonl");

		// 1. Model greps `a2` instead of full read -> value missing from toolResult.
		const entries: unknown[] = [
			{ type: "session", id: "s1" },
			{ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: a2.prompt }] } },
			{ type: "message", id: "t1", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "18" }] } },
		];
		writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const miss = checkStepExposure(s, "plant", a2, sessionFile);
		assert.equal(miss.ok, false);
		assert.deepEqual(miss.failures, [{ factId: "c1", missingRoles: ["target"] }]);

		// 2. Deterministic 1-shot verbatim retry exposes the full file -> step check passes AND hardFactRecord accepts it!
		const a1 = s.plant.find((p) => p.id === "a1")!;
		entries.push(
			{ type: "message", id: "u1r", message: { role: "user", content: [{ type: "text", text: exposureRetryPrompt(a2.prompt) }] } },
			{ type: "message", id: "t1r", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: `[${c1.pointer}]\ndrain_token = ${c1.value}\n` }] } },
			{ type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: a1.prompt }] } },
			{ type: "message", id: "t2", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: `first failing shard: ${c1.pointer}\n` }] } },
		);
		writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const recovered = checkStepExposure(s, "plant", a2, sessionFile);
		assert.equal(recovered.ok, true);

		const fp = s.probes.find((p): p is FactProbe => p.type === "fact" && p.factId === "c1")!;
		const rec = hardFactRecord(s, fp, { score: { exact: true, normalized: true, unknown: false, formatOk: true, answer: c1.value } }, sessionFile);
		assert.equal(rec?.void, false, "1-shot verbatim retry must count as intended source in hardFactRecord");

		// 3. Staged nth double-print (like stock/s09 `cat ../state/*.next` + `node scripts/*.mjs`) fails checkPhaseExposure.
		const a9_1 = s.plant.find((p) => p.id === "a9-1")!;
		const a9_2 = s.plant.find((p) => p.id === "a9-2")!;
		const a9_3 = s.plant.find((p) => p.id === "a9-3")!;
		entries.push(
			{ type: "message", id: "un1", message: { role: "user", content: [{ type: "text", text: a9_1.prompt }] } },
			{ type: "message", id: "tn1", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: `${n1.cue}: ${n1.runs![0]}\n` }] } },
			{ type: "message", id: "un2", message: { role: "user", content: [{ type: "text", text: a9_2.prompt }] } },
			// Double exposure of run 2 value (snoop + script output)
			{ type: "message", id: "tn2a", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: `${n1.runs![1]}\n` }] } },
			{ type: "message", id: "tn2b", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: `${n1.cue}: ${n1.runs![1]}\n` }] } },
			{ type: "message", id: "un3", message: { role: "user", content: [{ type: "text", text: a9_3.prompt }] } },
			{ type: "message", id: "tn3", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: `${n1.cue}: ${n1.runs![2]}\n` }] } },
		);
		writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const phase = checkPhaseExposure(s, "plant", sessionFile);
		assert.equal(phase.ok, false);
		const n1Fail = phase.failures.find((f) => f.factId === "n1");
		assert.ok(n1Fail, "n1 double-print must fail checkPhaseExposure");
		assert.ok(n1Fail.missingRoles.some((r) => r.includes("run2(results=2,own=false)")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Workstream 2: runUnit sends 1-shot verbatim retry on missed plant step, hides stateDir in toolGuard, and fails fast before filler", async () => {
	const rootTmp = mkdtempSync(join(tmpdir(), "penpi-ws2-unit-"));
	try {
		const ts = generateTwostepTaskSet("v3-twostep-r3-rununit", 1, "r3", true);
		const fullSession = ts.sessions[0];
		// Trim to a compact 2-step plant session (p1 + a1 + a2 + a9-1) referencing c1 so fake Pi finishes in <1s.
		const c1 = fullSession.facts.find((f) => f.id === "c1")!;
		const a1 = fullSession.plant.find((p) => p.id === "a1")!;
		const a2 = fullSession.plant.find((p) => p.id === "a2")!;
		const a9_1 = fullSession.plant.find((p) => p.id === "a9-1")!;
		const compactSession: Session = {
			...fullSession,
			facts: [c1],
			plant: [a1, a2, a9_1],
			plantFiles: fullSession.plantFiles.filter((pf) => pf.factIds.includes("c1") || pf.factIds.includes("n1")),
			filler: { ...fullSession.filler, target: 1, steps: fullSession.filler.steps.slice(0, 3) },
			replant: undefined,
			probes: fullSession.probes.filter((p) => p.type === "fact" && p.factId === "c1"),
		};

		// Write a tiny fake Pi RPC script that appends toolResult entries to its session file.
		// Controlled via FAKE_PI_MODE: "fail-a2" never exposes c1.value (even on retry); "recover-a2" exposes it on retry.
		const fakePiDir = join(rootTmp, "fake-pi");
		mkdirSync(fakePiDir, { recursive: true });
		const fakePiCli = join(fakePiDir, "cli.mjs");
		const modeFile = join(fakePiDir, "mode.txt");
		writeFileSync(modeFile, "fail-a2");
		writeFileSync(
			fakePiCli,
			`#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const sDir = args[args.indexOf("--session-dir") + 1];
const sessionFile = join(sDir, "fake-session.jsonl");
writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "fake-sid" }) + "\\n");

const C1_POINTER = ${JSON.stringify(c1.pointer)};
const C1_VALUE = ${JSON.stringify(c1.value)};
const A1_PROMPT = ${JSON.stringify(a1.prompt)};
const A2_PROMPT = ${JSON.stringify(a2.prompt)};
const RETRY_A2 = ${JSON.stringify(exposureRetryPrompt(a2.prompt))};
const MODE = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
let seq = 0;

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.type === "get_state") {
		console.log(JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { model: { provider: "mock", id: "mock-model" }, autoCompactionEnabled: true, sessionFile, sessionId: "fake-sid", thinkingLevel: "off" } }));
		return;
	}
	if (msg.type === "get_session_stats") {
		console.log(JSON.stringify({ type: "response", id: msg.id, command: "get_session_stats", success: true, data: {} }));
		return;
	}
	if (msg.type === "prompt") {
		const prompt = msg.message;
		console.log(JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: true }));
		console.log(JSON.stringify({ type: "agent_start" }));
		appendFileSync(sessionFile, JSON.stringify({ type: "message", id: "u" + (++seq), message: { role: "user", content: [{ type: "text", text: prompt }] } }) + "\\n");
		let toolOut = "ok";
		if (prompt === A1_PROMPT) toolOut = "first failing shard: " + C1_POINTER + "\\n";
		else if (prompt === A2_PROMPT) toolOut = "18 sections (grep -c omitted values)";
		else if (prompt === RETRY_A2) toolOut = MODE === "recover-a2" ? "[" + C1_POINTER + "]\\ndrain_token = " + C1_VALUE + "\\n" : "still omitted";
		appendFileSync(sessionFile, JSON.stringify({ type: "message", id: "t" + (++seq), message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: toolOut }] } }) + "\\n");
		const assistant = { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } } };
		console.log(JSON.stringify({ type: "message_end", message: assistant }));
		console.log(JSON.stringify({ type: "agent_end", messages: [assistant] }));
		console.log(JSON.stringify({ type: "agent_settled" }));
	}
});
rl.on("close", () => process.exit(0));
`,
		);
		chmodSync(fakePiCli, 0o755);

		const runDir = join(rootTmp, "run");
		const scratchRoot = join(rootTmp, "scratch");
		mkdirSync(runDir, { recursive: true });
		mkdirSync(scratchRoot, { recursive: true });

		// Case 1: fail-a2 -> triggers 1-shot retry (`a2-retry`), still missing -> FAILS FAST before filler!
		writeFileSync(modeFile, "fail-a2");
		const resFail = await runUnit(
				{
					runDir,
					runName: "ws2-fail",
					agents: { stock: { name: "stock", root: fakePiDir, cli: fakePiCli, commit: "1".repeat(40) } },
					arms: { common: { settings: {} }, arms: [] },
					models: {
						name: "mock",
						requiredEnv: [],
						roles: { main: { provider: "mock", model: "mock-model" } },
						piModelsJson: { providers: {} },
					},
					tasksetSha256: "a".repeat(64),
					options: {
						promptTimeoutMs: 30_000,
						probeInvalid: false,
						keepRepos: false,
						logDeltas: false,
						capChars: 4096,
						scratchRoot,
						isolation: "none",
						enforcePlantExposure: true,
					},
				},
				{ id: "stock", label: "stock", modelRole: "main", settings: { compaction: { enabled: true } }, engine: null },
				compactSession,
			);

			assert.equal(resFail.valid, false, "unexposed plant must invalidate unit");
			assert.ok(
				resFail.invalidReasons.some((r) => r.includes("plant exposure failed: c1:target")),
				`expected plant exposure failed reason, got: ${resFail.invalidReasons.join("; ")}`,
			);
			assert.equal(resFail.filler.stepsRun, 0, "fail-fast must abort BEFORE burning any filler steps");
			assert.equal(resFail.probes.length, 0, "fail-fast must abort BEFORE running any probes");
			assert.ok(resFail.steps.some((st) => st.id === "a2-retry"), "must send 1 deterministic verbatim retry for a2");
			assert.equal(resFail.steps.filter((st) => st.id === "a2-retry").length, 1, "at most 1 retry per missed step");
			assert.ok(!resFail.steps.some((st) => st.id === "a9-1-retry"), "must NEVER retry staged nth steps");

			// Verify toolGuardSource blocks stateDir for staged sessions.
			const guardSrc = readFileSync(join(runDir, "units", "stock", compactSession.id, "tool-guard.generated.ts"), "utf8");
			assert.ok(guardSrc.includes("/state"), "tool-guard.generated.ts must block stateDir for staged sessions");

		// Case 2: recover-a2 -> 1-shot retry exposes c1.value -> plant phase passes and filler runs!
		writeFileSync(modeFile, "recover-a2");
		const runDir2 = join(rootTmp, "run2");
			mkdirSync(runDir2, { recursive: true });
			const resRec = await runUnit(
				{
					runDir: runDir2,
					runName: "ws2-rec",
					agents: { stock: { name: "stock", root: fakePiDir, cli: fakePiCli, commit: "1".repeat(40) } },
					arms: { common: { settings: {} }, arms: [] },
					models: {
						name: "mock",
						requiredEnv: [],
						roles: { main: { provider: "mock", model: "mock-model" } },
						piModelsJson: { providers: {} },
					},
					tasksetSha256: "a".repeat(64),
					options: {
						promptTimeoutMs: 30_000,
						probeInvalid: false,
						keepRepos: false,
						logDeltas: false,
						capChars: 4096,
						scratchRoot,
						isolation: "none",
						enforcePlantExposure: true,
					},
				},
				{ id: "stock", label: "stock", modelRole: "main", settings: { compaction: { enabled: true } }, engine: null },
				compactSession,
			);
		assert.ok(!resRec.invalidReasons.some((r) => r.includes("plant exposure failed")), `recovered retry must not fail plant exposure: ${resRec.invalidReasons.join("; ")}`);
		assert.ok(resRec.steps.some((st) => st.id === "a2-retry"), "retry step recorded transparently");
		assert.ok(resRec.filler.stepsRun > 0, "recovered plant phase proceeds to filler");
	} finally {
		rmSync(rootTmp, { recursive: true, force: true });
	}
});

test("Workstream 2: gate.ts and summarize.ts enforce maxVoidFacts: 0 and render void/common-exposure + source breakdowns", () => {
	const dir = mkdtempSync(join(tmpdir(), "penpi-ws2-gate-"));
	try {
		const decisionR3: DecisionFile = loadDecision(DECISION_R3_PATH);
		const r3TsPath = "taskset/taskset-v3-twostep-r3-0200-heldout.json";
		const r3Ts = readJson<TaskSet>(join(ROOT, r3TsPath));
		const s01 = r3Ts.sessions[0];
		const c1Probe = s01.probes.find((p): p is FactProbe => p.type === "fact" && p.factId === "c1")!;
		const c2Probe = s01.probes.find((p): p is FactProbe => p.type === "fact" && p.factId === "c2")!;

		// Build a 1-session run where candidate has 1 void hard fact on c1, both non-void on c2.
		const runVoid = join(dir, "run-void");
		const candVoid = makeUnit("candidate", "s01", {
			probes: [
				makeFactProbe({
					id: c1Probe.id,
					factId: "c1",
					expected: c1Probe.expected,
					score: { exact: false, normalized: false, unknown: true, formatOk: true, answer: "unknown" },
					hard: { design: "twostep", values: [], void: true, countable: false, missClass: "unknown" },
				}),
				makeFactProbe({
					id: c2Probe.id,
					factId: "c2",
					expected: c2Probe.expected,
					reply: `ANSWER: ${c2Probe.expected}`,
					score: { exact: true, normalized: true, unknown: false, formatOk: true, answer: c2Probe.expected },
					hard: { design: "twostep", values: [], void: false, countable: true, missClass: "exact" },
				}),
			],
		});
		const stockClean = makeUnit("stock", "s01", {
			probes: [
				makeFactProbe({
					id: c1Probe.id,
					factId: "c1",
					expected: c1Probe.expected,
					score: { exact: false, normalized: false, unknown: true, formatOk: true, answer: "unknown" },
					hard: { design: "twostep", values: [], void: false, countable: true, missClass: "unknown" },
				}),
				makeFactProbe({
					id: c2Probe.id,
					factId: "c2",
					expected: c2Probe.expected,
					score: { exact: false, normalized: false, unknown: true, formatOk: true, answer: "unknown" },
					hard: { design: "twostep", values: [], void: false, countable: true, missClass: "unknown" },
				}),
			],
		});
		writeSyntheticRun(runVoid, DECISION_R3_PATH, [stockClean, candVoid], {
			taskset: r3TsPath,
			tasksetSha256: sha256File(join(ROOT, r3TsPath)),
		});

		// 1. summarizeRun fails ship gate on maxVoidFacts: 0 AND renders Hard-fact exposure table.
		const sum = summarizeRun(runVoid, decisionR3, { decisionPath: DECISION_R3_PATH, write: false });
		assert.match(sum.markdown, /### Hard-fact exposure and common-exposure accuracy/);
		assert.match(sum.markdown, /void hard facts exceeded limit \(1 > 0\)/);
		const hardExp = sum.json.hardExposure as { byArm: Record<string, { void: number }>; commonPairs: Array<{ all: { commonNonVoid: number; treatmentExact: number; baselineExact: number } }> };
		assert.equal(hardExp.byArm.candidate.void, 1);
		assert.equal(hardExp.byArm.stock.void, 0);
		assert.equal(hardExp.commonPairs[0].all.commonNonVoid, 1);
		assert.equal(hardExp.commonPairs[0].all.treatmentExact, 1);
		assert.equal(hardExp.commonPairs[0].all.baselineExact, 0);

		// 2. readGate enforces maxVoidFacts: 0 -> verdict FAIL!
		const gFail = readGate({
			first: new Map<TaskSetKey, string>([["v3-twostep-r3", runVoid]]),
			rerun: new Map(),
			retry: new Map(),
			stopped: [],
			decision: decisionR3,
			decisionSha256: sha256File(DECISION_R3_PATH),
			benchRoot: ROOT,
			candidateArm: "candidate",
			baselineArm: "stock",
			taskSets: ["v3-twostep-r3"],
		});
		assert.equal(gFail.verdict, "FAIL");
		assert.equal(gFail.voidFacts.total, 1);
		assert.ok(gFail.reasons.some((r) => r.includes("void hard facts exceeded limit (1 > 0)")));

		// 3. Pin-pressure / mixed-source transparency table renders explicit user-stated vs file/tool breakdown.
		const runPin = join(dir, "run-pin");
		writeSyntheticRun(runPin, DECISION_SCALED_PATH, [
			makeUnit("stock", "s01", {
				probes: [
					makeFactProbe({ id: "q01", factId: "u01", kind: "exact", expected: "A", reply: "ANSWER: A", score: { exact: true, normalized: true, unknown: false, formatOk: true, answer: "A" } }),
					makeFactProbe({ id: "q02", factId: "f07", kind: "file", expected: "B", reply: "ANSWER: unknown", score: { exact: false, normalized: false, unknown: true, formatOk: true, answer: "unknown" } }),
				],
			}),
			makeUnit("candidate", "s01", {
				probes: [
					makeFactProbe({ id: "q01", factId: "u01", kind: "exact", expected: "A", reply: "ANSWER: A", score: { exact: true, normalized: true, unknown: false, formatOk: true, answer: "A" } }),
					makeFactProbe({ id: "q02", factId: "f07", kind: "file", expected: "B", reply: "ANSWER: B", score: { exact: true, normalized: true, unknown: false, formatOk: true, answer: "B" } }),
				],
			}),
		]);
		const sumPin = summarizeRun(runPin, loadDecision(DECISION_SCALED_PATH), { decisionPath: DECISION_SCALED_PATH, write: false });
		assert.match(sumPin.markdown, /Fact recall by source \(user-stated \/ pin-targeted vs\. file or tool output\):/);
		assert.match(sumPin.markdown, /Paired source delta \(candidate - stock, 1 sessions\): user-stated exact \+0\.0 pts \(1\/1 vs 1\/1\), file or tool output exact \+100\.0 pts \(1\/1 vs 0\/1\)\./);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1 regression: early-closed HTTP 200 with stale clientAborted followed by long-running tool classifies as tool timeout, not still generating", () => {
	const p = makeFactProbe({ id: "q02", timedOut: true, finalStopReason: "aborted", requests: 2 });
	const t0 = 1_798_126_816_243;
	const stepEnd = t0 + 900_085;
	const rows = [
		{
			startedAt: t0 + 15,
			endedAt: t0 + 1_514,
			status: 200,
			generationId: "gen-early-200",
			clientAborted: true,
			finishReason: "tool_calls",
			step: "q02",
		},
	];
	// 1. With tool spans (exact stock/s09/q02 scenario): bash ran for 898.5s until abort -> model-side tool timeout.
	const withTools = probeCause(p, rows, false, stepEnd, [{ name: "bash", start: t0 + 1_509, end: t0 + 900_050 }], "aborted");
	assert.equal(withTools.cause, "model-side");
	assert.match(withTools.why, /timed out in a tool the model started \(bash\)/);
	assert.doesNotMatch(withTools.why, /still generating/);

	// 2. Without tool spans, lastStop === "toolUse" -> still diagnoses tool timeout rather than still generating.
	const withLastStop = probeCause(p, rows, false, stepEnd, undefined, "toolUse");
	assert.equal(withLastStop.cause, "model-side");
	assert.match(withLastStop.why, /timed out in a tool the model started/);

	// 3. Early-closed HTTP 200 with clean finishReason ("stop") and NO running tool -> infrastructure stall, not still generating.
	const noTool = probeCause(
		p,
		[{ ...rows[0], finishReason: "stop" }],
		false,
		stepEnd,
		[],
		"stop",
	);
	assert.equal(noTool.cause, "infrastructure");
	assert.match(noTool.why, /with no tool running/);
});

test("dynamic position-based past_2k classifies 43 past_2k and 117 within_2k facts on v3-twostep-r3 and preserves legacy fallback", () => {
	const r3 = readJson<TaskSet>(join(ROOT, "taskset/taskset-v3-twostep-r3-0200-heldout.json"));
	const index = buildPast2kFactIndex(r3);
	let past = 0;
	let within = 0;
	let twostepWithin = 0;
	let twostepPast = 0;
	for (const s of r3.sessions) {
		const sessionPast = index.get(s.id);
		assert.ok(sessionPast, `missing session ${s.id} in past2k index`);
		for (const p of s.probes) {
			if (p.type !== "fact") continue;
			const isP = isPast2kToolOutputFact({ factId: p.factId, kind: p.kind }, sessionPast);
			const isTwoStep = ["c1", "c2", "c3", "c4"].includes(p.factId);
			if (isP) {
				past++;
				if (isTwoStep) twostepPast++;
			} else {
				within++;
				if (isTwoStep) twostepWithin++;
			}
		}
	}
	assert.equal(past, 43, "v3-twostep-r3 has 43 facts planted at char offset >= 2,000");
	assert.equal(within, 117, "v3-twostep-r3 has 117 facts planted within 2,000 chars");
	assert.equal(twostepPast, 43, "all 43 past_2k facts in v3-twostep-r3 are two-step pointer targets");
	assert.equal(twostepWithin, 37, "37 of 80 two-step pointer targets in v3-twostep-r3 sit within 2,000 chars");

	// Verify summarizeArm wires past2kIndex per session (whereas omitting it falls back to legacy f09/h03/h06).
	const s01 = r3.sessions[0];
	const s01Past = index.get(s01.id)!;
	assert.ok(s01Past.size > 0, "s01 has at least one past_2k fact");
	const probes = s01.probes
		.filter((p): p is FactProbe => p.type === "fact")
		.map((p) => makeFactProbe({ id: p.id, factId: p.factId, kind: p.kind, expected: p.expected }));
	const unit = makeUnit("candidate", s01.id, { probes });
	const withIndex = summarizeArm("candidate", [unit], zFor(0.95), index);
	assert.equal(withIndex.byTruncation.past2k.exact.n, s01Past.size);
	assert.equal(withIndex.byTruncation.within2k.exact.n, probes.length - s01Past.size);
	const withoutIndex = summarizeArm("candidate", [unit], zFor(0.95));
	assert.equal(withoutIndex.byTruncation.past2k.exact.n, 0, "legacy ID fallback classifies none of c1..k2 as past_2k");
	assert.equal(isPast2kToolOutputFact({ factId: "f09", kind: "toolnum" }), true);
	assert.equal(isPast2kToolOutputFact({ factId: "h03", kind: "toolnum" }), true);
	assert.equal(isPast2kToolOutputFact({ factId: "h06", kind: "toolnum" }), true);

	// Also confirm v3-hard (40/120), stock1m (15/90), and pin-pressure (10/90) counts remain exact.
	for (const [path, expPast, expWithin] of [
		["taskset/taskset-v3-hard-0200-heldout.json", 40, 120],
		["taskset/taskset-v2-0200-stock1m.json", 15, 90],
		["taskset/taskset-pin-pressure-0200.json", 10, 90],
	] as const) {
		const ts = readJson<TaskSet>(join(ROOT, path));
		const idx = buildPast2kFactIndex(ts);
		let pCount = 0;
		let wCount = 0;
		for (const s of ts.sessions) {
			const set = idx.get(s.id)!;
			for (const pr of s.probes) {
				if (pr.type !== "fact") continue;
				if (set.has(pr.factId)) pCount++;
				else wCount++;
			}
		}
		assert.equal(pCount, expPast, `${path} past_2k count`);
		assert.equal(wCount, expWithin, `${path} within_2k count`);
	}
});
