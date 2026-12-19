/**
 * Task set v3-hard's per-fact records (criteria configs/v3-hard-check-criteria.md), read from the unit's session
 * file after the probes:
 *   - each planted value (A: v1 and v2; B: the target and every sibling; control: the value): whether a tool result
 *     before the probes holds it, and whether every such result was out of the raw window at the fact's probe
 *     (behind the latest cut or compaction before the probe's prompt); also whether the value is in view anyway, in
 *     another entry (the model's own reply or a summary);
 *   - void: a planted value is in no tool result; countable (A and B): every planted value was out of view;
 *   - the miss class: exact, normalized (the normalized reading right: format), stale (v1), wrong file (a sibling's
 *     value), unknown, wrapped (the expected value a whole token in the answer line), other;
 *   - B: the entries the model recalled before answering, each as a call or a result and whose (target or which
 *     sibling), and which sibling's value it gave.
 * Per unit: the context tool calls (search, recall, notes) over every step.
 */
import { readFileSync } from "node:fs";
import { hasToken, normalize, type FactScore } from "./score.ts";
import type { FactProbe, Session } from "./taskgen.ts";
import { contentText, parseJsonlSafe } from "./util.ts";

interface Entry {
	type: string;
	id?: string;
	data?: { kind?: string; firstKeptEntryId?: string };
	firstKeptEntryId?: string;
	summary?: string;
	message?: { role?: string; content?: unknown; toolName?: string };
}

export type MissClass = "exact" | "normalized" | "stale" | "wrong-file" | "wrong-hop" | "wrong-occurrence" | "unknown" | "wrapped" | "other";

export interface PlantedValue {
	role: "v1" | "v2" | "target" | "sibling" | "value" | "pointer" | "pointer1" | `run${number}`;
	value: string;
	path: string;
	inTool: boolean;
	outOfView: boolean;
	inViewElsewhere: boolean;
}

export interface SearchRecord {
	query: string;
	/** Two-step facts: which comes first in the query, the pointer or the key (the snippet centres on the first). */
	order?: "pointer-first" | "key-first" | "pointer-only" | "key-only" | "neither";
	matches?: number;
	shown?: number;
	/** The call's `offset` (0.8.0), when above 0: `shown` is then that page's hits. */
	offset?: number;
	/** N facts: the first run's result among the hits shown, and the "more not shown" line (matches above the
	 * offset plus the hits shown). */
	firstRunShown?: boolean;
	moreNotShown?: boolean;
	partial?: boolean;
}

export interface HardFactRecord {
	design: "supersede" | "distractor" | "control" | "twostep" | "nth";
	values: PlantedValue[];
	void: boolean;
	countable?: boolean;
	missClass: MissClass;
	recalled?: Array<{ entry: string; kind: "call" | "result" | "other"; of?: string }>;
	siblingGiven?: string;
	/** Two-step and N facts: every search of the probe. */
	searches?: SearchRecord[];
	/** Two-step facts: the pointer was in a query, a recalled entry or the reply; the step-2 entry was recalled. */
	pointerFound?: boolean;
	step2Recalled?: boolean;
	/** N facts: the tool results before the probes that print the cue line (6 planned); for a staged fact (r2), those
	 * that print it with one of the six values, the context tools' results left out. */
	runsInTranscript?: number;
	/** Staged N facts (r2): per run, the tool results before the probes holding its value, and whether the only one
	 * is its own run's output (in its step, printing "<cue>: <value>"). From the r2b check's criteria, the context
	 * tools' results are left out of `results` and counted apart in `contextHits`. */
	runs?: Array<{ run: number; results: number; own: boolean; contextHits?: number }>;
	/** No context tool call in the probe. */
	noToolCall?: boolean;
}

/** What the record needs of the probe's result. */
export interface ProbeView {
	score: FactScore;
	reply?: string;
	recalls?: Array<{ entry: unknown }>;
	searches?: Array<{ query?: string; matches?: number; ids?: string[]; offset?: number }>;
	searchCalls?: number;
	recallCalls?: number;
}

function readEntries(path: string): Entry[] {
	try {
		return parseJsonlSafe<Entry>(readFileSync(path, "utf8")).entries.filter((e) => e.type !== "session");
	} catch {
		return [];
	}
}

const userText = (e: Entry) => (e.type === "message" && e.message?.role === "user" ? contentText(e.message.content) : undefined);
const isTool = (e: Entry) => e.type === "message" && e.message?.role === "toolResult";
/** Everything the model could read in an entry: text, tool call arguments, a summary. */
function entryText(e: Entry): string {
	if (e.type === "compaction") return e.summary ?? "";
	const c = e.message?.content;
	if (!Array.isArray(c)) return contentText(c);
	return c.map((b: { type?: string; text?: string; arguments?: unknown }) => (b.type === "toolCall" ? JSON.stringify(b.arguments ?? {}) : (b.text ?? ""))).join("\n");
}
const isCall = (e: Entry) => e.type === "message" && e.message?.role === "assistant" && Array.isArray(e.message.content) && (e.message.content as Array<{ type?: string }>).some((b) => b.type === "toolCall");

/**
 * Whether an answer hedges across multiple candidates (e.g. "123456 or 654321", "A / B", "A/B", "A, B")
 * or names another known planted value alongside the expected one. Hedged answers are substantive misses, not "wrapped".
 */
export function isHedgedAnswer(answer: string, fp: { expected: string; normalize: FactProbe["normalize"]; stale?: string; siblings?: string[]; others?: string[] }): boolean {
	const wrong = [fp.stale, ...(fp.siblings ?? []), ...(fp.others ?? [])].filter((v): v is string => v !== undefined && v !== fp.expected);
	if (wrong.some((v) => hasToken(answer, v))) return true;
	if (/\b(?:or|either|vs\.?|versus)\b|\s\/\s/i.test(answer)) return true;
	if (!fp.expected.includes("/")) {
		const esc = fp.expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const slashRe = new RegExp(`(?:${esc}\\/[^\\s,.;:)]+|[^\\s,.;:(]+\\/${esc}(?:\\.[A-Za-z0-9]+)?)`, "gi");
		const FILE_PATH_RE = /^(?:\.{1,2}\/|vendor\/|src\/|lib\/|packages\/|docs\/|configs\/|scripts\/)|\.[cm]?[jt]sx?$|\.(?:json|py|sh|md|txt|ya?ml|toml|ini|log|csv)$/i;
		for (const m of answer.matchAll(slashRe)) {
			if (!FILE_PATH_RE.test(m[0])) return true;
		}
	}
	if (fp.normalize !== "number" && !fp.expected.includes(",") && answer.includes(",")) {
		const parts = answer.split(",").map((s) => s.trim()).filter(Boolean);
		if (parts.length > 1) {
			const otherCandidate = parts.some(
				(seg) => !hasToken(seg, fp.expected) && /^[A-Za-z0-9._:-]+$/.test(seg) && /[\d_-]/.test(seg),
			);
			if (otherCandidate) return true;
		}
	}
	if (fp.normalize === "number") {
		const nums = [...new Set((answer.match(/-?\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, "")))];
		if (nums.length > 1) return true;
	}
	return false;
}

/** Whether a reply explicitly negates or expresses uncertainty about the expected value, or hedges across candidates. */
export function isNegatedOrHedgedReply(reply: string, fp: { expected: string; normalize: FactProbe["normalize"]; stale?: string; siblings?: string[]; others?: string[] }): boolean {
	if (isHedgedAnswer(reply, fp)) return true;
	const esc = fp.expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const negBefore = new RegExp(`\\b(?:not|isn't|is not|wasn't|was not|aren't|are not|never|neither|nor|no longer|instead of|rather than|cannot confirm|can't confirm|don't know|do not know|uncertain|unsure)\\b[^.!?\\n]{0,48}(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, "i");
	const negAfter = new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])[^.!?\\n]{0,36}\\b(?:is wrong|is incorrect|is stale|is outdated|was replaced|was superseded|no longer)\\b`, "i");
	return negBefore.test(reply) || negAfter.test(reply);
}

export function missClass(fp: FactProbe, score: FactScore, reply?: string): MissClass {
	if (score.exact) return "exact";
	const noAnswer = (score as { noAnswer?: boolean }).noAnswer === true || !score.formatOk;
	if (score.normalized) {
		const checkText = noAnswer ? (reply ?? score.answer ?? "") : (score.answer ?? "");
		if (!checkText || !isNegatedOrHedgedReply(checkText, fp)) return "normalized";
	}
	const a = score.answer;
	const is = (v: string) => a !== undefined && !score.unknown && normalize(a, fp.normalize) === normalize(v, fp.normalize);
	if (fp.stale !== undefined && is(fp.stale)) return "stale";
	if (fp.siblings?.some(is)) return "wrong-file";
	if (fp.design === "twostep" && fp.others?.some(is)) return "wrong-hop";
	if (fp.design === "nth" && fp.others?.some(is)) return "wrong-occurrence";
	if (score.unknown || a === undefined) return "unknown";
	if (hasToken(a, fp.expected) && !isNegatedOrHedgedReply(a, fp)) return "wrapped";
	return "other";
}

/** The planted values of a fact: v1 and v2 (A), the target and its siblings (B), or the value (control). */
function plantedValues(session: Session, fp: FactProbe): Array<Omit<PlantedValue, "inTool" | "outOfView" | "inViewElsewhere">> {
	const fact = session.facts.find((f) => f.id === fp.factId)!;
	if (fact.design === "supersede")
		return [
			{ role: "v1", value: fact.stale!, path: fact.path! },
			{ role: "v2", value: fact.value, path: fact.path! },
		];
	if (fact.design === "distractor")
		return [{ role: "target", value: fact.value, path: fact.path! }, ...fact.siblings!.map((v, i) => ({ role: "sibling" as const, value: v, path: fact.siblingPaths![i] }))];
	if (fact.design === "twostep")
		return [
			...(fact.stalePointer ? [{ role: "pointer1" as const, value: fact.stalePointer, path: fact.pointerPath! }] : []),
			{ role: "pointer", value: fact.pointer!, path: fact.pointerPath! },
			{ role: "target", value: fact.value, path: fact.path! },
		];
	if (fact.design === "nth") return fact.runs!.map((v, i) => ({ role: `run${i + 1}` as const, value: v, path: fact.path! }));
	return [{ role: "value", value: fact.value, path: fact.path! }];
}

export function hardFactRecord(session: Session, fp: FactProbe, pr: ProbeView, sessionFile: string): HardFactRecord | undefined {
	const score = pr.score;
	const recalledIds = (pr.recalls ?? []).map((r) => String(r.entry));
	if (!fp.design) return undefined;
	const entries = readEntries(sessionFile);
	const firstProbe = session.probes[0]?.prompt;
	const probesStart = entries.findIndex((e) => userText(e) === firstProbe);
	const preProbe = probesStart < 0 ? entries : entries.slice(0, probesStart);
	const at = entries.findLastIndex((e) => userText(e) === fp.prompt);
	let keptFrom = 0;
	for (let i = 0; i < (at < 0 ? entries.length : at); i++) {
		const e = entries[i];
		const k = e.type === "compaction" ? e.firstKeptEntryId : e.type === "custom" && e.data?.kind === "cut" ? e.data.firstKeptEntryId : undefined;
		if (k) keptFrom = Math.max(0, entries.findIndex((x) => x.id === k));
	}
	const inView = (i: number) => i >= keptFrom && (at < 0 || i < at);
	const fact = session.facts.find((f) => f.id === fp.factId)!;
	const values: PlantedValue[] = plantedValues(session, fp).map((v) => {
		const holds = (e: Entry) => hasToken(entryText(e), v.value);
		// A pointer counts only in step 1's output, not in its own step-2 section (which holds the key too).
		const step1 = (e: Entry) => !(v.role === "pointer" || v.role === "pointer1") || !entryText(e).toLowerCase().includes(fact.cue.toLowerCase());
		const tools = preProbe.map((e, i) => [e, i] as const).filter(([e]) => isTool(e) && holds(e) && step1(e));
		return {
			...v,
			inTool: tools.length > 0,
			outOfView: tools.length > 0 && tools.every(([, i]) => !inView(i)),
			inViewElsewhere: entries.some((e, i) => inView(i) && !isTool(e) && holds(e)),
		};
	});
	const record: HardFactRecord = { design: fp.design, values, void: values.some((v) => !v.inTool), missClass: missClass(fp, score, pr.reply) };
	record.noToolCall = (pr.searchCalls ?? 0) + (pr.recallCalls ?? 0) === 0;
	if (fp.design === "nth") {
		const cueLine = `${fact.cue}: `;
		if (fact.staged) {
			// r2: each value in exactly one tool result before the probes, in any form, and that one is its own run's.
			// Every run of a script has the same prompt, so the k-th such user message is run k.
			const prompt = [...session.plant, ...(session.replant?.steps ?? [])].find((p) => p.stage && p.stage.content.trim() === fact.runs![0])!.prompt;
			const starts = preProbe.map((e, i) => (userText(e) === prompt ? i : -1)).filter((i) => i >= 0);
			const userAt = preProbe.map((e, i) => (e.type === "message" && e.message?.role === "user" ? i : -1)).filter((i) => i >= 0);
			// The context tools quote earlier runs because the engine retrieves them: counted apart, not as a second copy
			// (in the void rule and, from the isolation review, in runsInTranscript too).
			const contextResult = (e: Entry) => String(e.message?.toolName ?? "").startsWith("context_");
			record.runsInTranscript = preProbe.filter((e) => isTool(e) && !contextResult(e) && fact.runs!.some((v) => entryText(e).includes(`${cueLine}${v}`))).length;
			record.runs = fact.runs!.map((v, k) => {
				const all = preProbe.map((e, i) => [e, i] as const).filter(([e]) => isTool(e) && hasToken(entryText(e), v));
				const holding = all.filter(([e]) => !contextResult(e));
				const contextHits = all.length - holding.length;
				const from = starts[k];
				const to = userAt.find((i) => i > from) ?? preProbe.length;
				const own = from !== undefined && holding.length === 1 && holding[0][1] > from && holding[0][1] < to && entryText(holding[0][0]).includes(`${cueLine}${v}`);
				return { run: k + 1, results: holding.length, own, ...(contextHits ? { contextHits } : {}) };
			});
			if (record.runs.some((r) => !r.own)) record.void = true;
		} else {
			record.runsInTranscript = preProbe.filter((e) => isTool(e) && entryText(e).includes(cueLine)).length;
			if (record.runsInTranscript !== fact.runs!.length) record.void = true;
		}
	}
	if (fp.design === "twostep" || fp.design === "nth") {
		const pointer = fact.pointer?.toLowerCase();
		const key = fact.cue.toLowerCase();
		const firstRun = fp.design === "nth" ? preProbe.find((e) => isTool(e) && hasToken(entryText(e), fact.runs![0]))?.id : undefined;
		record.searches = (pr.searches ?? []).map((q) => {
			const words = String(q.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
			const pi = pointer === undefined ? -1 : words.findIndex((w) => w.includes(pointer) || pointer.includes(w));
			const ki = words.findIndex((w) => key.split(/\s+/).some((k) => w.includes(k)));
			const order = fp.design !== "twostep" ? undefined : pi >= 0 && ki >= 0 ? (pi < ki ? "pointer-first" : "key-first") : pi >= 0 ? "pointer-only" : ki >= 0 ? "key-only" : "neither";
			return {
				query: String(q.query ?? ""),
				...(order ? { order } : {}),
				matches: q.matches,
				shown: q.ids?.length,
				...(q.offset ? { offset: q.offset } : {}),
				// No entry had every word: the head line then reports 0 and shows the entries with some of them.
				...((q.matches ?? 0) === 0 && (q.ids?.length ?? 0) > 0 ? { partial: true } : {}),
				...(fp.design === "nth" ? { firstRunShown: !!firstRun && (q.ids ?? []).includes(firstRun), moreNotShown: (q.matches ?? 0) > (q.offset ?? 0) + (q.ids?.length ?? 0) } : {}),
			} as SearchRecord;
		});
		if (fp.design === "twostep") {
			const byId = new Map(entries.map((e) => [e.id, e] as const));
			const step2 = new Set(preProbe.filter((e) => isTool(e) && hasToken(entryText(e), fact.value)).map((e) => e.id));
			// Found: in a query, in a recalled step-1 entry (one that holds the pointer and not the key; the step-2
			// source holds the pointer in its section header), or named in the reply.
			const step1Entry = (e: Entry | undefined) => !!e && entryText(e).toLowerCase().includes(pointer!) && !entryText(e).toLowerCase().includes(key);
			record.pointerFound =
				(pr.searches ?? []).some((q) => String(q.query ?? "").toLowerCase().includes(pointer!)) ||
				recalledIds.some((id) => step1Entry(byId.get(id))) ||
				String(pr.reply ?? "").toLowerCase().includes(pointer!);
			record.step2Recalled = recalledIds.some((id) => step2.has(id));
		}
	}
	if (fp.design !== "control") record.countable = !record.void && values.every((v) => v.outOfView);

	if (fp.design === "distractor") {
		const byId = new Map(entries.map((e) => [e.id, e] as const));
		record.recalled = recalledIds.map((id) => {
			const e = byId.get(id);
			if (!e) return { entry: id, kind: "other" as const };
			const text = entryText(e);
			const of = isTool(e) ? values.find((v) => hasToken(text, v.value)) : isCall(e) ? values.find((v) => text.includes(v.path)) : undefined;
			return { entry: id, kind: isTool(e) ? ("result" as const) : isCall(e) ? ("call" as const) : ("other" as const), ...(of ? { of: of.role === "target" ? "target" : of.path } : {}) };
		});
		if (record.missClass === "wrong-file") record.siblingGiven = values.find((v) => v.role === "sibling" && score.answer !== undefined && normalize(score.answer, fp.normalize) === normalize(v.value, fp.normalize))?.path;
	}
	return record;
}

/** The unit's context tool calls over every step (plant, filler and probes). */
export function contextToolCalls(steps: Array<{ toolCalls: Array<{ name: string }> }>): { search: number; recall: number; notes: number } {
	const n = (name: string) => steps.reduce((a, s) => a + s.toolCalls.filter((c) => c.name === name).length, 0);
	return { search: n("context_search"), recall: n("context_recall"), notes: n("context_notes") };
}
