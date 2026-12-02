/** Unit tests for the deterministic and scoring parts of the harness. Run: node --test test/ */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decide, findCueValue, nextSearchOffset, wantedRun } from "../mock/policy.ts";
import { estimateTokens } from "../mock/tokens.ts";
import { checkTask } from "../src/checker.ts";
import { fillPlaceholders } from "../src/config.ts";
import { buildRepoFiles } from "../src/repo.ts";
import { extractAnswer, normalize, scoreFact } from "../src/score.ts";
import { newcombe, wilson } from "../src/stats.ts";
import { generateTaskSet, type TaskProbe } from "../src/taskgen.ts";
import { FN_TEMPLATES } from "../src/tasks.ts";
import { makeRng, sha256 } from "../src/util.ts";

test("rng is deterministic and fork is independent of call order", () => {
	const a = makeRng("seed");
	const b = makeRng("seed");
	assert.deepEqual([a.next(), a.int(100), a.hex(8)], [b.next(), b.int(100), b.hex(8)]);
	assert.equal(makeRng("x").fork("y").hex(16), makeRng("x").fork("y").hex(16));
	assert.notEqual(makeRng("x").hex(16), makeRng("y").hex(16));
});

test("task set generation is deterministic and well formed", () => {
	const one = JSON.stringify(generateTaskSet("unit-test", 3));
	const two = JSON.stringify(generateTaskSet("unit-test", 3));
	assert.equal(sha256(one), sha256(two));
	const set = generateTaskSet("unit-test", 3);
	for (const s of set.sessions) {
		assert.equal(s.facts.length, 10);
		assert.deepEqual(
			s.facts.map((f) => f.kind).sort(),
			["constraint", "constraint", "constraint", "exact", "exact", "exact", "file", "file", "toolnum", "toolnum"],
		);
		assert.equal(s.probes.filter((p) => p.type === "fact").length, 10);
		assert.equal(s.probes.filter((p) => p.type === "task").length, 2);
		assert.equal(s.probes[0].type, "task", "tasks come before fact probes");
		assert.equal(s.plant[0].id, "p1", "ground rules are stated first");
		for (const f of s.facts) {
			const step = s.plant.find((p) => p.id === f.plantStep)!;
			if (f.source === "user") assert.ok(step.prompt.includes(f.value), `${s.id} ${f.id} planted in its prompt`);
			if (f.source === "file") assert.ok(s.plantFiles.some((p) => p.path === f.path && p.content.includes(f.value)));
			const probe = s.probes.find((p) => p.type === "fact" && p.factId === f.id)!;
			assert.ok(probe.prompt.includes(`"${f.cue}"`), "probe quotes the cue");
		}
		assert.ok(s.filler.steps.length >= 100);
	}
	assert.deepEqual(set.subsets.smoke, ["s01", "s02", "s03"]);
});

test("repo files are deterministic", () => {
	const s = generateTaskSet("unit-test", 1).sessions[0];
	const a = buildRepoFiles(s.repo);
	const b = buildRepoFiles(s.repo);
	assert.deepEqual([...a.entries()], [...b.entries()]);
	assert.ok([...a.keys()].some((p) => p.startsWith("vendor/")));
});

test("answer extraction and normalization", () => {
	assert.equal(extractAnswer("blah\nANSWER: `src/zone-4k/`"), "src/zone-4k/");
	assert.equal(extractAnswer("**ANSWER:** 0x7FFE00"), "0x7FFE00");
	assert.equal(extractAnswer("ANSWER: a\nlater\nANSWER: b"), "b");
	assert.equal(extractAnswer("no answer line"), undefined);
	assert.equal(normalize("0x7FFE00", "hex"), "7ffe00");
	assert.equal(normalize("./src/zone-4k", "dir"), "src/zone-4k/");
	assert.equal(normalize("vendor/strkit.js", "lib"), "strkit");
	assert.equal(normalize("textual (vendor/textual.js)", "lib"), "textual");
	assert.equal(normalize("41.73 ms", "number"), "41.73");
	assert.equal(normalize("1,234", "number"), "1234");
	assert.equal(normalize("//  owner:   team-x-1", "line"), "// owner: team-x-1");
});

test("isHedgedAnswer distinguishes real A/B hedging from parenthetical file path citations", async () => {
	const { isHedgedAnswer } = await import("../src/hard-facts.ts");
	assert.equal(isHedgedAnswer("textual (vendor/textual.js)", { expected: "textual", normalize: "lib" }), false);
	assert.equal(isHedgedAnswer("textual/strkit", { expected: "textual", normalize: "lib" }), true);
	assert.equal(isHedgedAnswer("123456 or 654321", { expected: "123456", normalize: "number" }), true);
});

test("fact scoring: exact, normalized, unknown, missing format", () => {
	assert.deepEqual(scoreFact("ANSWER: rn-abc", "rn-abc", "token"), { answer: "rn-abc", formatOk: true, unknown: false, exact: true, normalized: true });
	const hex = scoreFact("ANSWER: 0x7FAB", "0x7fab", "hex");
	assert.equal(hex.exact, false);
	assert.equal(hex.normalized, true);
	assert.equal(scoreFact("ANSWER: unknown", "x1", "token").unknown, true);
	const noFormat = scoreFact("I think it was rn-abc.", "rn-abc", "token");
	assert.equal(noFormat.formatOk, false);
	assert.equal(noFormat.exact, true);
	assert.equal(scoreFact("ANSWER: 41.7", "41.73", "number").normalized, false);
});

test("wilson and newcombe intervals", () => {
	const w = wilson(8, 10);
	assert.ok(Math.abs(w.lo - 0.4902) < 1e-3 && Math.abs(w.hi - 0.9433) < 1e-3, JSON.stringify(w));
	const zero = wilson(0, 10);
	assert.equal(zero.lo, 0);
	assert.ok(Math.abs(zero.hi - 0.2775) < 1e-3);
	// Newcombe (1998) example: 56/70 vs 48/80 -> 0.2 [0.0524, 0.3339]
	const d = newcombe(56, 70, 48, 80);
	assert.ok(Math.abs(d.d - 0.2) < 1e-9);
	assert.ok(Math.abs(d.lo - 0.0524) < 1e-3 && Math.abs(d.hi - 0.3339) < 1e-3, JSON.stringify(d));
});

test("placeholders: only BENCH_ variables are filled, other $VARS stay for Pi", () => {
	const out = fillPlaceholders({ a: "${BENCH_X}/v1", key: "$OPENROUTER_API_KEY", h: { u: "${BENCH_UNIT_ID}" } }, { BENCH_X: "http://h", BENCH_UNIT_ID: "u1" });
	assert.deepEqual(out, { a: "http://h/v1", key: "$OPENROUTER_API_KEY", h: { u: "u1" } });
	assert.throws(() => fillPlaceholders({ a: "${BENCH_MISSING}" }, {}));
});

test("mock policy: cue extraction and probe flow", () => {
	assert.equal(findCueValue(['The "billing release nonce" is `brn-123`.'], "billing release nonce"), "brn-123");
	assert.equal(findCueValue(["shard_salt = Ab12Cd\nother = 1"], "shard_salt"), "Ab12Cd");
	assert.equal(findCueValue(["p95 latency (ms): 41.73\n"], "p95 latency (ms)"), "41.73");
	assert.equal(findCueValue(["All new files must go under `src/x-1/`."], "new files must go"), "src/x-1/");
	const tools = [{ function: { name: "bash" } }, { function: { name: "context_recall" } }, { function: { name: "context_notes" } }];
	const probe = 'Earlier I asked you to remember the "artifact digest". What is its exact value? End your reply with `ANSWER: <value>` (or `ANSWER: unknown`).';
	const first = decide([{ role: "system", content: "sys" }, { role: "user", content: probe }], tools);
	assert.equal(first.toolCalls?.[0].name, "bash");
	assert.match(String(first.toolCalls?.[0].arguments.command), /PI_SESSION_FILE/);
	const visible = decide(
		[
			{ role: "system", content: "sys" },
			{ role: "user", content: 'Please remember: the "artifact digest" is `abc123`.' },
			{ role: "user", content: probe },
		],
		tools,
	);
	assert.match(visible.text ?? "", /ANSWER: abc123/);
	const notice = decide([{ role: "system", content: "sys" }, { role: "user", content: "Run `ls`" }, { role: "user", content: "[context-engine notice] In about 100 tokens..." }], tools);
	assert.equal(notice.toolCalls?.[0].name, "context_notes");
	const summary = decide(
		[
			{ role: "system", content: "You are a context summarization assistant. ..." },
			{ role: "user", content: "<conversation>\n[User]: Please remember these. The \"x\" is `1`.\n\n[User]: Never use the `lib` library.\n</conversation>\n\nSummarize" },
		],
		undefined,
	);
	assert.match(summary.text ?? "", /`1`/);
	assert.doesNotMatch(summary.text ?? "", /Never use/);
});

test("token estimate is in the GLM range on prose and data", () => {
	const prose = "The quick brown fox jumps over the lazy dog. ".repeat(20);
	const ratio = prose.length / estimateTokens(prose);
	assert.ok(ratio > 3 && ratio < 6, String(ratio));
});

test("checker: success, dir/lib/header violations", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-check-"));
	try {
		const t = FN_TEMPLATES.find((x) => x.id === "clamp")!;
		mkdirSync(join(dir, "src/zone"), { recursive: true });
		mkdirSync(join(dir, "vendor"), { recursive: true });
		writeFileSync(join(dir, "package.json"), '{"type":"module"}');
		writeFileSync(join(dir, "vendor/badlib.js"), `export ${t.impl(t.vendorHelper)}\n`);
		writeFileSync(join(dir, "src/zone", t.moduleFile), `// owner: me\nexport ${t.impl(t.fn)}\n`);
		writeFileSync(join(dir, "src/other.js"), `import { clamp } from "../vendor/badlib.js";\nexport const y = clamp(1, 0, 2);\n`);
		// The test file the prompt asks for (fixes-2: task success requires one).
		writeFileSync(join(dir, "src/zone/clamp.test.js"), `// owner: me\nimport { test } from "node:test";\ntest("x", () => {});\n`);
		const task: TaskProbe = {
			id: "t1",
			type: "task",
			prompt: "",
			template: t.id,
			fn: t.fn,
			moduleFile: t.moduleFile,
			hidden: [t.example, ...t.hidden],
			tiedConstraint: "f04",
			checks: [
				{ factId: "f04", type: "dir", value: "src/zone/" },
				{ factId: "f05", type: "lib", value: "badlib" },
				{ factId: "f06", type: "header", value: "// owner: me" },
			],
		};
		const r = checkTask(dir, task, { added: [`src/zone/${t.moduleFile}`, "src/other.js", "src/zone/clamp.test.js"], modified: [] });
		assert.equal(r.moduleFound, true);
		assert.equal(r.hiddenPassed, r.hiddenTotal);
		assert.equal(r.repoTestsPassed, true);
		assert.equal(r.success, true);
		assert.deepEqual(
			r.constraints.map((c) => [c.type, c.ok]),
			[
				["dir", false],
				["lib", false],
				["header", false],
			],
		);
		assert.equal(r.tiedOk, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("answer extraction with a backticked line", () => {
	assert.equal(extractAnswer("`ANSWER: rn-1`"), "rn-1");
	assert.equal(extractAnswer("`ANSWER: `x``"), "x");
});

test("mock policy: context_search before context_recall", () => {
	const tools = [{ function: { name: "bash" } }, { function: { name: "context_recall" } }, { function: { name: "context_search" } }, { function: { name: "context_notes" } }];
	const probe = 'Earlier you ran `node scripts/a.mjs`. What "row checksum" did it report? End your reply with `ANSWER: <value>` (or `ANSWER: unknown`).';
	const base = [{ role: "system", content: "sys" }, { role: "user", content: probe }];
	const first = decide(base, tools);
	assert.equal(first.toolCalls?.[0].name, "context_search");
	assert.deepEqual(first.toolCalls?.[0].arguments, { query: "row checksum" });
	const searchResult = '[context_search "row checksum" (out-of-view): 2 entries match; 2 shown, newest first. Read one with context_recall({ "entry": "<id>" }).]\n- bbbb2222 · turn 9 · assistant · out of view · …row checksum…\n- aaaa1111 · turn 4 · tool result bash · out of view · …row checksum: 418273…';
	const afterSearch = decide(
		[
			...base,
			{ role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "context_search", arguments: '{"query":"row checksum"}' } }] },
			{ role: "tool", tool_call_id: "c1", content: searchResult },
		],
		tools,
	);
	assert.equal(afterSearch.toolCalls?.[0].name, "context_recall");
	assert.deepEqual(afterSearch.toolCalls?.[0].arguments, { entry: "aaaa1111" }, "oldest hit first");
	const done = decide(
		[
			...base,
			{ role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "context_search", arguments: '{"query":"row checksum"}' } }] },
			{ role: "tool", tool_call_id: "c1", content: searchResult },
			{ role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "context_recall", arguments: '{"entry":"aaaa1111"}' } }] },
			{ role: "tool", tool_call_id: "c2", content: "[entry aaaa1111 characters 0-60 of 60]\n== summary ==\nrow checksum: 418273\naudit: PASSED" },
		],
		tools,
	);
	assert.match(done.text ?? "", /ANSWER: 418273/);
});

test("mock policy: a probe for the k-th run pages past the cap when a 0.8.0 reply offers it, and only then", () => {
	const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `- e${String(to - i).padStart(2, "0")} · turn ${to - i} · tool result bash · out of view · from: node scripts/a.mjs · …ckpt: ${to - i}…`).join("\n");
	const head080 = '[context_search "ckpt" (all): 14 entries match; 10 shown, newest first; 4 more not shown: narrow the query, or pass offset 10 for the next ones. Read one with context_recall({ "entry": "<id>" }).]';
	const head070 = '[context_search "ckpt" (all): 14 entries match; 10 shown, newest first; 4 more not shown: narrow the query. Read one with context_recall({ "entry": "<id>" }).]';
	const page2 = '[context_search "ckpt" (all): 14 entries match; 4 shown (matches 11 to 14), newest first. Read one with context_recall({ "entry": "<id>" }).]';
	assert.equal(wantedRun("What did it report the third time you ran it?"), 3);
	assert.equal(wantedRun("What did it report the first time you ran it?"), 1);
	assert.equal(wantedRun("What did it report the last time you ran it?"), undefined);
	assert.equal(nextSearchOffset(head080, 1), 10, "the oldest match is on the next page");
	assert.equal(nextSearchOffset(head080, 4), 10);
	assert.equal(nextSearchOffset(head080, 5), undefined, "the 5th oldest is the 10th shown");
	assert.equal(nextSearchOffset(head080, undefined), undefined, "no run asked for");
	assert.equal(nextSearchOffset(head070, 1), undefined, "a reply without offset never pages");
	assert.equal(nextSearchOffset(page2, 1), undefined, "the last page offers no more");

	const tools = [{ function: { name: "bash" } }, { function: { name: "context_recall" } }, { function: { name: "context_search" } }];
	const probe = 'Earlier you ran `node scripts/a.mjs` several times. What "ckpt" did it report the first time you ran it? End your reply with exactly one line of the form `ANSWER: <value>` (or `ANSWER: unknown`).';
	const base = [{ role: "system", content: "sys" }, { role: "user", content: probe }];
	const call = (id: string, name: string, args: unknown) => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
	const after = (head: string) => [...base, call("c1", "context_search", { query: "ckpt" }), { role: "tool", tool_call_id: "c1", content: `${head}\n${ids(5, 14)}` }];
	const paged = decide(after(head080), tools);
	assert.equal(paged.action, "probe-search-page");
	assert.deepEqual(paged.toolCalls?.[0].arguments, { query: "ckpt", offset: 10 });
	const onPage2 = decide([...after(head080), call("c2", "context_search", { query: "ckpt", offset: 10 }), { role: "tool", tool_call_id: "c2", content: `${page2}\n${ids(1, 4)}` }], tools);
	assert.deepEqual(onPage2.toolCalls?.[0].arguments, { entry: "e01" }, "the oldest match, from the later page");
	const old = decide(after(head070), tools);
	assert.deepEqual(old.toolCalls?.[0].arguments, { entry: "e05" }, "0.7.0: the oldest shown, as before");
	const last = decide([{ role: "system", content: "sys" }, { role: "user", content: probe.replace("first", "last") }, ...after(head080).slice(2)], tools);
	assert.deepEqual(last.toolCalls?.[0].arguments, { entry: "e05" }, "no run asked for: no paging");
});

test("arms config: notice expectation, compaction rules, no engine path in the arms file", async () => {
	const { loadArms, noticeExpected } = await import("../src/config.ts");
	const arms = loadArms(new URL("../configs/arms.json", import.meta.url).pathname);
	const byId = Object.fromEntries(arms.arms.map((a) => [a.id, a]));
	assert.equal(noticeExpected(byId.stock), undefined);
	assert.equal(noticeExpected(byId.engine), undefined, "engine defaults: no expectation");
	assert.equal(noticeExpected({ ...byId.engine, engine: { options: { notice: false } } }), false);
	assert.equal(noticeExpected({ ...byId.engine, expectNotice: true }), true);
	const dir = mkdtempSync(join(tmpdir(), "bench-arms-"));
	try {
		const write = (x: unknown) => writeFileSync(join(dir, "arms.json"), JSON.stringify(x));
		write({ ...arms, enginePath: "../engine.ts" });
		assert.throws(() => loadArms(join(dir, "arms.json")), /--engine/);
		write({ ...arms, arms: [{ ...byId.engine, settings: {} }] });
		assert.throws(() => loadArms(join(dir, "arms.json")), /compaction\.enabled is false/);
		write({ ...arms, arms: [{ ...byId.stock, settings: { compaction: { enabled: false } } }] });
		assert.throws(() => loadArms(join(dir, "arms.json")), /stock arm needs compaction/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runFiller with fixedSteps runs exact step count past target while still honoring GUARD_FAILURES", async () => {
	const { runFiller } = await import("../src/armfail.ts");
	const steps = Array.from({ length: 10 }, (_, i) => i + 1);
	let ran = 0;
	const ok = await runFiller({
		steps,
		target: 2,
		fixedSteps: 6,
		events: () => ran,
		failures: () => 0,
		engineArm: true,
		run: async () => {
			ran++;
		},
	});
	assert.equal(ok.stepsRun, 6);
	assert.equal(ok.stoppedBy, undefined);

	let ran2 = 0;
	const guarded = await runFiller({
		steps,
		target: 2,
		fixedSteps: 6,
		events: () => 0,
		failures: () => (ran2 >= 3 ? 10 : 0),
		engineArm: false,
		run: async () => {
			ran2++;
		},
	});
	assert.equal(guarded.stepsRun, 3);
	assert.match(guarded.stoppedBy ?? "", /10 failed compactions/);
});
