/**
 * Request-body markers (R4, the summarization content check).
 *
 * The billing proxy scans each request body for these strings and records which kinds it found; it never stores a
 * body. A summarization marker is a sentence of one of Pi's summarization prompts, taken verbatim from upstream Pi
 * v1.1.0 (packages/coding-agent/src/core/compaction/: utils.ts, compaction.ts, branch-summarization.ts) and present
 * unchanged in the PENpi 0.5.0 release candidate. Any request carrying one fails a candidate under a decision file
 * with the content check, however the request was matched to the session.
 *
 * Each marker is plain ASCII without quotes, backslashes or newlines, so it reads the same inside a JSON body.
 */
export const SUMMARY_MARKERS: Record<string, string> = {
	"summary-system": "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant",
	summarization: "The messages above are a conversation to summarize. Create a structured context checkpoint summary",
	"summary-update": "The messages above are NEW conversation messages to incorporate into the existing summary",
	"turn-prefix": "The messages above are earlier context from an ongoing conversation. Later messages are stored separately",
	"branch-summary": "Create a structured summary of this conversation branch for context when returning later.",
};

export const SUMMARY_KINDS = Object.keys(SUMMARY_MARKERS);

/**
 * The markers a run's proxy flags: Pi's summarization prompts, plus the auxiliary request kinds the decision file
 * allowlists before the run (shipGate.summarization.auxiliary). An allowlisted kind may not reuse a summarization kind.
 */
export function requestMarkers(d: { shipGate: { summarization?: { auxiliary?: Array<{ kind: string; marker: string }> } } }): Record<string, string> {
	const out = { ...SUMMARY_MARKERS };
	for (const a of d.shipGate.summarization?.auxiliary ?? []) {
		if (a.kind in SUMMARY_MARKERS) throw new Error(`auxiliary request kind ${a.kind}: a summarization kind cannot be allowlisted`);
		checkMarker(a.kind, a.marker);
		out[a.kind] = a.marker;
	}
	return out;
}

/** A marker must be JSON-safe: plain printable ASCII, no quote, backslash or newline. */
export function checkMarker(kind: string, marker: string): void {
	if (!/^[\x20-\x7e]+$/.test(marker) || /["\\]/.test(marker) || marker.length < 16)
		throw new Error(`request marker ${kind}: use at least 16 printable ASCII characters without quotes or backslashes (it is matched inside a JSON body)`);
}

/** Incremental scan over a body arriving in chunks: finds markers that span chunk boundaries too. */
export function markerScanner(markers: Record<string, string>) {
	const entries = Object.entries(markers);
	const keep = Math.max(0, ...entries.map(([, m]) => m.length)) - 1;
	let tail = "";
	const found = new Set<string>();
	return {
		push(chunk: Buffer | string) {
			// latin1 maps each byte to one character, so ASCII markers match whatever the body's encoding of other text.
			const text = tail + (typeof chunk === "string" ? chunk : chunk.toString("latin1"));
			for (const [kind, m] of entries) if (!found.has(kind) && text.includes(m)) found.add(kind);
			tail = keep > 0 ? text.slice(-keep) : "";
		},
		found: () => [...found].sort(),
	};
}
