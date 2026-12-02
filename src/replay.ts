/**
 * Replayed reasoning and length stops, per unit. Answers two questions about a run with thinking on:
 *
 * 1. Is the engine's token calibration meaningful for reasoning? The calibration ratio (provider-reported
 *    prompt / engine estimate) can only show whether a provider counts replayed reasoning if a real share
 *    of the prompt is replayed reasoning. For each cut, the request the cut was made on is rebuilt from
 *    Pi's session file (messages from the previous cut's first kept entry up to the cut) and each assistant
 *    message's thinking is serialized the way Pi's openai-completions API sends it: a parseable
 *    reasoning_details signature goes out as that JSON array; otherwise a signature naming a reasoning
 *    field sends the thinking text in that field; empty thinking is not sent; and an assistant message
 *    with no text and no tool call (a reasoning-only reply, e.g. a length-stop runaway) is not sent at all.
 *    Share = replayed characters / serialized message characters (system prompt, tools and the engine's
 *    header left out, so an upper bound).
 *    Direct test, independent of the engine: for consecutive requests with no cut between, the reported
 *    prompt grows by the previous reply's visible output, what was appended (chars / 4), and its
 *    reasoning if the provider counts replayed reasoning. f = the remainder / that reasoning: ~1 counted,
 *    ~0 ignored. Only pairs with >= 300 reasoning tokens replayed and <= 2,000 appended characters.
 * 2. Length stops: every assistant message that stopped on the output limit, the limit the engine sent
 *    (min(maxOutput, window - prompt - 512), the engine's clamp), the engine's raise and ceiling lines,
 *    and whether any probe answer went through one.
 *
 * Reads files only.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { engineTelemetry } from "./collector.ts";
import type { UnitResult } from "./unit.ts";
import { median, quantile } from "./util.ts";

const REASONING_FIELDS = new Set(["reasoning", "reasoning_content", "reasoning_text"]);

type Block = { type?: string; text?: string; thinking?: string; thinkingSignature?: string; name?: string; arguments?: unknown };
type Message = { role?: string; content?: string | Block[]; stopReason?: string; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number } };
type Entry = { type?: string; id?: string; timestamp?: string; message?: Message; data?: { kind?: string; firstKeptEntryId?: string; seq?: number } };

function textLen(content: Message["content"]): number {
	if (typeof content === "string") return content.length;
	let n = 0;
	for (const b of content ?? []) {
		if (b.type === "text") n += (b.text ?? "").length;
		else if (b.type === "toolCall") n += (b.name ?? "").length + JSON.stringify(b.arguments ?? {}).length;
	}
	return n;
}

/** Pi skips an assistant message with no non-blank text and no tool call (convertMessages). */
export function sentToProvider(m: Message): boolean {
	const c = Array.isArray(m.content) ? m.content : [];
	return c.some((b) => b.type === "toolCall" || (b.type === "text" && (b.text ?? "").trim().length > 0));
}

/** Characters of reasoning Pi replays for an assistant message. */
export function replayedChars(m: Message): number {
	if (!sentToProvider(m)) return 0;
	const blocks = (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "thinking");
	for (const b of blocks) {
		try {
			const d = b.thinkingSignature ? JSON.parse(b.thinkingSignature) : undefined;
			if (Array.isArray(d) && d.length) return JSON.stringify(d).length;
		} catch {}
	}
	const nonEmpty = blocks.filter((b) => (b.thinking ?? "").trim().length > 0);
	if (nonEmpty.length && REASONING_FIELDS.has(String(nonEmpty[0].thinkingSignature))) return nonEmpty.map((b) => b.thinking).join("\n").length;
	return 0;
}

export interface ReplayCut {
	seq: number;
	ratio?: number;
	before?: number;
	assistantSent: number;
	assistantReplaying: number;
	reasoningOnlyNotSent: number;
	replayChars: number;
	totalChars: number;
	share: number;
	replayTokensEst?: number;
	reasoningTokensReported: number;
}

export interface ReplayPair {
	reasoning: number;
	growth: number;
	visible: number;
	appendedChars: number;
	f: number;
}

export interface LengthStop {
	at?: string;
	output?: number;
	reasoning?: number;
	prompt: number;
	limitSent?: number;
	toolCall: boolean;
	textChars: number;
	/** The next response's stop reason, or "step ended" when a new user prompt (or nothing) came first. */
	after: string;
}

export interface UnitReplay {
	unit: string;
	cuts: ReplayCut[];
	pairs: ReplayPair[];
	maxOutput?: number;
	window?: number;
	lengthStops: LengthStop[];
	raisedLines: string[];
	ceilingLines: string[];
	lengthContinuations: number;
	steps: Array<{ id: string; kind: string }>;
	probes: Array<{ id: string; type: string; final?: string }>;
}

function readLines(path: string): string[] {
	return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

function parseJson<T>(line: string): T | undefined {
	try {
		return JSON.parse(line) as T;
	} catch {
		return undefined;
	}
}

export function unitReplay(unitDir: string): UnitReplay {
	const r = JSON.parse(readFileSync(join(unitDir, "result.json"), "utf8")) as UnitResult;
	const sessionDir = join(unitDir, "sessions");
	const sessionFile = existsSync(sessionDir) ? readdirSync(sessionDir).find((f) => f.endsWith(".jsonl")) : undefined;
	const entries = sessionFile ? readLines(join(sessionDir, sessionFile)).flatMap((l) => parseJson<Entry>(l) ?? []) : [];
	const index = new Map(entries.map((e, i) => [e.id, i]));
	const elog = readLines(join(unitDir, "engine.log"));
	const cutLines = elog.flatMap((l) => {
		const m = / cut #(\d+) at \d+ entry=\S+ (\d+) -> \d+ \(budget \d+, ratio ([\d.]+)\)/.exec(l);
		return m ? [{ seq: Number(m[1]), before: Number(m[2]), ratio: Number(m[3]) }] : [];
	});

	// (1) per cut
	const cuts: ReplayCut[] = [];
	let start = 0;
	entries.forEach((e, pos) => {
		if (e.type !== "custom" || e.data?.kind !== "cut") return;
		let total = 0;
		let rep = 0;
		let gen = 0;
		let sent = 0;
		let replaying = 0;
		let dropped = 0;
		for (const x of entries.slice(start, pos)) {
			if (x.type !== "message" || !x.message) continue;
			const m = x.message;
			if (m.role === "assistant") {
				if (!sentToProvider(m)) {
					dropped++;
					continue;
				}
				const rl = replayedChars(m);
				total += textLen(m.content) + rl;
				rep += rl;
				gen += m.usage?.reasoning ?? 0;
				sent++;
				if (rl > 0) replaying++;
			} else total += textLen(m.content);
		}
		const line = cutLines[cuts.length];
		const share = total ? rep / total : 0;
		cuts.push({
			seq: line?.seq ?? e.data.seq ?? cuts.length + 1,
			ratio: line?.ratio,
			before: line?.before,
			assistantSent: sent,
			assistantReplaying: replaying,
			reasoningOnlyNotSent: dropped,
			replayChars: rep,
			totalChars: total,
			share,
			replayTokensEst: line ? Math.round(share * line.before) : undefined,
			reasoningTokensReported: gen,
		});
		start = index.get(e.data.firstKeptEntryId) ?? pos;
	});

	// (1b) consecutive requests
	const pairs: ReplayPair[] = [];
	let prev: { usage: NonNullable<Message["usage"]>; reported: number; replay: number } | undefined;
	let between = 0;
	let cutSince = false;
	for (const e of entries) {
		if (e.type === "custom") {
			if (e.data?.kind === "cut") cutSince = true;
			continue;
		}
		if (e.type !== "message" || !e.message) continue;
		const m = e.message;
		if (m.role !== "assistant") {
			between += textLen(m.content);
			continue;
		}
		if (m.stopReason === "error" || m.stopReason === "aborted") continue;
		const u = m.usage ?? {};
		const reported = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
		if (prev && !cutSince && between <= 2000) {
			const reasoning = prev.usage.reasoning ?? 0;
			if (prev.replay > 0 && reasoning >= 300) {
				const visible = (prev.usage.output ?? 0) - reasoning;
				pairs.push({ reasoning, growth: reported - prev.reported, visible, appendedChars: between, f: (reported - prev.reported - visible - between / 4) / reasoning });
			}
		}
		prev = sentToProvider(m) ? { usage: u, reported, replay: replayedChars(m) } : undefined;
		between = 0;
		cutSince = false;
	}

	// (2) length stops
	let maxOutput: number | undefined;
	let window: number | undefined;
	for (const line of readLines(join(unitDir, "events.jsonl"))) {
		const rec = parseJson<{ rec?: { statusKey?: string; statusText?: string } }>(line)?.rec;
		const t = rec && engineTelemetry<{ k?: string; limits?: { maxOutput?: number; window?: number } }>(rec.statusKey, rec.statusText);
		if (t?.limits) {
			maxOutput = t.limits.maxOutput;
			window = t.limits.window;
		}
	}
	const after = (from: number): string => {
		for (const x of entries.slice(from + 1)) {
			if (x.type !== "message" || !x.message) continue;
			if (x.message.role === "user") return "step ended";
			if (x.message.role === "assistant") {
				const r = x.message.stopReason ?? "?";
				return r === "toolUse" || r === "stop" || r === "length" ? r : "error/aborted";
			}
		}
		return "step ended";
	};
	const lengthStops: LengthStop[] = entries
		.map((e, i) => ({ e, i }))
		.filter(({ e }) => e.type === "message" && e.message?.role === "assistant" && e.message.stopReason === "length")
		.map(({ e, i }) => {
			const m = e.message!;
			const u = m.usage ?? {};
			const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
			const blocks = Array.isArray(m.content) ? m.content : [];
			return {
				at: e.timestamp,
				output: u.output,
				reasoning: u.reasoning,
				prompt,
				limitSent: maxOutput && window ? Math.max(256, Math.min(maxOutput, window - prompt - 512)) : undefined,
				toolCall: blocks.some((b) => b.type === "toolCall"),
				textChars: blocks.filter((b) => b.type === "text").reduce((a, b) => a + (b.text ?? "").length, 0),
				after: after(i),
			};
		});
	return {
		unit: `${r.arm}/${r.session}`,
		cuts,
		pairs,
		maxOutput,
		window,
		lengthStops,
		raisedLines: elog.filter((l) => l.includes("output: length stop at the engine's clamp")),
		ceilingLines: elog.filter((l) => l.includes("provider ceiling learned")),
		lengthContinuations: entries.filter((e) => e.type === "custom_message" && (e as { customType?: string }).customType === "context-engine.continue").length,
		steps: r.steps.filter((s) => (s.stopReasons ?? []).includes("length")).map((s) => ({ id: s.id, kind: `${s.phase}/${s.kind}` })),
		probes: r.probes
			.filter((p) => p.finalStopReason === "length" || r.steps.find((s) => s.id === p.id)?.stopReasons?.includes("length"))
			.map((p) => ({ id: p.id, type: p.type, final: p.finalStopReason })),
	};
}

export function replayRun(runDir: string, arm?: string): { units: UnitReplay[] } {
	const root = join(runDir, "units");
	const units: UnitReplay[] = [];
	for (const a of existsSync(root) ? readdirSync(root).sort() : []) {
		if (arm && a !== arm) continue;
		for (const s of readdirSync(join(root, a)).sort()) if (existsSync(join(root, a, s, "result.json"))) units.push(unitReplay(join(root, a, s)));
	}
	return { units };
}

const pctf = (x: number) => `${(100 * x).toFixed(1)}%`;

export function renderReplay(r: { units: UnitReplay[] }): string {
	const o: string[] = ["## 7. Replayed reasoning (is the calibration test meaningful?)", ""];
	const shares = r.units.flatMap((u) => u.cuts.map((c) => c.share));
	if (!shares.length) o.push("No cut in these units.", "");
	else {
		const per = r.units.filter((u) => u.cuts.length).map((u) => median(u.cuts.map((c) => c.share)));
		o.push(
			`Replayed reasoning as a share of the request at each cut (upper bound): median ${pctf(median(shares))} over ${shares.length} cuts (max ${pctf(Math.max(...shares))}); unit medians ${pctf(Math.min(...per))} to ${pctf(Math.max(...per))}.`,
			"",
		);
	}
	const pairs = r.units.flatMap((u) => u.pairs);
	if (pairs.length) {
		const fs = pairs.map((p) => p.f).sort((a, b) => a - b);
		o.push(
			`Direct test on consecutive requests: ${pairs.length} pairs in ${r.units.filter((u) => u.pairs.length).length} units; f median ${median(fs).toFixed(2)} (quartiles ${quantile(fs, 0.25).toFixed(2)} / ${quantile(fs, 0.75).toFixed(2)}). f ~ 1: the provider counts replayed reasoning; f ~ 0: it ignores it.`,
			"",
		);
	} else o.push("Direct test: no qualifying pair of consecutive requests (too little replayed reasoning to tell).", "");
	o.push("| unit | cut | ratio | estimate before | assistant msgs sent | replaying | reasoning-only (not sent) | share | ~replayed tokens |", "|---|---|---|---|---|---|---|---|---|");
	for (const u of r.units)
		for (const c of u.cuts) o.push(`| ${u.unit} | ${c.seq} | ${c.ratio ?? "?"} | ${c.before ?? "?"} | ${c.assistantSent} | ${c.assistantReplaying} | ${c.reasoningOnlyNotSent} | ${pctf(c.share)} | ${c.replayTokensEst ?? "?"} |`);
	o.push("", "## 8. Length stops", "", "| unit | stops | limit in force (maxOutput / sent) | raised | ceiling learned | continuations | steps | probes through a length stop |", "|---|---|---|---|---|---|---|---|");
	for (const u of r.units) {
		const sent = [...new Set(u.lengthStops.map((s) => s.limitSent))].join(", ");
		o.push(
			`| ${u.unit} | ${u.lengthStops.length} | ${u.maxOutput ?? "?"} / ${sent || "-"} | ${u.raisedLines.length} | ${u.ceilingLines.length} | ${u.lengthContinuations} | ${u.steps.map((s) => `${s.id} ${s.kind}`).join("; ") || "-"} | ${u.probes.map((p) => `${p.id} (${p.type}) final=${p.final}`).join("; ") || "none"} |`,
		);
	}
	const stops = r.units.flatMap((u) => u.lengthStops.map((s) => ({ unit: u.unit, ...s })));
	if (stops.length) {
		o.push("", "| unit | at | output | reasoning | limit sent | tool call | text chars | then |", "|---|---|---|---|---|---|---|---|");
		for (const s of stops) o.push(`| ${s.unit} | ${s.at ?? "?"} | ${s.output ?? "?"} | ${s.reasoning ?? "?"} | ${s.limitSent ?? "?"} | ${s.toolCall} | ${s.textChars} | ${s.after} |`);
		const tally: Record<string, number> = {};
		for (const s of stops) tally[s.after] = (tally[s.after] ?? 0) + 1;
		o.push("", `What followed the ${stops.length} length stop(s): ${Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(", ")}.`);
	}
	for (const u of r.units) for (const l of [...u.raisedLines, ...u.ceilingLines]) o.push(`- ${u.unit}: \`${l}\``);
	return `${o.join("\n")}\n`;
}
