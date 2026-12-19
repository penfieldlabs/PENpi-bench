/**
 * Decision version 4 (docs/proposal-decision-v4.md, adopted in configs/decision-v4.json): the readings that change how
 * stored results count, applied when a summary is computed, so a run made before version 4 can be read under it too.
 * Each is switched on by its own key in the decision file; without the key nothing here runs and earlier readings are
 * unchanged.
 *
 *   scorer "strict"            (6)  an exact match needs an answer line, colon included; no such line = "no answer"
 *   moduleNotFound "not compliant" (5) a task whose module was not found is not compliant, in both readings
 *   clientErrors "arm failure" (4)  a probe whose final error is a 4xx other than 401 to 404, 408 and 429 is the arm's own
 *                                   failure: the unit stays valid and the probe scores a miss (timeouts.ts)
 *   armFailures "symmetric"    (3)  the candidate's own failures also include a provider refusal as too long and any
 *                                   planner error (armfail.ts)
 *   noisyBaseline              (2)  NOISY BASELINE flag: stock's recall against its earlier gate runs, and its compaction
 *                                   summaries' planted values
 *   fixedFloor                 (1)  a gate against the last passing candidate on the same task set, model and pin
 *   providerPinFlag, headline  (7)  two reported readings named in the gate
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type FactScore, hasToken, normalize } from "./score.ts";
import type { Normalizer, TaskSet } from "./taskgen.ts";
import type { FactProbeResult, TaskProbeResult, UnitResult } from "./unit.ts";
import { contentText, readJson, sha256File } from "./util.ts";

// ---- 6. the stricter scorer

/**
 * The value on the reply's last answer line: the word ANSWER in any case with the colon required, markdown variants
 * allowed (a heading, a quote or list mark, a numbered list mark, `**ANSWER:**`, `**Answer**:`, `*Answer*:`), as the reviews
 * of fixes-1 and fixes-2 ask. "ANSWER
 * value" (no colon) and "Answering ..." are not answer lines.
 */
export function extractAnswerStrict(text: string): string | undefined {
	// A numbered list mark ("1. ANSWER: v") and emphasis ("**ANSWER: v**", "**Answer**: v", "*Answer*: v", "_ANSWER_:")
	// are list and markdown variants allowed by METHODS.
	const matches = [...text.matchAll(/^[ \t>#-]*(?:(?:\d{1,3}[.)]|[*-])[ \t]+[ \t>#-]*)?(`?)(\*{1,3}|_{1,3})?ANSWER(\*{1,3}|_{1,3})?\:(\*{1,3}|_{1,3})?[ \t]*(.*?)[ \t]*$/gim)];
	if (matches.length === 0) return undefined;
	const [, tick, openMark, midMark, postMark, raw0] = matches[matches.length - 1];
	let raw = raw0;
	// "`ANSWER: value`": the closing backtick belongs to the line, not the value.
	const odd = (raw.match(/`/g)?.length ?? 0) % 2 === 1;
	if (tick && raw.endsWith("`") && odd) raw = raw.slice(0, -1).trim();
	// "**ANSWER: value**": when emphasis opened before ANSWER and was not closed before the value, strip the closing mark.
	if (openMark && !midMark && !postMark && raw.endsWith(openMark)) raw = raw.slice(0, -openMark.length).trim();
	return unwrap(raw);
}

function unwrap(value: string): string {
	let v = value.trim();
	for (let i = 0; i < 3; i++) {
		const m = /^(\*{1,3}|_{1,3}|[`"'])([\s\S]*)\1$/.exec(v);
		if (!m) break;
		v = m[2].trim();
	}
	return v.replace(/[.;,]$/, "").trim();
}

export interface StrictFactScore extends FactScore {
	/** No `ANSWER:` line: exact is false; normalized keeps the fallback (the value anywhere in the reply), reported. */
	noAnswer: boolean;
}

export function scoreFactStrict(reply: string, expected: string, kind: Normalizer): StrictFactScore {
	const answer = extractAnswerStrict(reply);
	if (answer === undefined) {
		// No substring fallback (review): the normalized reading finds the value only as a whole token.
		const found = hasToken(reply, expected) || (kind === "hex" && hasToken(reply, expected, true));
		return { formatOk: false, unknown: false, exact: false, normalized: found, noAnswer: true };
	}
	const unknown = /^(unknown|n\/a|none|not found)$/i.test(answer);
	return { answer, formatOk: true, unknown, exact: answer === expected, normalized: !unknown && normalize(answer, kind) === normalize(expected, kind), noAnswer: false };
}

/** Each fact's normalizer, from the task set. */
export function factNormalizers(taskset: TaskSet | undefined): (session: string, factId: string) => Normalizer | undefined {
	return (session, factId) => taskset?.sessions.find((s) => s.id === session)?.facts.find((f) => f.id === factId)?.normalize;
}

/**
 * Rescores every fact probe that ran with the strict scorer (before timeouts and arm failures, which then score their
 * probes as misses as before). A probe whose normalizer the task set does not give keeps its score and is counted.
 */
export function rescoreStrict(units: UnitResult[], normalizerOf: ReturnType<typeof factNormalizers>): { units: UnitResult[]; noAnswer: number; unscored: number } {
	let noAnswer = 0;
	let unscored = 0;
	const out = units.map((u) => ({
		...u,
		probes: u.probes.map((p) => {
			if (p.type !== "fact" || p.notRun) return p;
			const kind = normalizerOf(u.session, p.factId);
			if (!kind) {
				unscored++;
				return p;
			}
			const score = scoreFactStrict(p.reply ?? "", p.expected, kind);
			if (score.noAnswer && u.valid) noAnswer++;
			return { ...p, score } as FactProbeResult;
		}),
	}));
	return { units: out, noAnswer, unscored };
}

// ---- 5. a task whose module was not found is not compliant

/** Marks every task that ran but whose module was not found (compliance.ts counts it as not compliant). */
export function markNoModule(units: UnitResult[]): { units: UnitResult[]; count: number } {
	let count = 0;
	const out = units.map((u) => ({
		...u,
		probes: u.probes.map((p) => {
			if (p.type !== "task" || p.notRun || p.score.moduleFound) return p;
			if (u.valid) count++;
			return { ...p, noModule: true } as TaskProbeResult;
		}),
	}));
	return { units: out, count };
}

// ---- 4. client-side 4xx

/** The HTTP status of a probe's final error: its last billing row's status when it has one, else from the error text. */
export function errorStatus(error: string | undefined, rowStatus?: number): number | undefined {
	if (rowStatus !== undefined && rowStatus >= 400) return rowStatus;
	if (!error) return undefined;
	const m = /^\s*(\d{3})\b|"code"\s*:\s*(\d{3})\b|\bstatus(?: ?code)?\s*[:=]?\s*(\d{3})\b/i.exec(error);
	const s = m ? Number(m[1] ?? m[2] ?? m[3]) : undefined;
	return s !== undefined && s >= 400 && s < 600 ? s : undefined;
}

/**
 * A client-side 4xx: the arm's own request was wrong (413, too large, included). 401, 402 and 403 (key, credits,
 * account), 404 (model or route missing), 408 and 429 stay infrastructure (the review's note on proposal 4).
 */
export const isClientError = (status: number | undefined) => status !== undefined && status >= 400 && status < 500 && ![401, 402, 403, 404, 408, 429].includes(status);

// ---- 2. NOISY BASELINE: the planted values a stock compaction summary still holds

export interface SummaryValues {
	/** Compaction entries in the session file before the first probe. */
	compactions: number;
	/** Planted values (the session's facts) held verbatim by the last summary before the first probe; undefined: no compaction. */
	kept?: number;
	of: number;
	/**
	 * Why the session file's compactions before the first probe are not the ones the harness recorded from Pi's event
	 * stream (fixes-4, the reviewer's judgement call 4): the agent can append to its session file, so a line it added
	 * (a compaction entry of its own) would otherwise become the summary read here. Undefined: they match, or no record
	 * was given.
	 */
	unconfirmed?: string;
}

/** A compaction as the harness recorded it from Pi's event stream (src/collector.ts CompactionRecord). */
export interface RecordedCompaction {
	firstKeptEntryId?: string;
	summaryChars?: number;
}

/** A compaction entry of a session file: the fields the check below reads. */
export interface CompactionEntry {
	firstKeptEntryId?: string;
	summary?: string;
}

/**
 * The compactions the harness recorded for one unit, in Pi's order: every completed compaction of every step
 * (result.json). The objects are the unit's own, not copies (pack.ts adjusts their `summaryChars`).
 */
export function recordedCompactions(unit: unknown): RecordedCompaction[] {
	return ((unit as { steps?: Array<{ compactions?: Array<{ ok?: boolean } & RecordedCompaction> }> }).steps ?? []).flatMap((x) => x.compactions ?? []).filter((x) => x.ok);
}

/**
 * Whether a session file's n-th compaction entry is the n-th compaction Pi reported: the same first kept entry and a
 * summary of the recorded length. The one test of that match: summaryValues reads it, and pack.ts uses it to find the
 * entries whose recorded length it adjusts.
 */
export function isRecordedCompaction(r: RecordedCompaction | undefined, e: CompactionEntry): boolean {
	return r !== undefined && r.firstKeptEntryId === e.firstKeptEntryId && r.summaryChars === (e.summary ?? "").length;
}

/**
 * The compaction entries of a session file's text before the first probe's user message (any of the session's probe
 * prompts), in order: what version 4 reads. Lines after that are not parsed. summaryValues reads them here, and so
 * does pack.ts.
 */
export function compactionsBeforeProbes(text: string, probePrompts: Set<string>): CompactionEntry[] {
	const out: CompactionEntry[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let e: { type: string; message?: { role?: string; content?: unknown } } & CompactionEntry;
		try {
			e = JSON.parse(line) as { type: string; message?: { role?: string; content?: unknown } } & CompactionEntry;
		} catch {
			continue;
		}
		if (e.type === "message" && e.message?.role === "user" && probePrompts.has(contentText(e.message.content))) break;
		if (e.type === "compaction") out.push(e);
	}
	return out;
}

/** The unit's session file: prefers the file recorded in result.json's state.sessionFile (verified as a regular
 * non-symlink file inside sessions/), falling back to timestamped then sorted regular .jsonl files in sessions/. */
export function sessionFileOf(unitDir: string): string | undefined {
	const dir = join(unitDir, "sessions");
	if (!existsSync(dir)) return undefined;
	const isRegular = (p: string) => {
		try {
			return lstatSync(p).isFile();
		} catch {
			return false;
		}
	};
	const resultPath = join(unitDir, "result.json");
	if (existsSync(resultPath)) {
		try {
			const recorded = (readJson<{ state?: { sessionFile?: unknown } }>(resultPath)).state?.sessionFile;
			if (typeof recorded === "string" && recorded.endsWith(".jsonl")) {
				const candidate = join(dir, basename(recorded));
				if (isRegular(candidate)) return candidate;
			}
		} catch {}
	}
	const regular = readdirSync(dir)
		.filter((x) => x.endsWith(".jsonl") && isRegular(join(dir, x)))
		.sort();
	const stamped = regular.find((x) => /^\d{4}-\d{2}-\d{2}T.*\.jsonl$/.test(x));
	const f = stamped ?? regular[0];
	return f ? join(dir, f) : undefined;
}

/**
 * For one stock unit: how many of the session's planted values the compaction summary in force when the probes start
 * holds verbatim. The summary in force is the last `compaction` entry before the first probe's user message (any of the
 * session's probe prompts).
 */
export function summaryValues(sessionFile: string | undefined, values: string[], probePrompts: Set<string>, recorded?: RecordedCompaction[]): SummaryValues {
	if (!sessionFile || !existsSync(sessionFile)) return { compactions: 0, of: values.length };
	const r = summaryReading(readFileSync(sessionFile, "utf8"), values, probePrompts, recorded);
	return { compactions: r.compactions, kept: r.held?.length, of: values.length, ...(r.unconfirmed ? { unconfirmed: r.unconfirmed } : {}) };
}

/**
 * Version 4's reading of one session file's text, in full: the compaction entries before the probes, whether they are
 * the ones Pi reported (the first one that is not, as `unconfirmed`), and which of the planted values the summary in
 * force holds (undefined: no compaction). summaryValues gives its counts; pack.ts compares it on the stored and the
 * packed copy (fixes-6, the review's C1).
 */
export function summaryReading(text: string, values: string[], probePrompts: Set<string>, recorded?: RecordedCompaction[]): { compactions: number; held?: string[]; unconfirmed?: string } {
	let compactions = 0;
	let last: string | undefined;
	let unconfirmed: string | undefined;
	for (const e of compactionsBeforeProbes(text, probePrompts)) {
		// The n-th compaction entry must be the n-th compaction Pi reported (its first kept entry and summary length).
		const r = recorded?.[compactions];
		if (recorded && !unconfirmed && !isRecordedCompaction(r, e))
			unconfirmed = `compaction entry ${compactions + 1} before the probes is not the one Pi reported${r ? "" : ` (Pi reported ${recorded.length})`}`;
		compactions++;
		last = e.summary ?? "";
	}
	// Whole tokens only (fixes-3, review minor): a short value such as "91.76" inside "191.765" is not held.
	return { compactions, ...(last === undefined ? {} : { held: values.filter((v) => hasToken(last!, v)) }), ...(unconfirmed ? { unconfirmed } : {}) };
}

// ---- 1 and 2: earlier runs named in the decision file

export interface NamedRun {
	/** The run's folder name. */
	run: string;
	/** sha256 of its summary.json as named in the decision file. */
	summarySha256: string;
}

/**
 * Finds a named run under `root` and checks it is the one named: its summary.json's sha256, or (a floor reference since
 * fixes-3, review note on v4) the digest of everything a reading of it reads (`inputsSha256`, readingInputsSha256).
 */
export function locateRun(root: string, r: { run: string; summarySha256?: string; inputsSha256?: string }): { dir?: string; problem?: string } {
	const dir = join(root, r.run);
	if (r.inputsSha256) {
		if (!existsSync(join(dir, "run.json")) || !existsSync(join(dir, "units"))) return { problem: `${r.run}: not found under ${root} (no run.json and units/)` };
		const sha = readingInputsSha256(dir);
		if (sha !== r.inputsSha256) return { problem: `${r.run}: its run.json and units/ hash to ${sha.slice(0, 12)}, not the inputs named (${r.inputsSha256.slice(0, 12)})` };
		return { dir };
	}
	const summary = join(dir, "summary.json");
	if (!existsSync(summary)) return { problem: `${r.run}: not found under ${root} (no summary.json)` };
	const sha = sha256File(summary);
	if (sha !== r.summarySha256) return { problem: `${r.run}: summary.json sha256 ${sha.slice(0, 12)} is not the one named (${String(r.summarySha256).slice(0, 12)})` };
	return { dir };
}

/**
 * The digest of what a reading of a stored run reads (fixes-3, the review's note on v4: a summary.json's sha256 does
 * not pin a reading that recomputes from the raw files): run.json and every file under units/ (results, billing
 * records, session files, engine logs, event logs), as sorted "path NUL sha256" lines. The bench's own files (the task
 * set, the decision) are pinned by their own hashes.
 */
export function readingInputsSha256(runDir: string): string {
	const rows: string[] = [`run.json\0${sha256File(join(runDir, "run.json"))}\n`];
	const walk = (dir: string, rel: string) => {
		for (const name of readdirSync(dir).sort()) {
			const p = join(dir, name);
			const r = `${rel}/${name}`;
			const st = statSync(p);
			if (st.isDirectory()) walk(p, r);
			else if (st.isFile()) rows.push(`${r}\0${sha256File(p)}\n`);
		}
	};
	walk(join(runDir, "units"), "units");
	return createHash("sha256").update(rows.sort().join("")).digest("hex");
}

/**
 * What makes two runs comparable for the fixed floor: task set, model and provider pin. The model is the one the gate's
 * arms ran (`arms`: the treatment's and the baseline's ids; fixes-3, review minor: not the "primary" role, which a gate
 * at another thinking level does not use), from each run's arms and roles; "primary" when run.json names no arms.
 */
export function comparability(a: Record<string, unknown>, b: Record<string, unknown>, arms: string[] = []): string[] {
	const role = (x: Record<string, unknown>) => {
		const roles = x.roles as Record<string, { model?: string; thinking?: string }> | undefined;
		const list = (x.arms as Array<{ id?: string; modelRole?: string }> | undefined) ?? [];
		const names = arms.map((id) => list.find((y) => y.id === id)?.modelRole).filter((r): r is string => !!r);
		const used = names.length ? [...new Set(names)] : ["primary"];
		return used.map((n) => `${roles?.[n]?.model ?? "?"} thinking ${roles?.[n]?.thinking ?? "?"}`).join(", ");
	};
	const pin = (x: Record<string, unknown>) => (x.billing as { provider?: string } | undefined)?.provider ?? "none";
	const out: string[] = [];
	if (a.tasksetSha256 !== b.tasksetSha256) out.push(`task set differs (${String(a.tasksetSha256).slice(0, 12)} vs ${String(b.tasksetSha256).slice(0, 12)})`);
	if (role(a) !== role(b)) out.push(`model differs (${role(a)} vs ${role(b)})`);
	if (pin(a) !== pin(b)) out.push(`provider pin differs (${pin(a)} vs ${pin(b)})`);
	return out;
}

/** The task set a run names in its run.json, when the file's hash matches. */
export function runTaskset(runInfo: Record<string, unknown>, benchRoot: string): TaskSet | undefined {
	const path = typeof runInfo.taskset === "string" ? join(benchRoot, runInfo.taskset) : undefined;
	if (!path || !existsSync(path) || (runInfo.tasksetSha256 && sha256File(path) !== runInfo.tasksetSha256)) return undefined;
	return readJson<TaskSet>(path);
}
