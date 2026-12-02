/** The external review of fixes-3 (PR #1 at aa95a01): what fixes-4 changes, on synthetic fixtures (attacks: attacks.test.ts). */
import assert from "node:assert/strict";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keyFileProblem, readKey } from "../src/key.ts";
import { bwrapArgs, hideFile, runHide, setRunHide } from "../src/isolation.ts";
import { refusal } from "../src/proxy.ts";
import { summaryValues } from "../src/rulesv4.ts";
import { contextFailures } from "../src/armfail.ts";

test("N1: a symlinked key file, or one with a second hard link, is refused; the key read is the file checked", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-key4-"));
	try {
		const file = join(dir, "key");
		writeFileSync(file, "API=sk-test-7\n", { mode: 0o600 });
		symlinkSync(file, join(dir, "link"));
		assert.match(keyFileProblem(join(dir, "link")) ?? "", /is a symlink/);
		assert.throws(() => readKey("K", { file: join(dir, "link") }, {}), /is a symlink/);
		linkSync(file, join(dir, "second"));
		assert.match(keyFileProblem(file) ?? "", /has 2 hard links/);
		rmSync(join(dir, "second"));
		assert.equal(readKey("K", { file }, {}), "sk-test-7");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("N1: a hidden file is replaced by an empty one in every sandbox where it would be in sight, and only there", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-hide4-"));
	try {
		const key = join(dir, "or.key");
		writeFileSync(key, "x\n", { mode: 0o600 });
		hideFile(key);
		const nullBind = (args: string[]) => args.some((a, i) => a === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === key);
		// Under /tmp, a tree every sandbox gets empty: already out of sight, so not named (launch.json stays free of it).
		assert.equal(nullBind(bwrapArgs({ rw: [], ro: [], hide: [], cwd: "/" })), false);
		// A bind that brings its folder back into sight (read-only or read-write): the file is replaced, after the bind.
		for (const m of [{ rw: [], ro: [dir] }, { rw: [dir], ro: [] }]) {
			const args = bwrapArgs({ ...m, hide: [], cwd: "/" });
			assert.ok(nullBind(args), JSON.stringify(m));
			assert.ok(args.lastIndexOf(dir) < args.indexOf(key));
		}
		// A file the operator removed since is skipped (bwrap could not bind over it).
		rmSync(key);
		assert.equal(nullBind(bwrapArgs({ rw: [], ro: [dir], hide: [], cwd: "/" })), false);
		assert.throws(() => hideFile("relative/key"), /not an absolute path/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("minor: git on agent builds and the checkout hides the run's own folders by default", async () => {
	setRunHide(["/srv/runs", "/srv/runs/r1"]);
	assert.deepEqual(runHide(), ["/srv/runs", "/srv/runs/r1"]);
	const { readFileSync } = await import("node:fs");
	const safe = readFileSync(new URL("../src/safegit.ts", import.meta.url), "utf8");
	assert.match(safe, /hide: string\[\] = runHide\(\)/);
	assert.match(safe, /bwrapArgs\(\{ rw: \[\], ro: \[root, \.\.\.nodeRuntime\(\)\], hide, /);
	setRunHide([]);
});

test("N2: the provider block must be exactly the pin without fallbacks; models and route are refused", () => {
	const req = { method: "POST", url: "/chat/completions", authorization: "Bearer p" };
	const opts = { placeholder: "p", models: [{ model: "m", pin: "a/fp8" }] };
	const why = (body: unknown) => refusal(req, Buffer.from(JSON.stringify(body)), opts);
	assert.equal(why({ model: "m", provider: { order: ["a/fp8"], allow_fallbacks: false }, messages: [] }), undefined);
	assert.match(why({ model: "m", provider: { allow_fallbacks: false, order: ["a/fp8"] }, models: ["x"] }) ?? "", /carries "models"/);
	assert.match(why({ model: "m", provider: { order: ["a/fp8"], allow_fallbacks: false }, route: "fallback" }) ?? "", /carries "route"/);
	assert.match(why({ model: "m", provider: { order: ["a/fp8", "b"], allow_fallbacks: false } }) ?? "", /not the pin a\/fp8/);
	assert.match(why({ model: "m", provider: { order: ["a/fp8"], allow_fallbacks: false, quantizations: ["fp8"] } }) ?? "", /carries "quantizations"/);
	assert.match(why({ model: "m", provider: { order: ["a/fp8"] } }) ?? "", /not the pin/);
	assert.match(why({ model: "m" }) ?? "", /is not \{"order"/);
	assert.match(why({ model: "m", provider: [] }) ?? "", /is not \{"order"/);
	assert.match(why([]) ?? "", /not a JSON object/);
	// A model without a pin: no provider block at all.
	const free = { placeholder: "p", models: [{ model: "m" }] };
	assert.equal(refusal(req, Buffer.from('{"model":"m"}'), free), undefined);
	assert.match(refusal(req, Buffer.from('{"model":"m","provider":{"sort":"price"}}'), free) ?? "", /has no pin/);
});

test("judgement call 4: NOISY BASELINE (b) reads no compaction line the agent appended; rule A reads stock from Pi's events only", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-b4-"));
	try {
		const file = join(dir, "s.jsonl");
		const real = [
			{ type: "session" },
			{ type: "compaction", summary: "kept cct-1, 0xabc and src/x/", firstKeptEntryId: "e1" },
			{ type: "compaction", summary: "kept cct-1 0xabc src/x/ lib", firstKeptEntryId: "e2" },
		];
		const probe = { type: "message", message: { role: "user", content: "PROBE 1" } };
		const recorded = [
			{ firstKeptEntryId: "e1", summaryChars: real[1].summary!.length },
			{ firstKeptEntryId: "e2", summaryChars: real[2].summary!.length },
		];
		const values = ["cct-1", "0xabc", "src/x/", "lib"];
		const read = (lines: unknown[]) => {
			writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
			return summaryValues(file, values, new Set(["PROBE 1"]), recorded);
		};
		assert.deepEqual(read([...real, probe]), { compactions: 2, kept: 4, of: 4 });
		// The agent appends a compaction entry of its own before the probes: same first kept entry, same summary length,
		// none of the values. It is not one Pi reported, so the unit's summary is not read.
		const fake = { type: "compaction", summary: "x".repeat(real[2].summary!.length), firstKeptEntryId: "e2" };
		assert.match(read([...real, fake, probe]).unconfirmed ?? "", /compaction entry 3 before the probes is not the one Pi reported \(Pi reported 2\)/);
		// Appended before Pi's own second compaction: the agent cannot know the first kept entry Pi will name, so it differs.
		assert.match(read([real[0], real[1], { ...fake, firstKeptEntryId: "e1" }, probe]).unconfirmed ?? "", /compaction entry 2 /);
		// (Copying a real entry's id and length over that entry is a rewrite of earlier bytes: the evidence ledger makes the
		// unit invalid, src/evidence.ts.)
		// Rule A for stock counts only the compactions and errors in Pi's events (the harness's step records): an engine
		// log or session file line cannot add a stock failure. For an engine arm the engine log's lines can only add
		// failures of that arm's own, which score its probes as misses: an appended line never helps the arm that wrote it.
		assert.deepEqual(contextFailures(false, [{ compactions: [], errors: [] }], "[t] overflow retry budget exhausted", true), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the mock's test knob forgets k in 10 of the candidate's probes, by cue, and none of stock's", async () => {
	const { forgets } = await import("../mock/policy.ts");
	const engine = new Set(["read", "bash", "context_search", "context_recall"]);
	const cues = Array.from({ length: 200 }, (_, i) => `cue number ${i}`);
	const n = (k: number, names: Set<string>) => cues.filter((c) => forgets(c, names, k)).length;
	assert.equal(n(0, engine), 0);
	assert.equal(n(3, new Set(["read", "bash"])), 0);
	assert.ok(n(3, engine) > 40 && n(3, engine) < 80, String(n(3, engine)));
	assert.equal(n(10, engine), 200);
	// The same cue is forgotten every time it is asked.
	assert.deepEqual(cues.map((c) => forgets(c, engine, 3)), cues.map((c) => forgets(c, engine, 3)));
});

test("the NOISY BASELINE rule text names no empty list of earlier runs", async () => {
	const { noisyRule } = await import("../src/summarize.ts");
	const base = { maxFactDrop: 0.1, summaryValues: { k: 5, m: 3 }, whenFlagged: "floor or repeat" as const };
	const none = noisyRule({ ...base, earlierRuns: [], notApplicable: { a: "stock is a new build" } }, "stock");
	assert.doesNotMatch(none, /mean of +on/);
	assert.match(none, /flagged when stock's compaction summary at the probes holds fewer than 5 of the 10 planted values in more than 3 units \(the fall from earlier gate runs is not read: stock is a new build\);/);
	const two = noisyRule({ ...base, earlierRuns: [{ run: "r1" }, { run: "r2" }] } as never, "stock");
	assert.match(two, /more than 10% below the mean of r1 and r2 on the same sessions, or when its compaction summary/);
});
