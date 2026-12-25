/**
 * Treatment report: the engine-specific evidence behind a run's ship gate. Reads a run directory and
 * writes <run>/report.md and <run>/report.json: the engine's silent-truncation warnings (verbatim) and
 * truncated-looking turns no warning names, the token-calibration ratio per unit, the pin-size
 * distribution and pointering decisions, replayed reasoning and length stops (replay.ts), per-unit facts
 * (cost, thinking, engine sha), the ship gate from the decision file, and the compliance contingency.
 * Reads files only; it never starts Pi or calls a provider.
 *
 *   node src/cli.ts report <run-dir> [--treatment <arm>] [--decision <file>] [--baseline-run <dir>] [--out <name>]
 *
 * The treatment defaults to the decision file's shipGate.treatment; the decision, to the one the run pinned (run.json).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { engineTelemetry } from "./collector.ts";
import { type LogLine, parseEngineLog, type WarningLine } from "./enginelog.ts";
import { complianceGate, compliant } from "./compliance.ts";
import { type DecisionFile, loadDecision } from "./config.ts";
import { fmtProp, newcombe, zFor } from "./stats.ts";
import { renderReplay, replayRun } from "./replay.ts";
import { type ArmSummary, buildTrees, loadResults, pinnedDecisionPath, prepareArms, REPORT_ONLY_VERDICT, summarizeRun, summaryWriteProblem } from "./summarize.ts";
import type { TaskProbeResult, UnitResult } from "./unit.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// engine.log parsing lives in enginelog.ts; re-exported for the tests.
export { parseLogLine, parseCut, parsePin, parsePinDecision, parseWarning, parseEngineLog } from "./enginelog.ts";
export type { LogLine, CutLine, PinLine, WarningKind, WarningLine, ParsedLog } from "./enginelog.ts";

// ---------------------------------------------------------------- events.jsonl

export interface Turn {
	/** 1-based index among assistant messages (the engine's "turn"). */
	n: number;
	at: number;
	stopReason: string;
	/** Prompt tokens the provider reported (input + cacheRead + cacheWrite). */
	reported: number;
	output: number;
	reasoning: number;
	/** Visible output (text and tool calls), estimated tokens. */
	visibleOut: number;
	/** Tokens appended since the previous assistant message (tool results, user messages), estimated at 4 chars per token. */
	appended: number;
	/** The engine's telemetry for the request that produced this turn. */
	req?: { cuts: number; msgs: number; pin?: number };
}

const charsOf = (content: unknown): number => {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const c of content as Array<Record<string, unknown>>) {
		if (c.type === "text" && typeof c.text === "string") n += c.text.length;
		else if (c.type === "toolCall") n += String(c.name ?? "").length + JSON.stringify(c.arguments ?? {}).length;
	}
	return n;
};

export function parseEvents(text: string): { turns: Turn[]; requests: Array<{ at: number; cuts: number; msgs: number; pin?: number }> } {
	const turns: Turn[] = [];
	const requests: Array<{ at: number; cuts: number; msgs: number; pin?: number }> = [];
	let appendedChars = 0;
	let lastReq: { cuts: number; msgs: number; pin?: number } | undefined;
	for (const line of text.split("\n")) {
		if (!line) continue;
		let r: { t?: number; rec?: Record<string, unknown> };
		try {
			r = JSON.parse(line);
		} catch {
			continue;
		}
		const rec = r.rec;
		if (!rec) continue;
		if (rec.type === "extension_ui_request" && rec.method === "setStatus") {
			const s = engineTelemetry<{ k?: string; cuts?: number; msgs?: number; pin?: number }>(rec.statusKey, rec.statusText);
			if (s) {
				lastReq = { cuts: s.cuts ?? 0, msgs: s.msgs ?? 0, ...(typeof s.pin === "number" ? { pin: s.pin } : {}) };
				requests.push({ at: r.t ?? 0, ...lastReq });
			}
			continue;
		}
		if (rec.type !== "message_end") continue;
		const m = rec.message as { role?: string; content?: unknown; usage?: Record<string, number>; stopReason?: string; timestamp?: number } | undefined;
		if (!m) continue;
		if (m.role === "toolResult" || m.role === "user") appendedChars += charsOf(m.content);
		if (m.role !== "assistant") continue;
		const u = m.usage ?? {};
		const visible = Math.round(charsOf(m.content) / 4);
		turns.push({
			n: turns.length + 1,
			at: m.timestamp ?? r.t ?? 0,
			stopReason: m.stopReason ?? "?",
			reported: (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
			output: u.output ?? 0,
			reasoning: u.reasoning ?? 0,
			visibleOut: visible,
			appended: Math.round(appendedChars / 4),
			req: lastReq,
		});
		appendedChars = 0;
	}
	return { turns, requests };
}

export interface Suspect {
	turn: number;
	at: string;
	reported: number;
	why: string;
}

/**
 * Assistant turns that look truncated but that no warning names (a gap in the engine's detector). Heuristic, for review by hand:
 *  - shrink: the reported prompt fell below the previous one with no cut in between (requests only grow between cuts);
 *  - flat: at least 2,000 tokens were appended but the reported prompt grew by less than a quarter of that;
 *  - above window: a turn before a detection at window W whose expected size (the previous reported prompt plus
 *    everything appended since, chained from the last cut) exceeds W by 2% (the window the engine learned later).
 * Turns after a length stop are skipped for shrink/flat (Pi drops a reasoning-only reply; the engine does not judge them).
 * Turns that ended on stopReason "error" (provider error or timeout, zero usage) are skipped; the next turn is compared
 * with the last turn that did not end on an error.
 */
export function unnamedSuspects(turns: Turn[], warnings: WarningLine[]): Suspect[] {
	const named = new Set(warnings.filter((w) => w.kind === "named").map((w) => w.answerAt));
	const detections = warnings.filter((w) => w.kind === "detection");
	const out: Suspect[] = [];
	let expected = 0;
	let prev: Turn | undefined;
	let carried = 0; // appended before skipped error turns: it is still in the next request
	for (const t of turns) {
		if (t.stopReason === "error") {
			carried += t.appended;
			continue;
		}
		const added = carried + t.appended;
		carried = 0;
		const p = prev;
		prev = t;
		const cut = !p || !t.req || !p.req || t.req.cuts !== p.req.cuts || t.req.msgs < p.req.msgs;
		expected = cut ? t.reported : Math.max(expected, p.reported) + p.visibleOut + added;
		if (named.has(t.at)) continue;
		const why: string[] = [];
		if (!cut && p.stopReason !== "length") {
			const growth = t.reported - p.reported;
			const appended = p.visibleOut + added;
			if (growth < 0) why.push(`shrink: reported ${t.reported} < previous ${p.reported}, no cut between`);
			else if (appended >= 2000 && growth < 0.25 * appended) why.push(`flat: +${growth} reported for ~${appended} appended`);
		}
		const d = detections.find((w) => w.at >= t.at);
		if (d && d.window && !cut && expected > d.window * 1.02)
			why.push(`above window: expected ~${expected} > window ${d.window} learned at ${new Date(d.at).toISOString()}`);
		if (why.length) out.push({ turn: t.n, at: new Date(t.at).toISOString(), reported: t.reported, why: why.join("; ") });
	}
	return out;
}

// ---------------------------------------------------------------- per unit

const median = (xs: number[]) => {
	if (!xs.length) return Number.NaN;
	const s = [...xs].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** Nearest-rank quantile, as unit.ts reports the pin p90. */
const quantile = (xs: number[], q: number) => {
	if (!xs.length) return Number.NaN;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.floor(q * (s.length - 1))];
};

export interface UnitReport {
	unit: string;
	arm: string;
	session: string;
	valid: boolean;
	resultPath: string;
	engineLogPath: string;
	costUsd: number;
	costSource: string;
	piCostUsd: number;
	thinking: string;
	/** The engine file's or builtin entry file's SHA-256 (the entry file only). */
	engineSha256: string;
	/** Builtin engines: the whole extension tree's SHA-256, when recorded. */
	engineTreeSha256?: string;
	/** The agent checkout's tracked uncommitted changes at unit start, when recorded. */
	checkoutChanges?: number | null;
	warnings: WarningLine[];
	unnamedSuspects: Suspect[];
	lengthStops: number;
	ratio: { cuts: number; min: number; median: number; max: number; flagged: boolean; all: number[] };
	otherCuts: number;
	pin: {
		lines: number;
		requests: number;
		withPin: number;
		mean: number;
		p90: number;
		max: number;
		cap?: number;
		capReached: boolean;
		decisions: string[];
		/** Requests after the first committed cut whose pin differs from the latest committed cut's pin line. */
		mismatches: number;
		telemetry: boolean;
	};
}

function thinkingOf(dir: string, u: UnitResult, run: Record<string, unknown>): string {
	try {
		const args = (JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as { args: string[] }).args;
		const i = args.indexOf("--thinking");
		if (i >= 0) return args[i + 1];
	} catch {}
	const roles = run.roles as Record<string, { thinking?: string }> | undefined;
	return roles?.[u.modelRole]?.thinking ?? "?";
}

export function unitReport(runDir: string, u: UnitResult, run: Record<string, unknown>): UnitReport {
	const dir = join(runDir, "units", u.arm, u.session);
	const logPath = join(dir, "engine.log");
	const log = parseEngineLog(existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
	const evPath = join(dir, "events.jsonl");
	const ev = parseEvents(existsSync(evPath) ? readFileSync(evPath, "utf8") : "");
	const ratios = log.cuts.map((c) => c.ratio);
	const med = median(ratios);
	// Pin per request: measured from the request the engine sent (telemetry), not inferred from the cut lines.
	const telemetry = ev.requests.some((r) => r.pin !== undefined);
	const pinned = ev.requests.filter((r) => (r.pin ?? 0) > 0).map((r) => r.pin!);
	const committed = log.pins.filter((p) => !p.guardTrim);
	let mismatches = 0;
	const firstCut = committed[0]?.at;
	if (telemetry && firstCut !== undefined)
		for (const r of ev.requests) {
			if (r.at < firstCut) continue;
			const latest = [...committed].reverse().find((p) => p.at <= r.at);
			if (latest && (r.pin ?? 0) !== latest.tokens) mismatches++;
		}
	const cap = log.pins.length ? Math.min(...log.pins.map((p) => p.cap)) : undefined;
	return {
		unit: u.unitId,
		arm: u.arm,
		session: u.session,
		valid: u.valid,
		resultPath: relative(runDir, join(dir, "result.json")),
		engineLogPath: relative(runDir, logPath),
		costUsd: u.totals.costUsd,
		costSource: u.totals.costSource ?? "pi-computed",
		piCostUsd: u.totals.piCostUsd ?? u.totals.costUsd,
		thinking: thinkingOf(dir, u, run),
		engineSha256: u.engine?.sha256Before ?? "stock (no engine)",
		engineTreeSha256: u.engine?.tree?.sha256Before,
		checkoutChanges: u.pi.changes === undefined ? undefined : (u.pi.changes?.tracked ?? null),
		warnings: log.warnings,
		unnamedSuspects: unnamedSuspects(ev.turns, log.warnings),
		lengthStops: log.lengthStops,
		ratio: { cuts: ratios.length, min: Math.min(...ratios), median: med, max: Math.max(...ratios), flagged: med >= 0.75 && med <= 0.85, all: ratios },
		otherCuts: log.otherCuts.length,
		pin: {
			lines: log.pins.length,
			requests: ev.requests.length,
			withPin: pinned.length,
			mean: pinned.length ? Math.round(pinned.reduce((a, b) => a + b, 0) / pinned.length) : Number.NaN,
			p90: quantile(pinned, 0.9),
			max: pinned.length ? Math.max(...pinned) : Number.NaN,
			cap,
			capReached: log.pinDecisions.length > 0 || (cap !== undefined && log.pins.some((p) => p.tokens >= p.cap)),
			decisions: log.pinDecisions.map((d) => d.line),
			mismatches,
			telemetry,
		},
	};
}

// ---------------------------------------------------------------- run report

export function reportRun(runDir: string, opts: { treatment?: string; decisionPath?: string; baselineRun?: string; referenceRuns?: string } = {}) {
	const run = existsSync(join(runDir, "run.json")) ? (JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>) : {};
	const results = loadResults(runDir);
	const arms = [...new Set(results.map((r) => r.arm))];
	const decisionPath = opts.decisionPath ?? pinnedDecisionPath(runDir, ROOT);
	const decision: DecisionFile = loadDecision(decisionPath);
	const treatment = opts.treatment ?? decision.shipGate.treatment;
	if (!arms.includes(treatment)) throw new Error(`no arm ${treatment} in ${runDir} (arms: ${arms.join(", ")}); pass --treatment`);
	decision.shipGate = { ...decision.shipGate, treatment };
	const units = results.filter((r) => r.arm === treatment).map((u) => unitReport(runDir, u, run));

	// Ship gate (decision.json, both compliance readings and score.success are in its detail).
	// The gate as summarize reads it; the report never writes the run's summary (review R3).
	const summary = summarizeRun(runDir, decision, { baselineRun: opts.baselineRun, decisionPath, referenceRuns: opts.referenceRuns, write: false });
	const decisions = summary.json.decisions as Array<{ rule: string; verdict: string; detail: string[] }>;
	const gate = decisions[0];

	// Contingency: the compliance gate's shortfall in tasks, and the A sessions behind the difference (using prepared arms).
	const g = decision.shipGate;
	const preparedOwn = prepareArms(runDir, results, decision, run).byArm;
	const baseline = (() => {
		const own = preparedOwn.get(g.baseline) ?? [];
		if (own.length || !opts.baselineRun) return own;
		const baseRaw = loadResults(opts.baselineRun).filter((r) => r.arm === g.baseline);
		const baseRun = existsSync(join(opts.baselineRun, "run.json")) ? (JSON.parse(readFileSync(join(opts.baselineRun, "run.json"), "utf8")) as Record<string, unknown>) : {};
		return prepareArms(opts.baselineRun, baseRaw, decision, baseRun).byArm.get(g.baseline) ?? [];
	})();
	const T = preparedOwn.get(treatment) ?? [];
	/** rerunAllowed: false under the frozen release-gate rules (pairs), which never patch a run. */
	let contingency: { gateOk: boolean; shortfall: number; rerun: string[]; rerunAllowed: boolean; note: string } | undefined;
	if (g.compliance && T.length && baseline.length) {
		const z = zFor(decision.confidence);
		const c = complianceGate(T, baseline, g.compliance.reading, g.compliance.margin, z);
		let shortfall = 0;
		if (!c.ok) {
			// Smallest number of extra compliant treatment tasks that would pass the gate (same n, same baseline).
			shortfall = Number.POSITIVE_INFINITY;
			for (let extra = 1; extra <= c.treatment.n - c.treatment.k; extra++) {
				if (gatePasses(c.treatment.k + extra, c.treatment.n, c.baseline.k, c.baseline.n, g.compliance.margin, z)) {
					shortfall = extra;
					break;
				}
			}
		}
		// Sessions where the treatment broke a rule (gated reading) on a task the baseline followed.
		const reading = g.compliance.reading;
		const byS = new Map(baseline.filter((u) => u.valid).map((u) => [u.session, u]));
		const rerun = T.filter((u) => u.valid && byS.has(u.session))
			.filter((u) => {
				const a = byS.get(u.session)!;
				const tasks = (x: UnitResult) => x.probes.filter((p): p is TaskProbeResult => p.type === "task");
				return tasks(u).some((t) => {
					const at = tasks(a).find((y) => y.id === t.id);
					return !compliant(t, reading) && at !== undefined && compliant(at, reading);
				});
			})
			.map((u) => u.session);
		contingency = {
			gateOk: c.ok,
			shortfall,
			rerun,
			rerunAllowed: !decision.pairs,
			note: c.ok
				? "compliance gate passes"
				: decision.pairs
					? `compliance gate fails by ${Number.isFinite(shortfall) ? shortfall : "more than the remaining"} task(s); the frozen release-gate rules have no rerun of selected sessions: the result stands`
					: shortfall <= 2
					? `COMPLIANCE GATE FAILS BY ${shortfall} TASK(S): within run-to-run noise; rerun both arms on the sessions below in one new run before concluding anything`
					: `compliance gate fails by ${Number.isFinite(shortfall) ? shortfall : "more than the remaining"} tasks: not the one-or-two-task contingency`,
		};
	}
	const armSummary = ((summary.json.armsOnKeptPairs as Record<string, ArmSummary> | null)?.[treatment] ?? (summary.json.arms as Record<string, ArmSummary> | undefined)?.[treatment]);
	return { runDir, run: String(run.runName ?? runDir), treatment, decisionFile: basename(decisionPath), units, gate, decisions, contingency, compliance: summary.json.compliance, recallByTruncation: armSummary?.byTruncation ?? null, buildTrees: buildTrees(run) };
}

/** complianceGate's pass condition on counts alone (same Newcombe interval and tolerance), for the shortfall search. */
export function gatePasses(kT: number, nT: number, kB: number, nB: number, margin: number, z: number): boolean {
	const d = newcombe(kT, nT, kB, nB, z);
	return d.d >= -margin - 1e-9 && !(d.hi < 0);
}

// ---------------------------------------------------------------- rendering

const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
const ts = (ms: number) => new Date(ms).toISOString();

export function renderReport(r: ReturnType<typeof reportRun>): string {
	const out: string[] = [];
	const allRatios = r.units.flatMap((u) => (u.ratio.cuts ? [u.ratio.median] : []));
	const pins = r.units.filter((u) => u.pin.lines > 0);
	out.push(`# Treatment report: ${r.run}, arm ${r.treatment}`, "");
	if (r.contingency && !r.contingency.gateOk) out.push(`> **${r.contingency.note}**`, "", ...(r.contingency.rerun.length && r.contingency.rerunAllowed ? [`> Sessions to rerun: ${r.contingency.rerun.join(", ")}`, ""] : []));
	out.push(
		`Units: ${r.units.length} (${r.units.filter((u) => u.valid).length} valid). Thinking: ${[...new Set(r.units.map((u) => u.thinking))].join(", ")}. Engine entry file sha256: ${[...new Set(r.units.map((u) => u.engineSha256))].join(", ")}. Extension tree sha256: ${[...new Set(r.units.map((u) => u.engineTreeSha256 ?? (u.engineSha256.startsWith("stock") ? "-" : "not recorded")))].join(", ")}. Cost: $${r.units.reduce((a, u) => a + u.costUsd, 0).toFixed(2)} (${[...new Set(r.units.map((u) => u.costSource))].join(", ")}); Pi-computed $${r.units.reduce((a, u) => a + u.piCostUsd, 0).toFixed(2)}.`,
		"",
	);

	out.push("## 1. Silent-truncation warnings", "");
	const warned = r.units.filter((u) => u.warnings.length);
	if (!warned.length) out.push("No silent-truncation line in any unit's engine.log.", "");
	for (const u of warned) {
		out.push(`### ${u.unit}`, "", "```", ...u.warnings.map((w) => `${ts(w.at)} ${w.text}`), "```", "");
		const named = u.warnings.filter((w) => w.kind === "named");
		out.push(`Turns named: ${named.length ? named.map((w) => `turn ${w.turn ?? "?"} (entry ${w.entry ?? "?"}, answered ${w.answerAt ? ts(w.answerAt) : "?"})`).join("; ") : "none"}`, "");
	}
	out.push("### Truncated-looking turns no warning names (heuristic, check by hand)", "");
	const sus = r.units.filter((u) => u.unnamedSuspects.length);
	if (!sus.length) out.push("None.", "");
	else
		out.push(
			"| unit | turn | answered at | reported prompt | why |",
			"|---|---|---|---|---|",
			...sus.flatMap((u) => u.unnamedSuspects.map((s) => `| ${u.unit} | ${s.turn} | ${s.at} | ${s.reported} | ${s.why} |`)),
			"",
		);

	out.push("## 2. Calibration ratio (cut lines)", "");
	out.push(
		`Run median of the unit medians: ${f(median(allRatios))}; median over all ${r.units.reduce((a, u) => a + u.ratio.cuts, 0)} cuts: ${f(median(r.units.flatMap((u) => u.ratio.all)))}. A unit median between 0.75 and 0.85 is flagged: with thinking high, a ratio at the 0.80 floor means the provider does not count replayed reasoning.`,
		"",
		"| unit | cuts | min | median | max | flag |",
		"|---|---|---|---|---|---|",
		...r.units.map((u) => `| ${u.unit} | ${u.ratio.cuts} | ${f(u.ratio.min)} | ${f(u.ratio.median)} | ${f(u.ratio.max)} | ${u.ratio.flagged ? "**0.75-0.85**" : ""} |`),
		"",
	);

	out.push("## 3. Pin size", "");
	if (!pins.length) out.push("No pin lines in any unit's engine.log (an engine without the user-message pin, or the pin is off). Pin sizes are not reported as zero.", "");
	else {
		const req = r.units.flatMap((u) => (u.pin.telemetry ? [u] : []));
		const capReached = r.units.filter((u) => u.pin.capReached);
		out.push(
			"Pin per request is the engine's own measurement of the request it sent (events.jsonl telemetry), not inferred. Check against the code: every request after the first committed cut carries the latest committed cut's pin, except a guard trim's request-only header (its pin line follows the guard-trim line); `mismatches` counts requests where the telemetry and the latest committed pin line differ.",
			"",
			capReached.length
				? `**The pin reached its cap in ${capReached.length} unit(s): ${capReached.map((u) => u.unit).join(", ")}.**`
				: "The pin never reached its cap in this run (no pointering decision, no pin at or above the cap).",
			"",
			"| unit | requests | with pin | mean | p90 | max | cap | pin lines | decisions | mismatches |",
			"|---|---|---|---|---|---|---|---|---|---|",
			...req.map((u) => `| ${u.unit} | ${u.pin.requests} | ${u.pin.withPin} | ${f(u.pin.mean, 0)} | ${f(u.pin.p90, 0)} | ${f(u.pin.max, 0)} | ${u.pin.cap ?? "n/a"} | ${u.pin.lines} | ${u.pin.decisions.length} | ${u.pin.mismatches} |`),
			"",
		);
		const decisions = r.units.flatMap((u) => u.pin.decisions);
		out.push("Pointering decisions:", "", ...(decisions.length ? ["```", ...decisions, "```"] : ["None."]), "");
	}

	out.push("## 4. Units", "", `Agent build trees, sha256 kept in run.json at the start and found at the end: ${r.buildTrees ?? "not recorded (agents not built by the bench)"}.`, "", "| unit | valid | cost | cost source | Pi-computed | thinking | engine entry file sha256 | extension tree sha256 | checkout changes (tracked) | result.json | engine.log |", "|---|---|---|---|---|---|---|---|---|---|---|");
	out.push(...r.units.map((u) => `| ${u.unit} | ${u.valid ? "yes" : "NO"} | $${u.costUsd.toFixed(4)} | ${u.costSource} | $${u.piCostUsd.toFixed(4)} | ${u.thinking} | ${u.engineSha256.slice(0, 12)} | ${u.engineTreeSha256?.slice(0, 12) ?? "-"} | ${u.checkoutChanges === undefined ? "not recorded" : u.checkoutChanges === null ? "not a git checkout" : u.checkoutChanges} | ${u.resultPath} | ${u.engineLogPath} |`), "");

	out.push(`## 5. ${r.gate.verdict === REPORT_ONLY_VERDICT ? "Reported only, not a gate" : "Ship gate"} (${r.decisionFile ?? "decision file"})`, "", `**${r.gate.verdict}**: ${r.gate.rule}`, "", ...r.gate.detail.map((d) => `- ${d}`), "");
	if (r.recallByTruncation && r.recallByTruncation.past2k.exact.n > 0) {
		out.push(
			"### Recall by tool-output truncation horizon (within_2k vs past_2k)",
			"",
			`| horizon | exact | normalized |`,
			`|---|---|---|`,
			`| within_2k | ${fmtProp(r.recallByTruncation.within2k.exact)} | ${fmtProp(r.recallByTruncation.within2k.normalized)} |`,
			`| past_2k (tool output) | ${fmtProp(r.recallByTruncation.past2k.exact)} | ${fmtProp(r.recallByTruncation.past2k.normalized)} |`,
			"",
		);
	}
	out.push("## 6. Contingency", "", r.contingency ? `${r.contingency.note}.${r.contingency.rerun.length ? ` Sessions where ${r.treatment} broke a rule on a task the baseline followed: ${r.contingency.rerun.join(", ")}.` : ""}` : "Not evaluated (no compliance setting or no baseline).", "");
	return out.join("\n");
}

// ---------------------------------------------------------------- writer

/**
 * Writes <run>/report.md and <run>/report.json (with the replay and length-stop analysis), or <run>/<out>.md and .json.
 * Review R3: report.md is written once, under the decision the run pinned; any other reading needs `out`, a new name.
 */
export function writeReport(runDir: string, opts: { treatment?: string; decisionPath?: string; baselineRun?: string; referenceRuns?: string; out?: string } = {}) {
	const dir = resolve(runDir);
	if (!existsSync(join(dir, "units")) || !readdirSync(join(dir, "units")).length) throw new Error(`${dir}: no units`);
	const decisionPath = opts.decisionPath ?? pinnedDecisionPath(dir, ROOT);
	const name = opts.out ?? "report";
	if (opts.out !== undefined) {
		if (!/^[A-Za-z0-9._-]+$/.test(opts.out) || ["report", "summary", "probes"].includes(opts.out)) throw new Error(`--out ${opts.out}: give a new file name (letters, digits, . _ -), not report, summary or probes`);
		for (const ext of [".md", ".json"]) if (existsSync(join(dir, `${opts.out}${ext}`))) throw new Error(`${join(dir, `${opts.out}${ext}`)} exists: a new reading never overwrites a file`);
	} else {
		const run = existsSync(join(dir, "run.json")) ? (JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as Record<string, unknown>) : {};
		const problem = summaryWriteProblem(dir, run, decisionPath, ["report.md", "report.json"]);
		if (problem) throw new Error(problem);
	}
	const r = reportRun(dir, { ...opts, decisionPath });
	const replay = replayRun(dir, r.treatment);
	writeFileSync(join(dir, `${name}.json`), `${JSON.stringify({ ...r, replay }, null, 2)}\n`);
	writeFileSync(join(dir, `${name}.md`), `${renderReport(r)}\n${renderReplay(replay)}\n`);
	return { ...r, file: `${name}.md` };
}
