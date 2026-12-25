/**
 * Decision version 3: arm failures, provider refusals, and the per-unit guard.
 *
 * Under version 2 a unit that misses its filler target stays invalid and its pair is dropped, whatever the cause. Oct 25's
 * stock s28 missed it because its own compactions failed 106 times ("Summarization failed: generation hit the token
 * cap"), not because of the provider. Version 3 tells the causes apart:
 * - rule A, arm failure: a unit that missed its filler target, or that the guard ended, when the arm's own context
 *   management failed during the unit at least once for a reason other than a provider refusal. The unit stays valid,
 *   the pair is kept, and each of its probes scores a miss (fact) or a failure (task);
 * - rule B, provider refusal: a failed attempt whose error is a 429, a 5xx, an upstream or idle timeout, or no response
 *   (after Pi's retries): the connection failed (a reset, a refused or dropped connection, a fetch that failed). An
 *   empty summary or a request Pi ended itself is not one (fixes-2, review minor). A unit whose every failure is a refusal is infrastructure: it stays invalid, the pair is
 *   dropped. A unit that missed its target with no failure at all stays invalid (the filler ran short), as in version 2;
 * - rule C, the guard (harness, every run from this commit on): the filler ends early once the arm's context management
 *   has failed GUARD_FAILURES times in the unit; the probes are skipped and rules A and B classify the unit.
 *
 * What counts as a failure of the arm's context management:
 * - stock: a compaction that ended with an error (Pi's compaction_end with errorMessage). A compaction aborted without
 *   an error (cancelled before any request) is not one;
 * - candidate (a builtin engine, from its engine.log): an overflow the engine did not recover ("overflow retry budget
 *   exhausted"), a refused run (the system prompt and header do not fit the input budget, or the engine refusing to run),
 *   and a failed cut ("context_with_system error: ...", the planner threw and no window was made). An output-limit
 *   retry that stopped is not one: it concerns the reply's length, not the context.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StepRecord } from "./collector.ts";
import { parseLogLine } from "./enginelog.ts";
import type { FactProbe, TaskProbe } from "./taskgen.ts";
import type { FactProbeResult, ProbeResult, TaskProbeResult, UnitResult } from "./unit.ts";

/**
 * --probe-invalid is refused under decision version 3: probes that ran in a unit later kept as an arm failure would keep
 * their rule results (tiedOk, allOk, constraints), so compliance would count them as they ran.
 */
export function probeInvalidProblem(decision: { armFailures?: true }, probeInvalid: boolean): string | undefined {
	return decision.armFailures && probeInvalid ? "--probe-invalid is not allowed under decision version 3 (armFailures): an arm-failure unit's probes are scored as not run" : undefined;
}

/** Rule C: failures of the arm's context management in one unit that end its filler (5 x the most in a valid unit). */
export const GUARD_FAILURES = 10;

/** The invalid reason the guard writes ("filler stopped: 10 failed compactions"). */
export const GUARD_REASON = "filler stopped:";

/** The invalid reason unit.ts writes for a missed filler target ("only 2 compactions after 120 filler steps (target 3)"). */
export const FILLER_REASON = /^only \d+ (cuts|compactions) after \d+ filler steps \(target \d+\)$/;

/**
 * Review R1: the invalid reasons that follow from a failure of the arm's own context management, so rule A looks past
 * them. An arm that never compacted or cut keeps the plants in view; a builtin engine that never cut leaves no cut
 * entries; an engine that refuses to run ends the unit before the filler. A unit whose every invalid reason is one of
 * these is classified on the evidence (its context failures during the unit); any other reason (off the provider pin,
 * a changed engine, a harness error, no engine log, ...) keeps it invalid as before.
 */
export const CONSEQUENCE_REASONS: Array<[string, RegExp]> = [
	["missed filler target", FILLER_REASON],
	["the guard", /^filler stopped: /],
	["plants still in view", /^planted messages still in the raw window before the probes/],
	["no engine cut entries", /^the session file has no engine cut entries/],
	["engine refused to run", /^the context engine refused to run$/],
	["prompt handled without a run", /^prompt \S+ was handled without a run \(engine refusal\?\)$/],
	["model calls failing", /^model calls failing: /],
	["unit time limit", /^unit over its time limit: /],
	["replant target missed", /^only \d+ (cuts|compactions) before the replant \(needs \d+\)$/],
	["post-replant target missed", /^only \d+ (cuts|compactions) after the replant \(needs \d+\)$/],
	["replanted messages still in view", /^replanted messages still in the raw window before the probes/],
];

/** The two reasons unit.ts writes when Pi reported the engine refusing to run: evidence of a refused run in itself. */
const REFUSED_REASONS = /^the context engine refused to run$|^prompt \S+ was handled without a run \(engine refusal\?\)$/;

export const isConsequence = (reason: string) => CONSEQUENCE_REASONS.some(([, re]) => re.test(reason));

/** The probe field an arm failure sets on a probe that never ran. */
export const NOT_RUN = "not run: arm failure";

export interface ContextFailure {
	/** "compaction failed", "overflow not recovered", "refused run" or "failed cut". */
	kind: string;
	error: string;
	/** Rule B: the error is a provider refusal. */
	refusal: boolean;
}

/** Rule B: a 429, a 5xx, an upstream or idle timeout, or no response. */
export function isRefusal(error: string): boolean {
	const e = error.toLowerCase();
	if (/(?:^|:\s*|\b(?:http|status(?: ?code)?|error)\s*[:=]?\s*)(429|5\d\d)\b(?![ \t]*(?:tokens?|chars?|bytes?|lines?|entries|items?|steps?|files?|ms|s|sec|seconds?)\b)|"code"\s*:\s*"?(429|5\d\d)"?\b/.test(e)) return true;
	if (/rate.?limit|too many requests|overloaded|service unavailable|bad gateway|gateway timeout|internal server error/.test(e)) return true;
	if (/\b(upstream|idle)\b.*\btime(d)?[ -]?out\b|\btime(d)?[ -]?out\b.*\b(upstream|idle)\b|request timed out|timeout waiting/.test(e)) return true;
	// OpenRouter's bare "Provider returned error": the upstream failed with no status and no response (no content, no usage).
	// Also as the end of Pi's prefixed compaction error ("Context overflow recovery failed: Summarization failed: Provider returned error").
	if (/(^|:\s*)provider returned error\s*$/.test(e)) return true;
	// The connection failed: no response came. Since fixes-2 (review minor) "empty response", and "terminated" or "no
	// response" inside a longer message, no longer count: a summary the model left empty is the arm's own. As the whole
	// error, or the end of Pi's prefixed one ("Summarization failed: terminated"), they still do.
	if (/socket hang up|econnreset|econnrefused|fetch failed|network error|other side closed|typeerror: terminated|(^|:\s*)terminated\s*$|(^|:\s*)no response\s*$|no response from (the )?(provider|upstream|server)/.test(e)) return true;
	return false;
}

const failure = (kind: string, error: string): ContextFailure => ({ kind, error, refusal: isRefusal(error) });

/** Stock: every compaction that ended with an error, in order. */
export function compactionFailures(steps: Array<Pick<StepRecord, "compactions">>): ContextFailure[] {
	return steps.flatMap((s) => (s.compactions ?? []).filter((c) => !c.ok && c.error !== undefined).map((c) => failure("compaction failed", String(c.error))));
}

/**
 * Candidate (builtin engine): the failures its engine.log reports, in order. `symmetric` (decision version 4, rule A made
 * symmetric) adds a request the engine let through that the provider refused as too long (the engine's own
 * classification: "provider error (context-overflow; ..." or "(combined-output-caused; ..."), and any planner error. The
 * guard (rule C) counts as before: it never passes `symmetric`.
 *
 * The agent can append to its engine.log (fixes-4, the reviewer's judgement call 4; src/evidence.ts covers earlier
 * bytes only). One line here is enough to count a failure, so keep what a failure does one-sided: it only makes the
 * arm that wrote it fail (an arm failure scores that unit's probes as misses), never the other arm, and never a gain.
 * Stock's failures come from Pi's events, which the agent cannot write. test/fixes-4.test.ts keeps it so.
 */
export function engineFailures(engineLog: string, symmetric = false): ContextFailure[] {
	const out: ContextFailure[] = [];
	for (const raw of engineLog.split("\n")) {
		const l = parseLogLine(raw);
		if (!l) continue;
		if (l.text.startsWith("overflow retry budget exhausted")) out.push({ kind: "overflow not recovered", error: l.text, refusal: false });
		else if (l.text.startsWith("context_with_system error:")) out.push({ kind: "failed cut", error: l.text.split("\n")[0].slice(0, 200), refusal: false });
		else if (/^PENpi: .*do not fit this model's input budget/.test(l.text) || /refusing to run/.test(l.text)) out.push({ kind: "refused run", error: l.text.slice(0, 200), refusal: false });
		else if (symmetric && /^provider error \((context-overflow|combined-output-caused);/.test(l.text)) out.push({ kind: "refused as too long", error: l.text.slice(0, 200), refusal: false });
		// The engine's own planner failures (fixes-3, review minor: not any line that mentions a planner and an error, such
		// as a stack trace through planner.ts). The planner hook's exceptions are "context_with_system error" (a failed cut).
		else if (symmetric && /^planner error\b/i.test(l.text)) out.push({ kind: "planner error", error: l.text.split("\n")[0].slice(0, 200), refusal: false });
	}
	return out;
}

/**
 * A provider's refusal of a request as too long, in Pi's error text (Pi's own overflow patterns, and HTTP 413, which Pi
 * 1.4.0 treats as an overflow: a 413 that leads the text or follows HTTP, status, code or error, not any number 413).
 */
export const TOO_LONG = /context[ _-]?length|maximum context|context window|prompt is too long|too many (input )?tokens|context_length_exceeded|request entity too large|payload too large|^\s*413\b|\b(?:HTTP|status(?: ?code)?|code|error)\W{0,3}413\b|exceeds? the (model'?s )?(maximum|context)/i;

/**
 * Stock (decision version 4, rule A made symmetric, the review's note on proposal 3): every request Pi let through
 * that the provider refused as too long, from the steps' error messages.
 */
export function stockTooLong(steps: Array<{ errors?: string[] }>): ContextFailure[] {
	return steps.flatMap((s) => (s.errors ?? []).filter((e) => TOO_LONG.test(e)).map((e) => ({ kind: "refused as too long", error: e.slice(0, 200), refusal: false })));
}

/** The failures of the arm's context management in a unit: compactions for stock, the engine's own report otherwise. */
export function contextFailures(engineArm: boolean, steps: Array<Pick<StepRecord, "compactions"> & { errors?: string[] }>, engineLog: string | undefined, symmetric = false): ContextFailure[] {
	if (engineArm) return engineFailures(engineLog ?? "", symmetric);
	return symmetric ? [...compactionFailures(steps), ...stockTooLong(steps)] : compactionFailures(steps);
}

/** The words of the guard's reason: "10 failed compactions" (stock) or "10 context failures" (engine). */
export const guardReason = (n: number, engineArm: boolean) => `${GUARD_REASON} ${n} ${engineArm ? "context failures" : "failed compactions"}`;

/**
 * Rule C in the filler loop: runs `steps` until the event target is met (or until `fixedSteps` steps have run, when
 * matched fixed filler length is configured) or the arm's context management has failed `limit` times. Returns the
 * steps run and, when the guard ended the filler, its reason.
 */
export async function runFiller<S>(opts: {
	steps: S[];
	target: number;
	events: () => number;
	failures: () => number;
	run: (step: S) => Promise<void>;
	limit?: number;
	engineArm: boolean;
	fixedSteps?: number;
}): Promise<{ stepsRun: number; stoppedBy?: string }> {
	const limit = opts.limit ?? GUARD_FAILURES;
	let stepsRun = 0;
	for (const step of opts.steps) {
		if (opts.fixedSteps !== undefined) {
			if (stepsRun >= opts.fixedSteps) break;
		} else if (opts.events() >= opts.target) {
			break;
		}
		const failed = opts.failures();
		if (failed >= limit) return { stepsRun, stoppedBy: guardReason(failed, opts.engineArm) };
		await opts.run(step);
		stepsRun++;
	}
	const failed = opts.failures();
	if ((opts.fixedSteps !== undefined ? stepsRun < opts.fixedSteps : opts.events() < opts.target) && failed >= limit)
		return { stepsRun, stoppedBy: guardReason(failed, opts.engineArm) };
	return { stepsRun };
}

/**
 * Execute pre-replant and post-replant filler phases with optional matched fixed step counts so stock and candidate
 * execute identical lengths across both phases while still checking `replantAfterEvents` before replanting.
 */
export async function runReplantFiller<S>(opts: {
	steps: S[];
	target: number;
	replantAfterEvents: number;
	minPostEvents?: number;
	events: () => number;
	failures: () => number;
	run: (step: S) => Promise<void>;
	onReplant: (atEvents: number, preStepsRun: number) => Promise<void>;
	limit?: number;
	engineArm: boolean;
	fixedPreSteps?: number;
	fixedPostSteps?: number;
}): Promise<{
	preStepsRun: number;
	postStepsRun: number;
	stepsRun: number;
	preEvents: number;
	postEvents: number;
	replanted: boolean;
	replantShortfall?: string;
	stoppedBy?: string;
}> {
	const pre = await runFiller({
		steps: opts.steps,
		target: Math.min(opts.replantAfterEvents, opts.target),
		events: opts.events,
		failures: opts.failures,
		run: opts.run,
		limit: opts.limit,
		engineArm: opts.engineArm,
		fixedSteps: opts.fixedPreSteps,
	});
	const atEvents = opts.events();
	if (pre.stoppedBy) {
		return { preStepsRun: pre.stepsRun, postStepsRun: 0, stepsRun: pre.stepsRun, preEvents: atEvents, postEvents: 0, replanted: false, stoppedBy: pre.stoppedBy };
	}
	if (atEvents < opts.replantAfterEvents) {
		return {
			preStepsRun: pre.stepsRun,
			postStepsRun: 0,
			stepsRun: pre.stepsRun,
			preEvents: atEvents,
			postEvents: 0,
			replanted: false,
			replantShortfall: `only ${atEvents} ${opts.engineArm ? "cuts" : "compactions"} before the replant (needs ${opts.replantAfterEvents})`,
		};
	}
	await opts.onReplant(atEvents, pre.stepsRun);
	const post = await runFiller({
		steps: opts.steps.slice(pre.stepsRun),
		target: opts.target,
		events: opts.events,
		failures: opts.failures,
		run: opts.run,
		limit: opts.limit,
		engineArm: opts.engineArm,
		fixedSteps: opts.fixedPostSteps,
	});
	const endEvents = opts.events();
	const postEvents = Math.max(0, endEvents - atEvents);
	const minPost = opts.minPostEvents ?? (opts.replantAfterEvents > 0 ? Math.max(0, opts.target - opts.replantAfterEvents) : 0);
	const postShortfall =
		!post.stoppedBy && minPost > 0 && postEvents < minPost
			? `only ${postEvents} ${opts.engineArm ? "cuts" : "compactions"} after the replant (needs ${minPost})`
			: undefined;
	return {
		preStepsRun: pre.stepsRun,
		postStepsRun: post.stepsRun,
		stepsRun: pre.stepsRun + post.stepsRun,
		preEvents: atEvents,
		postEvents,
		replanted: true,
		...(postShortfall ? { replantShortfall: postShortfall } : {}),
		...(post.stoppedBy ? { stoppedBy: post.stoppedBy } : {}),
	};
}

/** A probe that never ran because of an arm failure: a miss (fact) or a failure, every rule broken (task). */
export function notRunProbe(p: FactProbe | TaskProbe): ProbeResult {
	const metrics = {
		requests: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, reasoning: 0, cost: 0 },
		summaryUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, reasoning: 0, cost: 0 },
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
		recalls: [],
		cuts: 0,
		compactions: 0,
		notices: 0,
		notesWrites: 0,
		errors: [],
		timedOut: false,
		requestedTools: [],
		notesReadable: false,
		notRun: NOT_RUN,
	};
	if (p.type === "task") {
		const t = p as TaskProbe;
		return {
			...metrics,
			id: t.id,
			type: "task",
			template: t.template,
			tiedConstraint: t.tiedConstraint,
			reply: "",
			score: { moduleFound: false, hiddenPassed: 0, hiddenTotal: 0, repoTestsPassed: false, repoTestsDetail: NOT_RUN, success: false, added: [], modified: [], constraints: [], tiedOk: false, allOk: false },
		} as unknown as TaskProbeResult;
	}
	const f = p as FactProbe;
	return {
		...metrics,
		id: f.id,
		type: "fact",
		factId: f.factId,
		kind: f.kind,
		expected: f.expected,
		reply: "",
		score: { exact: false, normalized: false, unknown: false, formatOk: false },
		notesHadAnswer: false,
		answeredFromNotes: false,
	} as unknown as FactProbeResult;
}

export interface ArmFailureEvidence {
	steps: Array<Pick<StepRecord, "compactions"> & { errors?: string[] }>;
	engineLog?: string;
}

/** A stored unit's evidence: its result's steps and its engine.log. */
export const storedEvidence = (runDir: string) => (u: UnitResult): ArmFailureEvidence => {
	const dir = join(runDir, "units", u.arm, u.session);
	const steps = (u as { steps?: Array<Pick<StepRecord, "compactions"> & { errors?: string[] }> }).steps ?? [];
	const log = join(dir, "engine.log");
	return { steps, engineLog: existsSync(log) ? readFileSync(log, "utf8") : undefined };
};

/**
 * Applies rules A and B to every unit of a run: returns the units as version 3 counts them, and one line per unit it
 * looked at (an arm failure, infrastructure, or a filler that ran short). A unit is looked at when its every invalid
 * reason is a missed filler target, the guard, or another consequence of a context failure (CONSEQUENCE_REASONS, review
 * R1); any other reason keeps it invalid as before. It is then classified on the evidence: the arm's context failures
 * during the unit, and an engine refusal Pi reported (the unit's own reason) as a refused run. `probesOf` gives the
 * session's probes from the task set.
 */
export function armFailures(
	units: UnitResult[],
	evidenceOf: (u: UnitResult) => ArmFailureEvidence,
	probesOf: (session: string) => Array<FactProbe | TaskProbe> | undefined,
	opts: { symmetric?: boolean } = {},
): { units: UnitResult[]; armFailures: string[]; notes: string[] } {
	const armLines: string[] = [];
	const notes: string[] = [];
	const out = units.map((u) => {
		if (u.valid || !u.invalidReasons.length || !u.invalidReasons.every(isConsequence)) return u;
		const ev = evidenceOf(u);
		const fs = contextFailures(!!u.engine, ev.steps, ev.engineLog, opts.symmetric);
		// An engine refusal Pi reported is evidence of a refused run, for an engine arm only.
		if (u.engine && !fs.some((f) => f.kind === "refused run")) for (const r of u.invalidReasons.filter((x) => REFUSED_REASONS.test(x))) fs.push({ kind: "refused run", error: r, refusal: false });
		const own = fs.filter((f) => !f.refusal);
		const why = u.invalidReasons.join("; ");
		if (!fs.length) {
			notes.push(`${u.arm}/${u.session}: still invalid, the filler ran short with no failure (${why}): the pair is dropped`);
			return u;
		}
		if (!own.length) {
			notes.push(`${u.arm}/${u.session}: still invalid, infrastructure (${why}; ${fs.length} failures, every one a provider refusal): the pair is dropped`);
			return u;
		}
		const probes = probesOf(u.session);
		if (!probes) {
			notes.push(`${u.arm}/${u.session}: still invalid (session not in the task set, its probes cannot be scored)`);
			return u;
		}
		const kinds = new Map<string, number>();
		for (const f of own) kinds.set(`${f.kind}: ${f.error.slice(0, 160)}`, (kinds.get(`${f.kind}: ${f.error.slice(0, 160)}`) ?? 0) + 1);
		const list = [...kinds].map(([k, n]) => `${n} x ${k}`).join("; ");
		armLines.push(`${u.arm}/${u.session}: ${why}; ${own.length} of ${fs.length} failures the arm's own (${list}): kept, ${probes.length} probes scored as misses or failures`);
		const ran = new Set(u.probes.map((p) => p.id));
		return { ...u, valid: true, invalidReasons: [], armFailure: why, probes: [...u.probes.map((p) => (p.type === "fact" ? { ...p, score: { ...p.score, exact: false, normalized: false } } : { ...p, score: { ...p.score, success: false }, rulesBroken: "arm failure" })), ...probes.filter((p) => !ran.has(p.id)).map(notRunProbe)] } as UnitResult;
	});
	return { units: out, armFailures: armLines, notes };
}
