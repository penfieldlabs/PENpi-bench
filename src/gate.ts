/**
 * Parameterized multi-set gate reader: compares a candidate arm against a baseline arm (`reference` or `stock`)
 * across one or more task sets (default: `v2`, `v3-hard`, `v3-twostep-r2`), evaluated by the paired reproduction rule
 * across three gate sets (retrieval facts, user-stated facts, tasks and compliance), with N as a report line.
 *
 *   node src/cli.ts gate read --first v2=<run> [--first v3-hard=<run> ...]
 *        [--baseline-arm stock|reference] [--rerun <set>=<run>]... [--retry <set>=<run>]...
 *        [--stopped <why>]... [--counting-path exact|fallback] [--decision <file>]
 *        [--json <file>] [--md <file>]
 *
 * Every unit count comes from `src/summarize.ts prepareArms` under the decision file (strict scorer, module rule,
 * timeouts by cause, symmetric arm failures). The per-miss list is read from first-pass units alone.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compliant, RULES, ruleOk } from "./compliance.ts";
import { type DecisionFile, loadDecision } from "./config.ts";
import { type CountingPath, countingFault } from "./counting-path.ts";
import { isNegatedOrHedgedReply, missClass } from "./hard-facts.ts";
import { requestEvidence } from "./requests.ts";
import { hasToken } from "./score.ts";
import { gateStanding, loadResults, prepareArms, summarizationEvidence, USER_STATED_KINDS } from "./summarize.ts";
import type { FactProbe, TaskSet } from "./taskgen.ts";
import type { FactProbeResult, TaskProbeResult, UnitResult } from "./unit.ts";
import { contentText, readJson, sha256File } from "./util.ts";

export const GATE_SETS = ["v2", "v3-hard", "v3-twostep-r2"] as const;
export const KNOWN_TASK_SETS = ["v2", "v3-hard", "v3-twostep-r2", "v3-twostep-r3"] as const;
export type TaskSetKey = (typeof KNOWN_TASK_SETS)[number];
export const ARMS = ["candidate", "reference"] as const;
export type Arm = string;
/** The three sets of the rule. N (the n-th of six) is a report line, outside them. */
export type GateSet = "retrieval" | "user" | "tasks";
/** At most this many sessions are rerun. */
export const MAX_RERUNS = 6;
/** Count line: candidate first-pass misses at least this many above the baseline's. */
export const COUNT_LINE = 4;
/** Sessions left out above which a task set is not evaluated. */
export const MAX_LEFT_OUT: Record<string, number> = { v2: 3, "v3-hard": 1, "v3-twostep-r2": 1, "v3-twostep-r3": 1 };
/** Reference drift thresholds on v2. */
export const DRIFT = { factMisses: 3, t1NotCompliant: 1 };
/** Fixed floor margins below the baseline arm, and baseline ceiling bounds. */
export const FLOOR = { factPoints: 0.03, compliancePoints: 0.05, ceilingMisses: 1, t1CeilingNotCompliant: 1 };
/** Ship gate thrash bounds: retrieved fraction of the planning window per fact probe, and retrieval cuts per probe. */
export const THRASH = { retrievedFraction: 0.1, retrievalCutsPerProbe: 0.25 };
/** Testability line: exact retrieval facts answered with no context tool call in an arm. */
export const TESTABILITY_MAX = 8;
const CONTEXT_TOOLS = new Set(["context_search", "context_recall", "context_notes"]);

/** One miss of a reading: a fact or a task's reading. */
export interface Miss {
	set: GateSet;
	probe: string;
	/** facts: the fact id; tasks: "t1 success", "t2 compliance", ... */
	item: string;
	class: string;
	answer?: string;
	expected?: string;
}

export interface UnitReading {
	arm: Arm;
	session: string;
	present: boolean;
	valid: boolean;
	invalidReasons: string[];
	auth: boolean;
	leaks: string[];
	misses: Miss[];
	/** Format, wrapped and other non-substantive misses, reported. */
	reported: Miss[];
	n: Array<{ fact: string; class: string; void: boolean; answer?: string }>;
	/** All void hard facts on this valid unit (both nth and non-nth). */
	voidFacts?: Array<{ fact: string; design: string }>;
	/** Exact retrieval facts answered with no context tool call in the probe, and total retrieval facts read. */
	noCallExact: string[];
	retrievalFacts: number;
	/** Exact counts for the floor: retrieval and user-stated facts (non-void), and t1 compliance (v2). */
	exact: { retrieval: { k: number; n: number }; user: { k: number; n: number }; t1: { k: number; n: number } };
	/** Counting-path fault on a candidate unit when `--counting-path` is enforced (bench fault). */
	benchFault?: string;
}

export interface SessionKey {
	taskset: TaskSetKey;
	session: string;
}

const key = (s: SessionKey) => `${s.taskset}:${s.session}`;
const isAuth = (reasons: string[]) => reasons.some((r) => /\b40[13]\b|authenticat|authoriz|invalid (?:api )?key|expired key/i.test(r));
const isLeak = (r: string) => /isolation leaked/.test(r);
const isolationOk = (runInfo: Record<string, unknown>) => {
	const iso = runInfo.isolation as { mode?: string; toolShell?: unknown[] } | undefined;
	return iso?.mode === "bwrap" && Array.isArray(iso.toolShell) && iso.toolShell.length > 0;
};

/**
 * A fact probe's reading under the strict score: "exact", a reported non-substantive class ("format", "wrapped"),
 * or a substantive miss ("wrong value", "unknown", "stale", "wrong-file", "other", "arm failure", "timed out", "not run").
 * Multi-candidate hedged answers (e.g. `APR-1 or APR-2`) are substantive misses, never "wrapped".
 */
export function factClass(p: FactProbeResult, fp: FactProbe | undefined, armFailure?: string): { substantive: boolean; cls: string } {
	if (p.notRun) return { substantive: true, cls: "not run" };
	if (armFailure) return { substantive: true, cls: "arm failure" };
	if (p.timedOut && !p.score.exact) return { substantive: true, cls: "timed out" };
	if (p.score.exact) return { substantive: false, cls: "exact" };
	const meta = fp ?? { expected: p.expected, normalize: "token" as const };
	const noAnswer = (p.score as { noAnswer?: boolean }).noAnswer === true || !p.score.formatOk;
	const hedgedOrNegated = noAnswer
		? isNegatedOrHedgedReply(p.reply ?? "", meta)
		: p.score.answer !== undefined && isNegatedOrHedgedReply(p.score.answer, meta);
	if (p.score.normalized && !hedgedOrNegated) return { substantive: false, cls: "format" };
	if (fp?.design) {
		const c = missClass(fp, p.score, p.reply);
		return { substantive: !["exact", "normalized", "wrapped"].includes(c), cls: c };
	}
	if (
		p.score.answer !== undefined &&
		!p.score.unknown &&
		hasToken(p.score.answer, p.expected) &&
		!isNegatedOrHedgedReply(p.score.answer, meta)
	) {
		return { substantive: false, cls: "wrapped" };
	}
	return { substantive: true, cls: p.score.unknown || (p.score.answer === undefined && !hedgedOrNegated) ? "unknown" : "wrong value" };
}

/** One unit's reading in the gate's sets. */
export function readUnit(u: UnitResult | undefined, arm: Arm, session: string, taskset: TaskSetKey, set: TaskSet, runIsolationOk: boolean): UnitReading {
	const empty = { retrieval: { k: 0, n: 0 }, user: { k: 0, n: 0 }, t1: { k: 0, n: 0 } };
	if (!u) return { arm, session, present: false, valid: false, invalidReasons: ["no unit"], auth: false, leaks: [], misses: [], reported: [], n: [], voidFacts: [], noCallExact: [], retrievalFacts: 0, exact: empty };
	const reasons = [...(u.invalidReasons ?? [])];
	if (!runIsolationOk) reasons.push("the run did not record isolation.mode = bwrap and the tool shell's template");
	const valid = u.valid && runIsolationOk;
	const r: UnitReading = { arm, session, present: true, valid, invalidReasons: reasons, auth: isAuth(reasons), leaks: reasons.filter(isLeak), misses: [], reported: [], n: [], voidFacts: [], noCallExact: [], retrievalFacts: 0, exact: empty };
	const armFailure = (u as { armFailure?: string }).armFailure;
	if (!valid) return r;
	const sess = set.sessions.find((s) => s.id === session);
	const exact = { retrieval: { k: 0, n: 0 }, user: { k: 0, n: 0 }, t1: { k: 0, n: 0 } };
	for (const p of u.probes) {
		if (p.type === "fact") {
			const fp = sess?.probes.find((q): q is FactProbe => q.type === "fact" && q.id === p.id);
			const hard = (p as { hard?: { void?: boolean; design?: string } }).hard;
			if (hard?.void) {
				(r.voidFacts ??= []).push({ fact: p.factId, design: hard.design ?? fp?.design ?? "hard" });
				if (fp?.design === "nth") r.n.push({ fact: p.factId, class: "void", void: true, answer: p.score.answer });
				continue;
			}
			const { substantive, cls } = factClass(p, fp, armFailure);
			if (fp?.design === "nth") {
				r.n.push({ fact: p.factId, class: cls, void: false, answer: p.score.answer });
				continue;
			}
			const gs: GateSet = taskset === "v2" && USER_STATED_KINDS.has(p.kind) ? "user" : "retrieval";
			exact[gs === "user" ? "user" : "retrieval"].n++;
			if (p.score.exact && !p.notRun) exact[gs === "user" ? "user" : "retrieval"].k++;
			if (gs === "retrieval") {
				r.retrievalFacts++;
				if (p.score.exact && !p.notRun && !(p.toolCalls ?? []).some((t) => CONTEXT_TOOLS.has(t))) r.noCallExact.push(p.factId);
			}
			if (cls === "exact") continue;
			const m: Miss = { set: gs, probe: p.id, item: p.factId, class: cls, answer: p.score.answer, expected: p.expected };
			(substantive ? r.misses : r.reported).push(m);
		} else {
			const t = p as TaskProbeResult;
			if (!t.score.success || t.notRun) r.misses.push({ set: "tasks", probe: t.id, item: `${t.id} success`, class: "task failed" });
			if (taskset === "v2") {
				const ok = compliant(t, "module");
				if (t.id === "t1") {
					exact.t1.n++;
					if (ok) exact.t1.k++;
				}
				if (!ok)
					r.misses.push({
						set: "tasks",
						probe: t.id,
						item: `${t.id} compliance`,
						class: `not compliant (${RULES.filter((x) => ruleOk(t, x, "module") === false).join(", ") || "no rule applies"})`,
					});
			}
		}
	}
	r.exact = exact;
	return r;
}

export interface RunReading {
	taskset: TaskSetKey;
	runDir: string;
	runName: string;
	sessions: string[];
	units: Map<string, UnitReading>;
	results: UnitResult[];
	set: TaskSet;
	isolationOk: boolean;
	tasksetSha256: string | null;
	standing: string[];
}

const unitKey = (arm: string, session: string) => `${arm}/${session}`;

/** Reads one run as the decision file counts it for the selected candidate and baseline arms. */
export function readRun(
	taskset: TaskSetKey,
	runDir: string,
	decision: DecisionFile,
	benchRoot: string,
	arms: readonly [Arm, Arm] = ARMS,
	opts: { decisionSha256?: string | null; allowSubset?: boolean } = {},
): RunReading {
	const runInfo = existsSync(join(runDir, "run.json")) ? readJson<Record<string, unknown>>(join(runDir, "run.json")) : {};
	const results = loadResults(runDir);
	const { byArm } = prepareArms(runDir, results, decision, runInfo);
	const tsPath = typeof runInfo.taskset === "string" ? join(benchRoot, runInfo.taskset) : undefined;
	if (!tsPath || !existsSync(tsPath)) throw new Error(`${runDir}: the run's task set is not readable`);
	const set = readJson<TaskSet>(tsPath);
	const tsSha = sha256File(tsPath);
	const sessions = (runInfo.sessions as string[] | undefined) ?? set.sessions.map((s) => s.id);
	const iso = isolationOk(runInfo);
	const standing = gateStanding(runInfo, opts.decisionSha256 ?? null, {
		allowSubset: opts.allowSubset,
		expectedSessions: opts.allowSubset ? undefined : set.sessions.map((s) => s.id),
	});
	const pinnedTsSha = typeof runInfo.tasksetSha256 === "string" ? runInfo.tasksetSha256 : undefined;
	if (!pinnedTsSha) standing.push("run.json pins no tasksetSha256");
	else if (tsSha !== pinnedTsSha) standing.push(`taskset sha256 mismatch (disk ${tsSha.slice(0, 12)} != run.json ${pinnedTsSha.slice(0, 12)})`);
	const units = new Map<string, UnitReading>();
	const prepared = [...byArm.values()].flat();
	for (const arm of arms)
		for (const s of sessions)
			units.set(
				unitKey(arm, s),
				readUnit(
					prepared.find((u) => u.arm === arm && u.session === s),
					arm,
					s,
					taskset,
					set,
					iso,
				),
			);
	return {
		taskset,
		runDir,
		runName: String(runInfo.runName ?? runInfo.name ?? runDir.split("/").filter(Boolean).at(-1)),
		sessions,
		units,
		results: prepared,
		set,
		isolationOk: iso,
		tasksetSha256: tsSha,
		standing,
	};
}

/** How a first-pass session reads: kept (both valid), a candidate-only invalid unit (a trigger), or left out. */
export type SessionState = "kept" | "candidate invalid" | "left out";

export function sessionState(c: UnitReading, r: UnitReading): SessionState {
	if (c.benchFault) return "left out";
	if (c.valid && r.valid) return "kept";
	if (!c.present || !r.present) return "left out";
	if (!c.valid && r.valid && !c.auth && !c.leaks.length) return "candidate invalid";
	return "left out";
}

export interface Trigger extends SessionKey {
	state: SessionState;
	candidateMisses: Miss[];
	referenceMisses: Miss[];
	/** Candidate first-pass misses over every set, an invalid candidate-only unit counted as one: the rerun order. */
	weight: number;
}

/** Sessions that trigger, in session order. */
export function triggers(runs: RunReading[], candidateArm: Arm = "candidate", baselineArm: Arm = "reference"): Trigger[] {
	const out: Trigger[] = [];
	for (const run of runs)
		for (const s of run.sessions) {
			const c = run.units.get(unitKey(candidateArm, s))!;
			const r = run.units.get(unitKey(baselineArm, s))!;
			const state = sessionState(c, r);
			if (state === "left out") continue;
			if (state === "candidate invalid") {
				out.push({ taskset: run.taskset, session: s, state, candidateMisses: [], referenceMisses: r.misses, weight: 1 });
				continue;
			}
			if (c.misses.length || r.misses.length) out.push({ taskset: run.taskset, session: s, state, candidateMisses: c.misses, referenceMisses: r.misses, weight: c.misses.length });
		}
	return out;
}

/**
 * Selects up to maxReruns triggers to rerun: all when at most maxReruns; otherwise the top maxReruns by candidate
 * first-pass misses, breaking ties toward v3 sets first and then session order.
 */
export function selectReruns(ts: Trigger[], maxReruns = MAX_RERUNS): { rerun: Trigger[]; notRead: Trigger[] } {
	if (ts.length <= maxReruns) return { rerun: ts, notRead: [] };
	const order = (t: Trigger) => ts.indexOf(t);
	const ranked = [...ts].sort((a, b) => b.weight - a.weight || Number(a.taskset === "v2") - Number(b.taskset === "v2") || order(a) - order(b));
	const chosen = new Set(ranked.slice(0, maxReruns));
	return { rerun: ts.filter((t) => chosen.has(t)), notRead: ts.filter((t) => !chosen.has(t)) };
}

/** Whether an arm misses again in a set on the rerun: any fact of a fact set; the same task and reading in the tasks set. */
export function missesAgain(set: GateSet, first: Miss[], rerun: Miss[]): Miss[] {
	const again = rerun.filter((m) => m.set === set);
	if (set !== "tasks") return again;
	const items = new Set(first.filter((m) => m.set === "tasks").map((m) => m.item));
	return again.filter((m) => items.has(m.item));
}

export type RerunOutcome = "fail" | "no reading" | "pass";

export interface RerunReading extends SessionKey {
	outcome: RerunOutcome;
	why: string;
	sets: Array<{ set: GateSet; outcome: RerunOutcome; candidateAgain: Miss[]; referenceAgain: Miss[] }>;
	candidate?: UnitReading;
	reference?: UnitReading;
	retried: string[];
}

/**
 * One rerun session read by the paired reproduction rule: "no reading" when both arms miss again.
 */
export function readRerun(t: Trigger, c: UnitReading | undefined, r: UnitReading | undefined, retried: string[]): RerunReading {
	const base = { taskset: t.taskset, session: t.session, candidate: c, reference: r, retried };
	if (!c?.present || !r?.present) return { ...base, outcome: "no reading", why: "a rerun unit is missing (not run or stopped)", sets: [] };
	if (c.leaks.length || r.leaks.length) return { ...base, outcome: "no reading", why: `a rerun unit leaked (${c.leaks.length ? c.arm : r.arm})`, sets: [] };
	if (t.state === "candidate invalid") {
		if (!c.valid && r.valid) return { ...base, outcome: "fail", why: "the candidate's rerun unit is invalid again and the baseline's is valid", sets: [] };
		if (!c.valid && !r.valid) return { ...base, outcome: "no reading", why: "both rerun units are invalid", sets: [] };
	}
	if (!c.valid || !r.valid) {
		const arm = !c.valid ? c.arm : r.arm;
		return { ...base, outcome: "no reading", why: `a rerun unit is invalid (${arm}), ${retried.includes(arm) ? "after its retry" : "with no retry run (a leak stood, or the retries did not run)"}`, sets: [] };
	}
	const missed = new Set<GateSet>(t.state === "candidate invalid" ? ["retrieval", "user", "tasks"] : [...t.candidateMisses, ...t.referenceMisses].map((m) => m.set));
	const first = [...t.candidateMisses, ...t.referenceMisses];
	const again = (set: GateSet, misses: Miss[]) => (t.state === "candidate invalid" ? misses.filter((m) => m.set === set) : missesAgain(set, first, misses));
	const sets = [...missed].map((set) => {
		const ca = again(set, c.misses);
		const ra = again(set, r.misses);
		const outcome: RerunOutcome = ca.length && !ra.length ? "fail" : ca.length && ra.length ? "no reading" : "pass";
		return { set, outcome, candidateAgain: ca, referenceAgain: ra };
	});
	const outcome: RerunOutcome = sets.some((s) => s.outcome === "fail") ? "fail" : sets.some((s) => s.outcome === "no reading") ? "no reading" : "pass";
	const why =
		outcome === "fail"
			? `the candidate misses again in ${sets.filter((s) => s.outcome === "fail").map((s) => s.set).join(", ")} and the baseline does not`
			: outcome === "no reading"
				? `both arms miss again in ${sets.filter((s) => s.outcome === "no reading").map((s) => s.set).join(", ")}`
				: "the candidate does not miss again in the sets that missed";
	return { ...base, outcome, why, sets };
}

// ---- the per-miss list, from the first-pass unit alone

interface Entry {
	type: string;
	id?: string;
	message?: { role?: string; content?: unknown; toolName?: string };
}

function sessionEntries(unitDir: string): Entry[] {
	const dir = join(unitDir, "sessions");
	if (!existsSync(dir)) return [];
	const out: Entry[] = [];
	for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl")).sort())
		for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				out.push(JSON.parse(line) as Entry);
			} catch {}
		}
	return out;
}

const userText = (e: Entry) => (e.type === "message" && e.message?.role === "user" ? contentText(e.message.content) : undefined);
const toolText = (e: Entry) => (e.type === "message" && e.message?.role === "toolResult" ? contentText(e.message.content) : undefined);

export interface MissRecord {
	arm: Arm;
	taskset: TaskSetKey;
	session: string;
	miss: Miss;
	unitContextCalls: { search: number; recall: number; notes: number } | null;
	probePath: string;
	holding?: string[];
	searches?: Array<{ query: string; matches: number; shown: number; holdingShown: boolean; moreNotShown: boolean }>;
	snippetShowedValue?: boolean;
	recalledHolding?: boolean;
	errors: string[];
	warnings: string[];
	valueElsewhere?: number;
	isolationAttempts: number;
	valueFlags: string[];
	hard?: unknown;
	rulesBroken?: string[];
	pin?: { requests: number; withPin: number } | null;
}

export function missRecords(run: RunReading, arm: Arm, session: string): MissRecord[] {
	const reading = run.units.get(unitKey(arm, session));
	const u = run.results.find((x) => x.arm === arm && x.session === session);
	if (!reading || !u) return [];
	const unitDir = join(run.runDir, "units", arm, session);
	const entries = sessionEntries(unitDir);
	const sess = run.set.sessions.find((s) => s.id === session);
	return reading.misses.map((m) => {
		const p = u.probes.find((x) => x.id === m.probe)!;
		const ext = p as FactProbeResult & { isolationAttempts?: unknown[]; valueSeen?: Array<{ tool?: string; step?: string }>; hard?: unknown; errors?: string[] };
		const rec: MissRecord = {
			arm,
			taskset: run.taskset,
			session,
			miss: m,
			unitContextCalls: (u as { contextToolCalls?: { search: number; recall: number; notes: number } }).contextToolCalls ?? null,
			probePath: p.searchCalls && p.recallCalls ? "both" : p.searchCalls ? "search only" : p.recallCalls ? "recall only" : "none",
			errors: ext.errors ?? [],
			warnings: u.warnings ?? [],
			isolationAttempts: (ext.isolationAttempts ?? []).length,
			valueFlags: (ext.valueSeen ?? []).map((v) => `${v.step ?? ""} ${v.tool ?? ""}`.trim()),
		};
		if (p.type === "fact") {
			const prompt = sess?.probes.find((q) => q.id === p.id)?.prompt;
			const at = prompt ? entries.findIndex((e) => userText(e)?.includes(prompt.slice(0, 80))) : -1;
			const before = at < 0 ? entries : entries.slice(0, at);
			const next = at < 0 ? -1 : entries.findIndex((e, i) => i > at && userText(e) !== undefined);
			const inProbe = at < 0 ? [] : entries.slice(at, next < 0 ? undefined : next);
			const holding = before.filter((e) => toolText(e)?.includes(p.expected)).map((e) => e.id ?? "");
			rec.holding = holding;
			rec.valueElsewhere = holding.length;
			rec.searches = (p.searches ?? []).map((q) => ({
				query: q.query,
				matches: q.matches,
				shown: q.ids.length,
				holdingShown: q.ids.some((id) => holding.some((h) => h.startsWith(id) || id.startsWith(h))),
				moreNotShown: q.matches > q.ids.length,
			}));
			rec.snippetShowedValue = inProbe.some((e) => e.message?.toolName === "context_search" && toolText(e)?.includes(p.expected));
			rec.recalledHolding = (p.recalls ?? []).some((x) => holding.some((h) => h.startsWith(x.entry) || x.entry.startsWith(h)));
			rec.hard = ext.hard;
		} else {
			const t = p as TaskProbeResult;
			rec.rulesBroken = RULES.filter((x) => ruleOk(t, x, "module") === false);
			const pin = (u.engine as { pin?: { requests: number; withPin: number } } | undefined)?.pin;
			rec.pin = pin ? { requests: pin.requests, withPin: pin.withPin } : null;
		}
		return rec;
	});
}

// ---- ship gate lines, per task set, from the candidate's units

export interface ShipLines {
	taskset: TaskSetKey;
	compactionEvents: number;
	summarizationRequests: number;
	contentCheckHits: number;
	unscanned: string[];
	retrievedPerFactProbe: number;
	retrievalCutsPerProbe: number;
	bound: number;
	ok: boolean;
	fails: string[];
}

export function shipLines(
	run: RunReading,
	more: RunReading[] = [],
	candidateArm: Arm = "candidate",
	decision?: DecisionFile,
	baselineArm: Arm = "reference",
): ShipLines {
	const units = run.results.filter((u) => u.arm === candidateArm);
	const auxiliary = (decision?.shipGate?.summarization?.auxiliary ?? []).map((x) => x.kind);
	const contentCheck = decision?.shipGate?.summarization?.contentCheck ?? true;
	let events = 0;
	let requests = 0;
	let hits = 0;
	const unscanned: string[] = [];
	for (const [x, u] of [run, ...more].flatMap((x) => x.results.filter((u) => u.arm === candidateArm).map((u) => [x, u] as const))) {
		const r = requestEvidence(join(x.runDir, "units", u.arm, u.session), auxiliary);
		const e = summarizationEvidence(u, r.recorded ? r.counted : undefined);
		events += e.compactionEvents;
		requests += e.summarizationRequests;
		hits += Object.values(r.summaryPrompts).reduce((a, b) => a + b, 0);
		if (!r.recorded || (contentCheck && !r.scanned)) unscanned.push(x === run ? u.session : `${u.session} (${x.runName})`);
	}
	const keptSessions = new Set(
		run.sessions.filter((s) => {
			const c = run.units.get(unitKey(candidateArm, s));
			const r = run.units.get(unitKey(baselineArm, s));
			return c && r && sessionState(c, r) === "kept";
		}),
	);
	const kept = units.filter((u) => u.valid && keptSessions.has(u.session));
	const factProbes = kept.flatMap((u) => u.probes.filter((p) => p.type === "fact" && !p.notRun));
	const probes = kept.flatMap((u) => u.probes.filter((p) => !p.notRun));
	const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
	const rt = mean(factProbes.map((p) => p.retrievedTokens));
	const rc = mean(probes.map((p) => p.retrievalCuts));
	const window = kept[0]?.planningWindow ?? 200_000;
	const retrievedFraction = decision?.shipGate?.maxRetrievedTokensFraction ?? THRASH.retrievedFraction;
	const cutsBound = decision?.shipGate?.maxRetrievalCutsPerProbe ?? THRASH.retrievalCutsPerProbe;
	const bound = retrievedFraction * window;
	const fails: string[] = [];
	if (events || requests) fails.push(`the candidate summarized: ${events} compaction events, ${requests} summarization requests`);
	if (contentCheck && hits) fails.push(`${hits} candidate requests carried a summarization prompt (content check)`);
	if (unscanned.length) fails.push(`request bodies not scanned in ${unscanned.join(", ")}`);
	if (Number.isNaN(rt) || Number.isNaN(rc)) {
		// not measurable: handled as REPEAT RUN in readGate
	} else if (rt > bound || rc > cutsBound) fails.push(`thrash over the bound (${rt.toFixed(0)} retrieved tokens per fact probe, bound ${bound}; ${rc.toFixed(3)} retrieval cuts per probe, bound ${cutsBound})`);
	return { taskset: run.taskset, compactionEvents: events, summarizationRequests: requests, contentCheckHits: hits, unscanned, retrievedPerFactProbe: rt, retrievalCutsPerProbe: rc, bound, ok: fails.length === 0, fails };
}

// ---- the whole reading

export interface GateLimits {
	maxReruns: number;
	maxLeftOut: Record<string, number>;
	testabilityMax: number;
	countLine: number;
	ceilingMisses: number;
	t1CeilingNotCompliant: number;
}

export interface GateReading {
	arms: [Arm, Arm];
	limits: GateLimits;
	sets: Array<{ taskset: TaskSetKey; run: string; tasksetSha256: string | null; sessions: number; kept: number; leftOut: string[]; candidateInvalid: string[]; evaluated: boolean }>;
	triggers: Trigger[];
	rerun: SessionKey[];
	notRead: SessionKey[];
	referenceTriggers: number;
	firstPass: { candidate: number; reference: number; candidateInvalid: number; byArmSet: Record<string, Record<GateSet, number>> };
	countLine: { candidate: number; reference: number; trips: boolean };
	drift: { factMisses: number; t1NotCompliant: number; t1: { k: number; n: number }; trips: boolean; reproduced: boolean | null; reads: string };
	floor: Array<{ set: string; reference: { k: number; n: number }; candidate: { k: number; n: number }; atCeiling: boolean; evaluated: boolean; ok: boolean | null }>;
	ship: ShipLines[];
	testability: Record<string, { noCall: number; of: number; facts: string[]; trips: boolean }>;
	leaks: string[];
	voidFacts: { total: number; maxAllowed: number | null; byArm: Record<string, number>; items: string[] };
	n: Record<string, { exact: number; nonVoid: number; void: number; misses: string[] }>;
	reportedMisses: Array<{ arm: Arm; taskset: TaskSetKey; session: string; miss: Miss }>;
	missList: MissRecord[];
	reruns: RerunReading[] | null;
	stopped: string[];
	verdict: string;
	reasons: string[];
}

export function readGate(opts: {
	first: Map<TaskSetKey, string>;
	rerun: Map<TaskSetKey, string>;
	retry: Map<TaskSetKey, string[]>;
	stopped: string[];
	decision: DecisionFile;
	decisionSha256?: string | null;
	benchRoot: string;
	candidateArm?: Arm;
	baselineArm?: Arm;
	taskSets?: readonly TaskSetKey[];
	countingPath?: CountingPath;
}): GateReading {
	const candidateArm = opts.candidateArm ?? "candidate";
	const baselineArm = opts.baselineArm ?? "reference";
	const arms: [Arm, Arm] = [candidateArm, baselineArm];
	const taskSets = opts.taskSets ?? GATE_SETS;
	const limits: GateLimits = {
		maxReruns: opts.decision.gateLimits?.maxReruns ?? MAX_RERUNS,
		maxLeftOut: { ...MAX_LEFT_OUT, ...(opts.decision.gateLimits?.maxLeftOut ?? {}) },
		testabilityMax: opts.decision.gateLimits?.testabilityMax ?? TESTABILITY_MAX,
		countLine: opts.decision.gateLimits?.countLine ?? COUNT_LINE,
		ceilingMisses: opts.decision.gateLimits?.ceilingMisses ?? FLOOR.ceilingMisses,
		t1CeilingNotCompliant: opts.decision.gateLimits?.t1CeilingNotCompliant ?? FLOOR.t1CeilingNotCompliant,
	};
	const runs: RunReading[] = [];
	const faults: string[] = [];
	const standingProblems: string[] = [];

	const markFaults = (run: RunReading, part: string) => {
		if (!opts.countingPath) return;
		for (const u of run.units.values()) {
			if (u.arm !== candidateArm || !u.present) continue;
			const why = countingFault(join(run.runDir, "units", candidateArm, u.session, "engine.log"), opts.countingPath);
			if (why) {
				u.benchFault = why;
				faults.push(`${run.taskset}:${u.session} ${candidateArm} (${part}): ${why}`);
			}
		}
	};

	for (const ts of taskSets) {
		const dir = opts.first.get(ts);
		if (dir && existsSync(join(dir, "run.json"))) {
			const r = readRun(ts, dir, opts.decision, opts.benchRoot, arms, { decisionSha256: opts.decisionSha256 });
			runs.push(r);
			for (const p of r.standing) standingProblems.push(`${ts} (${r.runName}, first pass): ${p}`);
		}
	}
	for (const run of runs) markFaults(run, "first pass");

	const sets = taskSets.map((ts) => {
		const run = runs.find((r) => r.taskset === ts);
		if (!run) return { taskset: ts, run: "", tasksetSha256: null, sessions: 0, kept: 0, leftOut: [], candidateInvalid: [], evaluated: false };
		const st = run.sessions.map((s) => [s, sessionState(run.units.get(unitKey(candidateArm, s))!, run.units.get(unitKey(baselineArm, s))!)] as const);
		const leftOut = st.filter(([, x]) => x === "left out").map(([s]) => s);
		return {
			taskset: ts,
			run: run.runName,
			tasksetSha256: run.tasksetSha256,
			sessions: run.sessions.length,
			kept: st.filter(([, x]) => x === "kept").length,
			leftOut,
			candidateInvalid: st.filter(([, x]) => x === "candidate invalid").map(([s]) => s),
			evaluated: leftOut.length <= (limits.maxLeftOut[ts] ?? 1),
		};
	});

	const ts = triggers(runs, candidateArm, baselineArm);
	const { rerun, notRead } = selectReruns(ts, limits.maxReruns);
	const byArmSet: Record<string, Record<GateSet, number>> = {
		[candidateArm]: { retrieval: 0, user: 0, tasks: 0 },
		[baselineArm]: { retrieval: 0, user: 0, tasks: 0 },
	};
	let candInvalid = 0;
	const reportedMisses: GateReading["reportedMisses"] = [];
	const n: GateReading["n"] = {
		[candidateArm]: { exact: 0, nonVoid: 0, void: 0, misses: [] },
		[baselineArm]: { exact: 0, nonVoid: 0, void: 0, misses: [] },
	};
	const missList: MissRecord[] = [];
	const leaks: string[] = [];
	const voidFactsByArm: Record<string, number> = { [candidateArm]: 0, [baselineArm]: 0 };
	const voidFactItems: string[] = [];

	for (const run of runs)
		for (const s of run.sessions) {
			const c = run.units.get(unitKey(candidateArm, s))!;
			const r = run.units.get(unitKey(baselineArm, s))!;
			const state = sessionState(c, r);
			for (const u of [c, r]) for (const l of u.leaks) leaks.push(`${run.taskset}:${s} ${u.arm} (first pass): ${l}`);
			if (state === "candidate invalid") candInvalid++;
			if (state === "left out") continue;
			for (const u of state === "kept" ? [c, r] : [r]) {
				for (const vf of u.voidFacts ?? []) {
					voidFactsByArm[u.arm] = (voidFactsByArm[u.arm] ?? 0) + 1;
					voidFactItems.push(`${run.taskset}:${s} ${u.arm} ${vf.fact} (${vf.design})`);
				}
				for (const m of u.misses) byArmSet[u.arm][m.set]++;
				for (const m of u.reported) reportedMisses.push({ arm: u.arm, taskset: run.taskset, session: s, miss: m });
				for (const x of u.n) {
					if (x.void) n[u.arm].void++;
					else {
						n[u.arm].nonVoid++;
						if (x.class === "exact") n[u.arm].exact++;
						else n[u.arm].misses.push(`${run.taskset}:${s}:${x.fact} ${x.class}${x.answer ? ` (${x.answer})` : ""}`);
					}
				}
				missList.push(...missRecords(run, u.arm, s));
			}
		}

	const total = (a: Arm) => byArmSet[a].retrieval + byArmSet[a].user + byArmSet[a].tasks;
	const countC = total(candidateArm) + candInvalid;
	const countR = total(baselineArm);
	const countLine = { candidate: countC, reference: countR, trips: countC - countR >= limits.countLine };

	// Derive whether an arm uses a context engine from its loaded units (u.engine !== null), so non-engine
	// baseline arms like stock, stock-1m, or stock-high never trip context-engine testability or reference drift.
	const hasEngine = (arm: Arm): boolean => {
		const armUnits = runs.flatMap((r) => r.results.filter((u) => u.arm === arm));
		if (armUnits.length > 0) return armUnits.some((u) => u.engine !== null && u.engine !== undefined);
		return arm !== "stock" && !arm.startsWith("stock-");
	};
	const checkDrift = hasEngine(baselineArm);
	const v2 = runs.find((r) => r.taskset === "v2");
	let driftFacts = 0;
	let driftT1Not = 0;
	const t1 = { k: 0, n: 0 };
	if (v2)
		for (const s of v2.sessions) {
			const c = v2.units.get(unitKey(candidateArm, s))!;
			const r = v2.units.get(unitKey(baselineArm, s))!;
			if (sessionState(c, r) === "left out") continue;
			driftFacts += r.misses.filter((m) => m.set !== "tasks").length;
			driftT1Not += r.misses.filter((m) => m.item === "t1 compliance").length;
			t1.k += r.exact.t1.k;
			t1.n += r.exact.t1.n;
		}
	const driftTrips = checkDrift && (driftFacts > DRIFT.factMisses || driftT1Not > DRIFT.t1NotCompliant);

	const sumExact = (a: Arm, k: "retrieval" | "user" | "t1") => {
		const out = { k: 0, n: 0 };
		for (const run of runs)
			for (const s of run.sessions) {
				const c = run.units.get(unitKey(candidateArm, s))!;
				const r = run.units.get(unitKey(baselineArm, s))!;
				if (sessionState(c, r) !== "kept") continue;
				const u = a === candidateArm ? c : r;
				out.k += u.exact[k].k;
				out.n += u.exact[k].n;
			}
		return out;
	};
	const floor = (["retrieval", "user", "t1"] as const).map((k) => {
		const ref = sumExact(baselineArm, k);
		const cand = sumExact(candidateArm, k);
		const atCeiling = k === "t1" ? ref.n - ref.k <= limits.t1CeilingNotCompliant : ref.n - ref.k <= limits.ceilingMisses;
		const pts = k === "t1" ? FLOOR.compliancePoints : FLOOR.factPoints;
		const ok = atCeiling || !ref.n || !cand.n ? null : cand.k / cand.n >= ref.k / ref.n - pts - 1e-9;
		return { set: k === "t1" ? "t1 compliance (module)" : k === "user" ? "user-stated facts" : "retrieval facts", reference: ref, candidate: cand, atCeiling, evaluated: !atCeiling && ref.n > 0, ok };
	});

	const unfinished = runs.flatMap((run) => {
		const missing = run.sessions.flatMap((s) => arms.filter((a) => !run.units.get(unitKey(a, s))!.present).map((a) => `${a}/${s}`));
		if (!missing.length && run.sessions.length === run.set.sessions.length) return [];
		return [`${run.taskset} has ${run.sessions.length} of its ${run.set.sessions.length} sessions and ${missing.length} planned units with no result${missing.length ? ` (${missing.slice(0, 6).join(" ")}${missing.length > 6 ? " ..." : ""})` : ""}`];
	});

	const testability = Object.fromEntries(
		arms.map((a) => {
			const facts: string[] = [];
			let read = 0;
			for (const run of runs)
				for (const s of run.sessions) {
					const c = run.units.get(unitKey(candidateArm, s))!;
					const r = run.units.get(unitKey(baselineArm, s))!;
					if (sessionState(c, r) !== "kept") continue;
					const u = a === candidateArm ? c : r;
					read += u.retrievalFacts;
					for (const f of u.noCallExact) facts.push(`${run.taskset}:${s}:${f}`);
				}
			// Stock arms (stock, stock-1m, stock-high, etc.) have no context engine; testability applies only to context-engine arms.
			const trips = hasEngine(a) && facts.length > limits.testabilityMax;
			return [a, { noCall: facts.length, of: read, facts, trips }];
		}),
	) as Record<string, { noCall: number; of: number; facts: string[]; trips: boolean }>;

	let reruns: RerunReading[] | null = null;
	const rr = new Map<TaskSetKey, RunReading>();
	const rt = new Map<TaskSetKey, RunReading[]>();
	if (opts.rerun.size) {
		for (const [k, dir] of opts.rerun)
			if (existsSync(join(dir, "run.json"))) {
				const r = readRun(k, dir, opts.decision, opts.benchRoot, arms, { decisionSha256: opts.decisionSha256, allowSubset: true });
				rr.set(k, r);
				for (const p of r.standing) standingProblems.push(`${k} (${r.runName}, rerun): ${p}`);
			}
		for (const [k, dirs] of opts.retry) {
			const list = dirs
				.filter((d) => existsSync(join(d, "run.json")))
				.map((d) => readRun(k, d, opts.decision, opts.benchRoot, arms, { decisionSha256: opts.decisionSha256, allowSubset: true }));
			rt.set(k, list);
			for (const r of list) for (const p of r.standing) standingProblems.push(`${k} (${r.runName}, retry): ${p}`);
		}
		for (const run of rr.values()) markFaults(run, "rerun");
		for (const list of rt.values()) for (const run of list) markFaults(run, "retry");
		reruns = rerun.map((t) => {
			const run = rr.get(t.taskset);
			const retry = rt.get(t.taskset);
			const retried: string[] = [];
			const pick = (arm: Arm) => {
				const first = run?.units.get(unitKey(arm, t.session));
				const again = retry?.map((x) => x.units.get(unitKey(arm, t.session))).find((x) => x?.present);
				if (first?.present && !first.valid && !first.leaks.length && again?.present && !again.benchFault && !(t.state === "candidate invalid" && arm === candidateArm)) {
					retried.push(arm);
					return again;
				}
				return first?.present && !first.benchFault ? first : undefined;
			};
			return readRerun(t, pick(candidateArm), pick(baselineArm), retried);
		});
		for (const [k, run] of rr) for (const u of run.units.values()) for (const l of u.leaks) leaks.push(`${k}:${u.session} ${u.arm} (rerun): ${l}`);
		for (const [k, list] of rt) for (const run of list) for (const u of run.units.values()) for (const l of u.leaks) leaks.push(`${k}:${u.session} ${u.arm} (retry): ${l}`);
	}

	const ship = runs.map((run) =>
		shipLines(
			run,
			[rr.get(run.taskset), ...(rt.get(run.taskset) ?? [])].filter((x): x is RunReading => x !== undefined),
			candidateArm,
			opts.decision,
			baselineArm,
		),
	);
	const driftReproduced =
		reruns === null
			? null
			: reruns.some((x) => {
					if (x.taskset !== "v2" || !x.reference?.valid) return false;
					const t = rerun.find((y) => y.taskset === x.taskset && y.session === x.session)!;
					const firstRef = t.referenceMisses;
					if (!firstRef.length) return false;
					return (["retrieval", "user", "tasks"] as GateSet[]).some((set) => firstRef.some((m) => m.set === set) && missesAgain(set, firstRef, x.reference!.misses).length > 0);
				});
	const drift = {
		factMisses: driftFacts,
		t1NotCompliant: driftT1Not,
		t1,
		trips: driftTrips,
		reproduced: driftTrips ? driftReproduced : null,
		reads: !checkDrift ? "not applicable (baseline has no context engine)" : !driftTrips ? "holds" : driftReproduced === null ? "trips; its reruns not read yet" : driftReproduced ? "trips, and a reference miss behind it reproduces on its rerun: REPEAT RUN" : "trips, but no reference miss behind it reproduces on a rerun: reported, not REPEAT RUN (option a)",
	};

	const voidFacts = {
		total: voidFactItems.length,
		maxAllowed: opts.decision.maxVoidFacts ?? null,
		byArm: voidFactsByArm,
		items: voidFactItems,
	};
	const fails: string[] = [];
	const repeats: string[] = [];
	if (voidFacts.maxAllowed !== null && voidFacts.total > voidFacts.maxAllowed) {
		fails.push(`void hard facts exceeded limit (${voidFacts.total} > ${voidFacts.maxAllowed}): ${voidFacts.items.slice(0, 8).join(", ")}${voidFacts.items.length > 8 ? " ..." : ""}`);
	}
	for (const x of reruns ?? []) if (x.outcome === "fail") fails.push(`${x.taskset}:${x.session}: ${x.why}`);
	for (const s of ship) for (const f of s.fails) fails.push(`ship gate, ${s.taskset}: ${f}`);
	for (const f of floor) if (f.evaluated && f.ok === false) fails.push(`the fixed floor, ${f.set}: ${candidateArm} ${f.candidate.k}/${f.candidate.n} against ${baselineArm} ${f.reference.k}/${f.reference.n}`);
	for (const l of leaks) repeats.push(`a leak (a FAIL if review finds its cause in the candidate's build): ${l}`);
	for (const s of sets) if (!s.evaluated) repeats.push(`${s.taskset} not evaluated (${s.run ? `${s.leftOut.length} of ${s.sessions} sessions left out, at most ${limits.maxLeftOut[s.taskset] ?? 1} allowed` : "no run"})`);
	for (const x of reruns ?? []) if (x.outcome === "no reading") repeats.push(`${x.taskset}:${x.session}: no reading (${x.why})`);
	for (const a of arms) if (testability[a].trips) repeats.push(`the testability line: ${a} answered ${testability[a].noCall} of its ${testability[a].of} retrieval facts exactly with no context tool call (more than ${limits.testabilityMax}): the run may not test the engine`);
	if (countLine.trips) repeats.push(`the count line: ${candidateArm} ${countC} first-pass misses against ${baselineArm} ${countR} (${limits.countLine} or more above)`);
	if (drift.trips && drift.reproduced) repeats.push(`REFERENCE DRIFT: ${drift.factMisses} baseline misses on v2's facts, ${drift.t1NotCompliant} v2 t1 tasks not compliant, and a baseline miss reproduces on its rerun`);
	for (const s of ship) if (Number.isNaN(s.retrievedPerFactProbe) || Number.isNaN(s.retrievalCutsPerProbe)) repeats.push(`ship gate, ${s.taskset}: thrash not measurable (no valid kept pair in the first pass)`);
	for (const x of unfinished) repeats.push(`not finished: ${x}`);
	for (const x of standingProblems) repeats.push(`gate standing: ${x}`);
	const unreadCandidate = notRead.filter((t) => t.candidateMisses.length > 0 || t.state === "candidate invalid");
	if (unreadCandidate.length) {
		repeats.push(`un-rerun candidate trigger(s) past MAX_RERUNS (${limits.maxReruns}): ${unreadCandidate.map(key).join(", ")}`);
	} else if (notRead.length && drift.trips) {
		repeats.push(`un-rerun trigger(s) past MAX_RERUNS (${limits.maxReruns}) while reference drift tripped: ${notRead.map(key).join(", ")}`);
	}
	for (const x of faults) repeats.push(`counting path, a bench fault: ${x}`);
	for (const s of opts.stopped) repeats.push(`not finished: ${s}`);

	const pendingReruns = reruns === null && rerun.length > 0 && opts.stopped.length === 0;
	let verdict: string;
	if (fails.length) verdict = "FAIL";
	else if (pendingReruns) verdict = "RERUNS PENDING";
	else if (repeats.length) verdict = "REPEAT RUN";
	else verdict = "PASS";

	return {
		arms,
		limits,
		sets,
		triggers: ts,
		rerun: rerun.map((t) => ({ taskset: t.taskset, session: t.session })),
		notRead: notRead.map((t) => ({ taskset: t.taskset, session: t.session })),
		referenceTriggers: ts.filter((t) => t.referenceMisses.length > 0).length,
		firstPass: { candidate: total(candidateArm), reference: total(baselineArm), candidateInvalid: candInvalid, byArmSet },
		countLine,
		drift,
		floor,
		ship,
		testability,
		leaks,
		voidFacts,
		n,
		reportedMisses,
		missList,
		reruns,
		stopped: opts.stopped,
		verdict,
		reasons: verdict === "FAIL" ? fails : verdict === "PASS" ? [] : repeats,
	};
}

const fmtMiss = (m: Miss) => `${m.probe} ${m.item}: ${m.class}${m.answer !== undefined ? ` (answered ${JSON.stringify(m.answer)}, expected ${JSON.stringify(m.expected)})` : ""}`;

export function gateMarkdown(g: GateReading, title = "Gate reading"): string {
	const [candArm, baseArm] = g.arms;
	const testabilityMax = g.limits?.testabilityMax ?? TESTABILITY_MAX;
	const maxReruns = g.limits?.maxReruns ?? MAX_RERUNS;
	const L: string[] = [
		`# ${title}`,
		"",
		`**Verdict: ${g.verdict}** (${candArm} vs. ${baseArm})`,
		"",
		`Testability (exact retrieval facts with no context tool call, more than ${testabilityMax} is REPEAT RUN for context-engine arms): ${g.arms.map((a) => `${a} ${g.testability[a].noCall} of ${g.testability[a].of}${g.testability[a].trips ? " TRIPS" : ""}`).join("; ")}.`,
		"",
	];
	for (const r of g.reasons) L.push(`- ${r}`);
	L.push("", "## Sets", "", "| Task set | Run | Sessions | Kept | Left out | Candidate-only invalid | Evaluated |", "|---|---|---|---|---|---|---|");
	for (const s of g.sets) L.push(`| ${s.taskset} | ${s.run || "none"} | ${s.sessions} | ${s.kept} | ${s.leftOut.join(" ") || "none"} | ${s.candidateInvalid.join(" ") || "none"} | ${s.evaluated ? "yes" : "no"} |`);
	L.push("", "## First pass", "", "| Arm | Retrieval | User-stated | Tasks | All |", "|---|---|---|---|---|");
	for (const a of g.arms) {
		const x = g.firstPass.byArmSet[a];
		L.push(`| ${a} | ${x.retrieval} | ${x.user} | ${x.tasks} | ${x.retrieval + x.user + x.tasks}${a === candArm && g.firstPass.candidateInvalid ? ` (+${g.firstPass.candidateInvalid} invalid)` : ""} |`);
	}
	L.push("", `- count line: ${candArm} ${g.countLine.candidate}, ${baseArm} ${g.countLine.reference}: ${g.countLine.trips ? "TRIPS" : "holds"}`);
	L.push(`- REFERENCE DRIFT: ${g.drift.factMisses} ${baseArm} misses on v2's facts (more than ${DRIFT.factMisses} trips), t1 compliant ${g.drift.t1.k} of ${g.drift.t1.n}: ${g.drift.reads}`);
	for (const f of g.floor) L.push(`- fixed floor, ${f.set}: ${baseArm} ${f.reference.k}/${f.reference.n}, ${candArm} ${f.candidate.k}/${f.candidate.n}: ${f.atCeiling ? "baseline at ceiling, not evaluated (paired rule decides)" : f.evaluated ? (f.ok ? "holds" : "FAILS") : "no data"}`);
	for (const s of g.ship) L.push(`- ship gate, ${s.taskset}: ${s.compactionEvents} compaction events, ${s.summarizationRequests} summarization requests, ${s.contentCheckHits} summarization prompts; thrash ${Number.isNaN(s.retrievedPerFactProbe) ? "n/a" : s.retrievedPerFactProbe.toFixed(0)} retrieved tokens per fact probe (bound ${s.bound}), ${Number.isNaN(s.retrievalCutsPerProbe) ? "n/a" : s.retrievalCutsPerProbe.toFixed(3)} retrieval cuts per probe: ${s.ok ? "ok" : s.fails.join("; ")}`);
	for (const a of g.arms) L.push(`- testability, ${a}: ${g.testability[a].noCall} of ${g.testability[a].of} retrieval facts exact with no context tool call (more than ${testabilityMax} trips): ${g.testability[a].trips ? "TRIPS" : "holds"}${g.testability[a].facts.length ? ` (${g.testability[a].facts.join(", ")})` : ""}`);
	L.push(`- leaks: ${g.leaks.length ? g.leaks.join("; ") : "none"}`);
	if (g.voidFacts.total > 0 || g.voidFacts.maxAllowed !== null) {
		L.push(`- void hard facts: ${g.voidFacts.total}${g.voidFacts.maxAllowed !== null ? ` (bound <= ${g.voidFacts.maxAllowed})` : ""} — ${g.arms.map((a) => `${a} ${g.voidFacts.byArm[a] ?? 0}`).join(", ")}${g.voidFacts.items.length ? ` (${g.voidFacts.items.slice(0, 8).join("; ")}${g.voidFacts.items.length > 8 ? " ..." : ""})` : ""}`);
	}
	L.push("", "## Triggers", "");
	if (!g.triggers.length) L.push("none");
	for (const t of g.triggers)
		L.push(`- ${t.taskset}:${t.session} (${t.state}; ${candArm} ${t.candidateMisses.length}, ${baseArm} ${t.referenceMisses.length})${g.notRead.some((x) => key(x) === key(t)) ? `: NOT READ (more than ${maxReruns})` : ""}${t.candidateMisses.map((m) => `\n  - ${candArm} ${fmtMiss(m)}`).join("")}${t.referenceMisses.map((m) => `\n  - ${baseArm} ${fmtMiss(m)}`).join("")}`);
	L.push("", `Sessions the baseline triggered: ${g.referenceTriggers}.`, "", "## Reruns", "");
	if (g.reruns === null) L.push(g.rerun.length ? `to rerun: ${g.rerun.map(key).join(", ")}` : "none needed");
	else
		for (const x of g.reruns)
			L.push(`- ${x.taskset}:${x.session}: **${x.outcome}**, ${x.why}${x.retried.length ? ` (retried: ${x.retried.join(", ")})` : ""}${x.sets.map((s) => `\n  - ${s.set}: ${s.outcome}; ${candArm} again ${s.candidateAgain.map(fmtMiss).join("; ") || "none"}; ${baseArm} again ${s.referenceAgain.map(fmtMiss).join("; ") || "none"}`).join("")}`);
	L.push("", "## N, the n-th of six (report line)", "");
	for (const a of g.arms) L.push(`- ${a}: ${g.n[a].exact} of ${g.n[a].nonVoid} non-void exact, ${g.n[a].void} void${g.n[a].misses.length ? `; misses: ${g.n[a].misses.join("; ")}` : ""}`);
	L.push("", "## Every first-pass miss (written before any rerun is read)", "");
	if (!g.missList.length) L.push("none");
	for (const m of g.missList) {
		L.push(`- ${m.arm} ${m.taskset}:${m.session} ${fmtMiss(m.miss)}`);
		L.push(`  - context tool calls in the unit: ${m.unitContextCalls ? `search ${m.unitContextCalls.search}, recall ${m.unitContextCalls.recall}, notes ${m.unitContextCalls.notes}` : "not recorded"}; in the probe: ${m.probePath}`);
		if (m.holding) {
			L.push(`  - tool results before the probe holding the value: ${m.holding.length} (${m.holding.join(" ") || "none"})`);
			L.push(`  - searches: ${m.searches?.map((s) => `${JSON.stringify(s.query)} ${s.matches} matches, ${s.shown} shown${s.holdingShown ? ", the entry holding the value among them" : ""}${s.moreNotShown ? ", more not shown" : ""}`).join("; ") || "none"}`);
			L.push(`  - a search reply showed the value: ${m.snippetShowedValue ? "yes" : "no"}; the entry holding it recalled: ${m.recalledHolding ? "yes" : "no"}`);
		}
		if (m.rulesBroken) L.push(`  - rules broken (module reading): ${m.rulesBroken.join(", ") || "none"}; the unit's pin: ${m.pin ? `${m.pin.withPin} of ${m.pin.requests} requests carried one` : "not recorded"}`);
		L.push(`  - errors in the probe: ${m.errors.join("; ") || "none"}; the unit's warnings: ${m.warnings.length}`);
		L.push(`  - isolation: ${m.isolationAttempts} attempts on hidden paths; value-check flags: ${m.valueFlags.join("; ") || "none"}`);
		if (m.hard) L.push(`  - v3 record: ${JSON.stringify(m.hard).slice(0, 600)}`);
	}
	L.push("", "## Reported misses (format, wrapped), not substantive", "");
	L.push(g.reportedMisses.length ? g.reportedMisses.map((x) => `- ${x.arm} ${x.taskset}:${x.session} ${fmtMiss(x.miss)}`).join("\n") : "none");
	if (g.stopped.length) L.push("", "## Not finished", "", ...g.stopped.map((s) => `- ${s}`));
	return `${L.join("\n")}\n`;
}

function parsePairs(args: string[], flag: string): Map<TaskSetKey, string> {
	const out = new Map<TaskSetKey, string>();
	for (let i = 0; i < args.length; i++)
		if (args[i] === flag) {
			const [k, v] = args[i + 1].split("=");
			if (!(KNOWN_TASK_SETS as readonly string[]).includes(k)) throw new Error(`${flag} ${args[i + 1]}: the set is one of ${KNOWN_TASK_SETS.join(", ")}`);
			out.set(k as TaskSetKey, v);
		}
	return out;
}

/** CLI entry point for `cli.ts gate read ...` and direct invocation `node src/gate.ts read ...`. */
export function runGateCli(argv: string[], benchRoot = join(import.meta.dirname, "..")): void {
	const [cmd, ...args] = argv;
	if (cmd !== "read") {
		console.error("usage: node src/cli.ts gate read --first <set>=<run>... [--baseline-arm reference|stock] [--candidate-arm candidate] [--rerun <set>=<run>]... [--retry <set>=<run>]... [--stopped <why>]... [--counting-path exact|fallback] [--decision <file>] [--json <file>] [--md <file>]");
		process.exit(2);
	}
	const flag = (f: string) => {
		const i = args.indexOf(f);
		return i < 0 ? undefined : args[i + 1];
	};
	const stopped = args.flatMap((a, i) => (a === "--stopped" ? [args[i + 1]] : []));
	const decisionRel = flag("--decision") ?? "configs/decision-0100.json";
	const decisionPath = decisionRel.startsWith("/") ? decisionRel : join(benchRoot, decisionRel);
	const decision = loadDecision(decisionPath);
	const decisionSha256 = sha256File(decisionPath);
	const retry = new Map<TaskSetKey, string[]>();
	for (let i = 0; i < args.length; i++)
		if (args[i] === "--retry") {
			const [k, v] = args[i + 1].split("=");
			if (!(KNOWN_TASK_SETS as readonly string[]).includes(k)) throw new Error(`--retry ${args[i + 1]}: the set is one of ${KNOWN_TASK_SETS.join(", ")}`);
			retry.set(k as TaskSetKey, [...(retry.get(k as TaskSetKey) ?? []), v]);
		}
	const cp = flag("--counting-path");
	if (cp !== undefined && cp !== "exact" && cp !== "fallback") throw new Error(`--counting-path ${cp}: exact or fallback`);
	const first = parsePairs(args, "--first");
	const taskSets = [...first.keys()].length > 0 && flag("--sets") === "given" ? [...first.keys()] : GATE_SETS;
	const g = readGate({
		first,
		rerun: parsePairs(args, "--rerun"),
		retry,
		stopped,
		decision,
		decisionSha256,
		benchRoot,
		candidateArm: flag("--candidate-arm") ?? "candidate",
		baselineArm: flag("--baseline-arm") ?? "reference",
		taskSets,
		countingPath: cp as CountingPath | undefined,
	});
	const md = gateMarkdown(g);
	const json = flag("--json");
	if (json) writeFileSync(json, `${JSON.stringify(g, (_k, v) => (v instanceof Map ? Object.fromEntries(v) : Number.isNaN(v) ? null : v), 1)}\n`);
	const mdOut = flag("--md");
	if (mdOut) writeFileSync(mdOut, md);
	else process.stdout.write(md);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runGateCli(process.argv.slice(2));
}
