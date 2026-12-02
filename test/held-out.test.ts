/** The held-out check (src/held-out.ts, src/taskgen-twostep.ts --held-out) and the search pages it reads (src/unit.ts). */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hardFactRecord } from "../src/hard-facts.ts";
import { firstSearchCapped, type HeldOutUnit, heldOutMarkdown, readHeldOut } from "../src/held-out.ts";
import { scoreFact } from "../src/score.ts";
import type { FactProbe, TaskSet } from "../src/taskgen.ts";
import { generateTwostepTaskSet, IN_SAMPLE_SEEDS, TASKSET_V3_TWOSTEP_HELDOUT_SEED, verifyTwostepTaskSet } from "../src/taskgen-twostep.ts";
import { searchOffset } from "../src/unit.ts";

const work = () => mkdtempSync(join(tmpdir(), "held-out-"));
const ids = (n: number) => Array.from({ length: n }, (_, i) => `e${i}`);

test("held out: a set from the held-out seed passes the generator's checks and names the in-sample seeds", () => {
	const set = generateTwostepTaskSet(TASKSET_V3_TWOSTEP_HELDOUT_SEED, 1, "r2", true);
	assert.deepEqual(set.heldOut, { inSample: IN_SAMPLE_SEEDS });
	assert.equal(set.variant, "r2");
	const dir = work();
	try {
		assert.match(verifyTwostepTaskSet(set, dir)[0], /^s01: .*staged.*pinned filler collisions: k2:\*93\.00$/);
		// An in-sample seed is refused, at generation and in the checks.
		assert.throws(() => generateTwostepTaskSet(IN_SAMPLE_SEEDS[0], 1, "r2", true), /in-sample seed/);
		assert.throws(() => verifyTwostepTaskSet({ ...generateTwostepTaskSet(IN_SAMPLE_SEEDS[0], 1, "r2"), heldOut: { inSample: IN_SAMPLE_SEEDS } }, dir), /held-out set must be/);
		// A seed with no pinned collisions fails and lists them, to be pinned.
		assert.throws(() => verifyTwostepTaskSet(generateTwostepTaskSet("e4-v3-twostep-h3", 1, "r2", true), dir), /e4-v3-twostep-h3 has no pinned filler collisions .*"s01:c2": \["225727"\]/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("search pages: the offset is read from the reply's head, and a build without offset reads 0", () => {
	assert.equal(searchOffset('[context_search "a" (all): 14 entries match; 4 shown (matches 11 to 14), newest first. Read one with x.]\n- e1 · t'), 10);
	assert.equal(searchOffset('[context_search "a" (all): 14 entries match; 0 shown (offset 20 is past the last match).]'), 20);
	assert.equal(searchOffset('[context_search "a" (all): 14 entries match; 10 shown, newest first; 4 more not shown: narrow the query, or pass offset 10 for the next ones.]'), 0);
	assert.equal(searchOffset('[context_search "a" (all): 14 entries match; 10 shown, newest first; 4 more not shown: narrow the query.]'), 0);
	assert.equal(searchOffset(undefined), 0);
});

test("search pages: an N fact's more-not-shown counts the offset", () => {
	const s = generateTwostepTaskSet("e4-v3-twostep", 1, "r2").sessions[0];
	const f = s.facts.find((x) => x.id === "n1")!;
	const fp = s.probes.find((p) => p.type === "fact" && p.factId === "n1") as FactProbe;
	const dir = work();
	try {
		const file = join(dir, "s.jsonl");
		writeFileSync(file, "");
		const rec = hardFactRecord(s, fp, { score: scoreFact(`ANSWER: ${f.value}`, f.value, "number"), searches: [{ query: "q", matches: 14, ids: ids(10) }, { query: "q", matches: 14, ids: ids(4), offset: 10 }] }, file)!;
		assert.deepEqual(rec.searches!.map((q) => [q.offset, q.moreNotShown]), [[undefined, true], [10, false]]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("held out: the reading counts capped first searches, right answers, searches, offset pages and siblings' values", () => {
	const set = { seed: "e4-v3-twostep-hx", heldOut: { inSample: ["e4-v3-twostep"] } } as unknown as TaskSet;
	const probe = (factId: string, design: string, exact: boolean, searches: Array<{ matches: number; ids: string[]; offset?: number }>, missClass = exact ? "exact" : "unknown", isVoid = false) => ({
		type: "fact",
		factId,
		score: { exact },
		searchCalls: searches.length,
		searches,
		hard: { design, void: isVoid, missClass },
	});
	const unit = (arm: string, session: string, probes: ReturnType<typeof probe>[], valid = true, tasksetSha256 = "h"): HeldOutUnit => ({ arm, session, valid, tasksetSha256, probes });
	const units = [
		unit("candidate", "s01", [
			probe("n1", "nth", true, [{ matches: 13, ids: ids(10) }, { matches: 13, ids: ids(3), offset: 10 }]),
			probe("n2", "nth", true, [{ matches: 4, ids: ids(4) }]),
			probe("c2", "twostep", true, [{ matches: 12, ids: ids(10) }]),
			probe("k1", "control", true, [{ matches: 0, ids: ids(6) }]), // partial: not capped
			probe("c1", "twostep", false, [{ matches: 20, ids: ids(10) }], "unknown", true), // void: left out
		]),
		unit("reference", "s01", [
			probe("n1", "nth", false, [{ matches: 13, ids: ids(10) }, ...Array(15).fill({ matches: 2, ids: ids(2) })], "wrong-occurrence"),
			probe("c2", "twostep", false, [{ matches: 12, ids: ids(10) }], "wrong-hop"),
		]),
		unit("reference", "s02", [probe("n1", "nth", true, [{ matches: 30, ids: ids(10) }])], false), // invalid unit
		unit("candidate", "s02", [probe("n1", "nth", true, [{ matches: 30, ids: ids(10) }])], true, "other"), // another set
	];
	assert.equal(firstSearchCapped(units[0].probes[3]), false);
	const r = readHeldOut(set, "h", units);
	const c = r.arms.candidate;
	assert.deepEqual([c.units, c.valid], [1, 1]);
	assert.deepEqual([c.capped.all.probes, c.capped.all.exact, c.capped.all.offsetUsed, c.capped.all.siblingGiven], [2, 2, 1, 0]);
	assert.deepEqual([c.capped.nth.probes, c.capped.twostep.probes, c.capped.control.probes], [1, 1, 0]);
	assert.deepEqual(c.capped.all.searches, [2, 1]);
	assert.equal(c.all.all.probes, 4);
	const ref = r.arms.reference;
	assert.deepEqual([ref.units, ref.valid], [2, 1]);
	assert.deepEqual([ref.capped.all.probes, ref.capped.all.exact, ref.capped.all.offsetUsed, ref.capped.all.siblingGiven, ref.capped.all.meanSearches], [2, 0, 0, 2, 8.5]);
	assert.match(heldOutMarkdown(r), /\| candidate \| all \| 2 \| 2 \| 1\.5 \| 1 \| 0 \|/);
	assert.throws(() => readHeldOut({ seed: "e4-v3-twostep" } as TaskSet, "h", units), /not a held-out set/);
});
