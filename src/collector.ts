/**
 * Turns the RPC record stream of one Pi process into per-step metrics. The harness sends one
 * prompt at a time and waits for `agent_settled`, so every record between two prompts belongs to
 * the current step.
 *
 * Event sources (docs/json.md unless noted):
 *   message_start / message_update / message_end  assistant usage, text, latency, time to first token
 *   tool_execution_start / tool_execution_end     tool calls, arguments, result sizes, errors
 *   compaction_start / compaction_end             arm A compactions (result present and not aborted
 *                                                 = success; aborted or errorMessage = not done)
 *   entry_appended                                engine state entries; customType "context-engine"
 *                                                 with data.kind "cut" is one window cut (the engine
 *                                                 appends it with pi.appendEntry, context-engine.ts)
 *   extension_ui_request setStatus "bench"        per-request telemetry from the engine wrapper
 *                                                 (notice at the tail, limits, silent truncations,
 *                                                 active tools); a builtin engine sends the same under
 *                                                 "context-engine.telemetry" when PENPI_ENGINE_LOG is set
 *   auto_retry_start / auto_retry_end, extension_error
 */
import { capStrings, contentText } from "./util.ts";
import type { RpcRecord } from "./rpc.ts";

/**
 * Per-request engine telemetry from a setStatus record, or undefined. Keys: "bench" (the harness's wrapper around an
 * engine file), "context-engine.telemetry" (a builtin engine, one JSON object per request) and "e4" (the published
 * reference runs, recorded before the harness was renamed).
 */
export function engineTelemetry<T extends { k?: string }>(statusKey: unknown, statusText: unknown): T | undefined {
	if (typeof statusText !== "string" || (statusKey !== "bench" && statusKey !== "context-engine.telemetry" && statusKey !== "e4")) return undefined;
	let t: T;
	try {
		t = JSON.parse(statusText) as T;
	} catch {
		return undefined;
	}
	if (!t || typeof t !== "object") return undefined;
	// The wrapper marks request lines with k "req"; the builtin engine's lines are all per request.
	if (statusKey === "context-engine.telemetry" ? t.k !== undefined && t.k !== "req" : t.k !== "req") return undefined;
	return t;
}

/** Tools whose results bring earlier content back into the window (results are kept for metrics). */
export const RETRIEVAL_TOOLS = new Set(["context_recall", "context_search", "search_transcript"]);

export interface ToolCallRecord {
	id: string;
	name: string;
	args: Record<string, unknown>;
	startedAt: number;
	endedAt?: number;
	isError?: boolean;
	resultChars: number;
	/** Only kept for small results and for context_recall (scoring needs them). */
	resultText?: string;
	durationMs?: number;
}

export interface CutRecord {
	seq: number;
	firstKeptEntryId?: string;
	at: number;
	/** A context_recall or context_search result had already arrived in this step when the cut happened. */
	afterRetrieval: boolean;
}

export interface CompactionRecord {
	reason: string;
	ok: boolean;
	aborted: boolean;
	error?: string;
	tokensBefore?: number;
	estimatedTokensAfter?: number;
	firstKeptEntryId?: string;
	summaryChars?: number;
	usage?: Usage;
	at: number;
	afterRetrieval: boolean;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	/** Reasoning tokens (part of output), when the provider reports them. */
	reasoning: number;
	cost: number;
}

export interface StepRecord {
	id: string;
	phase: string;
	kind: string;
	prompt: string;
	startedAt: number;
	endedAt?: number;
	disposition?: string;
	timedOut?: boolean;
	error?: string;
	requests: number;
	usage: Usage;
	/** Usage of compaction summaries generated during this step (arm A). */
	summaryUsage: Usage;
	requestLatencyMs: number[];
	ttftMs: number[];
	assistantTexts: string[];
	finalText: string;
	stopReasons: string[];
	/** Each model response of the step, in order: its stop reason and whether it held text or a tool call (a response with neither is reasoning-only). */
	turns: Array<{ stop: string; text: boolean; toolCall: boolean }>;
	/** Tool calls the model asked for (from assistant content), including unknown tools. */
	requestedTools: string[];
	errors: string[];
	toolCalls: ToolCallRecord[];
	cuts: CutRecord[];
	compactions: CompactionRecord[];
	/** Engine requests seen by the wrapper (one per model request in engine arms). */
	engineRequests: number;
	notices: Array<{ at: number }>;
	notesWrites: Array<{ at: number; chars: number; afterNotice: boolean }>;
	retries: number;
	extensionErrors: string[];
}

function zeroUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, reasoning: 0, cost: 0 };
}

function addUsage(target: Usage, u: unknown): void {
	const x = (u ?? {}) as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; reasoning?: number; cost?: { total?: number } };
	target.input += x.input ?? 0;
	target.output += x.output ?? 0;
	target.cacheRead += x.cacheRead ?? 0;
	target.cacheWrite += x.cacheWrite ?? 0;
	target.totalTokens += x.totalTokens ?? 0;
	target.reasoning += x.reasoning ?? 0;
	target.cost += x.cost?.total ?? 0;
}

export function promptTokens(u: Usage): number {
	return u.input + u.cacheRead + u.cacheWrite;
}

export class Collector {
	steps: StepRecord[] = [];
	current?: StepRecord;
	/** Latest context_notes text (the engine pins it in every window). */
	notes = "";
	/** Engine limits reported by the wrapper (first report and every change). */
	limits: Array<Record<string, unknown>> = [];
	/** Tools declared to the model, reported by the wrapper on the first request. */
	activeTools: string[] = [];
	/** Silent-truncation detections reported by the engine. */
	silentTruncations = 0;
	/** Estimated tokens of the pinned user-message block, per engine request (reported by the wrapper). */
	pinTokens: number[] = [];
	engineRefused = false;
	private messageStart?: number;
	private firstDelta?: number;
	private noticeOpen = false;
	private keepResultChars: number;

	constructor(keepResultChars = 2000) {
		this.keepResultChars = keepResultChars;
	}

	begin(id: string, phase: string, kind: string, prompt: string): StepRecord {
		const step: StepRecord = {
			id,
			phase,
			kind,
			prompt,
			startedAt: Date.now(),
			requests: 0,
			usage: zeroUsage(),
			summaryUsage: zeroUsage(),
			requestLatencyMs: [],
			ttftMs: [],
			assistantTexts: [],
			finalText: "",
			stopReasons: [],
			turns: [],
			requestedTools: [],
			errors: [],
			toolCalls: [],
			cuts: [],
			compactions: [],
			engineRequests: 0,
			notices: [],
			notesWrites: [],
			retries: 0,
			extensionErrors: [],
		};
		this.steps.push(step);
		this.current = step;
		return step;
	}

	end(outcome: { disposition?: string; timedOut?: boolean; error?: string; endedAt: number }): void {
		const s = this.current;
		if (!s) return;
		s.endedAt = outcome.endedAt;
		s.disposition = outcome.disposition;
		s.timedOut = outcome.timedOut;
		s.error = outcome.error;
		s.finalText = s.assistantTexts.filter((t) => t.trim().length > 0).at(-1) ?? "";
	}

	/** Cumulative counts over all steps so far. */
	totals(): { cuts: number; compactions: number; notices: number } {
		let cuts = 0;
		let compactions = 0;
		let notices = 0;
		for (const s of this.steps) {
			cuts += s.cuts.length;
			compactions += s.compactions.filter((c) => c.ok).length;
			notices += s.notices.length;
		}
		return { cuts, compactions, notices };
	}

	onRecord(r: RpcRecord, at: number): void {
		const s = this.current;
		switch (r.type) {
			case "message_start": {
				const m = r.message as { role?: string };
				if (m?.role === "assistant") {
					this.messageStart = at;
					this.firstDelta = undefined;
				}
				break;
			}
			case "message_update":
				if (this.messageStart !== undefined && this.firstDelta === undefined) this.firstDelta = at;
				break;
			case "message_end": {
				const m = r.message as { role?: string; usage?: unknown; content?: unknown; stopReason?: string; errorMessage?: string };
				if (m?.role !== "assistant" || !s) break;
				s.requests++;
				addUsage(s.usage, m.usage);
				if (this.messageStart !== undefined) s.requestLatencyMs.push(at - this.messageStart);
				if (this.messageStart !== undefined && this.firstDelta !== undefined) s.ttftMs.push(this.firstDelta - this.messageStart);
				this.messageStart = undefined;
				s.assistantTexts.push(contentText(m.content));
				if (Array.isArray(m.content))
					for (const block of m.content as Array<{ type?: string; name?: string }>) if (block?.type === "toolCall" && block.name) s.requestedTools.push(block.name);
				if (m.stopReason) s.stopReasons.push(m.stopReason);
				const blocks = Array.isArray(m.content) ? (m.content as Array<{ type?: string; text?: string }>) : [];
				s.turns.push({
					stop: m.stopReason ?? "?",
					text: blocks.some((b) => b.type === "text" && (b.text ?? "").trim().length > 0) || (typeof m.content === "string" && m.content.trim().length > 0),
					toolCall: blocks.some((b) => b.type === "toolCall"),
				});
				if (m.stopReason === "error" || m.stopReason === "aborted") s.errors.push(m.errorMessage ?? m.stopReason);
				break;
			}
			case "tool_execution_start": {
				if (!s || r.parentToolCallId) break;
				const call: ToolCallRecord = { id: String(r.toolCallId), name: String(r.toolName), args: (r.args ?? {}) as Record<string, unknown>, startedAt: at, resultChars: 0 };
				s.toolCalls.push(call);
				if (call.name === "context_notes") {
					const text = String(call.args.notes ?? "");
					s.notesWrites.push({ at, chars: text.length, afterNotice: this.noticeOpen });
				}
				break;
			}
			case "tool_execution_end": {
				if (!s || r.parentToolCallId) break;
				const call = s.toolCalls.find((c) => c.id === String(r.toolCallId));
				if (!call) break;
				const result = r.result as { content?: unknown } | undefined;
				const text = contentText(result?.content);
				call.endedAt = at;
				call.isError = r.isError === true;
				call.durationMs = typeof r.durationMs === "number" ? r.durationMs : undefined;
				call.resultChars = text.length;
				if (RETRIEVAL_TOOLS.has(call.name) || text.length <= this.keepResultChars) call.resultText = text;
				if (call.name === "context_notes" && !call.isError) this.notes = String(call.args.notes ?? "");
				break;
			}
			case "entry_appended": {
				const e = r.entry as { type?: string; customType?: string; data?: { kind?: string; seq?: number; firstKeptEntryId?: string } };
				if (s && e?.type === "custom" && e.customType === "context-engine" && e.data?.kind === "cut") {
					s.cuts.push({ seq: e.data.seq ?? 0, firstKeptEntryId: e.data.firstKeptEntryId, at, afterRetrieval: this.retrievalDone(s) });
					this.noticeOpen = false;
				}
				break;
			}
			case "compaction_end": {
				if (!s) break;
				const result = r.result as { summary?: string; tokensBefore?: number; estimatedTokensAfter?: number; firstKeptEntryId?: string; usage?: unknown } | undefined;
				const ok = !!result && r.aborted !== true && !r.errorMessage;
				const rec: CompactionRecord = {
					reason: String(r.reason ?? "?"),
					ok,
					aborted: r.aborted === true,
					error: r.errorMessage ? String(r.errorMessage) : undefined,
					tokensBefore: result?.tokensBefore,
					estimatedTokensAfter: result?.estimatedTokensAfter,
					firstKeptEntryId: result?.firstKeptEntryId,
					summaryChars: result?.summary?.length,
					at,
					afterRetrieval: this.retrievalDone(s),
				};
				if (result?.usage) {
					const u = zeroUsage();
					addUsage(u, result.usage);
					rec.usage = u;
					addUsage(s.summaryUsage, result.usage);
				}
				s.compactions.push(rec);
				break;
			}
			case "extension_ui_request": {
				if (r.method === "notify" && String(r.message ?? "").includes("refusing to run")) this.engineRefused = true;
				if (r.method !== "setStatus") break;
				const t = engineTelemetry<{ k?: string; notice?: boolean; limits?: Record<string, unknown>; refused?: boolean; silent?: number; tools?: string[]; pin?: number }>(r.statusKey, r.statusText);
				if (!t) break;
				if (t.refused) this.engineRefused = true;
				if (t.limits) this.limits.push({ ...t.limits, at, step: s?.id });
				if (Array.isArray(t.tools)) this.activeTools = t.tools;
				if (typeof t.silent === "number") this.silentTruncations = Math.max(this.silentTruncations, t.silent);
				if (typeof t.pin === "number") this.pinTokens.push(t.pin);
				if (!s) break;
				s.engineRequests++;
				if (t.notice) {
					s.notices.push({ at });
					this.noticeOpen = true;
				}
				break;
			}
			case "auto_retry_start":
				if (s) s.retries++;
				break;
			case "extension_error":
				if (s) s.extensionErrors.push(`${String(r.event)}: ${String(r.error)}`);
				break;
		}
	}

	private retrievalDone(s: StepRecord): boolean {
		return s.toolCalls.some((c) => (c.name === "context_recall" || c.name === "context_search") && c.endedAt !== undefined);
	}
}

/** Record as written to events.jsonl: big strings capped, streaming deltas dropped by default. */
export function loggable(r: RpcRecord, opts: { logDeltas: boolean; capChars: number }): RpcRecord | undefined {
	if (!opts.logDeltas && (r.type === "message_update" || r.type === "tool_execution_update" || r.type === "bash_execution_update")) return undefined;
	return capStrings(r, opts.capChars);
}
