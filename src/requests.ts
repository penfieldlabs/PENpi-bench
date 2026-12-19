/**
 * What the proxy requests not matched by an assistant message were (R2: the stock breakdown).
 *
 * Why: the summarization gate counts every proxy request beyond the session's assistant messages as a possible
 * summarization request. That only shows the RC's "0" means something when the same method accounts for every such
 * request in stock: its compaction summaries, its split-turn prefix summaries, and their retries.
 *
 * From a unit's stored data, without request bodies (the proxy never stores them):
 * - billing.json: one row per proxy request (start, end, status, generation id when the response carried one);
 * - the session file: assistant messages (with the generation id Pi recorded as responseId) and compaction entries
 *   (their time, and whether the summary carries Pi's split-turn section).
 * Steps:
 * 1. A request whose generation id is an assistant message's responseId is that message's request.
 * 2. An assistant message without a responseId (an error or abort) is matched to the nearest remaining request
 *    starting within 3 s of it that did not complete normally (no generation id, a status other than 200, an aborted
 *    request, or a generation that did not finish with stop, tool calls or length); left over, it failed before reaching
 *    the proxy. Since fixes-2 (review minor) a completed request is never absorbed by an error message.
 * 3. Every remaining request is unmatched. Each goes to the first compaction recorded at or after its start. Within a
 *    compaction, failed requests (no generation id, or a status other than 200) are failed summary attempts that Pi
 *    retried. The completed ones are classified by the summarization prompt the proxy found in their body (fixes-2,
 *    review minor: by the markers, not by timing): the turn-prefix prompt is a turn-prefix summary, the history prompts
 *    (summarization, summary update) a history summary, a second one of a kind a repeated summary, and one with no
 *    summarization prompt "other". Units whose proxy did not scan bodies (runs before the markers) fall back to the order:
 *    a split-turn compaction's last completed request is its turn-prefix summary and the one before it the history
 *    summary (Pi runs them in that order); any further one is a repeated summary. An unmatched request after the last
 *    compaction is "other".
 * The categories sum to the unmatched requests, which equal proxy requests minus assistant messages plus the error
 * messages that had no request.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SUMMARY_KINDS } from "./markers.ts";
import { sessionFileOf } from "./rulesv4.ts";
import { parseJsonlSafe } from "./util.ts";

export interface UnmatchedBreakdown {
	proxyRequests: number;
	assistantMessages: number;
	/** Error or abort messages with no request at the proxy (the attempt failed before reaching it). */
	errorsWithoutRequest: number;
	/** Requests not matched by any assistant message. */
	unmatched: number;
	compactions: number;
	splitTurnCompactions: number;
	historySummaries: number;
	turnPrefixSummaries: number;
	/**
	 * Completed summary requests beyond history + turn prefix in one compaction: Pi repeated a summary after a failed
	 * attempt (on the release-gate run, stock s07 ran its history summary twice after the turn-prefix request hit 429s).
	 */
	retriedSummaries: number;
	/** Failed summary attempts (no generation id or an error status) that Pi retried. */
	failedSummaryAttempts: number;
	/** Unmatched requests after the last compaction, or (by markers) with no summarization prompt: not explained. */
	other: number;
	/** How the completed requests were told apart: by the proxy's body markers, or by their order (no markers recorded). */
	basis: "markers" | "timing";
}

export interface Row {
	startedAt: number;
	endedAt?: number;
	status?: number;
	generationId?: string;
	/** Set by the proxy from R4 on: the body was scanned, and these marker kinds were found (src/markers.ts). */
	scanned?: boolean;
	markers?: string[];
	step?: string;
	/** From the generation record: how it finished (stop, tool_calls, length, error, ...). */
	finishReason?: string | null;
	/** The agent aborted the request; the proxy aborted it upstream (fixes-2). */
	clientAborted?: boolean;
}

type Entry = { type: string; timestamp?: string; summary?: string; message?: { role: string; responseId?: string; timestamp?: number; stopReason?: string } };

/**
 * A request that completed normally: a response with an id, status 200, not aborted, and a generation record that
 * finished with stop, tool calls or length. A row with no generation record (OpenRouter's bare "Provider returned
 * error" answers 200 with an id it never records) or no finish is not known to have completed.
 */
const completed = (r: Row) => !!r.generationId && (r.status === undefined || r.status === 200) && !r.clientAborted && typeof r.finishReason === "string" && ["stop", "tool_calls", "length"].includes(r.finishReason);

const SPLIT_TURN = "**Turn Context (split turn):**";
const ERROR_MATCH_MS = 3000;

/** The breakdown for one unit directory, or undefined without a billing record or a session file. */
export function unmatchedBreakdown(unitDir: string): UnmatchedBreakdown | undefined {
	const d = readUnit(unitDir);
	return d && classify(d.rows, d.entries);
}

/** A unit's billing rows alone, without requiring a session file (used by timeouts.ts). */
export function readBillingRows(unitDir: string): Row[] | undefined {
	const billing = join(unitDir, "billing.json");
	if (!existsSync(billing)) return undefined;
	try {
		return (JSON.parse(readFileSync(billing, "utf8")) as { rows?: Row[] }).rows ?? [];
	} catch {
		return undefined;
	}
}

/** A unit's billing rows and session entries, or undefined when either is missing. */
export function readUnit(unitDir: string): { rows: Row[]; entries: Entry[] } | undefined {
	const rows = readBillingRows(unitDir);
	if (!rows) return undefined;
	const file = sessionFileOf(unitDir);
	if (!file) return undefined;
	const { entries } = parseJsonlSafe<Entry>(readFileSync(file, "utf8"));
	return { rows, entries };
}

/**
 * Steps 1 and 2 of the classification: the requests no assistant message accounts for (sorted by start), and the
 * error messages that had no request.
 */
export function unmatchedRows(rows: Row[], entries: Entry[]): { rows: Row[]; errorsWithoutRequest: number; assistantMessages: number } {
	const assistants = entries.flatMap((e) => (e.type === "message" && e.message?.role === "assistant" ? [e.message] : []));
	const ids = new Set(assistants.flatMap((m) => (m.responseId ? [m.responseId] : [])));
	let left = rows.filter((r) => !(r.generationId && ids.has(r.generationId))).sort((a, b) => a.startedAt - b.startedAt);
	let errorsWithoutRequest = 0;
	const isSummaryRow = (r: Row) => (r.markers ?? []).some((k) => SUMMARY_KINDS.includes(k));
	for (const m of assistants.filter((x) => !x.responseId && (x.stopReason === undefined || x.stopReason === "error" || x.stopReason === "aborted"))) {
		const t = m.timestamp ?? Number.NaN;
		let best = -1;
		let bestDist = Number.POSITIVE_INFINITY;
		left.forEach((r, i) => {
			if (completed(r) || isSummaryRow(r)) return;
			const end = r.endedAt ?? r.startedAt;
			if (t < r.startedAt - ERROR_MATCH_MS || t > end + ERROR_MATCH_MS) return;
			const d = t >= r.startedAt && t <= end ? 0 : Math.min(Math.abs(r.startedAt - t), Math.abs(end - t));
			if (d < bestDist) {
				bestDist = d;
				best = i;
			}
		});
		if (best < 0) errorsWithoutRequest++;
		else left = left.filter((_, i) => i !== best);
	}
	return { rows: left, errorsWithoutRequest, assistantMessages: assistants.length };
}

/** The classification itself, on billing rows and session entries (exported for tests). */
export function classify(rows: Row[], entries: Entry[]): UnmatchedBreakdown {
	const { rows: left, errorsWithoutRequest, assistantMessages } = unmatchedRows(rows, entries);
	const compactions = entries
		.filter((e) => e.type === "compaction")
		.map((e) => ({ at: Date.parse(e.timestamp ?? ""), split: (e.summary ?? "").includes(SPLIT_TURN), rows: [] as Row[] }))
		.sort((a, b) => a.at - b.at);
	let other = 0;
	for (const r of left) {
		const c = compactions.find((x) => x.at >= r.startedAt);
		if (c) c.rows.push(r);
		else other++;
	}
	const out = { historySummaries: 0, turnPrefixSummaries: 0, retriedSummaries: 0, failedSummaryAttempts: 0 };
	const basis: UnmatchedBreakdown["basis"] = rows.length > 0 && rows.every((r) => r.scanned === true) ? "markers" : "timing";
	const isFailed = (r: Row) => !r.generationId || (r.status !== undefined && r.status !== 200);
	for (const c of compactions) {
		const failed = c.rows.filter(isFailed).length;
		const done = c.rows.filter((r) => !isFailed(r));
		out.failedSummaryAttempts += failed;
		if (basis === "markers") {
			const prefix = done.filter((r) => r.markers?.includes("turn-prefix")).length;
			const history = done.filter((r) => !r.markers?.includes("turn-prefix") && r.markers?.some((m) => m === "summarization" || m === "summary-update" || m === "summary-system")).length;
			out.turnPrefixSummaries += Math.min(1, prefix);
			out.historySummaries += Math.min(1, history);
			out.retriedSummaries += Math.max(0, prefix - 1) + Math.max(0, history - 1);
			other += done.length - prefix - history;
			continue;
		}
		const expected = c.split ? 2 : 1;
		if (c.split) {
			out.turnPrefixSummaries += done.length >= 1 ? 1 : 0;
			out.historySummaries += done.length >= 2 ? 1 : 0;
		} else out.historySummaries += done.length >= 1 ? 1 : 0;
		out.retriedSummaries += Math.max(0, done.length - expected);
	}
	return {
		proxyRequests: rows.length,
		assistantMessages,
		errorsWithoutRequest,
		unmatched: left.length,
		compactions: compactions.length,
		splitTurnCompactions: compactions.filter((c) => c.split).length,
		...out,
		other,
		basis,
	};
}

export const BREAKDOWN_FIELDS = ["unmatched", "compactions", "splitTurnCompactions", "historySummaries", "turnPrefixSummaries", "retriedSummaries", "failedSummaryAttempts", "other", "errorsWithoutRequest"] as const;

/** Sums of the breakdown over units. */
export function sumBreakdowns(xs: UnmatchedBreakdown[]): Record<(typeof BREAKDOWN_FIELDS)[number] | "proxyRequests" | "assistantMessages", number> {
	const keys = ["proxyRequests", "assistantMessages", ...BREAKDOWN_FIELDS] as const;
	return Object.fromEntries(keys.map((k) => [k, xs.reduce((s, x) => s + x[k], 0)])) as Record<(typeof keys)[number], number>;
}

/**
 * Version 2's request evidence for one unit: the unmatched requests the summarization gate counts once the
 * allowlisted auxiliary kinds are set aside, the requests (matched or not) whose body carried a summarization prompt,
 * and whether the proxy scanned every body. recorded = false without a billing record or session file.
 */
export function requestEvidence(unitDir: string, auxiliaryKinds: string[]) {
	const d = readUnit(unitDir);
	if (!d) return { recorded: false, scanned: false, counted: 0, allowlisted: {}, summaryPrompts: {} };
	const bump = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);
	const summaryPrompts: Record<string, number> = {};
	for (const r of d.rows) for (const k of r.markers ?? []) if (SUMMARY_KINDS.includes(k)) bump(summaryPrompts, k);
	const allowlisted: Record<string, number> = {};
	let counted = 0;
	for (const r of unmatchedRows(d.rows, d.entries).rows) {
		const kind = (r.markers ?? []).find((k) => auxiliaryKinds.includes(k));
		if (kind) bump(allowlisted, kind);
		else counted++;
	}
	return { recorded: true, scanned: d.rows.every((r) => r.scanned === true), counted, allowlisted, summaryPrompts };
}

/**
 * Whether the unit's proxy scanned request bodies (the content check, decision version 2): the requests recorded and
 * how many were scanned. undefined without a billing record.
 */
export function bodyScan(unitDir: string): { requests: number; scanned: number } | undefined {
	const billing = join(unitDir, "billing.json");
	if (!existsSync(billing)) return undefined;
	const rows = (JSON.parse(readFileSync(billing, "utf8")) as { rows?: Row[] }).rows ?? [];
	return { requests: rows.length, scanned: rows.filter((r) => r.scanned === true).length };
}
