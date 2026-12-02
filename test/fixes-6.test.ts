/** fixes-6: a packed run keeps decision version 4's summary check as the stored run reads it; relib's rule. Run: node --test test/ */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { packRuns, SUMMARY_LENGTH_REASON } from "../src/pack.ts";
import { recordedCompactions, summaryValues } from "../src/rulesv4.ts";
import { sha256File, writeJson } from "../src/util.ts";

const USER = "alice";
// Built at run time, so the repository holds no literal home path (scripts/secrets-scan.sh).
const HOME = `/${"home"}/${USER}`;
const SCRATCH = `${HOME}/work/scratch/r6/stock-s01`;
const MAP: Array<[string, string]> = [[`${HOME}/work/scratch`, "$SCRATCH"], [HOME, "$HOMEDIR"]];
const VALUES = ["cct-1", "0xabc", "src/x/", "lib"];
const PROBES = new Set(["PROBE 1"]);

/**
 * A stored run with one stock unit: two compactions before the probes, each summary naming the unit's scratch path
 * (which the map shortens), and the lengths the harness recorded. `recordedOff` adds that much to the second recorded
 * length, so the raw entry does not match it.
 */
function storeRun(root: string, recordedOff = 0) {
	const run = join(root, "runs", "r6");
	const u = join(run, "units", "stock", "s01");
	mkdirSync(join(u, "sessions"), { recursive: true });
	const summaries = [`kept cct-1, 0xabc and src/x/ in ${SCRATCH}/repo`, `kept cct-1 0xabc src/x/ lib; repo ${SCRATCH}/repo, logs ${SCRATCH}/tmp`];
	const lines = [
		{ type: "session", cwd: `${SCRATCH}/repo` },
		{ type: "compaction", summary: summaries[0], firstKeptEntryId: "e1" },
		{ type: "compaction", summary: summaries[1], firstKeptEntryId: "e2" },
		{ type: "message", message: { role: "user", content: "PROBE 1" } },
	];
	writeFileSync(join(u, "sessions", "s.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	pinTaskset(root, run);
	// result.json as the harness writes it (writeJson: 2-space JSON and a newline); the compactions are in two steps.
	writeJson(join(u, "result.json"), {
		unitId: "r6.stock.s01",
		steps: [
			{ id: "w001", compactions: [{ ok: true, firstKeptEntryId: "e1", summaryChars: summaries[0].length }] },
			{ id: "w002", compactions: [{ ok: false }, { ok: true, firstKeptEntryId: "e2", summaryChars: summaries[1].length + recordedOff }] },
		],
	});
	return { run, unit: u, summaries };
}

/**
 * The task set the run names, pinned by its sha256, under a bench root of the test's own: the pack reads the probe
 * prompts version 4 stops at from it (review of fixes-6, finding 2).
 */
function pinTaskset(root: string, run: string) {
	const ts = join(root, "bench", "taskset", "t.json");
	mkdirSync(dirname(ts), { recursive: true });
	writeFileSync(ts, JSON.stringify({ sessions: [{ id: "s01", facts: VALUES.map((value, i) => ({ id: `f${i + 1}`, value })), probes: [{ id: "q01", prompt: "PROBE 1" }] }] }));
	writeFileSync(join(run, "run.json"), JSON.stringify({ runName: "r6", taskset: "taskset/t.json", tasksetSha256: sha256File(ts) }));
}

function packAndRead(root: string, run: string, out: string) {
	const packed = packRuns({ runs: [run], out: join(root, out), name: "data", map: MAP, forbid: [], user: USER, benchRoot: join(root, "bench") });
	assert.equal(packed.ok, true, JSON.stringify(packed.findings));
	const x = join(root, `${out}-x`);
	mkdirSync(x);
	execFileSync("tar", ["-xzf", (packed as { tarball: string }).tarball, "-C", x]);
	const u = join(x, "data", "r6", "units", "stock", "s01");
	const result = JSON.parse(readFileSync(join(u, "result.json"), "utf8"));
	const session = readFileSync(join(u, "sessions", "s.jsonl"), "utf8");
	assert.ok(!session.includes(HOME), "the map ran on the session file");
	return {
		reading: summaryValues(join(u, "sessions", "s.jsonl"), VALUES, PROBES, recordedCompactions(result)),
		result,
		scrub: JSON.parse(readFileSync(join(x, "data", "SCRUB.json"), "utf8")),
		resultText: readFileSync(join(u, "result.json"), "utf8"),
	};
}

test("fixes-6: a packed run whose map shortens a compaction summary reads v4's summary check as the stored run does", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		const { run, unit, summaries } = storeRun(root);
		const raw = summaryValues(join(unit, "sessions", "s.jsonl"), VALUES, PROBES, recordedCompactions(JSON.parse(readFileSync(join(unit, "result.json"), "utf8"))));
		assert.deepEqual(raw, { compactions: 2, kept: 4, of: 4 });
		const p = packAndRead(root, run, "o1");
		// Without fixes-6 the packed run reads "compaction entry 1 before the probes is not the one Pi reported".
		assert.deepEqual(p.reading, raw);
		const shrink = (s: string) => s.split(`${HOME}/work/scratch`).join("$SCRATCH").length;
		assert.deepEqual(p.scrub.recordedChanges, [
			{ file: "r6/units/stock/s01/result.json", field: "steps[0].compactions[0].summaryChars", compaction: 1, old: summaries[0].length, new: shrink(summaries[0]), reason: SUMMARY_LENGTH_REASON },
			{ file: "r6/units/stock/s01/result.json", field: "steps[1].compactions[1].summaryChars", compaction: 2, old: summaries[1].length, new: shrink(summaries[1]), reason: SUMMARY_LENGTH_REASON },
		]);
		// Only those two numbers changed: the packed result.json is the mapped one in writeJson's form otherwise.
		const stored = readFileSync(join(unit, "result.json"), "utf8");
		const expected = stored.replace(`"summaryChars": ${summaries[0].length}`, `"summaryChars": ${shrink(summaries[0])}`).replace(`"summaryChars": ${summaries[1].length}`, `"summaryChars": ${shrink(summaries[1])}`);
		assert.equal(p.resultText, expected);
		// The stored run's files are not changed.
		assert.equal(readFileSync(join(unit, "result.json"), "utf8"), stored);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixes-6: a stored run whose summary does not match the recorded length still fails v4's check after packing, at the same entry", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		const { run, unit, summaries } = storeRun(root, 1);
		const raw = summaryValues(join(unit, "sessions", "s.jsonl"), VALUES, PROBES, recordedCompactions(JSON.parse(readFileSync(join(unit, "result.json"), "utf8"))));
		assert.match(raw.unconfirmed ?? "", /^compaction entry 2 before the probes is not the one Pi reported$/);
		const p = packAndRead(root, run, "o1");
		// Without fixes-6 the packed run fails one entry earlier (entry 1); a pack that set every recorded length would pass.
		assert.equal(p.reading.unconfirmed, raw.unconfirmed);
		assert.deepEqual(
			p.scrub.recordedChanges.map((c: { compaction: number }) => c.compaction),
			[1],
		);
		assert.equal(p.result.steps[1].compactions[1].summaryChars, summaries[1].length + 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixes-6: a result.json not in writeJson's form stops the pack instead of being rewritten", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		const { run, unit } = storeRun(root);
		const f = join(unit, "result.json");
		writeFileSync(f, JSON.stringify(JSON.parse(readFileSync(f, "utf8"))));
		const packed = packRuns({ runs: [run], out: join(root, "o1"), name: "data", map: MAP, forbid: [], user: USER, benchRoot: join(root, "bench") });
		assert.equal(packed.ok, false);
		assert.ok(packed.findings.some((x) => /not in writeJson's form/.test(x.what)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/** Review of fixes-6, findings 1 to 3, from its repro cases: one stock unit, one summary before the probe. */
function storeOne(root: string, summary: string, recorded: Array<{ ok: boolean; firstKeptEntryId?: string; summaryChars?: number }>, tail = "") {
	const run = join(root, "runs", "r6");
	const u = join(run, "units", "stock", "s01");
	mkdirSync(join(u, "sessions"), { recursive: true });
	const lines = [{ type: "session" }, { type: "compaction", summary, firstKeptEntryId: "e1" }, { type: "message", message: { role: "user", content: "PROBE 1" } }];
	writeFileSync(join(u, "sessions", "s.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n${tail}`);
	pinTaskset(root, run);
	writeJson(join(u, "result.json"), { unitId: "r6.stock.s01", steps: [{ id: "w001", compactions: recorded }] });
	const raw = summaryValues(join(u, "sessions", "s.jsonl"), VALUES, PROBES, recordedCompactions(JSON.parse(readFileSync(join(u, "result.json"), "utf8"))));
	return { run, raw };
}

test("fixes-6 review, finding 1: a recorded compaction with no entry before the probes is no match and is left as it is; the pack does not crash", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		const s1 = `kept cct-1 at ${SCRATCH}/repo`;
		const { run, raw } = storeOne(root, s1, [{ ok: true, firstKeptEntryId: "e1", summaryChars: s1.length }, { ok: true, firstKeptEntryId: "e2", summaryChars: 50 }]);
		assert.equal(raw.unconfirmed, undefined);
		const p = packAndRead(root, run, "o1");
		assert.deepEqual(p.reading, raw);
		assert.deepEqual(p.scrub.recordedChanges.map((c: { compaction: number }) => c.compaction), [1]);
		assert.equal(p.result.steps[0].compactions[1].summaryChars, 50);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixes-6 review, finding 2: a line version 4 never reads (a truncated last line after the probes) does not stop the pack", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		const s1 = `kept cct-1 at ${SCRATCH}/repo`;
		const { run, raw } = storeOne(root, s1, [{ ok: true, firstKeptEntryId: "e1", summaryChars: s1.length }], '{"type":"message","mess');
		assert.equal(raw.unconfirmed, undefined);
		const p = packAndRead(root, run, "o1");
		assert.deepEqual(p.reading, raw);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixes-6 review, finding 3: a raw mismatch the map would turn into a match stops the pack", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		// The raw summary is longer than Pi's recorded length by exactly what the map removes.
		const s1 = `kept cct-1 at ${SCRATCH}/repo`;
		const recorded = s1.length - (`${HOME}/work/scratch`.length - "$SCRATCH".length);
		const { run, raw } = storeOne(root, s1, [{ ok: true, firstKeptEntryId: "e1", summaryChars: recorded }]);
		assert.match(raw.unconfirmed ?? "", /^compaction entry 1 /);
		const packed = packRuns({ runs: [run], out: join(root, "o1"), name: "data", map: MAP, forbid: [], user: USER, benchRoot: join(root, "bench") });
		assert.equal(packed.ok, false);
		assert.ok(packed.findings.some((f) => /compaction entry 1 fails version 4's check on the stored run but would pass it on the packed copy/.test(f.what)), JSON.stringify(packed.findings));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixes-6 review: without the task set the run pinned, no recorded length is changed, and SCRUB.json says so", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		const { run } = storeRun(root);
		const packed = packRuns({ runs: [run], out: join(root, "o1"), name: "data", map: MAP, forbid: [], user: USER, benchRoot: join(root, "elsewhere") });
		assert.equal(packed.ok, true);
		const x = join(root, "x");
		mkdirSync(x);
		execFileSync("tar", ["-xzf", (packed as { tarball: string }).tarball, "-C", x]);
		const scrub = JSON.parse(readFileSync(join(x, "data", "SCRUB.json"), "utf8"));
		assert.deepEqual(scrub.recordedChanges, []);
		assert.match(scrub.recordedChangesSkipped[0].why, /task set the run names was not found as pinned/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/** A stored unit with one compaction before the probe and one after it, both recorded, packed with redaction rules. */
function packRedacted(root: string, rules: Array<{ file: string; find: string; reason: string }>) {
	const run = join(root, "runs", "r6");
	const u = join(run, "units", "stock", "s01");
	mkdirSync(join(u, "sessions"), { recursive: true });
	const s1 = `kept cct-1, 0xabc and src/x/ in ${SCRATCH}/repo`;
	const s2 = `kept lib after the probe in ${SCRATCH}/tmp`;
	const lines = [{ type: "session" }, { type: "compaction", summary: s1, firstKeptEntryId: "e1" }, { type: "message", message: { role: "user", content: "PROBE 1" } }, { type: "compaction", summary: s2, firstKeptEntryId: "e2" }];
	writeFileSync(join(u, "sessions", "s.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	pinTaskset(root, run);
	writeJson(join(u, "result.json"), { unitId: "r6.stock.s01", steps: [{ id: "w001", compactions: [{ ok: true, firstKeptEntryId: "e1", summaryChars: s1.length }] }, { id: "q01", compactions: [{ ok: true, firstKeptEntryId: "e2", summaryChars: s2.length }] }] });
	const raw = summaryValues(join(u, "sessions", "s.jsonl"), VALUES, PROBES, recordedCompactions(JSON.parse(readFileSync(join(u, "result.json"), "utf8"))));
	const packed = packRuns({ runs: [run], out: join(root, "o1"), name: "data", map: MAP, forbid: [], user: USER, benchRoot: join(root, "bench"), redact: rules });
	return { raw, packed, file: "r6/units/stock/s01/sessions/s.jsonl" };
}

test("fixes-6 review, C1: a redaction that changes a probe prompt in the session file stops the pack", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		const { raw, packed } = packRedacted(root, [{ file: "r6/units/stock/s01/sessions/s.jsonl", find: "PROBE", reason: "a word in the probe" }]);
		assert.deepEqual(raw, { compactions: 1, kept: 3, of: 4 });
		// Without the guard the packed copy reads past the probe (2 entries, entry 2 unconfirmed) and the pack goes on.
		assert.equal(packed.ok, false);
		assert.ok(packed.findings.some((f) => /holds 2 compaction entries before its probes, the stored one 1/.test(f.what)), JSON.stringify(packed.findings));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixes-6: the general guard stops the pack when the packed copy's summary reading differs in anything, here the values held", () => {
	const root = mkdtempSync(join(tmpdir(), "bench-f6-"));
	try {
		// The entry stays confirmed (its recorded length follows the redaction), but the summary no longer holds cct-1.
		const { raw, packed } = packRedacted(root, [{ file: "r6/units/stock/s01/sessions/s.jsonl", find: "cct-1", reason: "a planted value" }]);
		assert.equal(raw.unconfirmed, undefined);
		assert.equal(packed.ok, false);
		assert.ok(packed.findings.some((f) => /version 4's summary reading differs on the packed copy: stored 1 entries, confirmed, holds 3 of 4; packed 1 entries, confirmed, holds 2 of 4 \(1 value\(s\) no longer held, 0 newly held\)/.test(f.what)), JSON.stringify(packed.findings));
		// And a redaction that leaves the reading as it is passes.
		const ok = packRedacted(mkdtempSync(join(root, "b-")), [{ file: "r6/units/stock/s01/sessions/s.jsonl", find: "after the probe", reason: "text after the probe" }]);
		assert.equal(ok.packed.ok, true, JSON.stringify(ok.packed.findings));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
