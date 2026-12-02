/** R2: every proxy request not matched by an assistant message is classified (src/requests.ts). */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classify, unmatchedBreakdown } from "../src/requests.ts";

const T0 = Date.parse("2026-10-18T10:00:00Z");
const at = (s: number) => T0 + s * 1000;
const iso = (s: number) => new Date(at(s)).toISOString();
const ok = (s: number, id: string) => ({ startedAt: at(s), endedAt: at(s + 1), status: 200, generationId: id });
const fail = (s: number) => ({ startedAt: at(s), endedAt: at(s + 0.5), status: 429 });
const assistant = (s: number, responseId?: string) => ({ type: "message", message: { role: "assistant", timestamp: at(s) - 9, ...(responseId ? { responseId } : {}) } });
const compaction = (s: number, split: boolean) => ({ type: "compaction", timestamp: iso(s), summary: split ? "history\n\n---\n\n**Turn Context (split turn):**\n\nprefix" : "history" });

test("R2: summaries, turn prefixes, failed and repeated attempts, errors and strays are each counted once", () => {
	const rows = [
		ok(0, "g-a1"), // assistant
		fail(5), // a main-loop 429: its error message is 9 ms earlier
		ok(10, "g-a2"), // assistant
		// compaction 1 (split): history, turn prefix
		ok(20, "g-h1"),
		ok(30, "g-p1"),
		// compaction 2 (split): history, the turn prefix fails twice, Pi repeats the history, then the turn prefix
		ok(50, "g-h2"),
		fail(60),
		fail(62),
		ok(70, "g-h2b"),
		ok(80, "g-p2"),
		// compaction 3 (not split): one summary
		ok(100, "g-h3"),
		// a stray request after the last compaction
		ok(200, "g-x"),
	];
	const entries = [assistant(0, "g-a1"), assistant(5), assistant(10, "g-a2"), assistant(150), compaction(31, true), compaction(81, true), compaction(101, false)];
	const b = classify(rows, entries);
	assert.deepEqual(b, {
		proxyRequests: 12,
		assistantMessages: 4,
		errorsWithoutRequest: 1, // the error message at 150 s had no request
		unmatched: 9,
		compactions: 3,
		splitTurnCompactions: 2,
		historySummaries: 3,
		turnPrefixSummaries: 2,
		retriedSummaries: 1,
		failedSummaryAttempts: 2,
		other: 1,
		basis: "timing",
	});
	// Every unmatched request is named, and unmatched = proxy - assistant messages + errors with no request.
	assert.equal(b.historySummaries + b.turnPrefixSummaries + b.retriedSummaries + b.failedSummaryAttempts + b.other, b.unmatched);
	assert.equal(b.unmatched, b.proxyRequests - b.assistantMessages + b.errorsWithoutRequest);
});

test("R2: an engine unit with every request matched classifies to zero", () => {
	const b = classify([ok(0, "g1"), fail(5), ok(10, "g2")], [assistant(0, "g1"), assistant(5), assistant(10, "g2")]);
	assert.equal(b.unmatched, 0);
	assert.equal(b.other, 0);
	assert.equal(b.compactions, 0);
});

test("R2: read from a unit directory (billing.json and the session file); undefined without them", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-requests-"));
	try {
		assert.equal(unmatchedBreakdown(dir), undefined);
		mkdirSync(join(dir, "sessions"));
		writeFileSync(join(dir, "billing.json"), JSON.stringify({ rows: [ok(0, "g1"), ok(20, "g-h"), ok(30, "g-p")] }));
		writeFileSync(join(dir, "sessions", "s.jsonl"), [assistant(0, "g1"), compaction(31, true)].map((e) => JSON.stringify(e)).join("\n"));
		const b = unmatchedBreakdown(dir)!;
		assert.equal(b.unmatched, 2);
		assert.equal(b.historySummaries, 1);
		assert.equal(b.turnPrefixSummaries, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
