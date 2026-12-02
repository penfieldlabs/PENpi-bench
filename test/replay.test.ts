/** Replayed reasoning and length stops, on a small synthetic unit directory. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replayedChars, sentToProvider, unitReplay } from "../src/replay.ts";

const details = (text: string) => JSON.stringify([{ type: "reasoning.text", text, format: "unknown", index: 0 }]);

test("what Pi sends: reasoning-only replies are dropped; signed reasoning is replayed as reasoning_details", () => {
	const runaway = { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(5000), thinkingSignature: details("x".repeat(5000)) }], stopReason: "length" };
	assert.equal(sentToProvider(runaway), false);
	assert.equal(replayedChars(runaway), 0);
	const withText = { role: "assistant", content: [{ type: "thinking", thinking: "plan", thinkingSignature: details("plan") }, { type: "text", text: "done" }] };
	assert.equal(replayedChars(withText), details("plan").length);
	const rawField = { role: "assistant", content: [{ type: "thinking", thinking: "plan", thinkingSignature: "reasoning" }, { type: "toolCall", name: "bash", arguments: {} }] };
	assert.equal(replayedChars(rawField), 4);
	const blank = { role: "assistant", content: [{ type: "thinking", thinking: "  ", thinkingSignature: "reasoning" }, { type: "text", text: "ok" }] };
	assert.equal(replayedChars(blank), 0);
});

test("unit replay: share at the cut, the consecutive-request test, and length stops", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-replay-"));
	try {
		mkdirSync(join(dir, "sessions"));
		const msg = (id: string, message: unknown) => ({ type: "message", id, message });
		const entries = [
			msg("u1", { role: "user", content: "a".repeat(400) }),
			// Reply 1: 500 reasoning tokens (replayed), 100 visible.
			msg("a1", { role: "assistant", content: [{ type: "thinking", thinking: "r".repeat(2000), thinkingSignature: details("r".repeat(2000)) }, { type: "text", text: "b".repeat(400) }], usage: { input: 1000, output: 600, reasoning: 500 } }),
			msg("u2", { role: "user", content: "c".repeat(400) }),
			// Reply 2: its prompt grew by visible 100 + appended 400/4 + reasoning 500: the provider counts replayed reasoning.
			msg("a2", { role: "assistant", content: [{ type: "text", text: "d" }], usage: { input: 1700, output: 10, reasoning: 0 } }),
			// A reasoning-only runaway at the output limit: not sent.
			msg("a3", { role: "assistant", content: [{ type: "thinking", thinking: "z".repeat(8000), thinkingSignature: details("z") }], stopReason: "length", usage: { input: 1720, output: 16384, reasoning: 16384 } }),
			{ type: "custom", id: "c1", data: { kind: "cut", seq: 1, firstKeptEntryId: "u2" } },
		];
		writeFileSync(join(dir, "sessions", "s.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n"));
		writeFileSync(join(dir, "engine.log"), "2026-01-01T00:00:00.000Z [a] cut #1 at 3 entry=u2 150000 -> 70000 (budget 183616, ratio 1.020)\n");
		const limits = { k: "req", limits: { maxOutput: 16384, window: 200000 } };
		writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ rec: { type: "extension_ui_request", statusKey: "bench", statusText: JSON.stringify(limits) } })}\n`);
		writeFileSync(join(dir, "result.json"), JSON.stringify({ arm: "engine-high", session: "s01", steps: [{ id: "w001", phase: "filler", kind: "log", stopReasons: ["toolUse", "length", "stop"] }], probes: [] }));
		const u = unitReplay(dir);
		assert.equal(u.cuts.length, 1);
		const c = u.cuts[0];
		assert.equal(c.reasoningOnlyNotSent, 1);
		assert.equal(c.assistantSent, 2);
		assert.equal(c.assistantReplaying, 1);
		assert.equal(c.replayChars, details("r".repeat(2000)).length);
		assert.equal(c.ratio, 1.02);
		assert.ok(c.share > 0.5 && c.share < 0.7, `share ${c.share}`);
		assert.equal(u.pairs.length, 1);
		assert.equal(u.pairs[0].f, 1);
		assert.equal(u.lengthStops.length, 1);
		assert.equal(u.lengthStops[0].limitSent, 16384);
		assert.equal(u.lengthStops[0].textChars, 0);
		assert.deepEqual(u.steps, [{ id: "w001", kind: "filler/log" }]);
		assert.deepEqual(u.probes, []);
		assert.equal(u.lengthStops[0].after, "step ended", "the session ends after the runaway");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
