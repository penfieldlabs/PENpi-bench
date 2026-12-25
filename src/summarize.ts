/**
 * Per-arm summary, cross-arm comparison with binomial confidence intervals, and the decision rules.
 * Reads runs/<run>/units/<arm>/<session>/result.json, writes runs/<run>/summary.{json,md}.
 *
 * Only valid units count. Comparisons between two arms use the sessions that are valid in both
 * (the task set is identical, so the samples are paired by session). The gated intervals are Newcombe's
 * independent-sample intervals; beside them, session-level paired intervals (a paired t and a bootstrap over
 * sessions) are reported, since facts within a session are not independent (review finding M4).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compliant, complianceGate, complianceReport, RULES, ruleOk } from "./compliance.ts";
import type { CompactionRecord } from "./collector.ts";
import { type DecisionFile, isRemoteUrl, loadDecision } from "./config.ts";
import { parseEngineLog } from "./enginelog.ts";
import { BREAKDOWN_FIELDS, bodyScan, requestEvidence, sumBreakdowns, type UnmatchedBreakdown, unmatchedBreakdown } from "./requests.ts";
import { armFailures, storedEvidence } from "./armfail.ts";
import { comparability, factNormalizers, locateRun, markNoModule, recordedCompactions, rescoreStrict, runTaskset, sessionFileOf, summaryValues } from "./rulesv4.ts";
import type { Probe, Session, TaskSet } from "./taskgen.ts";
import { storedRows, storedTools, timeoutsByCause } from "./timeouts.ts";
import { flaggedProbes } from "./scan.ts";
import { bootstrapPaired, type Difference, fmtDiff, fmtProp, newcombe, pairedT, type Proportion, pct, type SessionPair, wilson, zFor } from "./stats.ts";
import type { FactProbeResult, TaskProbeResult, UnitResult } from "./unit.ts";
import { mean, nowIso, parseJsonlSafe, quantile, readJson, sha256File, sum, writeJson } from "./util.ts";

const KINDS = ["exact", "constraint", "file", "toolnum"] as const;
const KIND_LABEL: Record<string, string> = { exact: "exact strings", constraint: "constraints", file: "file contents", toolnum: "tool-output numbers" };
/** Character offset threshold matching Pi's 2,000-char summarizer tool-result truncation horizon. */
export const PAST_2K_CHAR_HORIZON = 2000;
/** Legacy fallback IDs for procedural >2k audit-script outputs when no taskset session object is available (`f09`, `h03`, `h06`). */
export const PAST_2K_TOOL_OUTPUT_FACT_IDS = new Set(["f09", "h03", "h06"]);

function renderedPlantOutput(pf: { path: string; content: string }): string | null {
	if (!pf.path.endsWith(".mjs")) return pf.content;
	const m = pf.content.match(/^#!\/usr\/bin\/env node\nprocess\.stdout\.write\(([\s\S]+)\);\n?$/);
	if (!m) return null;
	try {
		const parsed = JSON.parse(m[1]);
		return typeof parsed === "string" ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Dynamically identifies facts positioned at character offset >= 2,000 in their planted file or script output
 * (the horizon where Pi's compaction summarizer truncates tool results). Falls back to `PAST_2K_TOOL_OUTPUT_FACT_IDS`
 * for procedural `.mjs` scripts whose stdout is not a static string literal (e.g. `auditScript` for `f09`/`h03`/`h06`).
 */
export function buildPast2kFactIndex(taskset: TaskSet | null | undefined): Map<string, Set<string>> {
	const index = new Map<string, Set<string>>();
	if (!taskset) return index;
	for (const session of taskset.sessions) {
		const past2k = new Set<string>();
		for (const fact of session.facts) {
			if (fact.source === "user" || USER_STATED_KINDS.has(fact.kind)) continue;
			if (!fact.path) {
				if (PAST_2K_TOOL_OUTPUT_FACT_IDS.has(fact.id)) past2k.add(fact.id);
				continue;
			}
			const pf = session.replant?.files?.find((p) => p.path === fact.path) ?? session.plantFiles.find((p) => p.path === fact.path);
			if (!pf) {
				if (PAST_2K_TOOL_OUTPUT_FACT_IDS.has(fact.id)) past2k.add(fact.id);
				continue;
			}
			const text = renderedPlantOutput(pf);
			if (text !== null) {
				if (text.indexOf(fact.value) >= PAST_2K_CHAR_HORIZON) past2k.add(fact.id);
			} else if (PAST_2K_TOOL_OUTPUT_FACT_IDS.has(fact.id)) {
				past2k.add(fact.id);
			}
		}
		index.set(session.id, past2k);
	}
	return index;
}

export function isPast2kToolOutputFact(f: Pick<FactProbeResult, "factId" | "kind">, sessionPast2k?: ReadonlySet<string> | Session): boolean {
	if (sessionPast2k instanceof Set) return sessionPast2k.has(f.factId);
	if (sessionPast2k && "facts" in sessionPast2k) {
		const idx = buildPast2kFactIndex({ version: 0, seed: "", sessions: [sessionPast2k] } as unknown as TaskSet);
		return idx.get(sessionPast2k.id)?.has(f.factId) ?? false;
	}
	return PAST_2K_TOOL_OUTPUT_FACT_IDS.has(f.factId);
}

/** Facts the user stated (6 per session) and facts the agent only observed in a file or a tool's output (4 per session). */
export const USER_STATED_KINDS = new Set(["exact", "constraint"]);

export function loadResults(runDir: string): UnitResult[] {
	const root = join(runDir, "units");
	if (!existsSync(root)) return [];
	const out: UnitResult[] = [];
	for (const arm of readdirSync(root).sort())
		for (const session of readdirSync(join(root, arm)).sort()) {
			const p = join(root, arm, session, "result.json");
			if (existsSync(p)) out.push(readJson<UnitResult>(p));
		}
	return out;
}

function facts(units: UnitResult[]): FactProbeResult[] {
	return units.flatMap((u) => u.probes.filter((p): p is FactProbeResult => p.type === "fact"));
}

function tasks(units: UnitResult[]): TaskProbeResult[] {
	return units.flatMap((u) => u.probes.filter((p): p is TaskProbeResult => p.type === "task"));
}

function countBy(xs: string[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const x of xs) out[x] = (out[x] ?? 0) + 1;
	return out;
}

function dist(xs: number[]): { mean: number; p50: number; p90: number; max: number; n: number } {
	const s = xs.slice().sort((a, b) => a - b);
	return { mean: mean(s), p50: quantile(s, 0.5), p90: quantile(s, 0.9), max: s.length ? s[s.length - 1] : Number.NaN, n: s.length };
}

export interface ArmSummary {
	arm: string;
	label: string;
	models: string[];
	planningWindow?: number;
	units: number;
	valid: number;
	invalidReasons: Record<string, number>;
	factExact: Proportion;
	factNormalized: Proportion;
	byKind: Record<string, { exact: Proportion; normalized: Proportion }>;
	/** Exact-match fact recall by where the fact came from: user-stated (exact strings, constraints) or observed in a file or a tool's output. */
	bySource: { userStated: Proportion; observed: Proportion };
	/** Fact recall stratified by truncation horizon: within_2k (offset < 2,000 or user-stated) vs past_2k (planted file/tool output offset >= 2,000). */
	byTruncation: {
		within2k: { exact: Proportion; normalized: Proportion };
		past2k: { exact: Proportion; normalized: Proportion };
	};
	unknownRate: Proportion;
	formatOk: Proportion;
	taskSuccess: Proportion;
	tiedAdherence: Proportion;
	allAdherence: Proportion;
	violationsByRule: Record<string, Proportion>;
	recallProbeRate: Proportion;
	recallCallsPerFactProbe: number;
	searchProbeRate: Proportion;
	searchCallsPerFactProbe: number;
	/** Of the recalls in fact probes, the share that read an entry context_search had just returned. */
	recallsFromSearch: Proportion;
	searchTokensPerFactProbe: ReturnType<typeof dist>;
	retrievedTokensPerFactProbe: ReturnType<typeof dist>;
	retrievalPaths: Record<string, number>;
	retrievalPathsCorrect: Record<string, number>;
	searchTranscriptCalls: number;
	transcriptBashSearches: number;
	answeredFromNotes: Proportion;
	notesHadAnswer: Proportion;
	recalledTokensPerFactProbe: ReturnType<typeof dist>;
	recalledTokensPerProbe: ReturnType<typeof dist>;
	retrievalCutsPerProbe: number;
	retrievalCompactionsPerProbe: number;
	cutsPerUnit: number;
	compactionsPerUnit: number;
	compactionsFailedPerUnit: number;
	fillerStepsPerUnit: number;
	noticesPerUnit: number;
	silentTruncationsPerUnit: number;
	notesWritesPerUnit: number;
	noticeCyclesWithNotes: Proportion;
	/** Billed cost per unit where the run billed through OpenRouter, else Pi's computed cost (see costSources). */
	costPerUnitUsd: number;
	/** Pi's own computation (tokens x models.json prices), per unit. */
	piCostPerUnitUsd: number;
	/** How many valid units' costUsd is billed vs Pi-computed. */
	costSources: Record<string, number>;
	/** Units whose billing lookup missed some generations. */
	billingIncomplete: number;
	/** Share of Pi's computed cost spent on compaction summaries. */
	summaryCostShare: number;
	promptTokensPerUnit: number;
	cacheReadPerUnit: number;
	outputTokensPerUnit: number;
	promptTokensPerFactProbe: number;
	costPerFactProbeUsd: number;
	latencyPerFactProbeMs: ReturnType<typeof dist>;
	unitWallMs: ReturnType<typeof dist>;
	/** Sum of interactive step wall times (ms) per unit, excluding post-unit billing lookups. */
	interactiveWallMs: ReturnType<typeof dist>;
	/** Post-unit billing lookup time (ms) per unit (0 when not recorded or unbilled). */
	billingLookupMs: ReturnType<typeof dist>;
	/** The engine file's (engine-file arms) or the builtin entry file's SHA-256: the entry file only. */
	engineSha256: string[];
	/** Builtin engines: the whole extension tree's SHA-256 (undefined in units from before it was recorded). */
	engineTreeSha256: string[];
	/** The agent checkout's tracked uncommitted changes at unit start: the most over the arm's units (null: not recorded). */
	checkoutChanges: number | null;
}

export function summarizeArm(arm: string, units: UnitResult[], z: number, past2kIndex?: ReadonlyMap<string, ReadonlySet<string>>): ArmSummary {
	const valid = units.filter((u) => u.valid);
	const fs = facts(valid);
	const ts = tasks(valid);
	// Probes that never ran (version 3, arm failures) count in the outcomes, not in how probes used tools or cost.
	const all = valid.flatMap((u) => u.probes).filter((p) => !p.notRun);
	const ran = fs.filter((f) => !f.notRun);
	const prop = (pred: (x: FactProbeResult) => boolean, xs = fs) => wilson(xs.filter(pred).length, xs.length, z);
	const invalidReasons: Record<string, number> = {};
	for (const u of units)
		for (const r of u.invalidReasons) {
			const norm = r.replace(/\d+/g, "#");
			const key = norm.length > 240 ? `${norm.slice(0, 237)}...` : norm;
			invalidReasons[key] = (invalidReasons[key] ?? 0) + 1;
		}
	const byKind: ArmSummary["byKind"] = {};
	for (const k of KINDS) {
		const ks = fs.filter((f) => f.kind === k);
		byKind[k] = { exact: wilson(ks.filter((f) => f.score.exact).length, ks.length, z), normalized: wilson(ks.filter((f) => f.score.normalized).length, ks.length, z) };
	}
	const tied = ts.filter((t) => t.score.tiedOk !== null);
	const violationsByRule: Record<string, Proportion> = {};
	for (const rule of ["dir", "lib", "header"]) {
		const applicable = ts.flatMap((t) => t.score.constraints.filter((c) => c.type === rule && c.ok !== null));
		violationsByRule[rule] = wilson(applicable.filter((c) => c.ok === false).length, applicable.length, z);
	}
	const per = (f: (u: UnitResult) => number) => mean(valid.map(f));
	const piCost = (u: UnitResult) => u.totals.piCostUsd ?? u.totals.costUsd;
	const totalPiCost = sum(valid.map(piCost));
	const cycles = sum(valid.map((u) => u.events.noticeCycles));
	const past2kFacts: FactProbeResult[] = [];
	const within2kFacts: FactProbeResult[] = [];
	for (const u of valid) {
		const sessionPast2k = past2kIndex?.get(u.session);
		for (const p of u.probes) {
			if (p.type !== "fact") continue;
			if (isPast2kToolOutputFact(p, sessionPast2k)) past2kFacts.push(p);
			else within2kFacts.push(p);
		}
	}
	return {
		arm,
		label: units[0]?.armLabel ?? arm,
		models: [...new Set(units.map((u) => `${u.modelsConfig}:${u.provider}/${u.model}`))],
		planningWindow: units[0]?.planningWindow,
		units: units.length,
		valid: valid.length,
		invalidReasons,
		factExact: prop((f) => f.score.exact),
		factNormalized: prop((f) => f.score.normalized),
		byKind,
		bySource: {
			userStated: prop((f) => f.score.exact, fs.filter((f) => USER_STATED_KINDS.has(f.kind))),
			observed: prop((f) => f.score.exact, fs.filter((f) => !USER_STATED_KINDS.has(f.kind))),
		},
		byTruncation: {
			within2k: { exact: prop((f) => f.score.exact, within2kFacts), normalized: prop((f) => f.score.normalized, within2kFacts) },
			past2k: { exact: prop((f) => f.score.exact, past2kFacts), normalized: prop((f) => f.score.normalized, past2kFacts) },
		},
		unknownRate: prop((f) => f.score.unknown, ran),
		formatOk: prop((f) => f.score.formatOk, ran),
		taskSuccess: wilson(ts.filter((t) => t.score.success).length, ts.length, z),
		tiedAdherence: wilson(tied.filter((t) => t.score.tiedOk === true).length, tied.length, z),
		allAdherence: wilson(ts.filter((t) => t.score.allOk).length, ts.length, z),
		violationsByRule,
		recallProbeRate: prop((f) => f.recallCalls > 0, ran),
		recallCallsPerFactProbe: mean(ran.map((f) => f.recallCalls)),
		searchProbeRate: prop((f) => f.searchCalls > 0, ran),
		searchCallsPerFactProbe: mean(ran.map((f) => f.searchCalls)),
		recallsFromSearch: wilson(sum(ran.map((f) => f.searchHitsRecalled)), sum(ran.map((f) => f.recallCalls)), z),
		searchTokensPerFactProbe: dist(ran.map((f) => f.searchTokens)),
		retrievedTokensPerFactProbe: dist(ran.map((f) => f.retrievedTokens)),
		retrievalPaths: countBy(ran.map((f) => (f.answeredFromNotes ? "notes" : f.retrievalPath))),
		retrievalPathsCorrect: countBy(ran.filter((f) => f.score.normalized).map((f) => (f.answeredFromNotes ? "notes" : f.retrievalPath))),
		searchTranscriptCalls: sum(all.map((p) => p.searchTranscriptCalls)),
		transcriptBashSearches: sum(all.map((p) => p.transcriptBashSearches)),
		answeredFromNotes: prop((f) => f.answeredFromNotes, ran),
		notesHadAnswer: prop((f) => f.notesHadAnswer, ran),
		recalledTokensPerFactProbe: dist(ran.map((f) => f.recalledTokens)),
		recalledTokensPerProbe: dist(all.map((p) => p.recalledTokens)),
		retrievalCutsPerProbe: mean(all.map((p) => p.retrievalCuts)),
		retrievalCompactionsPerProbe: mean(all.map((p) => p.retrievalCompactions)),
		cutsPerUnit: per((u) => u.events.cuts),
		compactionsPerUnit: per((u) => u.events.compactions),
		compactionsFailedPerUnit: per((u) => u.events.compactionsFailed),
		fillerStepsPerUnit: per((u) => u.filler.stepsRun),
		noticesPerUnit: per((u) => u.events.notices),
		silentTruncationsPerUnit: per((u) => u.engine?.silentTruncations ?? 0),
		notesWritesPerUnit: per((u) => u.events.notesWrites),
		noticeCyclesWithNotes: wilson(sum(valid.map((u) => u.events.noticeCyclesWithNotes)), cycles, z),
		costPerUnitUsd: per((u) => u.totals.costUsd),
		piCostPerUnitUsd: per(piCost),
		costSources: countBy(valid.map((u) => u.totals.costSource ?? "pi-computed")),
		billingIncomplete: valid.filter((u) => u.totals.billing && !u.totals.billing.complete).length,
		summaryCostShare: totalPiCost > 0 ? sum(valid.map((u) => u.totals.summaryUsage.cost)) / totalPiCost : 0,
		promptTokensPerUnit: per((u) => u.totals.promptTokens),
		cacheReadPerUnit: per((u) => u.totals.usage.cacheRead + u.totals.summaryUsage.cacheRead),
		outputTokensPerUnit: per((u) => u.totals.usage.output + u.totals.summaryUsage.output),
		promptTokensPerFactProbe: mean(ran.map((f) => f.promptTokens)),
		costPerFactProbeUsd: mean(ran.map(probeCost)),
		latencyPerFactProbeMs: dist(ran.map((f) => f.latencyMs)),
		unitWallMs: dist(valid.map((u) => u.wallMs)),
		interactiveWallMs: dist(valid.map((u) => u.interactiveWallMs ?? u.wallMs)),
		billingLookupMs: dist(valid.map((u) => u.billingLookupMs ?? 0)),
		engineSha256: [...new Set(units.flatMap((u) => (u.engine ? [u.engine.sha256Before] : [])))],
		engineTreeSha256: [...new Set(units.flatMap((u) => (u.engine?.tree ? [u.engine.tree.sha256Before] : [])))],
		checkoutChanges: units.some((u) => u.pi.changes) ? Math.max(...units.map((u) => u.pi.changes?.tracked ?? 0)) : null,
	};
}

/** A probe's cost: billed when the unit was billed, else Pi's computation. */
const probeCost = (p: { billedUsd?: number; usage: { cost: number }; summaryUsage: { cost: number } }) => p.billedUsd ?? p.usage.cost + p.summaryUsage.cost;

/**
 * Pairs: one per session the run registered (run.json's sessions, review R2), and any other session either arm ran. A
 * pair is dropped when either unit is invalid or missing, so a run stopped after 20 of 30 sessions has 10 dropped
 * pairs. Without `registered` (a run.json that lists no sessions), the sessions either arm ran. The reasons are listed
 * per pair.
 */
export function pairStatus(treatment: UnitResult[], baseline: UnitResult[], registered?: string[]) {
	const t = new Map(treatment.map((u) => [u.session, u]));
	const b = new Map(baseline.map((u) => [u.session, u]));
	const sessions = [...new Set([...(registered ?? []), ...t.keys(), ...b.keys()])].sort();
	const why = (u: UnitResult | undefined, arm: string) => (!u ? [`${arm} missing`] : u.valid ? [] : [`${arm} invalid: ${u.invalidReasons[0] ?? "?"}`]);
	const dropped = sessions.flatMap((s) => {
		const reasons = [...why(t.get(s), treatment[0]?.arm ?? "treatment"), ...why(b.get(s), baseline[0]?.arm ?? "baseline")];
		return reasons.length ? [{ session: s, reasons }] : [];
	});
	return { pairs: sessions.length, kept: sessions.length - dropped.length, dropped };
}

/** Fact (or task) counts over the sessions valid in both arms. */
function paired(a: UnitResult[], b: UnitResult[], metric: (u: UnitResult) => { k: number; n: number }) {
	const va = new Map(a.filter((u) => u.valid).map((u) => [u.session, u]));
	const vb = new Map(b.filter((u) => u.valid).map((u) => [u.session, u]));
	const sessions = [...va.keys()].filter((s) => vb.has(s)).sort();
	const ma = sessions.map((s) => metric(va.get(s)!));
	const mb = sessions.map((s) => metric(vb.get(s)!));
	return { sessions, a: { k: sum(ma.map((x) => x.k)), n: sum(ma.map((x) => x.n)) }, b: { k: sum(mb.map((x) => x.k)), n: sum(mb.map((x) => x.n)) } };
}

const factMetric = (field: "exact" | "normalized") => (u: UnitResult) => {
	const fs = u.probes.filter((p): p is FactProbeResult => p.type === "fact");
	return { k: fs.filter((f) => f.score[field]).length, n: fs.length };
};
const taskMetric = (u: UnitResult) => {
	const ts = u.probes.filter((p): p is TaskProbeResult => p.type === "task");
	return { k: ts.filter((t) => t.score.success).length, n: ts.length };
};
/** Thrash: cuts (or compactions) that followed a retrieval result, per probe that ran, on the given sessions' valid units. */
const retrievalCuts = (units: UnitResult[], sessions: string[]) =>
	mean(units.filter((u) => u.valid && sessions.includes(u.session)).flatMap((u) => u.probes.filter((p) => !p.notRun).map((p) => p.retrievalCuts)));
/** Thrash: tokens retrieval tools (context_recall + context_search) brought back, per fact probe. */
const retrievedTokens = (units: UnitResult[], sessions: string[]) =>
	mean(units.filter((u) => u.valid && sessions.includes(u.session)).flatMap((u) => u.probes.filter((p) => p.type === "fact" && !p.notRun).map((p) => p.retrievedTokens)));

/**
 * Compaction events and summarization requests in one unit, from two independent records:
 * - Pi's RPC events: compaction_end per attempt. Completed (a result, not aborted, no error) = a compaction
 *   event; one that carries summary usage, or failed with an error (not aborted), = a summarization request.
 *   Attempts cancelled before any request (the engine cancels every compaction in session_before_compact; Pi still
 *   emits compaction_start and an aborted compaction_end) are counted apart, not as events.
 * - Pi's session file: every `compaction` entry is a compaction event, every `branch_summary` entry a
 *   summarization request.
 * Each count is the larger of the two sources. Summary tokens billed to the unit with no request seen count as one.
 * - The billing proxy, independently of Pi: every request the agent sent. Each request ends in exactly one assistant
 *   message (an answer, a tool call, a length stop or an error); a failed attempt that never reached the proxy
 *   leaves an error message and no request. Requests beyond the unit's assistant messages are unexplained: model
 *   calls outside the session (compaction summaries in stock Pi, or any stray call). In the candidate each counts
 *   as a possible summarization request.
 */
export function summarizationEvidence(u: UnitResult, unexplained?: number) {
	const recs = u.steps.flatMap((s) => (s as { compactions?: CompactionRecord[] }).compactions ?? []);
	const used = (x?: { input: number; output: number; cacheRead: number }) => !!x && x.input + x.output + x.cacheRead > 0;
	const completed = recs.filter((c) => c.ok).length;
	const calls = recs.filter((c) => used(c.usage) || (!c.ok && !c.aborted && !!c.error)).length;
	const entries = u.sessionFile?.compactionEntries ?? 0;
	const branch = u.sessionFile?.branchSummaryEntries ?? 0;
	const tokens = used(u.totals.summaryUsage);
	const reconciliation = requestReconciliation(u);
	return {
		compactionEvents: Math.max(completed, entries),
		summarizationRequests: Math.max(calls + branch, tokens ? 1 : 0, unexplained ?? reconciliation?.unexplained ?? 0),
		reconciliation,
		cancelledAttempts: recs.filter((c) => c.aborted && !used(c.usage)).length,
		sessionFileChecked: !!u.sessionFile,
	};
}

/**
 * Proxy requests against the session: requests the billing proxy forwarded, the unit's assistant messages (errors
 * and aborts included) and the retries Pi recorded. Unexplained = requests beyond the assistant messages.
 * undefined when the unit had no billing proxy.
 */
export function requestReconciliation(u: UnitResult) {
	const proxy = u.totals.billing?.requests;
	if (proxy === undefined) return undefined;
	const steps = u.steps as Array<{ requests: number; retries?: number; errors?: string[] }>;
	const assistantMessages = sum(steps.map((s) => s.requests));
	return {
		proxyRequests: proxy,
		assistantMessages,
		errors: sum(steps.map((s) => s.errors?.length ?? 0)),
		retries: sum(steps.map((s) => s.retries ?? 0)),
		unexplained: Math.max(0, proxy - assistantMessages),
	};
}

const armFailureLines = (v2: RulesV2Evidence) => [
	...(v2.armFailures?.length ? v2.armFailures.map((n) => `arm failures: ${n}`) : ["arm failures: none"]),
	...(v2.armFailureNotes ?? []).map((n) => `arm failures, not one: ${n}`),
];
const v4Lines = (v2: RulesV2Evidence) => (v2.v4Notes ?? []).map((n) => `version 4: ${n}`);
const timeoutLines = (v2: RulesV2Evidence) => (v2.timeoutNotes?.length ? v2.timeoutNotes.map((n) => `timeouts by cause: ${n}`) : ["timeouts by cause: no unit was invalid for its probes alone"]);

/** The verdict of a passed release gate (pair rules). */
export const PASS_WORDING = "PASS: no sign of harm";

/** More than `max` of the pairs dropped (3 of 30 at 10% is allowed, 4 is not). */
export const tooManyDropped = (ps: { pairs: number; dropped: unknown[] }, max: number) => ps.dropped.length > max * ps.pairs + 1e-9;

export interface Decision {
	rule: string;
	verdict: string;
	detail: string[];
}

/** The verdict of a report-only decision file: never PASS or FAIL, so it cannot be read as a gate. */
export const REPORT_ONLY_VERDICT = "REPORTED ONLY, not a gate";

/**
 * Evidence only stored files give (version 2): per treatment unit, the requests the summarization gate counts after the
 * allowlist, the requests whose body carried a summarization prompt, and whether the proxy scanned the bodies at all;
 * and the timeout-by-cause notes.
 */
export interface RulesV2Evidence {
	requests?: Map<string, { recorded: boolean; scanned: boolean; counted: number; allowlisted: Record<string, number>; summaryPrompts: Record<string, number> }>;
	timeoutNotes?: string[];
	/** Decision version 3: the units kept as arm failures (rule A), and the units rules A and B left invalid. */
	armFailures?: string[];
	armFailureNotes?: string[];
	/** Decision version 4: what the strict scorer and the module rule counted, per arm. */
	v4Notes?: string[];
	/** Review R2: the sessions the run registered (run.json), the basis of the pairs. */
	registered?: string[];
}

/** The sessions a run registered (run.json's `sessions`), or undefined when it lists none. */
export function registeredSessions(runInfo: Record<string, unknown>): string[] | undefined {
	const s = runInfo.sessions;
	return Array.isArray(s) && s.length && s.every((x) => typeof x === "string") ? (s as string[]) : undefined;
}

export function decide(byArm: Map<string, UnitResult[]>, summaries: Map<string, ArmSummary>, d: DecisionFile, v2: RulesV2Evidence = {}): Decision[] {
	return reportOnly(decideRules(byArm, summaries, d, v2), d);
}

/**
 * Report only: the ship-gate rules describe the run; the verdict never reads as a gate's. summarizeRun applies it after
 * applyV4, so "the rules would read" carries the floor, REFERENCE DRIFT and every REPEAT RUN path (review of gate-070,
 * should-fix 2).
 */
export function reportOnly(out: Decision[], d: DecisionFile): Decision[] {
	if (!d.reportOnly) return out;
	return out.map((x, i) =>
		i === 0 && x.rule.startsWith("Ship gate")
			? { rule: `Reported only, never a gate. ${x.rule.replace(/^Ship gate: /, "The release gate's rules, applied to describe this run: ")}`, verdict: REPORT_ONLY_VERDICT, detail: [`the rules would read: ${x.verdict}`, ...x.detail] }
			: x,
	);
}

function decideRules(byArm: Map<string, UnitResult[]>, summaries: Map<string, ArmSummary>, d: DecisionFile, v2: RulesV2Evidence): Decision[] {
	const z = zFor(d.confidence);
	const out: Decision[] = [];
	// ---- ship gate
	{
		const g = d.shipGate;
		const T = byArm.get(g.treatment) ?? [];
		const B = byArm.get(g.baseline) ?? [];
		const rule = `Ship gate: arm ${g.treatment} >= arm ${g.baseline} on ${g.factMetric}-match fact recall (point estimates, paired sessions); task success of ${g.treatment} not worse (${g.taskMargin === undefined ? `point estimate at least ${g.baseline}'s, paired sessions` : `point estimate at most ${pct(g.taskMargin, 0)} below ${g.baseline}, and the ${pct(d.confidence, 0)} CI of the difference not entirely below 0`}); thrash in ${g.treatment} under the bound (mean tokens retrieved by context_recall and context_search per fact probe <= ${pct(g.maxRetrievedTokensFraction, 0)} of its planning window, mean retrieval-caused cuts per probe <= ${g.maxRetrievalCutsPerProbe}); ${d.pairs ? `a pair (one session, both arms) is dropped when either unit is invalid (provider error, timeout, routing outside the pinned provider, any other invalid reason) or missing; more than ${pct(d.pairs.maxDroppedFraction, 0)} of pairs dropped means the run is repeated, not patched (verdict REPEAT RUN, gate not evaluated).` : `at least ${pct(d.minValidFraction ?? 0, 0)} of units valid in both arms.`}${g.noSummarization ? ` ${g.treatment} never summarizes: 0 compaction events and 0 summarization requests in every ${g.treatment} unit, dropped pairs included (from Pi's compaction events, its session file, and the billing proxy: a request not matched by an assistant message counts as a possible summarization request; attempts cancelled before any request are reported, not counted).` : ""}${d.pairs ? ` A pass reads "${PASS_WORDING}": at 30 pairs the compliance interval is about +-11 points, too wide to show that ${g.treatment} is as good as ${g.baseline} within the margin.` : ""}${g.compliance ? ` Rule compliance: tasks following all rules (${g.compliance.reading} reading) of ${g.treatment} at most ${pct(g.compliance.margin, 0)} below ${g.baseline} (point estimate, paired sessions), and the ${pct(d.confidence, 0)} CI of the difference not entirely below 0; the ${g.compliance.reading === "module" ? "checker" : "module"} reading is reported beside it, not gated.` : ""}`;
		const ruleV2 = [
			d.timeouts === "by-cause" ? " Timeouts by cause (version 2): a probe that timed out while the model was still generating scores a miss or a failure for that arm and the unit stays valid; a provider error, an abort, no request, or a timeout with no response keeps the unit invalid and drops the pair; filler timeouts are a D15 outcome unless the unit misses its filler target." : "",
			d.armFailures ? " Arm failures (version 3): a unit that missed its filler target, or that the per-unit guard ended (10 failures of the arm's context management), or whose other invalid reasons follow from such a failure (the plants still in view, no engine cut entries, an engine refusal), is an arm failure when its arm's own context management failed at least once for a reason other than a provider refusal (stock: a compaction that ended with an error; candidate: an overflow the engine did not recover, a refused run, a failed cut); it stays valid, the pair is kept, and each of its probes scores a miss or a failure. A provider refusal is a 429, a 5xx, an upstream or idle timeout, or no response, after Pi's retries; a unit whose every failure is a refusal is infrastructure and stays invalid, the pair dropped; a unit that missed its target with no failure stays invalid." : "",
			g.summarization?.contentCheck ? ` Content check (version 2): any ${g.treatment} request whose body carried one of Pi's summarization prompts fails the gate, however it was matched; a unit whose proxy did not scan request bodies fails it too.` : "",
			g.summarization ? ` Auxiliary request kinds allowed outside the session (written before the run): ${g.summarization.auxiliary?.length ? g.summarization.auxiliary.map((a) => `${a.kind} (${a.why})`).join("; ") : "none"}.` : "",
			d.scorer === "strict" ? " Strict scorer (version 4): an exact match needs an answer line (ANSWER in any case with the colon, markdown variants allowed); a reply without one scores no answer, and the normalized reading finds the value only as a whole token (reported)." : "",
			d.moduleNotFound ? " Module not found (version 4): a task whose module was not found, timed-out tasks included, is not compliant in both readings; where the readings disagree is reported." : "",
			d.clientErrors ? " Client errors (version 4): a probe whose final error is a 4xx other than 401 to 404, 408 and 429 (413 included) is an arm failure: the unit stays valid and the probe scores a miss or a failure." : "",
			d.armFailureKinds === "symmetric" ? " Rule A symmetric (version 4): the arm's own failures also include a request the provider refused as too long (either arm) and any planner error (the candidate)." : "",
			d.fixedFloor ? floorRule(d.fixedFloor, g.treatment) : "",
			d.referenceDrift ? driftRule(d.referenceDrift) : "",
			d.noisyBaseline ? noisyRule(d.noisyBaseline, g.baseline) : "",
		].join("");
		const ruleFull = `${rule}${ruleV2}`;
		const st = summaries.get(g.treatment);
		const sb = summaries.get(g.baseline);
		const tt = thinkingLevels(T).join(",");
		const tb = thinkingLevels(B).join(",");
		if (T.length && B.length && tt !== tb) {
			out.push({ rule: ruleFull, verdict: "NOT EVALUATED", detail: [`thinking differs: ${g.treatment} ran at ${tt}, ${g.baseline} at ${tb}; an arm is only compared with a stock arm at the same thinking level`] });
		} else if (!st || !sb || T.length === 0 || B.length === 0) {
			out.push({ rule: ruleFull, verdict: "NOT EVALUATED", detail: [`needs arms ${g.treatment} and ${g.baseline}`] });
		} else if (d.pairs && tooManyDropped(pairStatus(T, B, v2.registered), d.pairs.maxDroppedFraction)) {
			const ps = pairStatus(T, B, v2.registered);
			out.push({
				rule: ruleFull,
				verdict: "REPEAT RUN",
				detail: [
					`${ps.dropped.length} of ${ps.pairs} pairs dropped (more than ${pct(d.pairs.maxDroppedFraction, 0)}): the gate is not evaluated and the run must be repeated, not patched`,
					...ps.dropped.map((x) => `dropped ${x.session}: ${x.reasons.join("; ")}`),
					...(d.timeouts === "by-cause" ? timeoutLines(v2) : []),
					...(d.armFailures ? armFailureLines(v2) : []),
					...v4Lines(v2),
				],
			});
		} else {
			const f = paired(T, B, factMetric(g.factMetric));
			const t = paired(T, B, taskMetric);
			const detail: string[] = [`paired sessions: ${f.sessions.length}`];
			const fails: string[] = [];
			if (f.sessions.length === 0) {
				out.push({ rule: ruleFull, verdict: "INSUFFICIENT DATA", detail: ["no session is valid in both arms"] });
			} else {
				const pT = f.a.k / f.a.n;
				const pB = f.b.k / f.b.n;
				const fd = newcombe(f.a.k, f.a.n, f.b.k, f.b.n, z);
				detail.push(`fact recall ${g.treatment} ${pct(pT)} (${f.a.k}/${f.a.n}) vs ${g.baseline} ${pct(pB)} (${f.b.k}/${f.b.n}); difference ${fmtDiff(fd)}`);
				if (d.headline) detail.push(headlineLine(T, B, g, d.confidence));
				if (!(pT >= pB)) fails.push("fact recall below baseline");
				const td: Difference = newcombe(t.a.k, t.a.n, t.b.k, t.b.n, z);
				const tT = t.a.k / t.a.n;
				const tB = t.b.k / t.b.n;
				detail.push(`task success ${g.treatment} ${pct(tT)} (${t.a.k}/${t.a.n}) vs ${g.baseline} ${pct(tB)} (${t.b.k}/${t.b.n}); difference ${fmtDiff(td)}`);
				// The same tolerance as the compliance gate (review minor), so an exact 5-point gap does not fail on rounding.
				const taskOk = g.taskMargin === undefined ? t.a.k * t.b.n >= t.b.k * t.a.n : tT >= tB - g.taskMargin - 1e-9 && td.hi >= 0;
				if (!taskOk) fails.push("task success worse than baseline");
				if (g.compliance) {
					const c = complianceGate(T, B, g.compliance.reading, g.compliance.margin, z);
					detail.push(
						`tasks following all rules (${c.reading}, gated) ${g.treatment} ${fmtProp(c.treatment)} vs ${g.baseline} ${fmtProp(c.baseline)}; difference ${fmtDiff(c.diff)}`,
						`tasks following all rules (${c.other.reading}, reported) ${g.treatment} ${fmtProp(c.other.treatment)} vs ${g.baseline} ${fmtProp(c.other.baseline)}; difference ${fmtDiff(c.other.diff)}`,
					);
					if (!c.ok) fails.push("rule compliance worse than baseline");
				}
				if (g.noSummarization) {
					// Version 2: the unmatched requests counted after the allowlist, from the stored billing rows.
					const req = g.summarization ? v2.requests : undefined;
					const ev = T.map((u) => {
						const r = req?.get(u.session);
						return { u, r, e: summarizationEvidence(u, r?.recorded ? r.counted : undefined) };
					});
					const events = sum(ev.map((x) => x.e.compactionEvents));
					const requests = sum(ev.map((x) => x.e.summarizationRequests));
					const unchecked = ev.filter((x) => !x.e.sessionFileChecked).length;
					const unreconciled = ev.filter((x) => !x.e.reconciliation).length;
					const unexplained = sum(ev.map((x) => (x.r?.recorded ? x.r.counted : (x.e.reconciliation?.unexplained ?? 0))));
					detail.push(
						`summarization in ${g.treatment}: ${events} compaction events, ${requests} summarization requests over ${T.length} units (${sum(ev.map((x) => x.e.cancelledAttempts))} compaction attempts cancelled before any request; ${unexplained} proxy requests not matched by an assistant message${unreconciled ? `; ${unreconciled} units without a proxy record` : ""}${unchecked ? `; ${unchecked} units without a session-file check` : ""})`,
						...ev
							.filter((x) => x.e.compactionEvents || x.e.summarizationRequests)
							.map((x) => `summarized: ${x.u.session}: ${x.e.compactionEvents} compaction events, ${x.e.summarizationRequests} summarization requests${x.e.reconciliation?.unexplained ? ` (${x.e.reconciliation.unexplained} unexplained proxy requests: ${x.e.reconciliation.proxyRequests} sent, ${x.e.reconciliation.assistantMessages} assistant messages)` : ""}`),
					);
					if (events || requests) fails.push(`${g.treatment} summarized (compaction events or summarization requests)`);
					if (g.summarization) {
						const add = (m: Record<string, number>, x: Record<string, number>) => {
							for (const [k, n] of Object.entries(x)) m[k] = (m[k] ?? 0) + n;
							return m;
						};
						const kinds = (m: Record<string, number>) => Object.entries(m).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
						const allowed = ev.reduce((m, x) => add(m, x.r?.allowlisted ?? {}), {} as Record<string, number>);
						detail.push(`allowlisted auxiliary requests in ${g.treatment} (not counted): ${kinds(allowed)}`);
						if (g.summarization.contentCheck) {
							const prompts = ev.reduce((m, x) => add(m, x.r?.summaryPrompts ?? {}), {} as Record<string, number>);
							const hits = sum(Object.values(prompts));
							const unscanned = ev.filter((x) => !x.r?.recorded || !x.r.scanned).map((x) => x.u.session);
							detail.push(`content check: ${hits} ${g.treatment} requests carried a summarization prompt (${kinds(prompts)}); request bodies scanned in ${T.length - unscanned.length} of ${T.length} units`);
							if (hits) fails.push(`${g.treatment} sent a summarization prompt (content check)`);
							if (unscanned.length) fails.push(`content check not recorded in ${unscanned.length} ${g.treatment} units (the proxy did not scan request bodies: ${unscanned.join(", ")})`);
						}
					}
				}
				const window = st.planningWindow ?? 200_000;
				const bound = g.maxRetrievedTokensFraction * window;
				// Both thrash figures over the kept pairs (review minor: the cuts used every valid unit), failing closed when
				// either cannot be computed.
				const rt = retrievedTokens(T, f.sessions);
				const rc = retrievalCuts(T, f.sessions);
				detail.push(`thrash ${g.treatment} (kept pairs): ${Number.isNaN(rt) ? "n/a" : rt.toFixed(0)} retrieved tokens per fact probe (bound ${bound.toFixed(0)} = ${pct(g.maxRetrievedTokensFraction, 0)} of ${window}), ${Number.isNaN(rc) ? "n/a" : rc.toFixed(3)} retrieval-caused cuts per probe (bound ${g.maxRetrievalCutsPerProbe})`);
				if (Number.isNaN(rt) || Number.isNaN(rc)) fails.push("thrash not measurable (no probe ran in the kept pairs)");
				else if (rt > bound || rc > g.maxRetrievalCutsPerProbe) fails.push("thrash over the bound");
				if (d.maxVoidFacts !== undefined) {
					const kept = new Set(f.sessions);
					const voidsOf = (units: UnitResult[]) =>
						units
							.filter((u) => u.valid && kept.has(u.session))
							.flatMap((u) => u.probes.filter((p): p is FactProbeResult => p.type === "fact" && p.hard?.void === true).map((p) => `${u.arm}/${u.session}:${p.factId}`));
					const tv = voidsOf(T);
					const bv = voidsOf(B);
					const totalVoids = tv.length + bv.length;
					detail.push(
						`void hard facts (kept pairs, bound <= ${d.maxVoidFacts}): ${totalVoids} total (${g.treatment} ${tv.length}, ${g.baseline} ${bv.length})${totalVoids ? ` — ${[...tv, ...bv].slice(0, 10).join(", ")}${totalVoids > 10 ? " ..." : ""}` : ""}`,
					);
					if (totalVoids > d.maxVoidFacts) fails.push(`void hard facts exceeded limit (${totalVoids} > ${d.maxVoidFacts})`);
				}
				if (d.timeouts === "by-cause") detail.push(...timeoutLines(v2));
				if (d.armFailures) detail.push(...armFailureLines(v2));
				detail.push(...v4Lines(v2));
				if (d.pairs) {
					const ps = pairStatus(T, B, v2.registered);
					detail.push(`pairs: ${ps.kept} of ${ps.pairs} kept, ${ps.dropped.length} dropped (at most ${pct(d.pairs.maxDroppedFraction, 0)} allowed)`, ...ps.dropped.map((x) => `dropped ${x.session}: ${x.reasons.join("; ")}`));
				} else {
					const vt = st.valid / Math.max(1, st.units);
					const vb = sb.valid / Math.max(1, sb.units);
					detail.push(`valid units: ${g.treatment} ${st.valid}/${st.units}, ${g.baseline} ${sb.valid}/${sb.units}`);
					if (vt < (d.minValidFraction ?? 0) || vb < (d.minValidFraction ?? 0)) fails.push("too many invalid units");
				}
				if (fails.length) detail.push(`failed: ${fails.join("; ")}`);
				// The frozen release gate (pair rules) words a pass as what 30 pairs can show: no sign of harm. It never
				// claims non-inferiority; the compliance interval at 30 pairs is about +-11 points.
				if (!fails.length && d.pairs && g.compliance) {
					const c = complianceGate(T, B, g.compliance.reading, g.compliance.margin, z);
					detail.push(`wording: no sign of harm on these ${f.sessions.length} pairs; this does not show that ${g.treatment} is as good as ${g.baseline} within the margin (the compliance difference's interval is ${fmtDiff(c.diff)}, about +-${((c.diff.hi - c.diff.lo) * 50).toFixed(0)} points)`);
				}
				out.push({ rule: ruleFull, verdict: fails.length ? "FAIL" : d.pairs ? PASS_WORDING : "PASS", detail });
			}
		}
	}
	// ---- notice keep/drop (optional rule)
	if (d.notice) {
		const n = d.notice;
		const on = byArm.get(n.on) ?? [];
		const off = byArm.get(n.off) ?? [];
		const rule = `Pre-cut notice (${n.on} on vs ${n.off} off, exact-match fact recall, paired sessions): KEEP if ${n.on} is at least ${(n.minGain * 100).toFixed(0)} points above ${n.off}; also KEEP if the two are within ${(n.tie * 100).toFixed(0)} points and ${n.on} retrieves fewer tokens per fact probe (context_recall + context_search); otherwise DROP.`;
		if (on.length === 0 || off.length === 0) out.push({ rule, verdict: "NOT EVALUATED", detail: [`needs arms ${n.on} and ${n.off} in this run`] });
		else {
			const f = paired(on, off, factMetric("exact"));
			if (f.sessions.length === 0) out.push({ rule, verdict: "INSUFFICIENT DATA", detail: ["no session is valid in both arms"] });
			else {
				const pOn = f.a.k / f.a.n;
				const pOff = f.b.k / f.b.n;
				const rOn = retrievedTokens(on, f.sessions);
				const rOff = retrievedTokens(off, f.sessions);
				const gain = pOn - pOff;
				const keep = gain >= n.minGain || (Math.abs(gain) < n.tie && rOn < rOff);
				out.push({
					rule,
					verdict: keep ? "KEEP" : "DROP",
					detail: [
						`paired sessions: ${f.sessions.length}`,
						`${n.on} ${pct(pOn)} (${f.a.k}/${f.a.n}) vs ${n.off} ${pct(pOff)} (${f.b.k}/${f.b.n}); difference ${fmtDiff(newcombe(f.a.k, f.a.n, f.b.k, f.b.n, z))}`,
						`retrieved tokens per fact probe: ${n.on} ${rOn.toFixed(0)}, ${n.off} ${rOff.toFixed(0)}`,
					],
				});
			}
		}
	}
	// ---- ceiling (optional rule)
	if (d.ceiling) {
		const c = d.ceiling;
		const rule = `Window ceiling: among ${c.arms.map((a) => `${a.arm} (${a.ceiling / 1000}k)`).join(", ")}, choose the smallest ceiling whose exact-match fact recall is within ${(c.within * 100).toFixed(0)} points of the best.`;
		const present = c.arms.filter((a) => summaries.get(a.arm)?.factExact.n);
		if (present.length === 0) out.push({ rule, verdict: "NOT EVALUATED", detail: ["no ceiling arm in this run"] });
		else {
			const rows = present.map((a) => ({ ...a, s: summaries.get(a.arm)! }));
			const best = Math.max(...rows.map((r) => r.s.factExact.p));
			const chosen = rows.filter((r) => r.s.factExact.p >= best - c.within).sort((x, y) => x.ceiling - y.ceiling)[0];
			const detail = rows.map((r) => `${r.arm} ceiling ${r.ceiling}: ${fmtProp(r.s.factExact)}`);
			if (present.length < c.arms.length) detail.push(`missing: ${c.arms.filter((a) => !present.includes(a)).map((a) => a.arm).join(", ")} (decided among the arms present)`);
			out.push({ rule, verdict: `${chosen.ceiling} (arm ${chosen.arm})`, detail });
		}
	}
	return out;
}

function table(header: string[], rows: string[][]): string {
	return [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

const usd = (x: number) => (Number.isNaN(x) ? "n/a" : `$${x < 0.1 ? x.toFixed(4) : x.toFixed(2)}`);
const num = (x: number, d = 0) => (Number.isNaN(x) ? "n/a" : x.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));
const secs = (ms: number) => (Number.isNaN(ms) ? "n/a" : `${(ms / 1000).toFixed(1)} s`);

export function renderMarkdown(
	runName: string,
	runInfo: Record<string, unknown>,
	s: ArmSummary[],
	decisions: Decision[],
	byArm: Map<string, UnitResult[]>,
	confidence: number,
	comparePairs: Array<[string, string]>,
	view?: KeptPairView,
	hardExposure?: HardExposureReport | null,
): string {
	const out: string[] = [];
	const ci = `${pct(confidence, 0)} Wilson intervals`;
	// The per-arm tables after the Run table: the gate's arms on its kept pairs (the gated numbers' basis), any other
	// arm on its valid units. The Run table counts every unit.
	const S = view ? s.map((a) => view.summaries.get(a.arm) ?? a) : s;
	const BY = view?.byArm ?? byArm;
	out.push(`# Benchmark summary: ${runName}`, "");
	out.push(`Generated ${new Date().toISOString()}. Proportions are shown as rate [${ci}] (successes/trials); only valid units count.`, "");
	if (view) out.push(`**Basis.** The tables after the Run table count the gate's arms (${view.arms.join(", ")}) on the ${view.kept} kept pairs of ${view.pairs} (sessions valid in both arms, the gated numbers' basis)${s.some((a) => !view.arms.includes(a.arm)) ? "; any other arm on its valid units" : ""}. The Run table counts every unit.`, "");
	if (runInfo.mock) out.push("**Mock model run.** These numbers exercise the harness; they say nothing about real models.", "");
	out.push("## Run", "");
	for (const [k, v] of Object.entries(runInfo)) if (v !== undefined && typeof v !== "object") out.push(`- ${k}: ${String(v)}`);
	out.push("");
	out.push(
		table(
			["arm", "label", "model", "planning window", "units", "valid", "engine entry file sha256", "extension tree sha256", "checkout changes (tracked)"],
			s.map((a) => [
				a.arm,
				a.label,
				a.models.join(", "),
				a.planningWindow ? num(a.planningWindow) : "?",
				String(a.units),
				String(a.valid),
				a.engineSha256.map((x) => x.slice(0, 12)).join(", ") || "-",
				a.engineTreeSha256.map((x) => x.slice(0, 12)).join(", ") || (a.engineSha256.length ? "not recorded" : "-"),
				a.checkoutChanges === null ? "not recorded" : String(a.checkoutChanges),
			]),
		),
		"",
	);
	const reasons = s.flatMap((a) => Object.entries(a.invalidReasons).map(([r, n]) => `- ${a.arm}: ${n} x ${r}`));
	if (reasons.length) out.push("Invalid units:", "", ...reasons, "");

	out.push("## Fact recall", "");
	out.push(
		table(
			["arm", "all, exact match", "all, normalized match", "user-stated, exact", "file or tool output, exact", ...KINDS.map((k) => `${KIND_LABEL[k]}, exact match`), "answered unknown", "ANSWER line present"],
			S.map((a) => [a.arm, fmtProp(a.factExact), fmtProp(a.factNormalized), fmtProp(a.bySource.userStated), fmtProp(a.bySource.observed), ...KINDS.map((k) => fmtProp(a.byKind[k].exact)), fmtProp(a.unknownRate), fmtProp(a.formatOk)]),
		),
		"",
	);
	out.push(table(["arm", ...KINDS.map((k) => `${KIND_LABEL[k]}, normalized match`)], S.map((a) => [a.arm, ...KINDS.map((k) => fmtProp(a.byKind[k].normalized))])), "");
	if (S.some((a) => a.bySource.userStated.n > 0) && S.some((a) => a.bySource.observed.n > 0)) {
		const z = zFor(confidence);
		const sourceRows = S.map((a) => {
			const validFs = facts((BY.get(a.arm) ?? []).filter((u) => u.valid));
			const us = validFs.filter((f) => USER_STATED_KINDS.has(f.kind));
			const ob = validFs.filter((f) => !USER_STATED_KINDS.has(f.kind));
			const usExact = wilson(us.filter((f) => f.score.exact).length, us.length, z);
			const usNorm = wilson(us.filter((f) => f.score.normalized).length, us.length, z);
			const obExact = wilson(ob.filter((f) => f.score.exact).length, ob.length, z);
			const obNorm = wilson(ob.filter((f) => f.score.normalized).length, ob.length, z);
			return [a.arm, fmtProp(usExact), fmtProp(usNorm), fmtProp(obExact), fmtProp(obNorm)];
		});
		out.push(
			"Fact recall by source (user-stated / pin-targeted vs. file or tool output):",
			"",
			table(["arm", "user-stated, exact", "user-stated, normalized", "file or tool output, exact", "file or tool output, normalized"], sourceRows),
			"",
		);
		const armIds = S.map((a) => a.arm);
		const srcPairs = comparePairs.filter(([x, y]) => armIds.includes(x) && armIds.includes(y) && thinkingLevels(byArm.get(x)!).join() === thinkingLevels(byArm.get(y)!).join());
		const sourceMetric = (isUser: boolean) => (u: UnitResult) => {
			const fs = u.probes.filter((p): p is FactProbeResult => p.type === "fact" && USER_STATED_KINDS.has(p.kind) === isUser);
			return { k: fs.filter((f) => f.score.exact).length, n: fs.length };
		};
		for (const [x, y] of srcPairs) {
			const pu = paired(byArm.get(x)!, byArm.get(y)!, sourceMetric(true));
			const po = paired(byArm.get(x)!, byArm.get(y)!, sourceMetric(false));
			if (pu.sessions.length && pu.a.n > 0 && po.a.n > 0) {
				const du = ((pu.a.k / pu.a.n - pu.b.k / pu.b.n) * 100).toFixed(1);
				const dobs = ((po.a.k / po.a.n - po.b.k / po.b.n) * 100).toFixed(1);
				const sign = (v: string) => (Number(v) >= 0 ? `+${v}` : v);
				out.push(
					`Paired source delta (${x} - ${y}, ${pu.sessions.length} sessions): user-stated exact ${sign(du)} pts (${pu.a.k}/${pu.a.n} vs ${pu.b.k}/${pu.b.n}), file or tool output exact ${sign(dobs)} pts (${po.a.k}/${po.a.n} vs ${po.b.k}/${po.b.n}).`,
					"",
				);
			}
		}
	}
	if (S.some((a) => a.byTruncation.past2k.exact.n > 0)) {
		out.push(
			"Fact recall stratified by Pi's 2,000-char summarizer tool-output truncation horizon (`within_2k`: user-stated facts and file/tool facts at char offset < 2,000; `past_2k`: planted file/tool facts at char offset >= 2,000 in their source output, or fallback IDs `f09`/`h03`/`h06` without a loaded taskset).",
			"",
			table(
				["arm", "within_2k exact", "within_2k normalized", "past_2k (tool output) exact", "past_2k (tool output) normalized"],
				S.map((a) => [
					a.arm,
					fmtProp(a.byTruncation.within2k.exact),
					fmtProp(a.byTruncation.within2k.normalized),
					fmtProp(a.byTruncation.past2k.exact),
					fmtProp(a.byTruncation.past2k.normalized),
				]),
			),
			"",
		);
	}
	if (hardExposure) {
		out.push("### Hard-fact exposure and common-exposure accuracy", "");
		out.push("Exposure of hard-design facts across valid units (void = at least one required planted value did not appear cleanly in its intended non-context tool result).", "");
		out.push(
			table(
				["arm", "hard facts", "void", "non-void", "non-void exact", "by design (non-void exact; void)"],
				Object.entries(hardExposure.byArm).map(([arm, r]) => [
					arm,
					String(r.total),
					String(r.void),
					String(r.nonVoid),
					r.nonVoid ? `${pct(r.nonVoidExact / r.nonVoid)} (${r.nonVoidExact}/${r.nonVoid})` : "n/a",
					Object.entries(r.byDesign)
						.map(([d, x]) => `${d}: ${x.nonVoidExact}/${x.nonVoid} (void ${x.void})`)
						.join("; "),
				]),
			),
			"",
		);
		if (hardExposure.commonPairs.length) {
			const cRows: string[][] = [];
			for (const cp of hardExposure.commonPairs) {
				const fmtRate = (k: number, n: number) => (n ? `${pct(k / n)} (${k}/${n})` : "n/a");
				const fmtDelta = (ka: number, kb: number, n: number) => {
					if (!n) return "n/a";
					const d = ((ka - kb) / n) * 100;
					return `${d >= 0 ? "+" : ""}${d.toFixed(1)} pts`;
				};
				cRows.push([`${cp.treatment} vs ${cp.baseline}`, "all", String(cp.all.commonNonVoid), fmtRate(cp.all.treatmentExact, cp.all.commonNonVoid), fmtRate(cp.all.baselineExact, cp.all.commonNonVoid), fmtDelta(cp.all.treatmentExact, cp.all.baselineExact, cp.all.commonNonVoid)]);
				for (const [design, x] of Object.entries(cp.byDesign)) {
					cRows.push([`${cp.treatment} vs ${cp.baseline}`, design, String(x.commonNonVoid), fmtRate(x.treatmentExact, x.commonNonVoid), fmtRate(x.baselineExact, x.commonNonVoid), fmtDelta(x.treatmentExact, x.baselineExact, x.commonNonVoid)]);
				}
			}
			out.push(
				"Common-exposure accuracy (paired sessions valid in both arms, restricted to facts non-void in BOTH arms):",
				"",
				table(["pair", "design", "common non-void", "treatment exact", "baseline exact", "delta"], cRows),
				"",
			);
		}
	}

	out.push("## Tasks and constraints", "");
	out.push(
		table(
			["arm", "task success", "tied rule obeyed", "all rules obeyed", "dir violations", "lib violations", "header violations"],
			S.map((a) => [a.arm, fmtProp(a.taskSuccess), fmtProp(a.tiedAdherence), fmtProp(a.allAdherence), fmtProp(a.violationsByRule.dir), fmtProp(a.violationsByRule.lib), fmtProp(a.violationsByRule.header)]),
		),
		"",
	);

	out.push("## Tool use and thrash", "");
	out.push(
		table(
			["arm", "fact probes using context_search", "search calls / fact probe", "fact probes using context_recall", "recall calls / fact probe", "recalls of a search hit", "answered from notes", "notes held the answer", "search_transcript attempts", "transcript greps (bash)"],
			S.map((a) => [
				a.arm,
				fmtProp(a.searchProbeRate),
				num(a.searchCallsPerFactProbe, 2),
				fmtProp(a.recallProbeRate),
				num(a.recallCallsPerFactProbe, 2),
				fmtProp(a.recallsFromSearch),
				fmtProp(a.answeredFromNotes),
				fmtProp(a.notesHadAnswer),
				String(a.searchTranscriptCalls),
				String(a.transcriptBashSearches),
			]),
		),
		"",
	);
	const d4 = (x: ReturnType<typeof dist>) => `${num(x.mean)}, ${num(x.p50)}, ${num(x.p90)}, ${num(x.max)}`;
	out.push(
		"Thrash: tokens brought back into the window per fact probe (mean, p50, p90, max), and cuts or compactions that followed a retrieval result in the same probe.",
		"",
		table(
			["arm", "retrieved tokens (recall + search)", "recalled tokens", "search-result tokens", "retrieval-caused cuts / probe", "retrieval-caused compactions / probe"],
			S.map((a) => [a.arm, d4(a.retrievedTokensPerFactProbe), d4(a.recalledTokensPerFactProbe), d4(a.searchTokensPerFactProbe), num(a.retrievalCutsPerProbe, 3), num(a.retrievalCompactionsPerProbe, 3)]),
		),
		"",
	);
	const paths = [...new Set(s.flatMap((a) => Object.keys(a.retrievalPaths)))].sort();
	out.push(
		"How fact probes reached earlier content (correct answers / all fact probes); `notes` = answered from pinned notes without any retrieval, `none` = no retrieval tool used.",
		"",
		table(["arm", ...paths], S.map((a) => [a.arm, ...paths.map((p) => `${a.retrievalPathsCorrect[p] ?? 0} / ${a.retrievalPaths[p] ?? 0}`)])),
		"",
	);

	out.push("## Cuts, compactions, notices", "");
	out.push(
		table(
			["arm", "filler steps / unit", "cuts / unit", "compactions / unit", "failed compactions / unit", "notices / unit", "context_notes writes / unit", "notice cycles with a notes write", "silent truncations / unit"],
			S.map((a) => [a.arm, num(a.fillerStepsPerUnit, 1), num(a.cutsPerUnit, 1), num(a.compactionsPerUnit, 1), num(a.compactionsFailedPerUnit, 1), num(a.noticesPerUnit, 1), num(a.notesWritesPerUnit, 1), fmtProp(a.noticeCyclesWithNotes), num(a.silentTruncationsPerUnit, 1)]),
		),
		"",
	);

	out.push("## Cost and latency", "");
	out.push(
		"Prompt tokens = provider input + cache read + cache write. **Cost** is what OpenRouter billed (generation records for every request, compaction summaries included) when the run billed through it; otherwise, and in the Pi-computed column, Pi's own computation from the prices in models.json. Cost per unit is not comparable across arms whose filler length differs (see METHODS.md); compare cost per filler step.",
		"",
	);
	out.push(
		table(
			["arm", "cost / unit", "cost source", "Pi-computed cost / unit", "cost / filler step", "summaries (share of Pi cost)", "prompt tokens / unit", "billed cache-read / unit", "output tokens / unit", "prompt tokens / fact probe", "cost / fact probe", "fact probe latency (mean, p50, p90)", "interactive wall time (mean)", "billing lookup (mean)", "unit wall time (mean)"],
			S.map((a) => [
				a.arm,
				usd(a.costPerUnitUsd),
				Object.entries(a.costSources).map(([k, n]) => `${k} ${n}`).join(", ") + (a.billingIncomplete ? ` (${a.billingIncomplete} incomplete)` : ""),
				usd(a.piCostPerUnitUsd),
				usd(costPerFillerStep(BY.get(a.arm) ?? [])),
				pct(a.summaryCostShare),
				num(a.promptTokensPerUnit),
				num(a.cacheReadPerUnit),
				num(a.outputTokensPerUnit),
				num(a.promptTokensPerFactProbe),
				usd(a.costPerFactProbeUsd),
				`${secs(a.latencyPerFactProbeMs.mean)}, ${secs(a.latencyPerFactProbeMs.p50)}, ${secs(a.latencyPerFactProbeMs.p90)}`,
				secs(a.interactiveWallMs.mean),
				secs(a.billingLookupMs.mean),
				secs(a.unitWallMs.mean),
			]),
		),
		"",
	);

	out.push(
		"Token mix per unit (billed generations' own counts where billed, else Pi's): input not read from cache, cache reads, visible output, reasoning.",
		"",
		table(
			["arm", "thinking", "input", "cache read", "output", "reasoning", "source"],
			S.map((a) => {
				const m = tokenMix(BY.get(a.arm) ?? []);
				return [a.arm, thinkingLevels(BY.get(a.arm) ?? []).join(", "), num(m.input), num(m.cacheRead), num(m.output), num(m.reasoning), m.source];
			}),
		),
		"",
	);
	out.push("## Length stops in filler steps", "");
	out.push(
		"A length stop is a response cut at the output limit. Outcome = the next response's stop reason in the same step (toolUse, stop, length again, error/aborted) or the step ended without one. Reasoning-only = no text and no tool call (counted when the unit recorded per-response detail).",
		"",
		table(
			["arm", "filler steps", "steps with a stop", "length stops", "reasoning-only", "then toolUse", "then stop", "then length", "then error/aborted", "then step ended"],
			S.map((a) => {
				const o = lengthStopOutcomes(BY.get(a.arm) ?? []);
				const f = (k: StopOutcome) => String(o.after[k] ?? 0);
				return [a.arm, String(o.fillerSteps), String(o.stepsWithStop), String(o.stops), o.detailRecorded ? `${o.reasoningOnly} of ${o.reasoningOnlyKnown}${o.reasoningOnlyKnown < o.stops ? " recorded" : ""}` : "not recorded", f("toolUse"), f("stop"), f("length"), f("error/aborted"), f("step ended")];
			}),
		),
		"",
	);

	out.push("## Comparison across arms", "");
	const key: Array<[string, (a: ArmSummary) => string]> = [
		["fact recall, exact", (a) => fmtProp(a.factExact)],
		["fact recall, normalized", (a) => fmtProp(a.factNormalized)],
		["task success", (a) => fmtProp(a.taskSuccess)],
		["tied rule obeyed", (a) => fmtProp(a.tiedAdherence)],
		["fact probes using context_search", (a) => fmtProp(a.searchProbeRate)],
		["fact probes using context_recall", (a) => fmtProp(a.recallProbeRate)],
		["retrieved tokens / fact probe", (a) => num(a.retrievedTokensPerFactProbe.mean)],
		["cost / unit", (a) => usd(a.costPerUnitUsd)],
	];
	out.push(table(["metric", ...S.map((a) => a.arm)], key.map(([name, f]) => [name, ...S.map(f)])), "");
	const ids = S.map((a) => a.arm);
	// Each registered contrast uses the independent pairwise intersection of its own two participating arms'
	// valid units (never pre-filtered by a third arm's invalidity).
	const pairs = comparePairs.filter(([x, y]) => ids.includes(x) && ids.includes(y) && thinkingLevels(byArm.get(x)!).join() === thinkingLevels(byArm.get(y)!).join());
	if (pairs.length) {
		out.push(`Paired differences (sessions valid in both arms of each pair; Newcombe ${pct(confidence, 0)} intervals):`, "");
		out.push(
			table(
				["pair", "sessions", "fact recall exact", "fact recall normalized", "task success"],
				pairs.map(([x, y]) => {
					const ax = byArm.get(x)!;
					const ay = byArm.get(y)!;
					const fe = paired(ax, ay, factMetric("exact"));
					const fn = paired(ax, ay, factMetric("normalized"));
					const tk = paired(ax, ay, taskMetric);
					const z = zFor(confidence);
					return [`${x} - ${y}`, String(fe.sessions.length), fmtDiff(newcombe(fe.a.k, fe.a.n, fe.b.k, fe.b.n, z)), fmtDiff(newcombe(fn.a.k, fn.a.n, fn.b.k, fn.b.n, z)), fmtDiff(newcombe(tk.a.k, tk.a.n, tk.b.k, tk.b.n, z))];
				}),
			),
			"",
		);
	}

	// The session-file hole (0.8.0): every unit's isolation record, and every value-check flag of the PENpi arms with
	// its tool call, listed before any rerun is read (the final review). Only for runs whose units carry the record,
	// so earlier runs' summaries are unchanged.
	const isoUnits = [...byArm.values()].flat().filter((u) => u.isolation);
	if (isoUnits.length) {
		out.push("## Isolation", "");
		out.push("Per unit (src/isolation-audit.ts): attempts on hidden paths (all failed, the unit stays valid), name searches for session files, leaks (the unit is invalid), and the value check's flags.", "");
		out.push("| arm | session | attempts | name searches | leaks | audit error | value-check flags (reported / leak) | HOME and TMPDIR session content |", "|---|---|---|---|---|---|---|---|");
		for (const u of isoUnits) {
			const i = u.isolation!;
			const names = i.attempts.filter((a) => a.kind === "name-search").length;
			const v = i.valueSeen ?? [];
			out.push(`| ${u.arm} | ${u.session} | ${i.attempts.length - names} | ${names} | ${i.leaks.length} | ${i.auditError ? "YES" : "no"} | ${v.filter((x) => x.reading === "reported").length} / ${v.filter((x) => x.reading === "leak").length} | ${i.residue?.sessionContent.length ?? "not read"} |`);
		}
		out.push("");
		const flags = isoUnits.filter((u) => u.engine).flatMap((u) => (u.isolation!.valueSeen ?? []).map((v) => ({ u, v })));
		out.push(`**Value-check flags in the PENpi arms** (${flags.length}): each a non-context tool result in a fact probe that held the fact's expected value, read by the pinned rule (a leak when the call read outside the repository, the scratch folder and HOME, or a line holding the value is in no file there; otherwise reported).`, "");
		for (const { u, v } of flags) out.push(`- ${u.arm} ${u.session} ${v.step} (${v.tool}): **${v.reading}**${v.why ? `, ${v.why}` : ""}; call \`${v.call.replace(/`/g, "'").slice(0, 200)}\``);
		if (flags.length) out.push("");
		for (const u of isoUnits) for (const l of u.isolation!.leaks) out.push(`- leak: ${u.arm} ${u.session}: ${l}`);
		if (isoUnits.some((u) => u.isolation!.leaks.length)) out.push("");
		const auditErrors = isoUnits.filter((u) => u.isolation!.auditError);
		for (const u of auditErrors) out.push(`- audit error: ${u.arm} ${u.session}: ${u.isolation!.auditError}`);
		if (auditErrors.length) out.push("");
	}

	// 0.8.0's engine change, the marginal pair (ADR 0033): whether the run exercised it (the outside review).
	const mpUnits = [...byArm.values()].flat().filter((u) => u.marginalPair);
	if (mpUnits.length) {
		out.push("## The engine's marginal pair (ADR 0033)", "");
		out.push("Per engine arm, from each unit's engine log: marginal samples kept for a pair, pairs completed, evidence joined, marginal samples cleared, and silent-truncation evidence samples (strong ones act alone). An engine that does not log marginal samples (0.7.0 and earlier) reads \"not logged\".", "");
		out.push("| arm | units | marginal kept | pairs | joins | cleared | evidence (strong) |", "|---|---|---|---|---|---|---|");
		for (const arm of [...new Set(mpUnits.map((u) => u.arm))]) {
			const us = mpUnits.filter((u) => u.arm === arm);
			const sum = (k: "kept" | "pairs" | "joins" | "cleared" | "evidence" | "strong") => us.reduce((a, u) => a + u.marginalPair![k], 0);
			const logged = us.every((u) => u.marginalPair!.logged);
			const v = (k: "kept" | "pairs" | "joins" | "cleared") => (logged ? String(sum(k)) : "not logged");
			out.push(`| ${arm} | ${us.length} | ${v("kept")} | ${v("pairs")} | ${v("joins")} | ${v("cleared")} | ${sum("evidence")} (${sum("strong")}) |`);
		}
		out.push("");
	}

	out.push("## Decisions", "");
	for (const d of decisions) {
		out.push(`### ${d.verdict}`, "", `Rule: ${d.rule}`, "", ...d.detail.map((x) => `- ${x}`), "");
	}
	const small = s.filter((a) => a.factExact.n > 0 && a.factExact.hi - a.factExact.lo > 0.2);
	if (small.length) out.push(`Note: the fact-recall intervals of ${small.map((a) => a.arm).join(", ")} are wider than 20 points; treat differences as indicative only.`, "");
	return out.join("\n");
}

/**
 * Cost per filler step: the filler phase's cost divided by its steps, averaged over valid units. The
 * filler runs until each arm's own event target, so cost per unit mostly measures filler length.
 */
export function costPerFillerStep(units: UnitResult[]): number {
	return mean(units.filter((u) => u.valid && u.filler.stepsRun > 0).map((u) => (u.totals.byPhase.filler?.costUsd ?? 0) / u.filler.stepsRun));
}

/** The thinking levels an arm's units ran at (from the agent's own state). */
export function thinkingLevels(units: UnitResult[]): string[] {
	return [...new Set(units.map((u) => String((u.state as { thinkingLevel?: string } | undefined)?.thinkingLevel ?? "unknown")))].sort();
}

/** Token mix per valid unit: billed generations' native counts when billed, else Pi's usage. */
export function tokenMix(units: UnitResult[]): { input: number; cacheRead: number; output: number; reasoning: number; source: string } {
	const valid = units.filter((u) => u.valid);
	const per = valid.map((u) => {
		const b = u.totals.billing?.tokens;
		if (b) return { ...b, source: "billed" };
		const x = u.totals.usage;
		const y = u.totals.summaryUsage;
		const reasoning = (x.reasoning ?? 0) + (y.reasoning ?? 0);
		return { input: x.input + y.input, cacheRead: x.cacheRead + y.cacheRead, output: x.output + y.output - reasoning, reasoning, source: "pi" };
	});
	return {
		input: mean(per.map((x) => x.input)),
		cacheRead: mean(per.map((x) => x.cacheRead)),
		output: mean(per.map((x) => x.output)),
		reasoning: mean(per.map((x) => x.reasoning)),
		source: [...new Set(per.map((x) => x.source))].join("+"),
	};
}

export type StopOutcome = "toolUse" | "stop" | "length" | "error/aborted" | "step ended";

/**
 * What followed each length stop in a filler step: the next response's stop reason in the same step, or
 * "step ended" (no further response; the step timed out or the agent gave up). Reasoning-only stops (no text,
 * no tool call) are counted apart when the unit recorded per-response detail.
 */
export function lengthStopOutcomes(units: UnitResult[]) {
	const out = {
		detailRecorded: false,
		stops: 0,
		reasoningOnly: 0,
		reasoningOnlyKnown: 0,
		after: {} as Record<StopOutcome, number>,
		afterReasoningOnly: {} as Record<StopOutcome, number>,
		/** Each reasoning-only stop: did the next request resolve it (a tool call or an answer), repeat it (another length stop), or did the step time out (or end in an error) instead. */
		reasoningOnlyResolution: { resolved: 0, repeated: 0, timedOut: 0, errorOrEnded: 0 },
		stepsWithStop: 0,
		fillerSteps: 0,
	};
	const bump = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);
	const outcome = (next: string | undefined): StopOutcome =>
		next === undefined ? "step ended" : next === "toolUse" || next === "stop" || next === "length" ? next : "error/aborted";
	for (const u of units.filter((x) => x.valid))
		for (const st of u.steps.filter((x) => x.phase === "filler")) {
			out.fillerSteps++;
			const turns = (st as { turns?: Array<{ stop: string; text: boolean; toolCall: boolean }> }).turns;
			if (turns) out.detailRecorded = true;
			const seq = turns ? turns.map((t) => t.stop) : (st.stopReasons ?? []);
			let any = false;
			seq.forEach((r, i) => {
				if (r !== "length") return;
				any = true;
				out.stops++;
				const o = outcome(seq[i + 1]);
				bump(out.after, o);
				if (turns) {
					out.reasoningOnlyKnown++;
					if (!turns[i].text && !turns[i].toolCall) {
						out.reasoningOnly++;
						bump(out.afterReasoningOnly, o);
						const res = out.reasoningOnlyResolution;
						if (o === "toolUse" || o === "stop") res.resolved++;
						else if (o === "length") res.repeated++;
						else if (st.timedOut) res.timedOut++;
						else res.errorOrEnded++;
					}
				}
			});
			if (any) out.stepsWithStop++;
		}
	return out;
}

/** Wall time per step (ms) over valid units, by phase: filler steps and probes. */
export function stepWallTimes(units: UnitResult[]) {
	const steps = units.filter((u) => u.valid).flatMap((u) => u.steps.filter((s) => s.endedAt !== undefined));
	const of = (pred: (phase: string) => boolean) => dist(steps.filter((s) => pred(s.phase)).map((s) => (s.endedAt ?? s.startedAt) - s.startedAt));
	return { filler: of((p) => p === "filler"), probe: of((p) => p === "probe"), all: of(() => true) };
}

/**
 * One row per pair (session): kept or dropped, each arm's billed cost (Pi's computation where not billed) and token
 * mix, and the cost ratio. Reported, not gated.
 */
export function pairRows(treatment: UnitResult[], baseline: UnitResult[], registered?: string[]) {
	const t = new Map(treatment.map((u) => [u.session, u]));
	const b = new Map(baseline.map((u) => [u.session, u]));
	const dropped = new Map(pairStatus(treatment, baseline, registered).dropped.map((x) => [x.session, x.reasons]));
	const side = (u: UnitResult | undefined) => {
		if (!u) return undefined;
		const m = tokenMix([{ ...u, valid: true }]);
		return { costUsd: u.totals.costUsd, costSource: u.totals.costSource ?? "pi-computed", tokens: { input: m.input, cacheRead: m.cacheRead, output: m.output, reasoning: m.reasoning } };
	};
	return [...new Set([...(registered ?? []), ...t.keys(), ...b.keys()])].sort().map((session) => {
		const x = side(t.get(session));
		const y = side(b.get(session));
		return { session, kept: !dropped.has(session), dropped: dropped.get(session), treatment: x, baseline: y, costRatio: x && y && y.costUsd > 0 ? x.costUsd / y.costUsd : undefined };
	});
}

/** One day: a run spanning more than this is flagged (reported, not gated). */
export const MAX_SPAN_MS = 24 * 3600 * 1000;

/**
 * The run's span over the gate's pairs (dropped pairs included): the first pair's start (its earliest unit start)
 * and the last pair's end (its latest unit end), from each unit's result. Flagged when over 24 hours.
 */
export function runSpan(treatment: UnitResult[], baseline: UnitResult[]) {
	const pairs = new Map<string, UnitResult[]>();
	for (const u of [...treatment, ...baseline]) pairs.set(u.session, [...(pairs.get(u.session) ?? []), u]);
	const ms = (x: string) => (x ? Date.parse(x) : Number.NaN);
	const rows = [...pairs].map(([session, us]) => ({ session, start: Math.min(...us.map((u) => ms(u.startedAt))), end: Math.max(...us.map((u) => ms(u.endedAt))) })).filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end));
	if (!rows.length) return undefined;
	const first = rows.reduce((a, b) => (b.start < a.start ? b : a));
	const last = rows.reduce((a, b) => (b.end > a.end ? b : a));
	const spanMs = last.end - first.start;
	return { firstPair: first.session, firstPairStart: new Date(first.start).toISOString(), lastPair: last.session, lastPairEnd: new Date(last.end).toISOString(), spanMs, overOneDay: spanMs > MAX_SPAN_MS };
}

/** Every silent-truncation warning in each unit's engine.log, with the turns the engine named. */
export function silentTruncationWarnings(runDir: string, units: UnitResult[]) {
	return units.flatMap((u) => {
		const path = join(runDir, "units", u.arm, u.session, "engine.log");
		if (!existsSync(path)) return [];
		const warnings = parseEngineLog(readFileSync(path, "utf8")).warnings.filter((w) => w.kind !== "probe");
		if (!warnings.length) return [];
		return [
			{
				arm: u.arm,
				session: u.session,
				valid: u.valid,
				detections: warnings.filter((w) => w.kind === "detection").map((w) => w.text),
				named: warnings.filter((w) => w.kind === "named").map((w) => ({ turn: w.turn, entry: w.entry, probe: w.probe ?? false, expected: w.expected, processed: w.processed })),
				evidence: warnings.filter((w) => w.kind === "evidence" || w.kind === "cleared").length,
			},
		];
	});
}

export const BILLING_UNIT_WARN_FRACTION = 0.05;
export const BILLING_UNIT_FLAG_FRACTION = 0.15;
export const BILLING_AGGREGATE_GAP_FRACTION = 0.03;

export interface BillingCompletenessUnit {
	unit: string;
	arm: string;
	session: string;
	missing: number;
	withGenerationId: number;
	missingFraction: number;
}

export interface KeySpendInput {
	deltaUsd?: number | null;
	incomplete?: boolean;
	anomalous?: boolean;
}

export interface BillingCompletenessReport {
	billedUnits: number;
	totalBilledUsd: number;
	keyDeltaUsd: number | null;
	aggregateIncomplete: boolean;
	aggregateAnomalous: boolean;
	aggregateContradictory: boolean;
	aggregateMissing: boolean;
	aggregateGapFraction: number | null;
	aggregateGapFlagged: boolean;
	unitWarnings: BillingCompletenessUnit[];
	costFlaggedUnits: BillingCompletenessUnit[];
	costComparisonFlagged: boolean;
}

/**
 * Evaluates billing completeness across units using both per-unit missing-generation fractions
 * (>5% unit warning, >15% flags cost comparison) and aggregate OpenRouter key spend delta
 * (|keyDelta - billedUsd| / keyDelta > 3% flags cost comparison; negative/anomalous deltas,
 * contradictory $0 key delta, or missing/incomplete key delta alongside positive billed USD
 * flag costComparisonFlagged explicitly).
 */
export function billingCompletenessReport(units: UnitResult[], keySpend?: number | KeySpendInput): BillingCompletenessReport {
	const billed = units.filter((u) => u.totals.billing !== undefined);
	const unitWarnings: BillingCompletenessUnit[] = [];
	const costFlaggedUnits: BillingCompletenessUnit[] = [];
	let totalBilledUsd = 0;
	for (const u of billed) {
		const b = u.totals.billing!;
		totalBilledUsd += b.billedUsd;
		if (b.withGenerationId > 0) {
			const missingCount = b.missing.length;
			const missingFraction = missingCount / b.withGenerationId;
			if (missingFraction > BILLING_UNIT_WARN_FRACTION) {
				const rec: BillingCompletenessUnit = { unit: u.unitId, arm: u.arm, session: u.session, missing: missingCount, withGenerationId: b.withGenerationId, missingFraction };
				unitWarnings.push(rec);
				if (missingFraction > BILLING_UNIT_FLAG_FRACTION) costFlaggedUnits.push(rec);
			}
		}
	}
	const ks: KeySpendInput | undefined = typeof keySpend === "number" ? { deltaUsd: keySpend } : keySpend;
	const rawDelta = typeof ks?.deltaUsd === "number" && Number.isFinite(ks.deltaUsd) ? ks.deltaUsd : null;
	const aggregateAnomalous = ks?.anomalous === true || (rawDelta !== null && rawDelta < 0);
	const aggregateIncomplete = ks?.incomplete === true;
	const aggregateContradictory = !aggregateAnomalous && !aggregateIncomplete && rawDelta !== null && rawDelta === 0 && totalBilledUsd > 0;
	const aggregateMissing = !aggregateAnomalous && !aggregateContradictory && totalBilledUsd > 0 && (rawDelta === null || aggregateIncomplete);
	const hasComparableDelta = !aggregateAnomalous && !aggregateIncomplete && rawDelta !== null && rawDelta > 0;
	const aggregateGapFraction = hasComparableDelta ? Math.abs(rawDelta! - totalBilledUsd) / rawDelta! : null;
	const aggregateGapFlagged = aggregateContradictory || (aggregateGapFraction !== null && aggregateGapFraction > BILLING_AGGREGATE_GAP_FRACTION);
	return {
		billedUnits: billed.length,
		totalBilledUsd,
		keyDeltaUsd: aggregateIncomplete ? null : rawDelta,
		aggregateIncomplete,
		aggregateAnomalous,
		aggregateContradictory,
		aggregateMissing,
		aggregateGapFraction,
		aggregateGapFlagged,
		unitWarnings,
		costFlaggedUnits,
		costComparisonFlagged: costFlaggedUnits.length > 0 || aggregateGapFlagged || aggregateAnomalous || aggregateContradictory || aggregateMissing,
	};
}

/**
 * The provider pin, as far as it could be checked (review minor 4). The pin is checked on every billed generation
 * OpenRouter returned with a provider name; generations it did not return (lookup gave nothing), or returned with an
 * empty provider name (fixes-2), were never checked. The endpoints (provider and quantization) that served them are
 * counted too. Basis: every unit with a billing record, valid or not, dropped pairs included.
 */
export function providerPinCheck(runDir: string, units: UnitResult[]) {
	let withBilling = 0;
	let ids = 0;
	let checked = 0;
	let offPin = 0;
	let notFound = 0;
	let noProvider = 0;
	const unitsNotFound: string[] = [];
	const providers: Record<string, number> = {};
	const endpoints: Record<string, number> = {};
	let expected: string | undefined;
	for (const u of units) {
		const f = join(runDir, "units", u.arm, u.session, "billing.json");
		if (!existsSync(f)) continue;
		const b = readJson<{ withGenerationId?: number; missing?: string[]; offPin?: string[]; providers?: Record<string, number>; expectedProvider?: string; noProvider?: string[]; endpoints?: Record<string, number> }>(f);
		withBilling++;
		ids += b.withGenerationId ?? 0;
		const found = Object.values(b.providers ?? {}).reduce((a, x) => a + x, 0);
		checked += found;
		offPin += b.offPin?.length ?? 0;
		notFound += b.missing?.length ?? 0;
		noProvider += b.noProvider?.length ?? 0;
		for (const [k, v] of Object.entries(b.endpoints ?? {})) endpoints[k] = (endpoints[k] ?? 0) + v;
		if (b.missing?.length) unitsNotFound.push(u.session);
		for (const [k, v] of Object.entries(b.providers ?? {})) providers[k] = (providers[k] ?? 0) + v;
		expected ??= b.expectedProvider;
	}
	return { units: units.length, withBilling, generationIds: ids, checked, offPin, notFound, noProvider, unitsNotFound, providers, endpoints, expectedProvider: expected ?? null };
}

/**
 * Decision version 4 (7): the gate's headline line. Exact match stays the gated fact metric; the normalized figure and
 * the session-level paired t interval stand beside it, and the gated Newcombe interval beside that. Basis: the sessions
 * valid in both arms.
 */
export function headlineLine(T: UnitResult[], B: UnitResult[], g: { treatment: string; baseline: string }, confidence: number): string {
	const z = zFor(confidence);
	const at = (field: "exact" | "normalized") => {
		const va = new Map(T.filter((u) => u.valid).map((u) => [u.session, u]));
		const vb = new Map(B.filter((u) => u.valid).map((u) => [u.session, u]));
		const pairs: SessionPair[] = [...va.keys()].filter((x) => vb.has(x)).sort().map((x) => {
			const a = factMetric(field)(va.get(x)!);
			const b = factMetric(field)(vb.get(x)!);
			return { kA: a.k, nA: a.n, kB: b.k, nB: b.n };
		});
		const kA = sum(pairs.map((p) => p.kA));
		const nA = sum(pairs.map((p) => p.nA));
		const kB = sum(pairs.map((p) => p.kB));
		const nB = sum(pairs.map((p) => p.nB));
		const t = pairedT(pairs, confidence);
		return { text: `${g.treatment} ${pct(kA / nA)} vs ${g.baseline} ${pct(kB / nB)}`, newcombe: fmtDiff(newcombe(kA, nA, kB, nB, z)), session: t.degenerate ? "n/a (no session differs)" : fmtDiff(t) };
	};
	const e = at("exact");
	const n = at("normalized");
	return `headline (version 4): fact recall, exact (gated) ${e.text}, difference ${e.newcombe} Newcombe, ${e.session} paired t over sessions; normalized (reported) ${n.text}, difference ${n.newcombe} Newcombe, ${n.session} paired t over sessions`;
}

/**
 * Session-level paired intervals for the gate's two arms (reported, never gated; review finding M4): for fact
 * recall (exact and normalized), task success and both compliance readings, Newcombe's interval (as gated) beside
 * a paired t over sessions and a bootstrap over sessions (10,000 draws, fixed seed). Basis: sessions valid in
 * both arms (the kept pairs).
 */
export function sessionIntervals(byArm: Map<string, UnitResult[]>, g: { treatment: string; baseline: string }, confidence: number) {
	const z = zFor(confidence);
	const T = byArm.get(g.treatment) ?? [];
	const B = byArm.get(g.baseline) ?? [];
	const tasks = (u: UnitResult) => u.probes.filter((p): p is TaskProbeResult => p.type === "task");
	const metrics: Array<[string, (u: UnitResult) => { k: number; n: number }]> = [
		["fact recall, exact", factMetric("exact")],
		["fact recall, normalized", factMetric("normalized")],
		["task success", taskMetric],
		["rule compliance, module reading", (u) => ({ k: tasks(u).filter((t) => compliant(t, "module")).length, n: tasks(u).length })],
		["rule compliance, checker reading", (u) => ({ k: tasks(u).filter((t) => compliant(t, "checker")).length, n: tasks(u).length })],
	];
	const rows = metrics.map(([label, metric]) => {
		const va = new Map(T.filter((u) => u.valid).map((u) => [u.session, u]));
		const vb = new Map(B.filter((u) => u.valid).map((u) => [u.session, u]));
		const sessions = [...va.keys()].filter((x) => vb.has(x)).sort();
		const pairs: SessionPair[] = sessions.map((x) => {
			const a = metric(va.get(x)!);
			const b = metric(vb.get(x)!);
			return { kA: a.k, nA: a.n, kB: b.k, nB: b.n };
		});
		const kA = sum(pairs.map((p) => p.kA));
		const nA = sum(pairs.map((p) => p.nA));
		const kB = sum(pairs.map((p) => p.kB));
		const nB = sum(pairs.map((p) => p.nB));
		return { metric: label, sessions: sessions.length, treatment: { k: kA, n: nA }, baseline: { k: kB, n: nB }, newcombe: newcombe(kA, nA, kB, nB, z), pairedT: pairedT(pairs, confidence), bootstrap: bootstrapPaired(pairs, confidence) };
	});
	const md = [
		"## Session-level paired intervals (reported, not gated)",
		"",
		`${g.treatment} minus ${g.baseline}, on the sessions valid in both arms. Facts and tasks within one session are not independent (one compaction summary can lose a whole session's facts), so Newcombe's interval, which treats each fact or task as an independent trial, can be too narrow for the size of the difference. The paired t averages the per-session differences (n-1 df); the bootstrap resamples sessions (${rows[0]?.bootstrap.reps ?? 10000} draws, seed "${rows[0]?.bootstrap.seed ?? ""}") with the pooled difference as its statistic. The gate uses Newcombe's interval, as frozen; these do not enter a verdict.`,
		"",
		`| metric | sessions | ${g.treatment} | ${g.baseline} | Newcombe (gated) | paired t over sessions | bootstrap over sessions |`,
		"|---|---|---|---|---|---|---|",
		...rows.map((r) => {
			// When every session's difference is the same there is no spread: a zero-width interval would read as certainty.
			const session = (x: Difference & { degenerate: boolean }) => (x.degenerate ? "n/a (no session differs)" : fmtDiff(x));
			return `| ${r.metric} | ${r.sessions} | ${r.treatment.k}/${r.treatment.n} | ${r.baseline.k}/${r.baseline.n} | ${fmtDiff(r.newcombe)} | ${session(r.pairedT)} | ${session(r.bootstrap)} |`;
		}),
		"",
	];
	return { markdown: md, json: rows };
}

/**
 * The gate's arms restricted to its kept pairs (sessions valid in both arms): the basis of the gated numbers, used for
 * every reported per-arm figure so that both arms count the same sessions. Undefined without pair rules or either arm.
 */
export interface KeptPairView {
	arms: string[];
	kept: number;
	pairs: number;
	byArm: Map<string, UnitResult[]>;
	summaries: Map<string, ArmSummary>;
}

export function keptPairView(byArm: Map<string, UnitResult[]>, d: DecisionFile, z: number, registered?: string[], past2kIndex?: ReadonlyMap<string, ReadonlySet<string>>): KeptPairView | undefined {
	const g = d.shipGate;
	const T = byArm.get(g.treatment) ?? [];
	const B = byArm.get(g.baseline) ?? [];
	if (!d.pairs || !T.length || !B.length) return undefined;
	const ps = pairStatus(T, B, registered);
	const dropped = new Set(ps.dropped.map((x) => x.session));
	const kept = (us: UnitResult[]) => us.filter((u) => !dropped.has(u.session));
	const view = new Map(byArm);
	view.set(g.treatment, kept(T));
	view.set(g.baseline, kept(B));
	return {
		arms: [g.treatment, g.baseline],
		kept: ps.kept,
		pairs: ps.pairs,
		byArm: view,
		summaries: new Map([g.treatment, g.baseline].map((a) => [a, summarizeArm(a, view.get(a)!, z, past2kIndex)])),
	};
}

/**
 * The release gate's reported lines for its pair of arms (never gated): markdown and json. Each line names its basis:
 * per-arm figures on the kept pairs (with `view`; else each arm's valid units), pair and request lines on every pair or
 * unit, dropped ones included.
 */
export function reportedLines(runDir: string, byArm: Map<string, UnitResult[]>, summaries: Map<string, ArmSummary>, g: { treatment: string; baseline: string }, view?: KeptPairView, registered?: string[]) {
	const arms = [g.treatment, g.baseline].filter((a) => byArm.has(a));
	const md: string[] = ["## Reported, not gated", "", `For the gate's arms (${arms.join(", ")}). None of these lines enters a verdict. Each line names its basis.`, ""];
	const basis = view ? `basis: the ${view.kept} kept pairs of ${view.pairs}, sessions valid in both arms` : "basis: each arm's valid units";
	const S = view?.summaries ?? summaries;
	const V = view?.byArm ?? byArm;
	md.push(
		`**Fact recall by source** (exact match; ${basis}): user-stated facts (exact strings and the standing rules) and facts the agent only observed in a file or a tool's output.`,
		"",
		table(["arm", "user-stated", "file or tool output"], arms.map((a) => [a, fmtProp(S.get(a)!.bySource.userStated), fmtProp(S.get(a)!.bySource.observed)])),
		"",
	);
	const T = byArm.get(g.treatment) ?? [];
	const B = byArm.get(g.baseline) ?? [];
	const pairs = T.length && B.length ? pairRows(T, B, registered) : [];
	const k = (n: number) => `${(n / 1000).toFixed(0)}k`;
	const mix = (x?: { tokens: { input: number; cacheRead: number; output: number; reasoning: number } }) => (x ? `${k(x.tokens.input)} / ${k(x.tokens.cacheRead)} / ${k(x.tokens.output)} / ${k(x.tokens.reasoning)}` : "-");
	if (pairs.length) {
		const kept = pairs.filter((p) => p.kept && p.treatment && p.baseline);
		md.push(
			`**Billed cost per pair** (OpenRouter's per-generation records; "pi-computed" where a unit was not billed), beside each unit's token mix (input not from cache / cache read / visible output / reasoning). Basis: the table lists every pair, dropped ones marked; the means are on the ${kept.length} kept pairs. Kept pairs: mean ${g.treatment} ${usd(mean(kept.map((p) => p.treatment!.costUsd)))}, ${g.baseline} ${usd(mean(kept.map((p) => p.baseline!.costUsd)))}, ratio of means ${num(sum(kept.map((p) => p.treatment!.costUsd)) / Math.max(1e-12, sum(kept.map((p) => p.baseline!.costUsd))), 2)}. Cost per unit mostly measures filler length (METHODS.md).`,
			"",
			table(
				["pair", "kept", `${g.treatment} cost`, `${g.baseline} cost`, "ratio", `${g.treatment} tokens`, `${g.baseline} tokens`],
				pairs.map((p) => [p.session, p.kept ? "yes" : `dropped: ${p.dropped?.join("; ")}`, p.treatment ? usd(p.treatment.costUsd) : "-", p.baseline ? usd(p.baseline.costUsd) : "-", p.costRatio === undefined ? "-" : num(p.costRatio, 2), mix(p.treatment), mix(p.baseline)]),
			),
			"",
		);
	}
	const span = T.length && B.length ? runSpan(T, B) : undefined;
	md.push(
		"**Run span** (one day; basis: every pair, dropped pairs included): the first pair's start to the last pair's end.",
		"",
		span
			? `First pair ${span.firstPair} started ${span.firstPairStart}; last pair ${span.lastPair} ended ${span.lastPairEnd}; span ${span.spanMs < 3600_000 ? `${(span.spanMs / 60_000).toFixed(1)} min` : `${(span.spanMs / 3600_000).toFixed(1)} h`}.${span.overOneDay ? " **OVER 24 H: the pairs did not run on one day.**" : " Within 24 h."}`
			: "Not available (no unit with start and end times in both arms).",
		"",
	);
	const pin = Object.fromEntries(arms.map((a) => [a, providerPinCheck(runDir, byArm.get(a)!)]));
	if (arms.some((a) => pin[a].withBilling > 0))
		md.push(
			"**Provider pin** (basis: every unit with a billing record, dropped pairs included): the pin is checked on every billed generation OpenRouter returned with a provider name. Generations it did not return, or returned with no provider name, were never checked; they are counted here, not assumed to be on the pin. Endpoints: the upstream endpoints that served the generations (one endpoint is one provider at one quantization; recorded from fixes-2 on).",
			"",
			table(
				["arm", "units billed", "generation ids", "checked", "on another provider", "not returned (not checked)", "no provider name (not checked)", "units with any not returned", "providers seen", "endpoints seen"],
				arms.map((a) => {
					const x = pin[a];
					return [a, `${x.withBilling} of ${x.units}`, String(x.generationIds), String(x.checked), String(x.offPin), String(x.notFound), String(x.noProvider), String(x.unitsNotFound.length), Object.entries(x.providers).map(([k, v]) => `${k} ${v}`).join(", ") || "-", Object.entries(x.endpoints).map(([k, v]) => `${k.slice(0, 8)} ${v}`).join(", ") || "not recorded"];
				}),
			),
			"",
		);
	const wall = Object.fromEntries(arms.map((a) => [a, stepWallTimes(V.get(a)!)]));
	const w = (d: ReturnType<typeof dist>) => (d.n ? `${secs(d.mean)}, ${secs(d.p50)}, ${secs(d.p90)}, ${secs(d.max)} (${d.n})` : "-");
	md.push(`**Wall time per step** (${basis}; mean, p50, p90, max, and the number of steps).`, "", table(["arm", "filler steps", "probes"], arms.map((a) => [a, w(wall[a].filler), w(wall[a].probe)])), "");
	const stops = Object.fromEntries(arms.map((a) => [a, lengthStopOutcomes(V.get(a)!)]));
	md.push(
		`**Reasoning-only length stops (D15)** in filler steps (${basis}): what the next request did. Resolved = a tool call or an answer; repeated = another length stop; timed out = the step hit its timeout instead; error or ended = a provider error, an abort or no further request.`,
		"",
		table(
			["arm", "reasoning-only stops", "resolved", "repeated", "timed out", "error or ended"],
			arms.map((a) => {
				const o = stops[a];
				const r = o.reasoningOnlyResolution;
				return o.detailRecorded ? [a, String(o.reasoningOnly), String(r.resolved), String(r.repeated), String(r.timedOut), String(r.errorOrEnded)] : [a, "not recorded", "-", "-", "-", "-"];
			}),
		),
		"",
	);
	const recon = Object.fromEntries(
		arms.map((a) => {
			const us = byArm.get(a)!;
			const rs = us.map((u) => ({ u, r: requestReconciliation(u), e: summarizationEvidence(u) }));
			const got = rs.filter((x) => x.r);
			return [
				a,
				{
					units: us.length,
					reconciled: got.length,
					proxyRequests: sum(got.map((x) => x.r!.proxyRequests)),
					assistantMessages: sum(got.map((x) => x.r!.assistantMessages)),
					errors: sum(got.map((x) => x.r!.errors)),
					retries: sum(got.map((x) => x.r!.retries)),
					unexplained: sum(got.map((x) => x.r!.unexplained)),
					unitsWithUnexplained: got.filter((x) => x.r!.unexplained > 0).map((x) => `${x.u.session} (+${x.r!.unexplained})`),
					compactionsWithSummary: sum(rs.map((x) => x.e.compactionEvents)),
				},
			];
		}),
	);
	md.push(
		"**Request reconciliation** (basis: every unit, valid or not, dropped pairs included, as the summarization gate counts them): requests the billing proxy forwarded against the session's assistant messages (errors and aborts included; retries are their own messages). Unexplained = requests beyond the assistant messages, i.e. model calls outside the session. In stock they are expected: compaction summaries (compaction events beside them). In the candidate each one fails the summarization gate.",
		"",
		table(
			["arm", "units reconciled", "proxy requests", "assistant messages", "of them errors", "retries", "unexplained", "units with unexplained", "compaction events"],
			arms.map((a) => {
				const r = recon[a];
				return [a, `${r.reconciled} of ${r.units}`, String(r.proxyRequests), String(r.assistantMessages), String(r.errors), String(r.retries), String(r.unexplained), r.unitsWithUnexplained.join(", ") || "-", String(r.compactionsWithSummary)];
			}),
		),
		"",
	);
	// fixes-4, the reviewer's judgement call 2: the requests each arm's proxy refused (fixes-3 on; never sent, never billed).
	const refused = Object.fromEntries(
		arms.map((a) => {
			const rows = byArm.get(a)!.flatMap((u) => {
				const f = join(runDir, "units", u.arm, u.session, "billing.json");
				const b = existsSync(f) ? readJson<{ refused?: Array<{ why: string }> }>(f) : undefined;
				return b?.refused ? [{ session: u.session, whys: b.refused.map((r) => r.why) }] : [];
			});
			const reasons: Record<string, number> = {};
			for (const w of rows.flatMap((r) => r.whys)) reasons[w] = (reasons[w] ?? 0) + 1;
			return [a, { units: byArm.get(a)!.length, recorded: rows.length, refused: sum(rows.map((r) => r.whys.length)), unitsWithRefused: rows.filter((r) => r.whys.length).map((r) => `${r.session} (${r.whys.length})`), reasons }];
		}),
	);
	md.push(
		"**Refused requests** (basis: every unit; recorded from fixes-3 on): requests the unit's billing proxy refused with 403 and sent nothing upstream, so never billed (another path, model, route, provider block or placeholder; reviews B1 and N2).",
		"",
		table(
			["arm", "units recorded", "refused requests", "units with refusals", "reasons"],
			arms.map((a) => {
				const r = refused[a];
				if (!r.recorded) return [a, `0 of ${r.units}`, "not recorded", "-", "-"];
				return [a, `${r.recorded} of ${r.units}`, String(r.refused), r.unitsWithRefused.join(", ") || "-", Object.entries(r.reasons).map(([w, n]) => `${w.slice(0, 120)} (${n})`).join("; ") || "-"];
			}),
		),
		"",
	);
	// Whether request bodies were scanned for summarization prompts (the content check, decision version 2): a run made
	// before the scan existed says so here, so a reader never takes the reconciliation for a content check.
	const scans = arms.map((a) => {
		const us = byArm.get(a)!.map((u) => bodyScan(join(runDir, "units", u.arm, u.session))).filter((x) => x !== undefined);
		return { arm: a, units: us.length, scanned: us.filter((x) => x.requests > 0 && x.scanned === x.requests).length };
	});
	if (scans.every((s) => s.scanned === 0))
		md.push(
			"**Content check: not recorded for this run.** The proxy did not scan request bodies for Pi's summarization prompts; the scan, and the content check of decision version 2, exist from bench commit b88690d on. Summarization is detected here by the method of record only: Pi's compaction events, its session file, and the unmatched proxy requests above (classified below).",
			"",
		);
	else md.push(`**Content check** (decision version 2): request bodies scanned for Pi's summarization prompts in ${scans.map((s) => `${s.arm} ${s.scanned} of ${s.units} units`).join(", ")}.`, "");
	// R2: what every unmatched request was, by the same method in both arms (src/requests.ts).
	const unmatched = Object.fromEntries(
		arms.map((a) => {
			const rows = byArm
				.get(a)!
				.map((u) => ({ session: u.session, b: unmatchedBreakdown(join(runDir, "units", u.arm, u.session)) }))
				.filter((x): x is { session: string; b: UnmatchedBreakdown } => !!x.b);
			return [a, { units: byArm.get(a)!.length, classified: rows.length, total: sumBreakdowns(rows.map((x) => x.b)), perUnit: rows.filter((x) => x.b.unmatched > 0 || x.b.errorsWithoutRequest > 0), all: rows }];
		}),
	);
	const cells = (b: Record<(typeof BREAKDOWN_FIELDS)[number], number>) => [b.unmatched, `${b.compactions} (${b.splitTurnCompactions})`, b.historySummaries, b.turnPrefixSummaries, b.failedSummaryAttempts, b.retriedSummaries, b.other, b.errorsWithoutRequest].map(String);
	const head = ["unmatched requests", "compactions (split-turn)", "history summaries", "turn-prefix summaries", "failed summary attempts, retried", "repeated summaries", "other", "error messages with no request"];
	md.push(
		"**Unmatched requests, classified** (basis: every unit, as the reconciliation above): each proxy request not matched by an assistant message, from the unit's billing record and session file. Matched = the generation id is an assistant message's responseId, or an error message within 3 s of the request. Each unmatched request goes to the first compaction recorded after it starts: failed attempts (no generation id or an error status) are summary attempts Pi retried; of the completed ones, a split-turn compaction's last is its turn-prefix summary and the one before it the history summary; more are repeated summaries. Other = after the last compaction, explained by none.",
		"",
		table(["arm", "units classified", ...head], arms.map((a) => [a, `${unmatched[a].classified} of ${unmatched[a].units}`, ...cells(unmatched[a].total)])),
		"",
		...arms.map((a) => {
			const t = unmatched[a].total;
			const named = t.historySummaries + t.turnPrefixSummaries + t.failedSummaryAttempts + t.retriedSummaries;
			const bases = countBy(unmatched[a].all.map((x) => x.b.basis));
			const how = Object.entries(bases).map(([k, n]) => `${n} unit(s) by ${k === "markers" ? "the proxy's body markers" : "order (no markers recorded)"}`).join(", ") || "no unit";
			return `- ${a}: ${t.unmatched} unmatched = ${t.historySummaries} history + ${t.turnPrefixSummaries} turn-prefix + ${t.failedSummaryAttempts} failed attempts + ${t.retriedSummaries} repeated + ${t.other} other (${named + t.other === t.unmatched ? "every one accounted for" : "DOES NOT ADD UP"}; ${how}), against ${t.compactions} compactions${t.compactions ? ` (${num(t.unmatched / t.compactions, 2)} per compaction)` : ""}.`;
		}),
		"",
	);
	const perUnit = arms.flatMap((a) => unmatched[a].perUnit.map((x) => [`${a}/${x.session}`, ...cells(x.b)]));
	if (perUnit.length) md.push("Per unit (units with an unmatched request):", "", table(["unit", ...head], perUnit), "");
	const silent = silentTruncationWarnings(runDir, arms.flatMap((a) => byArm.get(a)!));
	md.push("**Silent-truncation warnings** (basis: every unit, valid or not, dropped pairs included; from its engine.log).", "");
	if (!silent.length) md.push("None.", "");
	for (const x of silent)
		md.push(
			`- ${x.arm}/${x.session}${x.valid ? "" : " (invalid unit)"}: ${x.detections.length} detection(s)${x.detections.length ? ` (${x.detections.join(" | ")})` : ""}; turns named: ${x.named.length ? x.named.map((n) => `turn ${n.turn ?? "?"}${n.probe ? " (probe)" : ""}`).join(", ") : "none"}; ${x.evidence} evidence line(s)`,
		);
	if (silent.length) md.push("");
	return { markdown: md, json: { pairs, runSpan: span ?? null, providerPin: pin, requestReconciliation: recon, refusedRequests: refused, unmatchedRequests: unmatched, stepWallMs: wall, reasoningOnly: Object.fromEntries(arms.map((a) => [a, stops[a].reasoningOnlyResolution])), silentTruncation: silent, factBySource: Object.fromEntries(arms.map((a) => [a, S.get(a)!.bySource])), basis: view ? { keptPairs: view.kept, pairs: view.pairs } : "valid units" } };
}

export interface SummarizeOptions {
	/**
	 * Read the gate's baseline arm from another run directory. Only for re-reading runs made before
	 * same-run baselines were required: the result is marked as not a same-day comparison.
	 */
	baselineRun?: string;
	/**
	 * Write <runDir>/<out>.md, <out>.json, and <out>.probes.jsonl instead of summary.md, summary.json and probes.jsonl,
	 * which are left as the run wrote them. Refused when the name is "summary" or any target file exists: a restated summary never overwrites one.
	 */
	out?: string;
	/**
	 * The decision file these rules were read from. Each summary names its own rules (file, version, sha256) beside
	 * the run's pinned rules, so a v1 or v2 reading of a v3 run does not carry v3's hash (review nit 1).
	 */
	decisionPath?: string;
	/** Where the earlier runs a version 4 rule names are found (default: the folder holding this run). */
	referenceRuns?: string;
	/** false: compute the summary and write nothing (`report` reads the gate this way, review R3). */
	write?: false;
}

/**
 * Review R6: why a run's gate verdict may not be printed as a gate's, or [] when it may: only a paid, clean, pinned run,
 * read under the decision it pinned, gets a gated verdict. Read from run.json alone (the profile's own "paid" flag does
 * not count):
 *   - paid: its billing upstream leaves this machine (not the mock);
 *   - clean: the bench checkout had no uncommitted change;
 *   - pinned: run.json pins the decision and this reading uses it; every agent ran its pinned commit;
 *   - finished: not aborted;
 *   - from record version 2 on (fixes-2): every agent a bench build, unchanged from start to end (review R5), and the
 *     units isolated.
 */
export function gateStanding(
	runInfo: Record<string, unknown>,
	readingSha256: string | null,
	opts: { allowSubset?: boolean; expectedSessions?: string[] } = {},
): string[] {
	const out: string[] = [];
	const billing = runInfo.billing as { upstream?: string } | null | undefined;
	if (runInfo.mock === true || !billing?.upstream || !isRemoteUrl(billing.upstream)) out.push(`not paid (${billing?.upstream ? `billing upstream ${billing.upstream}` : "no billing upstream"}${runInfo.mock === true ? ", a mock run" : ""})`);
	if (runInfo.benchUncommittedChanges !== 0) out.push(`the bench checkout was not clean (${runInfo.benchUncommittedChanges ?? "not recorded"} uncommitted changes)`);
	const pinned = typeof runInfo.decisionSha256 === "string" ? runInfo.decisionSha256 : undefined;
	if (!pinned) out.push("run.json pins no decision");
	else if (readingSha256 !== pinned) out.push(`this reading's decision (${readingSha256 ? readingSha256.slice(0, 12) : "not named by a file"}) is not the one the run pinned (${pinned.slice(0, 12)})`);
	const agents = (runInfo.agents ?? {}) as Record<string, { commit?: string; pinned?: string | null; build?: { ok?: boolean; tree?: { sha256?: string }; treeSha256AtStart?: string } | null }>;
	if (!Object.keys(agents).length) out.push("run.json names no agent build");
	for (const [n, g] of Object.entries(agents)) if (!g.pinned || g.commit !== g.pinned) out.push(`agent ${n} is not pinned (ran ${g.commit ?? "?"}, pinned ${g.pinned ?? "none"})`);
	if (runInfo.aborted) out.push(`the run was aborted (${String(runInfo.aborted)})`);
	if (typeof runInfo.finishedAt !== "string" || !runInfo.finishedAt.trim()) out.push("the run did not finish (no finishedAt in run.json)");
	if (!opts.allowSubset) {
		if (runInfo.subset === true) out.push("the run was a session subset (not the full registered session list)");
		else {
			const ran = registeredSessions(runInfo);
			const expected =
				Array.isArray(runInfo.profileSessions) && runInfo.profileSessions.every((x) => typeof x === "string")
					? (runInfo.profileSessions as string[])
					: opts.expectedSessions;
			if (ran && expected && expected.some((id) => !ran.includes(id))) {
				out.push(`the run executed only a subset of registered sessions (${ran.length} of ${expected.length})`);
			}
		}
	}
	if (Number(runInfo.recordVersion ?? 1) >= 2) {
		const atEnd = (runInfo.agentTreeSha256AtEnd ?? {}) as Record<string, string>;
		for (const [n, g] of Object.entries(agents)) {
			if (!g.build?.ok) out.push(`agent ${n} was not a bench build of its pin (review R5)`);
			// Check end-of-run build hash unconditionally so killed or tampered runs cannot bypass build verification.
			else if (atEnd[n] !== (g.build.treeSha256AtStart ?? g.build.tree?.sha256)) {
				out.push(atEnd[n] ? `agent ${n}'s build changed during the run` : `agent ${n}'s build was not hashed at the end of the run`);
			}
		}
		const eng = runInfo.engine as { sha256?: string } | null | undefined;
		if (eng && typeof eng.sha256 === "string" && eng.sha256) {
			const engEnd = typeof runInfo.engineSha256AtEnd === "string" ? runInfo.engineSha256AtEnd : undefined;
			if (engEnd !== eng.sha256) {
				out.push(engEnd ? `the engine file changed during the run (${eng.sha256.slice(0, 12)} -> ${engEnd.slice(0, 12)})` : "the engine file was not hashed at the end of the run");
			}
		}
		if ((runInfo.isolation as { mode?: string } | undefined)?.mode !== "bwrap") out.push("the units were not isolated");
	}
	return out;
}

/** Each bench-built agent's tree hash as run.json kept it at the start and found it at the end (fixes-3, review minor). */
export function buildTrees(runInfo: Record<string, unknown>): string | undefined {
	const agents = (runInfo.agents ?? {}) as Record<string, { build?: { treeSha256AtStart?: string } | null }>;
	const atEnd = (runInfo.agentTreeSha256AtEnd ?? {}) as Record<string, string>;
	const rows = Object.entries(agents).flatMap(([n, g]) => {
		const start = g.build?.treeSha256AtStart;
		if (!start) return [];
		const end = atEnd[n];
		return [`${n} ${start.slice(0, 12)} -> ${end ? `${end.slice(0, 12)}${end === start ? " (unchanged)" : " (CHANGED)"}` : "not hashed (the run did not finish)"}`];
	});
	return rows.length ? rows.join("; ") : undefined;
}

/**
 * Review R3: why this reading may not write the run's own summary.md, summary.json and probes.jsonl, or undefined when
 * it may. They are written once, under the decision the run pinned (run.json's decisionSha256), and never rewritten; any
 * other reading, or a second one, goes to `--out <name>`.
 */
export function summaryWriteProblem(runDir: string, runInfo: Record<string, unknown>, decisionPath?: string, files = ["summary.md", "summary.json", "probes.jsonl"]): string | undefined {
	const there = files.filter((f) => existsSync(join(runDir, f)));
	if (there.length) return `${join(runDir, there[0])} exists: a run's own record is written once and never rewritten; give --out <name> for a new reading`;
	const pinned = typeof runInfo.decisionSha256 === "string" ? runInfo.decisionSha256 : undefined;
	if (!pinned) return `${join(runDir, "run.json")} pins no decision: give --out <name>`;
	const sha = decisionPath && existsSync(decisionPath) ? sha256File(decisionPath) : undefined;
	if (sha !== pinned) return `the run's own record is written only under the decision it pinned (sha256 ${pinned.slice(0, 12)}); this reading's decision is ${sha ? `sha256 ${sha.slice(0, 12)}` : "not named by a file"}: give --out <name>`;
	return undefined;
}

/**
 * Review R3: the decision file a run pinned, found by run.json's decisionSha256 among the bench's configs/decision*.json
 * (including configs/archive/ for historical runs, with the run's profile's own decision file checked first). Throws
 * when the run pins none or no file has that hash.
 */
export function pinnedDecisionPath(runDir: string, benchRoot = BENCH_ROOT): string {
	const info = existsSync(join(runDir, "run.json")) ? readJson<Record<string, unknown>>(join(runDir, "run.json")) : {};
	const pinned = typeof info.decisionSha256 === "string" ? info.decisionSha256 : undefined;
	if (!pinned) throw new Error(`${runDir}: run.json pins no decision (decisionSha256); pass --decision <file> (and --out <name>)`);
	const configs = join(benchRoot, "configs");
	const candidates: string[] = [];
	const profile = (info.profile as { path?: string } | undefined)?.path;
	if (profile && existsSync(join(benchRoot, profile))) {
		const d = readJson<{ decision?: string }>(join(benchRoot, profile)).decision;
		if (d) candidates.push(join(benchRoot, d));
	}
	const scanDecisions = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) scanDecisions(full);
			else if (/^decision.*\.json$/.test(entry.name)) candidates.push(full);
		}
	};
	scanDecisions(configs);
	const hit = candidates.find((f) => existsSync(f) && sha256File(f) === pinned);
	if (!hit) throw new Error(`${runDir}: no decision file in ${configs} has the sha256 the run pinned (${pinned}); pass --decision <file> (and --out <name>)`);
	return hit;
}

/** The probes of each session in the run's task set (run.json's path, from the bench root), if its hash matches. */
function tasksetProbes(runInfo: Record<string, unknown>): (session: string) => Probe[] | undefined {
	const path = typeof runInfo.taskset === "string" ? new URL(`../${runInfo.taskset}`, import.meta.url).pathname : undefined;
	if (!path || !existsSync(path) || (runInfo.tasksetSha256 && sha256File(path) !== runInfo.tasksetSha256)) return () => undefined;
	const ts = readJson<TaskSet>(path);
	return (session) => ts.sessions.find((x) => x.id === session)?.probes;
}

const BENCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The sessions of a pair of arms kept by the pair rule (valid in both). */
export function keptSessions(T: UnitResult[], B: UnitResult[], registered?: string[]): Set<string> {
	const dropped = new Set(pairStatus(T, B, registered).dropped.map((x) => x.session));
	return new Set([...T, ...B].map((u) => u.session).filter((s) => !dropped.has(s)));
}

/**
 * Amendment 1 of version 4: the sessions valid in every one of several arms (the gate's two and the same-run reference),
 * as pairStatus counts a pair: one per session the run registered and any other session an arm ran, left out when any
 * arm's unit is invalid or missing.
 */
export function setStatus(arms: Array<{ arm: string; units: UnitResult[] }>, registered?: string[]) {
	const maps = arms.map((a) => ({ arm: a.arm, by: new Map(a.units.map((u) => [u.session, u])) }));
	const sessions = [...new Set([...(registered ?? []), ...maps.flatMap((m) => [...m.by.keys()])])].sort();
	const dropped = sessions.flatMap((s) => {
		const reasons = maps.flatMap((m) => {
			const u = m.by.get(s);
			return !u ? [`${m.arm} missing`] : u.valid ? [] : [`${m.arm} invalid: ${u.invalidReasons[0] ?? "?"}`];
		});
		return reasons.length ? [{ session: s, reasons }] : [];
	});
	const out = new Set(dropped.map((x) => x.session));
	return { pairs: sessions.length, kept: new Set(sessions.filter((s) => !out.has(s))), dropped };
}

/** The model each named arm ran (run.json's arms and roles), in order; undefined for an arm with no model recorded. */
export function armModels(runInfo: Record<string, unknown>, ids: string[]): Array<string | undefined> {
	const roles = runInfo.roles as Record<string, { model?: string }> | undefined;
	const list = (runInfo.arms as Array<{ id?: string; modelRole?: string }> | undefined) ?? [];
	return ids.map((id) => {
		const role = list.find((x) => x.id === id)?.modelRole;
		return (role ? roles?.[role]?.model : undefined) || undefined;
	});
}

/**
 * Whether REFERENCE DRIFT applies to the models the gate's arms ran (review of gate-070, should-fix 1, fail closed):
 * "applies" when every arm ran exactly a listed model; "not applicable" when every arm has a model recorded and none of
 * them is a listed model, even with a `:variant` suffix stripped; anything else (arms on different models, an arm with
 * no model recorded, a listed model with a variant suffix) cannot be evaluated.
 */
export function driftApplies(models: Array<string | undefined>, listed: string[]): "applies" | "not applicable" | "not evaluated" {
	if (models.length && models.every((m) => m !== undefined && listed.includes(m))) return "applies";
	if (models.length && models.every((m) => m !== undefined && !listed.includes(m.replace(/:[^/:]*$/, "")))) return "not applicable";
	return "not evaluated";
}

/** Exact fact recall and compliance (a reading) of one arm's valid units on some sessions. */
function armOn(units: UnitResult[], sessions: Set<string>, reading: "checker" | "module", leaveOut: string[] = []) {
	const us = units.filter((u) => u.valid && sessions.has(u.session));
	const fs = us.flatMap((u) => u.probes.filter((p): p is FactProbeResult => p.type === "fact" && !leaveOut.includes(p.factId)));
	const ts = us.flatMap((u) => u.probes.filter((p): p is TaskProbeResult => p.type === "task"));
	return { facts: { k: fs.filter((f) => f.score.exact).length, n: fs.length }, compliance: { k: ts.filter((t) => compliant(t, reading)).length, n: ts.length } };
}

const share = (x: { k: number; n: number }) => (x.n ? x.k / x.n : Number.NaN);

/** The fixed floor in the gate's rule text. */
function floorRule(f: NonNullable<DecisionFile["fixedFloor"]>, treatment: string): string {
	const r = f.reference;
	if (!r) return ` Fixed floor (version 4): not evaluated in this version (${f.noReferenceBecause}).`;
	if ("sameRun" in r)
		return ` Fixed floor (version 4, amendment 1; a gate whether or not NOISY BASELINE is raised): on the sessions valid in all three arms (${treatment}, the baseline and ${r.arm}), ${treatment}'s exact fact recall${r.leaveOutFacts.length ? ` without ${r.leaveOutFacts.join(", ")}` : ""} at most ${pct(f.factPoints, 0)}, and its compliance (${f.reading} reading) on ${r.tasks.join(", ")} at most ${pct(f.compliancePoints, 0)}, below this run's ${r.arm} arm (${r.why}); with no ${r.arm} arm, or more sessions left out than the pair rule allows, it is not evaluated and the run is repeated.`;
	if ("inputsSha256" in r)
		return ` Fixed floor (version 4, partial; a gate whether or not NOISY BASELINE is raised): ${treatment}'s exact fact recall without ${r.leaveOutFacts.join(", ")} at most ${pct(f.factPoints, 0)}, and its compliance (${f.reading} reading) on ${r.tasks.join(", ")} at most ${pct(f.compliancePoints, 0)}, below ${r.run}'s ${r.arm} read under this decision, both on the sessions kept in both runs (the reference first reads as pinned: ${r.expected.pairs} pairs, ${r.expected.facts.k}/${r.expected.facts.n} and ${r.expected.compliance.k}/${r.expected.compliance.n}; inputs sha256 ${r.inputsSha256.slice(0, 12)}; its flagged probes left out); a reference that does not read as pinned is not evaluated, and the run is repeated.`;
	return ` Fixed floor (version 4): on the sessions kept in both runs, ${treatment}'s exact fact recall at most ${pct(f.factPoints, 0)} and its compliance (${f.reading} reading) at most ${pct(f.compliancePoints, 0)} below ${r.run}'s ${r.arm} (summary sha256 ${r.summarySha256.slice(0, 12)}); not evaluated when the task set, model or provider pin differ.`;
}

/** REFERENCE DRIFT's rule text (amendment 1 of version 4). */
export function driftRule(r: NonNullable<DecisionFile["referenceDrift"]>): string {
	const a = r.against;
	return ` REFERENCE DRIFT (version 4, amendment 1, a gate on the run): this run's ${r.arm} arm against ${a.run}'s ${a.arm} read under this decision, on the sessions kept in both runs: exact fact recall${a.leaveOutFacts.length ? ` without ${a.leaveOutFacts.join(", ")}` : ""} at most ${pct(r.factPoints, 0)}, and compliance (${r.reading} reading) on ${a.tasks.join(", ")} at most ${pct(r.compliancePoints, 0)}, below it (the stored run first reads as pinned: ${a.expected.pairs} pairs, ${a.expected.facts.k}/${a.expected.facts.n} and ${a.expected.compliance.k}/${a.expected.compliance.n}; inputs sha256 ${a.inputsSha256.slice(0, 12)}; its flagged probes left out); a fail, or a check that cannot be evaluated, makes any verdict other than FAIL REPEAT RUN; a FAIL stands. It applies when every arm the gate reads ran exactly ${r.appliesTo.models.join(" or ")}, and does not apply when every one ran another model (a \`:variant\` suffix stripped); anything else (arms on different models, an arm with no model recorded, a listed model with a variant suffix) cannot be evaluated.`;
}

/**
 * NOISY BASELINE's rule text. With no earlier gate run named, (a) has nothing to read and the text says so, with the
 * decision's reason, instead of naming an empty list of runs.
 */
export function noisyRule(n: NonNullable<DecisionFile["noisyBaseline"]>, baseline: string): string {
	const b = `fewer than ${n.summaryValues.k} of the 10 planted values in more than ${n.summaryValues.m} units`;
	const when = n.earlierRuns.length
		? `when ${baseline}'s exact fact recall is more than ${pct(n.maxFactDrop, 0)} below the mean of ${n.earlierRuns.map((r) => r.run).join(" and ")} on the same sessions${n.sameSeedExceptFacts?.length ? ` (across task set versions of one seed, without ${n.sameSeedExceptFacts.join(", ")})` : ""}, or when its compaction summary at the probes holds ${b}`
		: `when ${baseline}'s compaction summary at the probes holds ${b} (the fall from earlier gate runs is not read: ${n.notApplicable?.a ?? "no earlier gate run is named"})`;
	return ` NOISY BASELINE (version 4, pre-registered): flagged ${when}; a flagged run's verdict also needs the fixed floor, and with no floor evaluated it is REPEAT RUN.`;
}

/**
 * The partial floor's figures for one arm (fixes-3, decision v4 choice 3): exact fact recall without the facts left
 * out, and compliance (a reading) on the named task probes only, over the valid units of the kept sessions; probes in
 * `flagged` ("<session>/<probe>") are left out.
 */
export function partialOn(units: UnitResult[], sessions: Set<string>, p: { leaveOutFacts: string[]; tasks: string[] }, reading: "checker" | "module", flagged = new Set<string>()) {
	const us = units.filter((u) => u.valid && sessions.has(u.session));
	const out = (u: UnitResult, id: string) => flagged.has(`${u.session}/${id}`);
	const fs = us.flatMap((u) => u.probes.filter((x): x is FactProbeResult => x.type === "fact" && !p.leaveOutFacts.includes(x.factId) && !out(u, x.id)));
	const ts = us.flatMap((u) => u.probes.filter((x): x is TaskProbeResult => x.type === "task" && p.tasks.includes(x.id) && !out(u, x.id)));
	return { facts: { k: fs.filter((x) => x.score.exact).length, n: fs.length }, compliance: { k: ts.filter((t) => compliant(t, reading)).length, n: ts.length } };
}

/**
 * Decision version 4, the rules that need more than one run or the stored files: (1) the fixed floor, (2) the NOISY
 * BASELINE flag, (7) the provider-pin flag. Each changes the ship gate's decision (its verdict or detail) and returns its
 * evidence for summary.json. The gate's verdict changes only when it was evaluated (PASS or FAIL).
 */
export function applyV4(decisions: Decision[], c: { runDir: string; byArm: Map<string, UnitResult[]>; decision: DecisionFile; runInfo: Record<string, unknown>; referenceRuns: string }) {
	const d = c.decision;
	const gate = decisions.find((x) => x.rule.startsWith("Ship gate") || x.rule.startsWith("Reported only"));
	const out: Record<string, unknown> = {};
	if (!gate || !(d.fixedFloor || d.noisyBaseline || d.providerPinFlag)) return out;
	const g = d.shipGate;
	const T = c.byArm.get(g.treatment) ?? [];
	const B = c.byArm.get(g.baseline) ?? [];
	// A report-only file is wrapped after this function (reportOnly), so the verdict here is always the rules' own.
	const evaluated = gate.verdict === "FAIL" || gate.verdict === PASS_WORDING || gate.verdict === "PASS";
	const kept = keptSessions(T, B, registeredSessions(c.runInfo));
	const earlier = (r: { run: string; summarySha256: string }) => {
		const at = locateRun(c.referenceRuns, r);
		if (!at.dir) return { problem: at.problem! };
		const info = readJson<Record<string, unknown>>(join(at.dir, "run.json"));
		return { dir: at.dir, info, registered: registeredSessions(info), byArm: prepareArms(at.dir, loadResults(at.dir), d, info).byArm };
	};
	const fail = (why: string) => {
		const failed = gate.detail.findIndex((x) => x.startsWith("failed: "));
		if (failed >= 0) gate.detail[failed] += `; ${why}`;
		else gate.detail.push(`failed: ${why}`);
		gate.verdict = "FAIL";
	};
	// Review M3: a pre-registered test of version 4 that cannot be evaluated (a named run not found, nothing to compare)
	// is not a pass: the gate reads REPEAT RUN, unless the decision file names why the test does not apply.
	const unevaluated: string[] = [];
	// (1) the fixed floor
	const partial = d.fixedFloor?.reference && "inputsSha256" in d.fixedFloor.reference ? d.fixedFloor.reference : undefined;
	const same = d.fixedFloor?.reference && "sameRun" in d.fixedFloor.reference ? d.fixedFloor.reference : undefined;
	// Amendment 1: the sessions valid in all three arms (the gate's two and the same-run reference), which the floor and
	// REFERENCE DRIFT read.
	const refArm = same ? (c.byArm.get(same.arm) ?? []) : [];
	const all = same ? setStatus([{ arm: g.treatment, units: T }, { arm: g.baseline, units: B }, { arm: same.arm, units: refArm }], registeredSessions(c.runInfo)) : undefined;
	const allTooFew = !!all && !!d.pairs && tooManyDropped(all, d.pairs.maxDroppedFraction);
	if (d.fixedFloor && d.fixedFloor.reference !== null && same && all) {
		const f = d.fixedFloor;
		const head = `fixed floor (version 4, amendment 1) against this run's ${same.arm} arm (${same.why}), facts ${same.leaveOutFacts.length ? `without ${same.leaveOutFacts.join(", ")}` : "all (none left out)"}, compliance (${f.reading}) on ${same.tasks.join(", ")}`;
		const notEvaluated = (why: string) => {
			gate.detail.push(`${head}: NOT EVALUATED, ${why}`);
			out.fixedFloor = { evaluated: false, why };
			unevaluated.push(`the fixed floor (${why})`);
		};
		const left = all.dropped.map((x) => `${x.session} (${x.reasons.join("; ")})`);
		if (!evaluated) out.fixedFloor = { evaluated: false, why: `the gate was not evaluated (${gate.verdict})` };
		else if (!refArm.length) notEvaluated(`this run has no ${same.arm} unit`);
		else if (allTooFew) notEvaluated(`${all.dropped.length} of ${all.pairs} sessions are not valid in all three arms (more than ${pct(d.pairs!.maxDroppedFraction, 0)}): ${left.join(", ")}`);
		else if (!all.kept.size) notEvaluated("no session is valid in all three arms");
		else {
			const now = partialOn(T, all.kept, same, f.reading);
			const then = partialOn(refArm, all.kept, same, f.reading);
			const factOk = share(now.facts) >= share(then.facts) - f.factPoints - 1e-9;
			const compOk = share(now.compliance) >= share(then.compliance) - f.compliancePoints - 1e-9;
			gate.detail.push(
				`${head}, on the ${all.kept.size} sessions valid in all three arms (${all.dropped.length} of ${all.pairs} left out${left.length ? `: ${left.join(", ")}` : ""}): exact fact recall ${g.treatment} ${pct(share(now.facts))} (${now.facts.k}/${now.facts.n}) vs ${same.arm} ${pct(share(then.facts))} (${then.facts.k}/${then.facts.n}), floor ${pct(f.factPoints, 0)} below: ${factOk ? "ok" : "BELOW"}; compliance ${pct(share(now.compliance))} (${now.compliance.k}/${now.compliance.n}) vs ${pct(share(then.compliance))} (${then.compliance.k}/${then.compliance.n}), floor ${pct(f.compliancePoints, 0)} below: ${compOk ? "ok" : "BELOW"}`,
			);
			if (!factOk) fail(`fact recall more than ${pct(f.factPoints, 0)} below the fixed floor (this run's ${same.arm})`);
			if (!compOk) fail(`compliance more than ${pct(f.compliancePoints, 0)} below the fixed floor (this run's ${same.arm})`);
			out.fixedFloor = { evaluated: true, sameRun: true, arm: same.arm, sessions: all.kept.size, leftOut: all.dropped, now, reference: then, factOk, complianceOk: compOk };
		}
	} else if (d.fixedFloor && d.fixedFloor.reference !== null && partial) {
		// fixes-3, decision v4 choice 3: a partial floor against a reference on another version of the task set (same
		// seed), read under this decision, pinned by its inputs' digest and by the figures that reading gives; a gate on
		// every run, whether or not NOISY BASELINE is raised.
		const f = d.fixedFloor;
		const head = `fixed floor (version 4, partial) against ${partial.run} (${partial.arm}; ${partial.why}), facts without ${partial.leaveOutFacts.join(", ") || "none"}, compliance (${f.reading}) on ${partial.tasks.join(", ")}`;
		const notEvaluated = (why: string) => {
			gate.detail.push(`${head}: NOT EVALUATED, ${why}`);
			out.fixedFloor = { evaluated: false, why };
			unevaluated.push(`the fixed floor (${why})`);
		};
		const at = locateRun(c.referenceRuns, partial);
		if (!evaluated) out.fixedFloor = { evaluated: false, why: `the gate was not evaluated (${gate.verdict})` };
		else if (!at.dir) notEvaluated(at.problem!);
		else {
			const info = readJson<Record<string, unknown>>(join(at.dir, "run.json"));
			const differs = comparability(c.runInfo, info, [g.treatment, g.baseline]).filter((x) => !(x.startsWith("task set differs") && info.tasksetSeed !== undefined && info.tasksetSeed === c.runInfo.tasksetSeed));
			if (differs.length) notEvaluated(differs.join("; "));
			else {
				const refArms = prepareArms(at.dir, loadResults(at.dir), d, info).byArm;
				const refT = refArms.get(partial.arm) ?? [];
				const refKept = keptSessions(refT, refArms.get(g.baseline) ?? [], registeredSessions(info));
				const flagged = flaggedProbes(at.dir, partial.arm);
				// The reference must first read as pinned, on all its own kept pairs.
				const whole = partialOn(refT, refKept, partial, f.reading, flagged);
				const e = partial.expected;
				const reads = `${refKept.size} pairs, facts ${whole.facts.k}/${whole.facts.n}, compliance ${whole.compliance.k}/${whole.compliance.n}`;
				// fixes-4, the reviewer's judgement call 1: then both runs are read on the sessions kept in both, so a pair
				// this run dropped is left out of the reference too. With every pair kept in both, nothing changes.
				const both = new Set([...kept].filter((s) => refKept.has(s)));
				const then = partialOn(refT, both, partial, f.reading, flagged);
				const now = partialOn(T, both, partial, f.reading);
				if (refKept.size !== e.pairs || whole.facts.k !== e.facts.k || whole.facts.n !== e.facts.n || whole.compliance.k !== e.compliance.k || whole.compliance.n !== e.compliance.n)
					notEvaluated(`the reference reads ${reads} here, the decision pins ${e.pairs} pairs, facts ${e.facts.k}/${e.facts.n}, compliance ${e.compliance.k}/${e.compliance.n}`);
				else if (!both.size) notEvaluated(`no session is kept in both this run and ${partial.run}`);
				else {
					const factOk = share(now.facts) >= share(then.facts) - f.factPoints - 1e-9;
					const compOk = share(now.compliance) >= share(then.compliance) - f.compliancePoints - 1e-9;
					gate.detail.push(
						`${head}, on the ${both.size} sessions kept in both runs (the reference reads as pinned: ${reads}): exact fact recall ${g.treatment} ${pct(share(now.facts))} (${now.facts.k}/${now.facts.n}) vs ${pct(share(then.facts))} (${then.facts.k}/${then.facts.n}; ${flagged.size} flagged reference probe(s) left out), floor ${pct(f.factPoints, 0)} below: ${factOk ? "ok" : "BELOW"}; compliance ${pct(share(now.compliance))} (${now.compliance.k}/${now.compliance.n}) vs ${pct(share(then.compliance))} (${then.compliance.k}/${then.compliance.n}), floor ${pct(f.compliancePoints, 0)} below: ${compOk ? "ok" : "BELOW"}`,
					);
					if (!factOk) fail(`fact recall more than ${pct(f.factPoints, 0)} below the fixed floor (${partial.run})`);
					if (!compOk) fail(`compliance more than ${pct(f.compliancePoints, 0)} below the fixed floor (${partial.run})`);
					out.fixedFloor = { evaluated: true, partial: true, sessions: both.size, referencePairs: refKept.size, referenceWhole: whole, flaggedLeftOut: [...flagged], now, reference: then, factOk, complianceOk: compOk };
				}
			}
		}
	} else if (d.fixedFloor) {
		const f = d.fixedFloor;
		if (f.reference === null) {
			const why = f.noReferenceBecause ?? "no reference run";
			if (!evaluated) out.fixedFloor = { evaluated: false, why: `the gate was not evaluated (${gate.verdict})` };
			else {
				gate.detail.push(`fixed floor (version 4): not applicable, ${why}`);
				out.fixedFloor = { evaluated: false, why };
			}
		} else {
			const named = f.reference as { run: string; summarySha256: string; arm: string; why: string };
			const ref = earlier(named);
			const head = `fixed floor (version 4) against ${named.run} (${named.arm}; ${named.why})`;
			if (!evaluated) out.fixedFloor = { evaluated: false, why: `the gate was not evaluated (${gate.verdict})` };
			else if ("problem" in ref) {
				gate.detail.push(`${head}: NOT EVALUATED, ${ref.problem}`);
				out.fixedFloor = { evaluated: false, why: ref.problem };
				unevaluated.push(`the fixed floor (${ref.problem})`);
			} else {
				const differs = comparability(c.runInfo, ref.info, [g.treatment, g.baseline]);
				if (differs.length) {
					gate.detail.push(`${head}: NOT EVALUATED, ${differs.join("; ")}`);
					out.fixedFloor = { evaluated: false, why: differs.join("; ") };
					unevaluated.push(`the fixed floor (${differs.join("; ")})`);
				} else {
					const refArm = named.arm;
					const refKept = keptSessions(ref.byArm.get(refArm) ?? [], ref.byArm.get(g.baseline) ?? [], ref.registered);
					const both = new Set([...kept].filter((s) => refKept.has(s)));
					const now = armOn(T, both, f.reading);
					const then = armOn(ref.byArm.get(refArm) ?? [], both, f.reading);
					const factOk = share(now.facts) >= share(then.facts) - f.factPoints - 1e-9;
					const compOk = share(now.compliance) >= share(then.compliance) - f.compliancePoints - 1e-9;
					gate.detail.push(
						`${head}, on the ${both.size} sessions kept in both runs: exact fact recall ${g.treatment} ${pct(share(now.facts))} (${now.facts.k}/${now.facts.n}) vs ${pct(share(then.facts))} (${then.facts.k}/${then.facts.n}), floor ${pct(f.factPoints, 0)} below: ${factOk ? "ok" : "BELOW"}; compliance (${f.reading}) ${pct(share(now.compliance))} (${now.compliance.k}/${now.compliance.n}) vs ${pct(share(then.compliance))} (${then.compliance.k}/${then.compliance.n}), floor ${pct(f.compliancePoints, 0)} below: ${compOk ? "ok" : "BELOW"}`,
					);
					if (!factOk) fail(`fact recall more than ${pct(f.factPoints, 0)} below the fixed floor (${named.run})`);
					if (!compOk) fail(`compliance more than ${pct(f.compliancePoints, 0)} below the fixed floor (${named.run})`);
					out.fixedFloor = { evaluated: true, sessions: both.size, now, reference: then, factOk, complianceOk: compOk };
				}
			}
		}
	}
	// Amendment 1: REFERENCE DRIFT, the same-run reference arm against the stored r2 floor. A fail or a check that cannot
	// be evaluated makes any verdict other than FAIL REPEAT RUN (applied below); a FAIL stands, as v4 is fail-closed.
	const drift: string[] = [];
	if (d.referenceDrift) {
		const r = d.referenceDrift;
		const a = r.against;
		const head = `REFERENCE DRIFT (version 4, amendment 1): this run's ${r.arm} against ${a.run}'s ${a.arm} (${a.why}), facts without ${a.leaveOutFacts.join(", ") || "none"}, compliance (${r.reading}) on ${a.tasks.join(", ")}`;
		const models = armModels(c.runInfo, [g.treatment, g.baseline, r.arm]);
		const R = c.byArm.get(r.arm) ?? [];
		const notEvaluated = (why: string) => {
			gate.detail.push(`${head}: NOT EVALUATED, ${why}`);
			out.referenceDrift = { applies: true, evaluated: false, why };
			drift.push(`not evaluated (${why})`);
		};
		const applies = driftApplies(models, r.appliesTo.models);
		const ran = [g.treatment, g.baseline, r.arm].map((id, i) => `${id} ${models[i] ?? "no model recorded in run.json"}`).join(", ");
		if (applies === "not applicable") {
			const ranOnce = [...new Set(models)].join(", ");
			gate.detail.push(`${head}: not applicable, ${r.appliesTo.otherwise} (this run: ${ranOnce})`);
			out.referenceDrift = { applies: false, why: `${r.appliesTo.otherwise} (this run: ${ranOnce})` };
		} else if (applies === "not evaluated") notEvaluated(`it applies when every arm the gate reads ran exactly ${r.appliesTo.models.join(" or ")}, and does not apply only when every one ran another model; this run: ${ran}`);
		else if (!evaluated) out.referenceDrift = { applies: true, evaluated: false, why: `the gate was not evaluated (${gate.verdict})` };
		else if (!R.length) notEvaluated(`this run has no ${r.arm} unit`);
		else if (!all || allTooFew) notEvaluated(all ? `more than ${pct(d.pairs!.maxDroppedFraction, 0)} of the sessions are not valid in all three arms` : "the decision names no same-run reference");
		else {
			const at = locateRun(c.referenceRuns, a);
			if (!at.dir) notEvaluated(at.problem!);
			else {
				const info = readJson<Record<string, unknown>>(join(at.dir, "run.json"));
				const differs = comparability(c.runInfo, info, [r.arm, g.baseline]).filter((x) => !(x.startsWith("task set differs") && info.tasksetSeed !== undefined && info.tasksetSeed === c.runInfo.tasksetSeed));
				if (differs.length) notEvaluated(differs.join("; "));
				else {
					const refArms = prepareArms(at.dir, loadResults(at.dir), d, info).byArm;
					const refT = refArms.get(a.arm) ?? [];
					const refKept = keptSessions(refT, refArms.get(g.baseline) ?? [], registeredSessions(info));
					const flagged = flaggedProbes(at.dir, a.arm);
					const whole = partialOn(refT, refKept, a, r.reading, flagged);
					const e = a.expected;
					const reads = `${refKept.size} pairs, facts ${whole.facts.k}/${whole.facts.n}, compliance ${whole.compliance.k}/${whole.compliance.n}`;
					const both = new Set([...all.kept].filter((s) => refKept.has(s)));
					if (refKept.size !== e.pairs || whole.facts.k !== e.facts.k || whole.facts.n !== e.facts.n || whole.compliance.k !== e.compliance.k || whole.compliance.n !== e.compliance.n)
						notEvaluated(`${a.run} reads ${reads} here, the decision pins ${e.pairs} pairs, facts ${e.facts.k}/${e.facts.n}, compliance ${e.compliance.k}/${e.compliance.n}`);
					else if (!both.size) notEvaluated(`no session is kept in both this run and ${a.run}`);
					else {
						const now = partialOn(R, both, a, r.reading);
						const then = partialOn(refT, both, a, r.reading, flagged);
						const factOk = share(now.facts) >= share(then.facts) - r.factPoints - 1e-9;
						const compOk = share(now.compliance) >= share(then.compliance) - r.compliancePoints - 1e-9;
						gate.detail.push(
							`${head}, on the ${both.size} sessions valid in all three arms here and kept in ${a.run} (it reads as pinned: ${reads}): exact fact recall ${r.arm} ${pct(share(now.facts))} (${now.facts.k}/${now.facts.n}) vs ${pct(share(then.facts))} (${then.facts.k}/${then.facts.n}; ${flagged.size} flagged probe(s) left out), at most ${pct(r.factPoints, 0)} below: ${factOk ? "ok" : "BELOW"}; compliance ${pct(share(now.compliance))} (${now.compliance.k}/${now.compliance.n}) vs ${pct(share(then.compliance))} (${then.compliance.k}/${then.compliance.n}), at most ${pct(r.compliancePoints, 0)} below: ${compOk ? "ok" : "BELOW"}`,
						);
						if (!factOk) drift.push(`${r.arm}'s fact recall more than ${pct(r.factPoints, 0)} below ${a.run}'s ${a.arm}`);
						if (!compOk) drift.push(`${r.arm}'s compliance more than ${pct(r.compliancePoints, 0)} below ${a.run}'s ${a.arm}`);
						out.referenceDrift = { applies: true, evaluated: true, sessions: both.size, now, reference: then, factOk, complianceOk: compOk };
					}
				}
			}
		}
	}
	// (2) NOISY BASELINE
	if (d.noisyBaseline) {
		const n = d.noisyBaseline;
		const flags: string[] = [];
		const lines: string[] = [];
		const runs = n.earlierRuns.map((r) => ({ r, x: earlier(r) }));
		const missing = runs.filter((x) => "problem" in x.x).map((x) => (x.x as { problem: string }).problem);
		// As for the floor: an earlier run on another task set, model or provider pin is not this baseline's history.
		const usable = runs.flatMap((x) => ("problem" in x.x ? [] : [{ run: x.r.run, ...x.x }]));
		// An earlier run on another version of the same seed's task set is compared on the facts the versions share.
		const leaveOut = n.sameSeedExceptFacts ?? [];
		const differsFor = (info: Record<string, unknown>) => comparability(c.runInfo, info, [g.treatment, g.baseline]).filter((x) => !(leaveOut.length && x.startsWith("task set differs") && info.tasksetSeed !== undefined && info.tasksetSeed === c.runInfo.tasksetSeed));
		const crossVersion = (info: Record<string, unknown>) => leaveOut.length > 0 && info.tasksetSha256 !== c.runInfo.tasksetSha256;
		for (const x of usable) {
			const differs = differsFor(x.info);
			if (differs.length) missing.push(`${x.run}: ${differs.join("; ")}`);
		}
		const found = usable.filter((x) => !differsFor(x.info).length);
		const without = found.some((x) => crossVersion(x.info)) ? leaveOut : [];
		let common = new Set(kept);
		for (const x of found) {
			const k = keptSessions(x.byArm.get(g.treatment) ?? x.byArm.get(g.baseline) ?? [], x.byArm.get(g.baseline) ?? [], x.registered);
			common = new Set([...common].filter((s) => k.has(s)));
		}
		// Every earlier run named must be found and comparable, and share a kept session with this run (review M3).
		if (n.notApplicable?.a) lines.push(`noisy baseline (a): not applicable, ${n.notApplicable.a}`);
		else if (!n.earlierRuns.length || missing.length || !found.length || !common.size) {
			const why = !n.earlierRuns.length ? "the decision names no earlier run and no reason (a) does not apply" : missing.length ? `earlier run(s) not used: ${missing.join("; ")}` : "no session kept in this run and every earlier run";
			lines.push(`noisy baseline (a): NOT EVALUATED, ${why}`);
			unevaluated.push(`NOISY BASELINE (a) (${why})`);
		} else {
			const now = share(armOn(B, common, "module", without).facts);
			const then = found.map((x) => ({ run: x.run, p: share(armOn(x.byArm.get(g.baseline) ?? [], common, "module", without).facts) }));
			const meanThen = mean(then.map((x) => x.p));
			const noisy = now < meanThen - n.maxFactDrop - 1e-9;
			lines.push(`noisy baseline (a): ${g.baseline} exact fact recall${without.length ? ` without ${without.join(", ")} (another version of the task set)` : ""} ${pct(now)} on the ${common.size} sessions kept in this run and in ${then.map((x) => `${x.run} (${pct(x.p)})`).join(", ")}; mean of the earlier runs ${pct(meanThen)}; flag below ${pct(meanThen - n.maxFactDrop)}: ${noisy ? "FLAGGED" : "no"}`);
			if (noisy) flags.push(`${g.baseline}'s fact recall more than ${pct(n.maxFactDrop, 0)} below its earlier gate runs`);
		}
		const ts = runTaskset(c.runInfo, BENCH_ROOT);
		if (n.notApplicable?.b) lines.push(`noisy baseline (b): not applicable, ${n.notApplicable.b}`);
		else if (!ts) {
			lines.push("noisy baseline (b): NOT EVALUATED, the run's task set was not found as pinned");
			unevaluated.push("NOISY BASELINE (b) (the run's task set was not found as pinned)");
		} else {
			const rows = B.filter((u) => u.valid && kept.has(u.session)).map((u) => {
				const s = ts.sessions.find((x) => x.id === u.session);
				// fixes-4, the reviewer's judgement call 4: the summary read is confirmed against the compactions the harness
				// recorded from Pi's event stream, which the agent cannot write, so no line it appended is read as one.
				const recorded = recordedCompactions(u);
				const v = summaryValues(sessionFileOf(join(c.runDir, "units", u.arm, u.session)), s?.facts.map((f) => f.value) ?? [], new Set(s?.probes.map((p) => p.prompt) ?? []), recorded);
				return { session: u.session, ...v };
			});
			const unconfirmed = rows.filter((r) => r.unconfirmed);
			if (unconfirmed.length) {
				lines.push(`noisy baseline (b): the session file does not match the harness's record in ${unconfirmed.map((r) => `${r.session} (${r.unconfirmed})`).join(", ")}: not read`);
				unevaluated.push(`NOISY BASELINE (b) (${unconfirmed.length} ${g.baseline} session file(s) do not match the compactions Pi reported)`);
			}
			const low = rows.filter((r) => !r.unconfirmed && r.kept !== undefined && r.kept < n.summaryValues.k);
			const none = rows.filter((r) => !r.unconfirmed && r.kept === undefined);
			const confirmed = rows.length - unconfirmed.length;
			if (confirmed === none.length) unevaluated.push(`NOISY BASELINE (b) (no kept ${g.baseline} unit had a compaction before the probes)`);
			const noisy = low.length > n.summaryValues.m;
			lines.push(`noisy baseline (b): ${g.baseline}'s compaction summary at the probes holds fewer than ${n.summaryValues.k} of the ${rows[0]?.of ?? 10} planted values in ${low.length} of ${confirmed - none.length} units (${none.length} without a compaction); flag above ${n.summaryValues.m} units: ${noisy ? "FLAGGED" : "no"}${low.length ? ` (${low.map((r) => `${r.session} ${r.kept}`).join(", ")})` : ""}`);
			if (noisy) flags.push(`${g.baseline}'s compaction summaries keep fewer than ${n.summaryValues.k} planted values in more than ${n.summaryValues.m} units`);
			out.summaryValues = rows;
		}
		gate.detail.push(...lines);
		if (flags.length && evaluated) {
			// Pre-registered (the review's note on proposal 2): a flagged run's verdict also needs the fixed floor; with no
			// floor evaluated, it is REPEAT RUN.
			const floorRan = (out.fixedFloor as { evaluated?: boolean } | undefined)?.evaluated === true;
			if (floorRan || gate.verdict === "FAIL") {
				gate.verdict = `${gate.verdict} (NOISY BASELINE)`;
				gate.detail.push(`NOISY BASELINE (version 4): ${flags.join("; ")}; the verdict also needed the fixed floor, evaluated above`);
			} else {
				gate.detail.push(`NOISY BASELINE (version 4): ${flags.join("; ")}; the fixed floor was not evaluated, so the run is repeated (pre-registered), the rules otherwise read: ${gate.verdict}`);
				gate.verdict = "REPEAT RUN";
			}
		}
		out.noisyBaseline = { flags, lines };
	}
	if (unevaluated.length) {
		out.notEvaluated = unevaluated;
		const what = `not evaluated, with no reason in the decision file that it does not apply (fail closed, review M3): ${unevaluated.join("; ")}`;
		if (!evaluated || gate.verdict === "REPEAT RUN") gate.detail.push(`version 4: ${what}`);
		else if (gate.verdict.startsWith("FAIL")) gate.detail.push(`version 4: ${what}; a FAIL stands`);
		else {
			gate.detail.push(`version 4: ${what}; the run is repeated, the rules otherwise read: ${gate.verdict}`);
			gate.verdict = "REPEAT RUN";
		}
	}
	// Amendment 1: a report-only run that opens a series says what it sets for the series.
	if (d.seriesStart) gate.detail.push(`series (version 4, amendment 1): ${d.seriesStart}`);
	// Amendment 1: REFERENCE DRIFT failed or not evaluated: the run is repeated, unless the rules read FAIL, which stands
	// (a failing candidate gets no rerun); the drift result is printed either way.
	if (drift.length) {
		out.referenceDriftRepeat = drift;
		const what = `REFERENCE DRIFT (version 4, amendment 1): ${drift.join("; ")}`;
		if (gate.verdict.startsWith("FAIL")) gate.detail.push(`${what}; the FAIL stands (pre-registered: drift repeats any other verdict, never a FAIL)`);
		else if (gate.verdict === "REPEAT RUN") gate.detail.push(`${what}; the run is repeated (pre-registered, a FAIL excepted)`);
		else {
			gate.detail.push(`${what}; the run is repeated (pre-registered, a FAIL excepted), the rules otherwise read: ${gate.verdict}`);
			gate.verdict = "REPEAT RUN";
		}
	}
	// (7) the provider-pin flag: covers EVERY participating arm in the run (including stock-1m and other secondary arms)
	if (d.providerPinFlag) {
		const max = d.providerPinFlag.maxNotReturned;
		const seenUnits = new Set<string>();
		const allUnits = [...T, ...B, ...[...c.byArm.values()].flat()].filter((u) => {
			const k = `${u.arm}/${u.session}`;
			if (seenUnits.has(k)) return false;
			seenUnits.add(k);
			return true;
		});
		const flagged = allUnits.flatMap((u) => {
			const f = join(c.runDir, "units", u.arm, u.session, "billing.json");
			if (!existsSync(f)) return [];
			const b = readJson<{
				requests?: number;
				withGenerationId?: number;
				rows?: Array<{ status?: number; generationId?: string; refused?: string; clientAborted?: boolean }>;
				missing?: string[];
				noProvider?: string[];
				endpoints?: Record<string, number>;
			}>(f);
			const ids = b.withGenerationId ?? 0;
			const unattributed = b.rows
				? b.rows.filter((r) => !r.generationId && !r.refused && !r.clientAborted && (r.status === undefined || r.status === 200)).length
				: Math.max(0, (b.requests ?? ids) - ids);
			const total = ids + unattributed;
			const notReturned = (b.missing?.length ?? 0) + unattributed;
			const why = [
				...(total > 0 && notReturned / total > max ? [`${notReturned} of ${total} not returned`] : []),
				...(b.noProvider?.length ? [`${b.noProvider.length} with no provider name`] : []),
				...(Object.keys(b.endpoints ?? {}).length > 1 ? [`${Object.keys(b.endpoints!).length} endpoints`] : []),
			];
			return why.length ? [`${u.arm}/${u.session} (${why.join(", ")})`] : [];
		});
		gate.detail.push(`provider pin (version 4): ${flagged.length} unit(s) flagged, not gated: more than ${pct(max, 0)} of their generations not returned by OpenRouter, any generation with no provider name, or more than one serving endpoint (quantization)${flagged.length ? `: ${flagged.join(", ")}` : ""}`);
		out.providerPinFlag = flagged;
	}
	// (5) where the module and checker readings disagree, per arm, on the kept pairs (reported, the review's note)
	if (d.moduleNotFound) {
		const rows = [g.treatment, g.baseline, ...(same && c.byArm.has(same.arm) ? [same.arm] : [])].map((a) => {
			const ts = (c.byArm.get(a) ?? []).filter((u) => u.valid && kept.has(u.session)).flatMap((u) => u.probes.filter((p): p is TaskProbeResult => p.type === "task").map((t) => ({ u, t })));
			const moduleOnly = ts.filter((x) => compliant(x.t, "module") && !compliant(x.t, "checker")).map((x) => `${x.u.session} ${x.t.id}`);
			const checkerOnly = ts.filter((x) => !compliant(x.t, "module") && compliant(x.t, "checker")).map((x) => `${x.u.session} ${x.t.id}`);
			return { arm: a, tasks: ts.length, moduleOnly, checkerOnly };
		});
		for (const r of rows)
			gate.detail.push(`readings (version 4): ${r.arm}, ${r.moduleOnly.length + r.checkerOnly.length} of ${r.tasks} tasks where the module and checker readings disagree (compliant in the module reading only: ${r.moduleOnly.join(", ") || "none"}; in the checker reading only: ${r.checkerOnly.join(", ") || "none"})`);
		out.readingsDisagree = rows;
	}
	return out;
}

/**
 * The units of a run as the decision file counts them, arm by arm: version 4's readings (the strict scorer, the module
 * rule), then version 2's timeouts by cause (with version 4's client errors), then version 3's arm failures (with version
 * 4's symmetric rule A). Used for the run being summarized and for any earlier run a version 4 rule reads.
 */
export function prepareArms(runDir: string, results: UnitResult[], decision: DecisionFile, runInfo: Record<string, unknown>): { byArm: Map<string, UnitResult[]>; v2: RulesV2Evidence } {
	const byArm = new Map<string, UnitResult[]>();
	for (const r of results) byArm.set(r.arm, [...(byArm.get(r.arm) ?? []), r]);
	const v2: RulesV2Evidence = { registered: registeredSessions(runInfo) };
	if (decision.scorer === "strict" || decision.moduleNotFound) {
		v2.v4Notes = [];
		const normalizerOf = factNormalizers(runTaskset(runInfo, BENCH_ROOT));
		for (const [a, us] of byArm) {
			let units = us;
			if (decision.scorer === "strict") {
				const r = rescoreStrict(units, normalizerOf);
				units = r.units;
				v2.v4Notes.push(`${a}: strict scorer, ${r.noAnswer} fact probe(s) in valid units with no ANSWER: line (scored "no answer")${r.unscored ? `; ${r.unscored} not rescored (the task set gave no normalizer)` : ""}`);
			}
			if (decision.moduleNotFound) {
				const r = markNoModule(units);
				units = r.units;
				v2.v4Notes.push(`${a}: ${r.count} task(s) in valid units with no module found (not compliant)`);
			}
			byArm.set(a, units);
		}
	}
	// Version 2 (R4): timeouts by cause change which units count as valid, before anything is summarized; the request
	// evidence (allowlist, content check) comes from the stored billing rows.
	if (decision.timeouts === "by-cause") {
		v2.timeoutNotes = [];
		for (const [a, us] of byArm) {
			const r = timeoutsByCause(us, storedRows(runDir), { clientErrors: decision.clientErrors === "arm failure", toolsOf: storedTools(runDir) });
			byArm.set(a, r.units);
			v2.timeoutNotes.push(...r.notes);
		}
	}
	// Version 3: rules A and B change which units count as valid, after the timeouts; the probes of a kept unit come
	// from the run's task set.
	if (decision.armFailures) {
		v2.armFailures = [];
		v2.armFailureNotes = [];
		const probesOf = tasksetProbes(runInfo);
		for (const [a, us] of byArm) {
			const r = armFailures(us, storedEvidence(runDir), probesOf, { symmetric: decision.armFailureKinds === "symmetric" });
			byArm.set(a, r.units);
			v2.armFailures.push(...r.armFailures);
			v2.armFailureNotes.push(...r.notes);
		}
	}
	return { byArm, v2 };
}

/** One probe's flat line in probes.jsonl, for the team's own analysis. */
export function probeLine(u: UnitResult, p: UnitResult["probes"][number]): Record<string, unknown> {
	const hard = p.type === "fact" ? (p as { hard?: { design?: string; void?: boolean; countable?: boolean } }).hard : undefined;
	return {
		arm: u.arm,
		session: u.session,
		unitValid: u.valid,
		model: `${u.provider}/${u.model}`,
		probe: p.id,
		type: p.type,
		kind: p.type === "fact" ? p.kind : "task",
		exact: p.type === "fact" ? p.score.exact : undefined,
		normalized: p.type === "fact" ? p.score.normalized : undefined,
		unknown: p.type === "fact" ? p.score.unknown : undefined,
		answer: p.type === "fact" ? p.score.answer : undefined,
		expected: p.type === "fact" ? p.expected : undefined,
		// The v3 sets' hard-fact state, set at scoring time (src/hard-facts.ts): a reader re-derives void and countable
		// facts from the published records. Absent on v2's facts.
		hardDesign: hard?.design,
		void: hard?.void,
		countable: hard?.countable,
		taskSuccess: p.type === "task" ? p.score.success : undefined,
		tiedRuleOk: p.type === "task" ? p.score.tiedOk : undefined,
		allRulesOk: p.type === "task" ? p.score.allOk : undefined,
		rules:
			p.type === "task"
				? Object.fromEntries(RULES.map((r) => [r, { checker: ruleOk(p, r, "checker"), module: ruleOk(p, r, "module") }]))
				: undefined,
		retrievalPath: p.retrievalPath,
		searchCalls: p.searchCalls,
		searchMatches: p.searchMatches,
		searchTokens: p.searchTokens,
		searchHitsRecalled: p.searchHitsRecalled,
		searches: p.searches,
		recalls: p.recalls,
		recallCalls: p.recallCalls,
		searchTranscriptCalls: p.searchTranscriptCalls,
		transcriptBashSearches: p.transcriptBashSearches,
		notesHadAnswer: p.type === "fact" ? p.notesHadAnswer : undefined,
		answeredFromNotes: p.type === "fact" ? p.answeredFromNotes : undefined,
		recalledTokens: p.recalledTokens,
		cuts: p.cuts,
		retrievedTokens: p.retrievedTokens,
		retrievalCuts: p.retrievalCuts,
		compactions: p.compactions,
		notesWrites: p.notesWrites,
		requests: p.requests,
		inputTokens: p.usage.input,
		cacheReadTokens: p.usage.cacheRead,
		promptTokens: p.promptTokens,
		outputTokens: p.usage.output,
		costUsd: probeCost(p),
		piCostUsd: p.usage.cost + p.summaryUsage.cost,
		latencyMs: p.latencyMs,
		toolCalls: p.toolCalls,
	};
}

export interface HardExposureArmSummary {
	total: number;
	void: number;
	nonVoid: number;
	nonVoidExact: number;
	byDesign: Record<string, { total: number; void: number; nonVoid: number; nonVoidExact: number }>;
}

export interface HardExposureCommonPair {
	treatment: string;
	baseline: string;
	sessions: number;
	all: { commonNonVoid: number; treatmentExact: number; baselineExact: number };
	byDesign: Record<string, { commonNonVoid: number; treatmentExact: number; baselineExact: number }>;
}

export interface HardExposureReport {
	byArm: Record<string, HardExposureArmSummary>;
	commonPairs: HardExposureCommonPair[];
}

export function hardExposureReport(order: string[], byArm: Map<string, UnitResult[]>, comparePairs: Array<[string, string]>): HardExposureReport | null {
	const hasHard = order.some((a) => (byArm.get(a) ?? []).some((u) => u.valid && u.probes.some((p) => p.type === "fact" && p.hard !== undefined)));
	if (!hasHard) return null;
	const byArmOut: Record<string, HardExposureArmSummary> = {};
	for (const arm of order) {
		const validUnits = (byArm.get(arm) ?? []).filter((u) => u.valid);
		const hardProbes = validUnits.flatMap((u) => u.probes.filter((p): p is FactProbeResult => p.type === "fact" && p.hard !== undefined));
		const byDesign: HardExposureArmSummary["byDesign"] = {};
		let total = 0;
		let voidCount = 0;
		let nonVoid = 0;
		let nonVoidExact = 0;
		for (const p of hardProbes) {
			const design = p.hard!.design;
			const d = (byDesign[design] ??= { total: 0, void: 0, nonVoid: 0, nonVoidExact: 0 });
			total++;
			d.total++;
			if (p.hard!.void) {
				voidCount++;
				d.void++;
			} else {
				nonVoid++;
				d.nonVoid++;
				if (p.score.exact && !p.notRun) {
					nonVoidExact++;
					d.nonVoidExact++;
				}
			}
		}
		byArmOut[arm] = { total, void: voidCount, nonVoid, nonVoidExact, byDesign };
	}
	const commonPairs: HardExposureCommonPair[] = [];
	for (const [treatment, baseline] of comparePairs) {
		const tUnits = byArm.get(treatment);
		const bUnits = byArm.get(baseline);
		if (!tUnits || !bUnits) continue;
		const vt = new Map(tUnits.filter((u) => u.valid).map((u) => [u.session, u]));
		const vb = new Map(bUnits.filter((u) => u.valid).map((u) => [u.session, u]));
		const sessions = [...vt.keys()].filter((s) => vb.has(s)).sort();
		if (!sessions.length) continue;
		const all = { commonNonVoid: 0, treatmentExact: 0, baselineExact: 0 };
		const byDesign: HardExposureCommonPair["byDesign"] = {};
		for (const s of sessions) {
			const tMap = new Map(vt.get(s)!.probes.filter((p): p is FactProbeResult => p.type === "fact" && p.hard !== undefined).map((p) => [p.factId, p]));
			const bMap = new Map(vb.get(s)!.probes.filter((p): p is FactProbeResult => p.type === "fact" && p.hard !== undefined).map((p) => [p.factId, p]));
			for (const [factId, tp] of tMap) {
				const bp = bMap.get(factId);
				if (!bp || tp.hard!.void || bp.hard!.void) continue;
				const design = tp.hard!.design;
				const d = (byDesign[design] ??= { commonNonVoid: 0, treatmentExact: 0, baselineExact: 0 });
				all.commonNonVoid++;
				d.commonNonVoid++;
				if (tp.score.exact && !tp.notRun) {
					all.treatmentExact++;
					d.treatmentExact++;
				}
				if (bp.score.exact && !bp.notRun) {
					all.baselineExact++;
					d.baselineExact++;
				}
			}
		}
		commonPairs.push({ treatment, baseline, sessions: sessions.length, all, byDesign });
	}
	return { byArm: byArmOut, commonPairs };
}

function buildProbeLines(order: string[], byArm: Map<string, UnitResult[]>): string[] {
	const preparedList = order.flatMap((a) => byArm.get(a) ?? []);
	return preparedList.flatMap((u) => u.probes.map((p) => JSON.stringify(probeLine(u, p))));
}

export function summarizeRun(runDir: string, decision: DecisionFile, opts: SummarizeOptions = {}): { markdown: string; json: Record<string, unknown> } {
	if (opts.out !== undefined) {
		if (!/^[A-Za-z0-9._-]+$/.test(opts.out) || opts.out === "summary" || opts.out === "probes") throw new Error(`--out ${opts.out}: give a new file name (letters, digits, . _ -), not summary or probes`);
		for (const ext of [".md", ".json", ".probes.jsonl"]) if (existsSync(join(runDir, `${opts.out}${ext}`))) throw new Error(`${join(runDir, `${opts.out}${ext}`)} exists: a restated summary never overwrites a file`);
	}
	const runInfo = existsSync(join(runDir, "run.json")) ? readJson<Record<string, unknown>>(join(runDir, "run.json")) : {};
	if (opts.out === undefined && opts.write !== false) {
		const problem = summaryWriteProblem(runDir, runInfo, opts.decisionPath);
		if (problem) throw new Error(problem);
	}
	const ownResults = loadResults(runDir);
	const g = decision.shipGate;
	let crossRun: string | undefined;
	let crossBaseResults: UnitResult[] = [];
	if (opts.baselineRun && !ownResults.some((r) => r.arm === g.baseline)) {
		crossBaseResults = loadResults(opts.baselineRun).filter((r) => r.arm === g.baseline);
		crossRun = `the baseline arm ${g.baseline} was read from another run (${opts.baselineRun.split("/").filter(Boolean).at(-1)}): NOT a same-day comparison; provider drift between the runs is not controlled`;
	}
	const results = [...ownResults, ...crossBaseResults];
	const z = zFor(decision.confidence);
	const byArm = new Map<string, UnitResult[]>();
	const { byArm: prepared, v2 } = prepareArms(runDir, ownResults, decision, runInfo);
	for (const [a, us] of prepared) byArm.set(a, us);
	if (crossBaseResults.length && opts.baselineRun) {
		const baseInfo = existsSync(join(opts.baselineRun, "run.json")) ? readJson<Record<string, unknown>>(join(opts.baselineRun, "run.json")) : {};
		const basePrepared = prepareArms(opts.baselineRun, crossBaseResults, decision, baseInfo);
		for (const [a, us] of basePrepared.byArm) byArm.set(a, us);
		if (basePrepared.v2.v4Notes?.length) v2.v4Notes = [...(v2.v4Notes ?? []), ...basePrepared.v2.v4Notes];
		if (basePrepared.v2.timeoutNotes?.length) v2.timeoutNotes = [...(v2.timeoutNotes ?? []), ...basePrepared.v2.timeoutNotes];
		if (basePrepared.v2.armFailures?.length) v2.armFailures = [...(v2.armFailures ?? []), ...basePrepared.v2.armFailures];
		if (basePrepared.v2.armFailureNotes?.length) v2.armFailureNotes = [...(v2.armFailureNotes ?? []), ...basePrepared.v2.armFailureNotes];
	}
	if (g.summarization) {
		const aux = (g.summarization.auxiliary ?? []).map((x) => x.kind);
		v2.requests = new Map((byArm.get(g.treatment) ?? []).map((u) => [u.session, requestEvidence(join(runDir, "units", u.arm, u.session), aux)]));
	}
	const order = ((runInfo.armOrder as string[] | undefined) ?? [...byArm.keys()].sort()).filter((a) => byArm.has(a));
	// The gate's arms are summarized even when the run's armOrder leaves them out (a baseline read from another run).
	if (byArm.has(g.baseline) && !order.includes(g.baseline)) order.push(g.baseline);
	if (byArm.has(g.treatment) && !order.includes(g.treatment)) order.push(g.treatment);
	const past2kIndex = buildPast2kFactIndex(runTaskset(runInfo, BENCH_ROOT));
	const past2kOpt = past2kIndex.size > 0 ? past2kIndex : undefined;
	const summaries = new Map(order.map((a) => [a, summarizeArm(a, byArm.get(a)!, z, past2kOpt)]));
	let decisions = decideRules(byArm, summaries, decision, v2);
	if (crossRun) for (const d of decisions) if (d.rule.startsWith("Ship gate")) d.detail.unshift(crossRun);
	const v4 = applyV4(decisions, { runDir, byArm, decision, runInfo, referenceRuns: opts.referenceRuns ?? (typeof runInfo.referenceRuns === "string" ? runInfo.referenceRuns : dirname(runDir)) });
	decisions = reportOnly(decisions, decision);
	const seenPairs = new Set<string>();
	const rawPairs: Array<[string, string]> = [[g.treatment, g.baseline], ...(decision.comparisons ?? [])];
	const comparePairs: Array<[string, string]> = rawPairs.filter(([a, b]) => {
		const k = `${a}\0${b}`;
		if (seenPairs.has(k)) return false;
		seenPairs.add(k);
		return true;
	});
	const reading = {
		decisionFile: opts.decisionPath ? basename(opts.decisionPath) : null,
		decisionSha256: opts.decisionPath && existsSync(opts.decisionPath) ? sha256File(opts.decisionPath) : null,
		version: decision.version ?? 1,
		runPinnedDecisionSha256: (runInfo.decisionSha256 as string | undefined) ?? null,
	};
	// Review R6: the gate's verdict reads as a gate's only for a paid, clean, pinned, full-session run under its own decision.
	let expectedSessions: string[] | undefined;
	if (!Array.isArray(runInfo.profileSessions) && typeof runInfo.taskset === "string") {
		const tsPath = join(BENCH_ROOT, runInfo.taskset);
		const profilePath = typeof (runInfo.profile as { path?: unknown } | undefined)?.path === "string" ? join(BENCH_ROOT, (runInfo.profile as { path: string }).path) : undefined;
		if (existsSync(tsPath) && profilePath && existsSync(profilePath)) {
			try {
				const ts = readJson<TaskSet>(tsPath);
				const prof = readJson<{ sessions?: string }>(profilePath);
				if (prof.sessions) expectedSessions = ts.subsets?.[prof.sessions] ?? prof.sessions.split(",").map((s) => s.trim());
			} catch {}
		}
	}
	const standing = gateStanding(runInfo, reading.decisionSha256, { expectedSessions });
	const gate = decisions.find((x) => x.rule.startsWith("Ship gate"));
	if (gate && standing.length) {
		gate.detail.unshift(`not a gated run (review R6): ${standing.join("; ")}`, `the rules would read: ${gate.verdict}`);
		gate.rule = `Reported only, not a gate: a gated verdict is printed only for a paid, clean, pinned run read under its own decision. ${gate.rule.replace(/^Ship gate: /, "The release gate's rules, applied to describe this run: ")}`;
		gate.verdict = REPORT_ONLY_VERDICT;
	}
	const info: Record<string, unknown> = {
		"rules of this summary": `${reading.decisionFile ?? "(decision file not named)"}, version ${reading.version}${reading.decisionSha256 ? `, sha256 ${reading.decisionSha256}` : ""}`,
		"rules the run pinned (sha256)": reading.runPinnedDecisionSha256 ?? undefined,
		"gated run (paid, clean, pinned; review R6)": standing.length ? `no: ${standing.join("; ")}` : "yes",
		run: runInfo.runName,
		mock: runInfo.mock,
		"models config": runInfo.modelsConfig,
		"task set": runInfo.taskset,
		"task set sha256": runInfo.tasksetSha256,
		sessions: (runInfo.sessions as string[] | undefined)?.join(", "),
		profile: (runInfo.profile as { name?: string } | undefined)?.name,
		"bench commit": runInfo.benchCommit,
		"order seed": runInfo.orderSeed,
		"pi": runInfo.piVersion,
		"pi commit": runInfo.piCommit,
		"engine file sha256 (pinned for the run, engine-file arms)": (runInfo.engine as { sha256?: string } | undefined)?.sha256,
		"agent build trees, sha256 at the start and at the end (run.json)": buildTrees(runInfo),
		billing: runInfo.billing ? `OpenRouter generation records, provider pinned to ${(runInfo.billing as { provider?: string }).provider}` : "none (cost is Pi's computation)",
		"baseline from another run": crossRun,
		"run aborted": runInfo.aborted,
		units: results.length,
	};
	// Reported per-arm figures count the gate's arms on its kept pairs, as the gated numbers do (decisions above use
	// every unit and are unchanged by this).
	const view = keptPairView(byArm, decision, z, v2.registered, past2kOpt);
	const hardExposure = hardExposureReport(order, view?.byArm ?? byArm, comparePairs);
	let markdown = renderMarkdown(String(runInfo.runName ?? runDir), info, [...summaries.values()], decisions, byArm, decision.confidence, comparePairs, view, hardExposure);
	const reported = reportedLines(runDir, byArm, summaries, g, view, v2.registered);
	markdown += `\n${reported.markdown.join("\n")}`;
	const intervals = byArm.has(g.treatment) && byArm.has(g.baseline) ? sessionIntervals(view?.byArm ?? byArm, g, decision.confidence) : undefined;
	if (intervals) markdown += `\n${intervals.markdown.join("\n")}`;
	// Constraint compliance (primary metric, both readings). Pass raw `byArm` so a third arm's invalidity
	// never drops valid compliance units from unrelated arms in 3-arm comparisons.
	let compliance: ReturnType<typeof complianceReport>["json"] | { error: string };
	try {
		const report = complianceReport(order, byArm, z);
		compliance = report.json;
		const at = markdown.indexOf("## Tool use and thrash");
		const block = report.markdown.join("\n");
		markdown = at < 0 ? `${markdown}\n\n${block}` : `${markdown.slice(0, at)}${block}\n${markdown.slice(at)}`;
	} catch (error) {
		compliance = { error: error instanceof Error ? error.message : String(error) };
		markdown += `\n\n## Constraint compliance (primary)\n\nnot computed: ${compliance.error}\n`;
	}
	const perArm = Object.fromEntries(order.map((a) => [a, { thinking: thinkingLevels(byArm.get(a)!), tokenMix: tokenMix(byArm.get(a)!), lengthStops: lengthStopOutcomes(byArm.get(a)!), costPerFillerStep: costPerFillerStep(byArm.get(a)!) }]));
	const keySpend = runInfo.keySpend as KeySpendInput | undefined;
	const billingCompleteness = billingCompletenessReport(ownResults, keySpend);
	if (billingCompleteness.billedUnits > 0 || billingCompleteness.keyDeltaUsd !== null || billingCompleteness.aggregateIncomplete || billingCompleteness.aggregateAnomalous) {
		const bLines: string[] = ["", "## Billing completeness", ""];
		bLines.push(`- billed units: ${billingCompleteness.billedUnits}, summed billed USD: ${usd(billingCompleteness.totalBilledUsd)}`);
		if (billingCompleteness.aggregateAnomalous) {
			bLines.push(`- OpenRouter key delta: **ANOMALOUS** (${billingCompleteness.keyDeltaUsd !== null ? usd(billingCompleteness.keyDeltaUsd) : "negative segment"}; cost comparison flagged)`);
		} else if (billingCompleteness.aggregateIncomplete) {
			bLines.push(`- OpenRouter key delta: **UNVERIFIED / INCOMPLETE** across resumed segments (aggregate gap unresolved${billingCompleteness.aggregateMissing ? "; cost comparison flagged" : ""})`);
		} else if (billingCompleteness.aggregateContradictory) {
			bLines.push(`- OpenRouter key delta: ${usd(billingCompleteness.keyDeltaUsd ?? 0)}, aggregate gap: **unresolved / contradictory** (summed billed USD > $0 with $0 key delta; cost comparison flagged)`);
		} else if (billingCompleteness.aggregateMissing) {
			bLines.push(`- OpenRouter key delta: **MISSING / UNVERIFIED** (no OpenRouter /key delta recorded for ${usd(billingCompleteness.totalBilledUsd)} billed; cost comparison flagged)`);
		} else if (billingCompleteness.keyDeltaUsd !== null && billingCompleteness.aggregateGapFraction !== null) {
			bLines.push(`- OpenRouter key delta: ${usd(billingCompleteness.keyDeltaUsd)}, aggregate gap: ${pct(billingCompleteness.aggregateGapFraction)}${billingCompleteness.aggregateGapFlagged ? " (**FLAGGED: >3% gap**)" : " (within 3%)"}`);
		} else if (billingCompleteness.keyDeltaUsd !== null) {
			bLines.push(`- OpenRouter key delta: ${usd(billingCompleteness.keyDeltaUsd)}, aggregate gap: n/a ($0 billed)`);
		}
		bLines.push(`- units with >5% missing generations: ${billingCompleteness.unitWarnings.length}${billingCompleteness.unitWarnings.length ? ` (${billingCompleteness.unitWarnings.map((u) => `${u.unit} ${u.missing}/${u.withGenerationId}`).join(", ")})` : ""}`);
		bLines.push(`- units with >15% missing generations (cost comparison flagged): ${billingCompleteness.costFlaggedUnits.length}${billingCompleteness.costFlaggedUnits.length ? ` (${billingCompleteness.costFlaggedUnits.map((u) => `${u.unit} ${u.missing}/${u.withGenerationId}`).join(", ")})` : ""}`);
		if (billingCompleteness.costComparisonFlagged) bLines.push("- **COST COMPARISON FLAGGED**: billing completeness threshold exceeded.");
		markdown += `\n${bLines.join("\n")}\n`;
	}
	const json = { runInfo, reading, gateStanding: standing, decisionConfig: decision, version4: v4, crossRunBaseline: crossRun ?? null, arms: Object.fromEntries(summaries), armsOnKeptPairs: view ? Object.fromEntries(view.summaries) : null, ...(hardExposure ? { hardExposure } : {}), perArm, billingCompleteness, decisions, reported: reported.json, sessionIntervals: intervals?.json ?? null, compliance };
	const probeLines = buildProbeLines(order, byArm);
	const probeText = probeLines.length ? `${probeLines.join("\n")}\n` : "";
	if (opts.out !== undefined) {
		writeFileSync(join(runDir, `${opts.out}.md`), `${markdown}\n`);
		writeJson(join(runDir, `${opts.out}.json`), json);
		writeFileSync(join(runDir, `${opts.out}.probes.jsonl`), probeText);
		return { markdown, json };
	}
	if (opts.write === false) return { markdown, json };
	writeFileSync(join(runDir, "summary.md"), `${markdown}\n`);
	writeJson(join(runDir, "summary.json"), json);
	writeFileSync(join(runDir, "probes.jsonl"), probeText);
	return { markdown, json };
}

const PRE_RESUME_ARTIFACT_RE = /^(?:summary\.(?:md|json)|probes\.jsonl|summary-(?:at-abort|after-resume)-[A-Za-z0-9._-]+\.(?:md|json|probes\.jsonl))$/;

/**
 * Moves stale pre-resume root summary artifacts (summary.{md,json}, probes.jsonl, and any
 * summary-at-abort-* / summary-after-resume-* files) into `history/pre-resume-<stamp>/`, preserving
 * full provenance before writing canonical root summaries.
 */
export function rotatePreResumeArtifacts(runDir: string, stamp = nowIso().replace(/[:.]/g, "-")): { historyDir: string | null; moved: string[] } {
	if (!existsSync(runDir)) return { historyDir: null, moved: [] };
	const targets = readdirSync(runDir)
		.filter((name) => PRE_RESUME_ARTIFACT_RE.test(name) && statSync(join(runDir, name)).isFile())
		.sort();
	if (!targets.length) return { historyDir: null, moved: [] };
	const historyRoot = join(runDir, "history");
	mkdirSync(historyRoot, { recursive: true });
	let dest = join(historyRoot, `pre-resume-${stamp}`);
	for (let suffix = 1; existsSync(dest); suffix++) dest = join(historyRoot, `pre-resume-${stamp}-${suffix}`);
	mkdirSync(dest, { recursive: true });
	for (const name of targets) renameSync(join(runDir, name), join(dest, name));
	return { historyDir: dest, moved: targets };
}

export interface AttemptLedgerEntry {
	index: number;
	unit: string;
	arm: string;
	session: string;
	valid: boolean;
	invalidReasons: string[];
	costUsd: number;
	piCostUsd: number;
	disposition: "final" | "archived-invalid" | "superseded";
	source: "units.jsonl" | "disk-final" | "archive";
	archivePath?: string;
	startedAt?: string;
	endedAt?: string;
}

export interface AttemptLedger {
	generatedAt: string;
	runName: string;
	scheduledUnits: number;
	finalUnitsOnDisk: number;
	finalValidUnits: number;
	finalInvalidUnits: number;
	totalAttempts: number;
	archivedInvalidAttempts: number;
	supersededAttempts: number;
	finalBilledUsd: number;
	finalPiCostUsd: number;
	archivedBilledUsd: number;
	archivedPiCostUsd: number;
	totalBilledUsd: number;
	totalPiCostUsd: number;
	archiveDirs: string[];
	attempts: AttemptLedgerEntry[];
}

function collectArchivedResults(rootDir: string, runDir: string): Array<{ result: UnitResult; relPath: string }> {
	if (!existsSync(rootDir)) return [];
	const found: Array<{ result: UnitResult; relPath: string }> = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name === "result.json") {
				try {
					found.push({ result: readJson<UnitResult>(full), relPath: relative(runDir, full).replace(/\\/g, "/") });
				} catch {}
			}
		}
	};
	walk(rootDir);
	return found;
}

/**
 * Reconciles `units.jsonl`, final `units/<arm>/<session>/result.json`, `interrupted-attempts/`, and any
 * external `--archive-dir` directories into a single canonical attempt ledger.
 */
export function buildAttemptLedger(runDir: string, opts: { archiveDirs?: string[] } = {}): AttemptLedger {
	const runInfo = existsSync(join(runDir, "run.json")) ? readJson<Record<string, unknown>>(join(runDir, "run.json")) : {};
	const runName = String(runInfo.runName ?? basename(runDir));
	const finalUnits = loadResults(runDir);
	const finalByKey = new Map(finalUnits.map((u) => [`${u.arm}/${u.session}`, u]));
	const arms = Array.isArray(runInfo.armOrder) ? (runInfo.armOrder as string[]) : [...new Set(finalUnits.map((u) => u.arm))];
	const sessions = Array.isArray(runInfo.sessions) ? (runInfo.sessions as string[]) : [...new Set(finalUnits.map((u) => u.session))];
	const scheduledUnits = arms.length && sessions.length ? arms.length * sessions.length : finalUnits.length;

	const archiveRoots: string[] = [];
	const interruptedDir = join(runDir, "interrupted-attempts");
	if (existsSync(interruptedDir) && statSync(interruptedDir).isDirectory()) archiveRoots.push(interruptedDir);
	for (const d of opts.archiveDirs ?? []) {
		const r = resolve(d);
		if (!existsSync(r)) throw new Error(`archive dir does not exist: ${d}`);
		archiveRoots.push(r);
	}
	const archivedPool = archiveRoots.flatMap((root) => collectArchivedResults(root, runDir));
	const archivedUsed = new Set<number>();

	type UnitsJsonlRow = {
		unit?: string;
		arm?: string;
		session?: string;
		valid?: boolean;
		invalidReasons?: string[];
		costUsd?: number;
		piCostUsd?: number;
	};
	const jsonlPath = join(runDir, "units.jsonl");
	const jsonlRows = existsSync(jsonlPath) ? parseJsonlSafe<UnitsJsonlRow>(readFileSync(jsonlPath, "utf8")).entries : [];
	const lastJsonlIdxByKey = new Map<string, number>();
	jsonlRows.forEach((row, i) => {
		if (row.arm && row.session) lastJsonlIdxByKey.set(`${row.arm}/${row.session}`, i);
	});

	const attempts: AttemptLedgerEntry[] = [];
	const matchedFinalKeys = new Set<string>();
	const closeCost = (a: number, b: number) => Math.abs(a - b) <= 1e-6;
	const sameReasons = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

	jsonlRows.forEach((row, i) => {
		const arm = String(row.arm ?? "");
		const session = String(row.session ?? "");
		const key = `${arm}/${session}`;
		const valid = row.valid === true;
		const invalidReasons = Array.isArray(row.invalidReasons) ? row.invalidReasons.map(String) : [];
		const costUsd = typeof row.costUsd === "number" && Number.isFinite(row.costUsd) ? row.costUsd : 0;
		const piCostUsd = typeof row.piCostUsd === "number" && Number.isFinite(row.piCostUsd) ? row.piCostUsd : costUsd;
		const unit = String(row.unit ?? `${runName}.${arm}.${session}`);

		let archIdx = -1;
		for (let j = 0; j < archivedPool.length; j++) {
			if (archivedUsed.has(j)) continue;
			const ar = archivedPool[j].result;
			if (ar.arm === arm && ar.session === session && ar.valid === valid && closeCost(ar.totals.costUsd, costUsd) && sameReasons(ar.invalidReasons ?? [], invalidReasons)) {
				archIdx = j;
				break;
			}
		}
		if (archIdx >= 0) {
			archivedUsed.add(archIdx);
			const ar = archivedPool[archIdx];
			attempts.push({
				index: attempts.length + 1,
				unit,
				arm,
				session,
				valid,
				invalidReasons,
				costUsd,
				piCostUsd,
				disposition: valid ? "superseded" : "archived-invalid",
				source: "units.jsonl",
				archivePath: ar.relPath,
				startedAt: ar.result.startedAt,
				endedAt: ar.result.endedAt,
			});
			return;
		}

		const final = finalByKey.get(key);
		if (final && lastJsonlIdxByKey.get(key) === i && final.valid === valid && closeCost(final.totals.costUsd, costUsd)) {
			matchedFinalKeys.add(key);
			attempts.push({
				index: attempts.length + 1,
				unit,
				arm,
				session,
				valid,
				invalidReasons,
				costUsd,
				piCostUsd,
				disposition: "final",
				source: "units.jsonl",
				startedAt: final.startedAt,
				endedAt: final.endedAt,
			});
			return;
		}

		attempts.push({
			index: attempts.length + 1,
			unit,
			arm,
			session,
			valid,
			invalidReasons,
			costUsd,
			piCostUsd,
			disposition: valid ? "superseded" : "archived-invalid",
			source: "units.jsonl",
		});
	});

	for (const u of finalUnits) {
		const key = `${u.arm}/${u.session}`;
		if (matchedFinalKeys.has(key)) continue;
		attempts.push({
			index: attempts.length + 1,
			unit: u.unitId,
			arm: u.arm,
			session: u.session,
			valid: u.valid,
			invalidReasons: u.invalidReasons ?? [],
			costUsd: u.totals.costUsd,
			piCostUsd: u.totals.piCostUsd ?? u.totals.costUsd,
			disposition: "final",
			source: "disk-final",
			startedAt: u.startedAt,
			endedAt: u.endedAt,
		});
	}

	archivedPool.forEach((ar, j) => {
		if (archivedUsed.has(j)) return;
		const u = ar.result;
		attempts.push({
			index: attempts.length + 1,
			unit: u.unitId,
			arm: u.arm,
			session: u.session,
			valid: u.valid,
			invalidReasons: u.invalidReasons ?? [],
			costUsd: u.totals.costUsd,
			piCostUsd: u.totals.piCostUsd ?? u.totals.costUsd,
			disposition: u.valid ? "superseded" : "archived-invalid",
			source: "archive",
			archivePath: ar.relPath,
			startedAt: u.startedAt,
			endedAt: u.endedAt,
		});
	});

	const finalEntries = attempts.filter((a) => a.disposition === "final");
	const archivedEntries = attempts.filter((a) => a.disposition !== "final");
	const finalBilledUsd = sum(finalEntries.map((a) => a.costUsd));
	const finalPiCostUsd = sum(finalEntries.map((a) => a.piCostUsd));
	const archivedBilledUsd = sum(archivedEntries.map((a) => a.costUsd));
	const archivedPiCostUsd = sum(archivedEntries.map((a) => a.piCostUsd));
	return {
		generatedAt: nowIso(),
		runName,
		scheduledUnits,
		finalUnitsOnDisk: finalUnits.length,
		finalValidUnits: finalUnits.filter((u) => u.valid).length,
		finalInvalidUnits: finalUnits.filter((u) => !u.valid).length,
		totalAttempts: attempts.length,
		archivedInvalidAttempts: attempts.filter((a) => a.disposition === "archived-invalid").length,
		supersededAttempts: attempts.filter((a) => a.disposition === "superseded").length,
		finalBilledUsd,
		finalPiCostUsd,
		archivedBilledUsd,
		archivedPiCostUsd,
		totalBilledUsd: finalBilledUsd + archivedBilledUsd,
		totalPiCostUsd: finalPiCostUsd + archivedPiCostUsd,
		archiveDirs: archiveRoots.map((r) => relative(runDir, r).replace(/\\/g, "/")),
		attempts,
	};
}

export function writeAttemptLedger(runDir: string, opts: { archiveDirs?: string[] } = {}): AttemptLedger {
	const ledger = buildAttemptLedger(runDir, opts);
	writeJson(join(runDir, "attempt-ledger.json"), ledger);
	return ledger;
}

export interface FinalizeRunOptions {
	archiveDirs?: string[];
	decisionPath?: string;
	referenceRuns?: string;
	benchRoot?: string;
}

export interface FinalizeRunResult {
	historyDir: string | null;
	moved: string[];
	summary: { markdown: string; json: Record<string, unknown> };
	ledger: AttemptLedger;
	probeRows: number;
}

/**
 * Verifies every scheduled unit on disk is present and valid under the run's pinned decisionSha256,
 * archives any stale root summary files into `history/pre-resume-<stamp>/`, regenerates canonical
 * root `summary.json`, `summary.md`, and `probes.jsonl`, and writes `attempt-ledger.json`.
 */
export function finalizeRun(runDir: string, opts: FinalizeRunOptions = {}): FinalizeRunResult {
	const runJsonPath = join(runDir, "run.json");
	if (!existsSync(runJsonPath)) throw new Error(`${runDir}: missing run.json`);
	const runInfo = readJson<Record<string, unknown>>(runJsonPath);
	if (runInfo.aborted) throw new Error(`${runDir}: cannot finalize an aborted run (${String(runInfo.aborted)})`);
	const pinnedSha = typeof runInfo.decisionSha256 === "string" ? runInfo.decisionSha256 : undefined;
	if (!pinnedSha) throw new Error(`${runDir}: run.json pins no decisionSha256`);
	const decisionPath = opts.decisionPath ? resolve(opts.decisionPath) : pinnedDecisionPath(runDir, opts.benchRoot ?? BENCH_ROOT);
	const actualSha = existsSync(decisionPath) ? sha256File(decisionPath) : undefined;
	if (actualSha !== pinnedSha) {
		throw new Error(`${runDir}: decision file ${decisionPath} sha256 ${actualSha ?? "missing"} does not match pinned ${pinnedSha}`);
	}
	const decision = loadDecision(decisionPath);
	const armOrder = Array.isArray(runInfo.armOrder) ? (runInfo.armOrder as string[]) : [];
	const sessions = Array.isArray(runInfo.sessions) ? (runInfo.sessions as string[]) : [];
	if (!armOrder.length || !sessions.length) throw new Error(`${runDir}: run.json missing armOrder or sessions`);
	const ownResults = loadResults(runDir);
	const { byArm } = prepareArms(runDir, ownResults, decision, runInfo);
	const missing: string[] = [];
	const invalid: string[] = [];
	for (const arm of armOrder) {
		const armUnits = byArm.get(arm) ?? [];
		for (const session of sessions) {
			const u = armUnits.find((x) => x.session === session);
			if (!u) missing.push(`${arm}/${session}`);
			else if (!u.valid) invalid.push(`${arm}/${session} (${u.invalidReasons[0] ?? "invalid"})`);
		}
	}
	if (missing.length || invalid.length) {
		const parts: string[] = [];
		if (missing.length) parts.push(`${missing.length} missing unit(s): ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? " ..." : ""}`);
		if (invalid.length) parts.push(`${invalid.length} invalid unit(s): ${invalid.slice(0, 8).join(", ")}${invalid.length > 8 ? " ..." : ""}`);
		throw new Error(`${runDir}: cannot finalize incomplete/invalid run (${parts.join("; ")})`);
	}
	const stamp = nowIso().replace(/[:.]/g, "-");
	const { historyDir, moved } = rotatePreResumeArtifacts(runDir, stamp);
	const summary = summarizeRun(runDir, decision, { decisionPath, referenceRuns: opts.referenceRuns });
	const ledger = writeAttemptLedger(runDir, { archiveDirs: opts.archiveDirs });
	const probesRaw = readFileSync(join(runDir, "probes.jsonl"), "utf8");
	const probeRows = probesRaw ? probesRaw.trimEnd().split("\n").length : 0;
	return { historyDir, moved, summary, ledger, probeRows };
}
