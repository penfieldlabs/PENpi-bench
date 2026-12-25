/**
 * R4 (decision version 2): timeouts by cause.
 *
 * Under the frozen rules a probe without a usable final response (a timeout, a provider error, an abort, no request)
 * makes its unit invalid and drops the pair. Version 2 tells the causes apart:
 * - model-side, the arm's own: the probe timed out while the model was still generating, i.e. its last request had
 *   received a response (the proxy saw a generation id, which arrives with the first streamed chunk) and was still open
 *   when the probe timed out (fixes-2: the agent aborted it, or it ended after the step, or within 2 s before); or
 *   (fixes-3, the review's reading of fixes-2) its last request had finished and the time went to a tool the model had
 *   started, such as an endless `node --test`, still running at the timeout (from the unit's events.jsonl; without it,
 *   the step's last model response asked for a tool). The probe scores a miss (fact) or a failure (task) for that arm,
 *   and the unit stays valid;
 * - infrastructure: a provider error, an abort that was not the timeout, no request, a timeout whose last request
 *   received nothing, or a timeout after the last request had finished with no tool running (a stall on the harness
 *   side). The unit stays invalid and the pair is dropped, as before.
 * Filler timeouts are not touched: they stay a D15 outcome, and a unit that missed its filler target stays invalid.
 * Only a unit whose every invalid reason is the probe reason, and whose every such probe is model-side, changes.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readBillingRows, type Row } from "./requests.ts";
import { errorStatus, isClientError } from "./rulesv4.ts";
import type { UnitResult } from "./unit.ts";

/** The invalid reason unit.ts writes for probes without a usable final response. */
export const PROBE_REASON = "probes without a usable final response";

type Probe = UnitResult["probes"][number];

export interface ProbeCause {
	probe: string;
	/** "client error" (decision version 4): a 4xx other than 401, 403, 408 and 429; the arm's own failure. */
	cause: "model-side" | "infrastructure" | "client error";
	why: string;
}

/** The probes unit.ts counts as broken (the same test). */
export function brokenProbes(u: UnitResult): Probe[] {
	return u.probes.filter((p) => p.timedOut || p.finalStopReason === "error" || p.finalStopReason === "aborted" || p.requests === 0);
}

/** A last request that ended this long before the probe's step ended had finished: the model was no longer generating. */
export const STILL_OPEN_MS = 2000;

/** One top-level tool run of a step (from events.jsonl): start, end (absent: still running when the log ended), name. */
export interface ToolSpan {
	name: string;
	start: number;
	end?: number;
}

/** The top-level tool runs of each step of a stored unit, from its events.jsonl; undefined without the file. */
export function toolSpans(unitDir: string): Map<string, ToolSpan[]> | undefined {
	const file = join(unitDir, "events.jsonl");
	if (!existsSync(file)) return undefined;
	const out = new Map<string, ToolSpan[]>();
	const open = new Map<string, ToolSpan>();
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.includes('"tool_execution_')) continue;
		let e: { t?: number; step?: string; rec?: { type?: string; toolCallId?: string; toolName?: string; parentToolCallId?: string } };
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		const r = e.rec;
		if (!r || r.parentToolCallId || !e.step || e.t === undefined || !r.toolCallId) continue;
		if (r.type === "tool_execution_start") {
			const span: ToolSpan = { name: String(r.toolName ?? "?"), start: e.t };
			open.set(r.toolCallId, span);
			out.set(e.step, [...(out.get(e.step) ?? []), span]);
		} else if (r.type === "tool_execution_end") {
			const span = open.get(r.toolCallId);
			if (span) span.end = e.t;
		}
	}
	return out;
}

/**
 * Why one broken probe gave no usable final response, from its billing rows (attributed to the probe's step).
 * `stepEnd`: when the probe's step ended (the timeout), from the unit's steps. `tools`: the step's tool runs
 * (events.jsonl); `lastStop`: the stop reason of the step's last model response (used when the tool runs are unknown).
 */
export function probeCause(p: Probe, rows: Row[], clientErrors = false, stepEnd?: number, tools?: ToolSpan[], lastStop?: string): ProbeCause {
	if (p.requests === 0) return { probe: p.id, cause: "infrastructure", why: "no request" };
	if (clientErrors && !p.timedOut && p.finalStopReason === "error") {
		const last = rows.filter((r) => r.step === p.id).sort((a, b) => a.startedAt - b.startedAt).at(-1);
		const error = p.errors?.at(-1);
		const status = errorStatus(error, last?.status);
		if (isClientError(status)) return { probe: p.id, cause: "client error", why: `client error ${status}: ${(error ?? "").slice(0, 120)}` };
	}
	if (!p.timedOut) return { probe: p.id, cause: "infrastructure", why: p.finalStopReason === "error" ? "provider error" : `ended ${p.finalStopReason ?? "without a response"}` };
	const last = rows.filter((r) => r.step === p.id).sort((a, b) => a.startedAt - b.startedAt).at(-1);
	if (last?.generationId && (last.status === undefined || last.status === 200)) {
		const finishedEarly = last.endedAt !== undefined && stepEnd !== undefined && last.endedAt < stepEnd - STILL_OPEN_MS;
		// When the last request ended well before the timeout, check whether an agent-started tool ran to the deadline
		// before falling back to `clientAborted` (an early-closed HTTP 200 generation can carry a stale `clientAborted`
		// flag from client stream teardown even though the generation finished and a tool consumed the remaining budget).
		const running = finishedEarly
			? tools
				? tools.filter((t) => t.start >= last.endedAt! - STILL_OPEN_MS && (t.end === undefined || t.end >= stepEnd! - STILL_OPEN_MS))
				: lastStop === "toolUse"
					? [{ name: "a tool (its last response asked for one)", start: last.endedAt! }]
					: []
			: [];
		if (finishedEarly && running.length) {
			const after = ((stepEnd! - last.endedAt!) / 1000).toFixed(0);
			return { probe: p.id, cause: "model-side", why: `timed out in a tool the model started (${running.map((t) => t.name).join(", ")}), ${after} s after its last request had finished: the arm's own` };
		}
		const finishedCleanly = typeof last.finishReason === "string" && ["stop", "tool_calls", "length"].includes(last.finishReason);
		const open = !finishedEarly || (Boolean(last.clientAborted) && !finishedCleanly);
		if (open) return { probe: p.id, cause: "model-side", why: "timed out still generating (its last request had a response and was still open)" };
		const after = ((stepEnd! - last.endedAt!) / 1000).toFixed(0);
		return { probe: p.id, cause: "infrastructure", why: `timed out ${after} s after its last request had finished, with no tool running: a stall on the harness side` };
	}
	return { probe: p.id, cause: "infrastructure", why: last ? "timed out with no response to its last request" : "timed out with no request recorded" };
}

/** The probe scored as a miss (fact) or a failure with every rule broken (task): what a model-side timeout counts as. */
function scoredAsMiss(p: Probe): Probe {
	if (p.type === "fact") return { ...p, score: { ...p.score, exact: false, normalized: false } };
	return { ...p, score: { ...p.score, success: false }, rulesBroken: "timed out" };
}

/**
 * Applies version 2's timeout rule to every unit of a run: returns the units as version 2 counts them and one note per
 * unit it looked at (kept, or still invalid and why). `rowsOf` reads a unit's billing rows (default: its billing.json).
 */
export function timeoutsByCause(
	units: UnitResult[],
	rowsOf: (u: UnitResult) => Row[] | undefined,
	opts: { clientErrors?: boolean; toolsOf?: (u: UnitResult) => Map<string, ToolSpan[]> | undefined } = {},
): { units: UnitResult[]; notes: string[] } {
	const notes: string[] = [];
	const out = units.map((u) => {
		if (u.valid || !u.invalidReasons.length || !u.invalidReasons.every((r) => r.startsWith(PROBE_REASON))) return u;
		const rows = rowsOf(u);
		if (!rows) {
			notes.push(`${u.arm}/${u.session}: still invalid (no billing record to tell the causes apart)`);
			return u;
		}
		const ends = new Map((u.steps ?? []).map((s) => [s.id, s.endedAt]));
		const lastStops = new Map((u.steps ?? []).map((s) => [s.id, (s as { turns?: Array<{ stop: string }> }).turns?.at(-1)?.stop]));
		const tools = opts.toolsOf?.(u);
		const causes = brokenProbes(u).map((p) => probeCause(p, rows, opts.clientErrors, ends.get(p.id), tools ? (tools.get(p.id) ?? []) : undefined, lastStops.get(p.id)));
		const list = causes.map((c) => `${c.probe} ${c.why}`).join("; ");
		if (!causes.length || causes.some((c) => c.cause === "infrastructure")) {
			notes.push(`${u.arm}/${u.session}: still invalid, infrastructure (${list}): the pair is dropped`);
			return u;
		}
		const kinds = [...new Set(causes.map((c) => (c.cause === "client error" ? "arm failure, client error (version 4)" : "model-side")))].join(" and ");
		notes.push(`${u.arm}/${u.session}: kept, ${kinds} (${list}): scored as a miss or a failure`);
		const ids = new Set(causes.map((c) => c.probe));
		return { ...u, valid: true, invalidReasons: [], probes: u.probes.map((p) => (ids.has(p.id) ? scoredAsMiss(p) : p)) } as UnitResult;
	});
	return { units: out, notes };
}

/** The billing rows of a stored unit. */
export const storedRows = (runDir: string) => (u: UnitResult) => readBillingRows(join(runDir, "units", u.arm, u.session));

/** The tool runs of a stored unit's steps. */
export const storedTools = (runDir: string) => (u: UnitResult) => toolSpans(join(runDir, "units", u.arm, u.session));
