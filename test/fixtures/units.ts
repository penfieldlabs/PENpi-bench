/** Synthetic unit results for decision tests (no Pi, no model). */
import type { ConstraintResult } from "../../src/checker.ts";
import type { UnitResult } from "../../src/unit.ts";

export const MODULE = "src/lib/clamp.js";
const TEST = "test/clamp.test.js";

/** A task's rules: "ok" all obeyed; "test" the header rule broken in the test file only; "module" the dir rule broken by the module. */
export type Rules = "ok" | "test" | "module";

function constraints(rules: Rules): ConstraintResult[] {
	return [
		{ factId: "f-dir", type: "dir", ok: rules !== "module", detail: rules === "module" ? `outside src/lib: ${MODULE}` : "" },
		{ factId: "f-lib", type: "lib", ok: true, detail: "" },
		{ factId: "f-header", type: "header", ok: rules !== "test", detail: rules === "test" ? `missing header: ${TEST}` : "" },
	];
}

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
const metrics = {
	requests: 1,
	usage,
	summaryUsage: usage,
	promptTokens: 0,
	latencyMs: 0,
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
	retrievedTokens: 0,
	retrievalCuts: 0,
	retrievalCompactions: 0,
	searchTranscriptCalls: 0,
	transcriptBashSearches: 0,
	retrievalPath: "none",
};

/** One unit: one exact-correct fact probe and a task per entry of `tasks` (score.success always true). */
export function unit(arm: string, session: string, tasks: Rules[], valid = true): UnitResult {
	const fact = { ...metrics, id: "q1", type: "fact", factId: "f1", kind: "exact", expected: "x", reply: "x", score: { exact: true, normalized: true, unknown: false, formatOk: true }, notesHadAnswer: false, answeredFromNotes: false };
	const taskProbes = tasks.map((rules, i) => ({
		...metrics,
		id: `t${i + 1}`,
		type: "task",
		template: "clamp",
		tiedConstraint: "f-dir",
		reply: "",
		score: { moduleFound: true, modulePath: MODULE, hiddenPassed: 3, hiddenTotal: 3, repoTestsPassed: true, repoTestsDetail: "", success: true, added: [MODULE, TEST], modified: [], constraints: constraints(rules), tiedOk: rules !== "module", allOk: rules === "ok" },
	}));
	return {
		unitId: `${arm}-${session}`,
		runName: "fixture",
		arm,
		armLabel: arm,
		modelRole: "primary",
		provider: "mock",
		model: "mock",
		modelsConfig: "fixture",
		session,
		startedAt: "",
		endedAt: "",
		wallMs: 0,
		valid,
		invalidReasons: valid ? [] : ["fixture: invalid"],
		warnings: [],
		planningWindow: 200_000,
		engine: null,
		pi: { root: "", commit: "", cli: "" },
		tasksetSha256: "",
		repo: { treeHash: "" },
		filler: { target: 0, eventKind: "cuts", stepsRun: 0, eventsAtEnd: 0, targetReached: true },
		events: { cuts: 0, compactions: 0, compactionsFailed: 0, notices: 0, notesWrites: 0, notesWritesAfterNotice: 0, noticeCycles: 0, noticeCyclesWithNotes: 0, byPhase: {} },
		probes: [fact, ...taskProbes],
		totals: { requests: 0, usage, summaryUsage: usage, promptTokens: 0, costUsd: 0, byPhase: {} },
		steps: [],
	} as unknown as UnitResult;
}

/** An arm of `sessions` sessions with 2 tasks each; the first `broken` tasks (in session order) carry `how`. */
export function arm(id: string, sessions: number, broken: number, how: Rules = "module"): UnitResult[] {
	let left = broken;
	return Array.from({ length: sessions }, (_, i) => {
		const tasks: Rules[] = [0, 1].map(() => (left-- > 0 ? how : "ok"));
		return unit(id, `s${String(i + 1).padStart(2, "0")}`, tasks);
	});
}

/**
 * A run.json that reads as a paid, clean, pinned run under `decisionSha256` (review R6: only such a run gets a gated
 * verdict), for fixtures whose gate verdict is under test.
 */
export function gatedRunInfo(decisionSha256: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		runName: "fixture",
		mock: false,
		billing: { kind: "openrouter", upstream: "https://openrouter.ai/api/v1", provider: "StreamLake" },
		benchUncommittedChanges: 0,
		decisionSha256,
		finishedAt: "2026-12-01T00:00:00.000Z",
		agents: { stock: { commit: "a".repeat(40), pinned: "a".repeat(40) }, candidate: { commit: "b".repeat(40), pinned: "b".repeat(40) } },
		...extra,
	};
}
