/**
 * Reads Pi's session JSONL (docs/session-format.md) to cross-check the event stream: how many
 * compaction entries (stock Pi) or engine cut entries (custom, customType "context-engine",
 * data.kind "cut") exist, and whether the latest boundary before the probes lies after every
 * entry of the plant phase, i.e. the planted messages had left the model's raw window.
 */
import { existsSync, readFileSync } from "node:fs";
import { contentText } from "./util.ts";

interface Entry {
	type: string;
	id?: string;
	customType?: string;
	data?: { kind?: string; firstKeptEntryId?: string };
	firstKeptEntryId?: string;
	message?: { role?: string; content?: unknown };
}

export interface SessionFileCheck {
	ok: boolean;
	entries: number;
	compactionEntries: number;
	/** Pi's branch summaries (/tree with a summary): a summarization request each. Absent in older results. */
	branchSummaryEntries?: number;
	cutEntries: number;
	lastPlantIndex?: number;
	boundaryKind?: "compaction" | "cut";
	boundaryFirstKeptIndex?: number;
	plantsOutOfView?: boolean;
	detail: string;
}

export function readEntries(path: string): Entry[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Entry)
		.filter((e) => e.type !== "session");
}

function userText(e: Entry): string | undefined {
	return e.type === "message" && e.message?.role === "user" ? contentText(e.message.content) : undefined;
}

/**
 * @param firstFillerPrompt  text of the first filler prompt (the plant phase ends right before it)
 * @param firstProbePrompt   text of the first probe prompt (boundaries after it are ignored)
 */
/**
 * `plantEndPrompt` (task set v3-hard's replant): the plant phase ends with the reply to the last user entry with this
 * text, not just before `firstFillerPrompt`, so the check covers plant steps run in the middle of the filler.
 */
export function checkSessionFile(path: string, firstFillerPrompt: string | undefined, firstProbePrompt: string | undefined, plantEndPrompt?: string): SessionFileCheck {
	const entries = readEntries(path);
	if (entries.length === 0) return { ok: false, entries: 0, compactionEntries: 0, branchSummaryEntries: 0, cutEntries: 0, detail: `no session entries in ${path}` };
	const isCut = (e: Entry) => e.type === "custom" && e.customType === "context-engine" && e.data?.kind === "cut";
	const compactionEntries = entries.filter((e) => e.type === "compaction").length;
	const cutEntries = entries.filter(isCut).length;
	const branchSummaryEntries = entries.filter((e) => e.type === "branch_summary").length;
	let fillerStart = firstFillerPrompt === undefined ? -1 : entries.findIndex((e) => userText(e) === firstFillerPrompt);
	if (plantEndPrompt !== undefined) {
		const last = entries.findLastIndex((e) => userText(e) === plantEndPrompt);
		if (last < 0) return { ok: false, entries: entries.length, compactionEntries, branchSummaryEntries, cutEntries, detail: "replant prompt not found in session file" };
		const next = entries.findIndex((e, i) => i > last && userText(e) !== undefined);
		fillerStart = next < 0 ? entries.length : next;
	}
	const probeStart = firstProbePrompt === undefined ? -1 : entries.findIndex((e) => userText(e) === firstProbePrompt);
	if (fillerStart < 0) return { ok: true, entries: entries.length, compactionEntries, branchSummaryEntries, cutEntries, detail: "filler prompt not found in session file" };
	const lastPlantIndex = fillerStart - 1;
	const end = probeStart >= 0 ? probeStart : entries.length;
	let boundary: { kind: "compaction" | "cut"; firstKept?: string } | undefined;
	for (let i = 0; i < end; i++) {
		const e = entries[i];
		if (e.type === "compaction") boundary = { kind: "compaction", firstKept: e.firstKeptEntryId };
		else if (isCut(e)) boundary = { kind: "cut", firstKept: e.data?.firstKeptEntryId };
	}
	if (!boundary) return { ok: true, entries: entries.length, compactionEntries, branchSummaryEntries, cutEntries, lastPlantIndex, plantsOutOfView: false, detail: "no boundary before the probes" };
	const idx = entries.findIndex((e) => e.id === boundary.firstKept);
	return {
		ok: true,
		entries: entries.length,
		compactionEntries,
		branchSummaryEntries,
		cutEntries,
		lastPlantIndex,
		boundaryKind: boundary.kind,
		boundaryFirstKeptIndex: idx,
		plantsOutOfView: idx > lastPlantIndex,
		detail: idx < 0 ? `boundary entry ${boundary.firstKept} not found` : `latest ${boundary.kind} keeps entries from #${idx}; plant phase ends at #${lastPlantIndex}`,
	};
}
