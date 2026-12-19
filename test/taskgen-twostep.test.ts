/** Task set v3-twostep (src/taskgen-twostep.ts), its miss classes, and the model-call error rule (src/modelerrors.ts). */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hardFactRecord, missClass } from "../src/hard-facts.ts";
import { modelCallProblems } from "../src/modelerrors.ts";
import { scoreFact } from "../src/score.ts";
import type { FactProbe } from "../src/taskgen.ts";
import { engineSnippet, generateTwostepTaskSet, verifyTwostepTaskSet } from "../src/taskgen-twostep.ts";

const work = () => mkdtempSync(join(tmpdir(), "taskgen-twostep-"));

test("v3-twostep: deterministic, 8 facts by design, and its own checks pass", () => {
	const a = generateTwostepTaskSet("e4-v3-twostep", 1);
	assert.deepEqual(a, generateTwostepTaskSet("e4-v3-twostep", 1));
	const s = a.sessions[0];
	assert.deepEqual(s.facts.filter((f) => f.design).map((f) => f.id), ["c1", "c2", "c3", "c4", "n1", "n2", "k1", "k2"]);
	assert.equal(s.plant[0].id, "p1");
	const dir = work();
	try {
		assert.equal(verifyTwostepTaskSet(a, dir).length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v3-twostep: the checks refuse a probe that gives the pointer away, and a pointer in the first section", () => {
	const dir = work();
	try {
		const give = generateTwostepTaskSet("e4-v3-twostep", 1);
		const c1 = give.sessions[0].facts.find((f) => f.id === "c1")!;
		const q = give.sessions[0].probes.find((p) => p.type === "fact" && p.factId === "c1")!;
		q.prompt = `${q.prompt} (it was ${c1.pointer})`;
		assert.throws(() => verifyTwostepTaskSet(give, dir), /gives the pointer away/);
		const first = generateTwostepTaskSet("e4-v3-twostep", 1);
		const f1 = first.sessions[0].facts.find((f) => f.id === "c1")!;
		f1.pointer = "shard.01";
		const dir2 = work();
		try {
			assert.throws(() => verifyTwostepTaskSet(first, dir2), /pointer not in|first|snippet|appears/);
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v3-twostep: the snippet centres on the first query word, in the query's order, that the text holds", () => {
	const text = `${"x".repeat(200)} alpha ${"y".repeat(200)} beta value-b ${"z".repeat(200)}`;
	assert.match(engineSnippet(text, ["beta", "alpha"])!, /beta value-b/);
	assert.doesNotMatch(engineSnippet(text, ["alpha", "beta"])!, /value-b/);
	assert.equal(engineSnippet(text, ["gamma"]), undefined);
});

test("v3-twostep: miss classes add wrong hop (another id's value) and wrong occurrence (another run's)", () => {
	const c: FactProbe = { id: "q01", type: "fact", factId: "c4", kind: "file", prompt: "", cue: "replay_token", expected: "AAAA1111", normalize: "token", design: "twostep", stale: "BBBB2222", others: ["BBBB2222", "CCCC3333"] };
	const cls = (fp: FactProbe, reply: string) => missClass(fp, scoreFact(reply, fp.expected, fp.normalize));
	assert.equal(cls(c, "ANSWER: AAAA1111"), "exact");
	assert.equal(cls(c, "ANSWER: BBBB2222"), "stale");
	assert.equal(cls(c, "ANSWER: CCCC3333"), "wrong-hop");
	const n: FactProbe = { id: "q02", type: "fact", factId: "n1", kind: "toolnum", prompt: "", cue: "low watermark", expected: "333333", normalize: "number", design: "nth", others: ["111111", "444444"] };
	assert.equal(cls(n, "ANSWER: 444,444"), "wrong-occurrence");
	assert.equal(cls(n, "ANSWER: 555555"), "other");
});

test("model-call errors: an auth error anywhere, or a plant step's model-call error, makes the unit invalid", () => {
	const ok = { id: "w001", phase: "filler", requests: 3, stopReasons: ["toolUse", "stop"], errors: [] };
	assert.deepEqual(modelCallProblems([ok]), { invalid: [], warnings: [] });
	const auth = { id: "w002", phase: "filler", requests: 2, stopReasons: ["error"], errors: ['401: {"error":{"message":"API key expired."}}'] };
	assert.match(modelCallProblems([ok, auth]).invalid.join(";"), /authentication errors.*w002/);
	const plant = { id: "a3", phase: "plant", requests: 1, stopReasons: ["error"], errors: ["500 upstream"] };
	assert.match(modelCallProblems([plant]).invalid.join(";"), /plant steps without a usable response .*a3:error/);
	// A timed-out plant step invalidates the unit (plant files are deleted right after plant); a timed-out filler step is left to filler rules.
	const timedOutPlant = { id: "a4", phase: "plant", requests: 4, stopReasons: ["length", "aborted"], errors: ["Request was aborted"], timedOut: true };
	assert.match(modelCallProblems([timedOutPlant]).invalid.join(";"), /plant steps timed out.*a4/);
	const timedOutFiller = { id: "w002", phase: "filler", requests: 4, stopReasons: ["length", "aborted"], errors: ["Request was aborted"], timedOut: true };
	assert.deepEqual(modelCallProblems([timedOutFiller]).invalid, []);
	const filler = { id: "w003", phase: "filler", requests: 4, stopReasons: ["toolUse", "error"], errors: ["The operation was aborted"] };
	const r = modelCallProblems([filler]);
	assert.deepEqual(r.invalid, []);
	assert.match(r.warnings.join(";"), /w003/);
});

test("v3-twostep-r2: N staged, everything else byte for byte v3-twostep's, and its own checks pass", () => {
	const r2 = generateTwostepTaskSet("e4-v3-twostep", 1, "r2");
	assert.equal(r2.variant, "r2");
	const s = r2.sessions[0];
	const n = s.facts.filter((f) => f.design === "nth");
	assert.ok(n.every((f) => f.staged && f.runs!.every((v) => /^\d{8}$/.test(v))));
	const staged = [...s.plant, ...s.replant!.steps].filter((p) => p.stage);
	assert.equal(staged.length, 12);
	for (const f of n) for (const pf of [...s.plantFiles, ...s.replant!.files].filter((p) => p.path === f.path)) for (const v of f.runs!) assert.ok(!pf.content.includes(v));
	const dir = work();
	try {
		assert.match(verifyTwostepTaskSet(r2, dir)[0], /staged.*pinned filler collisions: c2:630287,120938 k2:\*92\.25/);
		// A change outside N is refused.
		const moved = generateTwostepTaskSet("e4-v3-twostep", 1, "r2");
		moved.sessions[0].facts.find((f) => f.id === "c1")!.value = "x";
		assert.throws(() => verifyTwostepTaskSet(moved, dir), /differs from v3-twostep outside N/);
		// A value back in the script's source is refused.
		const leak = generateTwostepTaskSet("e4-v3-twostep", 1, "r2");
		const f1 = leak.sessions[0].facts.find((f) => f.id === "n1")!;
		const pf = leak.sessions[0].plantFiles.find((p) => p.path === f1.path)!;
		pf.content += `// ${f1.runs![0]}\n`;
		assert.throws(() => verifyTwostepTaskSet(leak, dir), /differs from v3-twostep outside N|in the script's source/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v3-twostep-r2: a staged N fact is void unless each value is in exactly one tool result, its own run's", () => {
	const s = generateTwostepTaskSet("e4-v3-twostep", 1, "r2").sessions[0];
	const f = s.facts.find((x) => x.id === "n1")!;
	const fp = s.probes.find((p) => p.type === "fact" && p.factId === "n1") as FactProbe;
	const prompt = s.plant.find((p) => p.stage?.content.trim() === f.runs![0])!.prompt;
	const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text: text }] } });
	const tool = (text: string) => ({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: text }] } });
	const runs = f.runs!.flatMap((v) => [user(prompt), tool(`== consumer checkpoint check ==\nmetric: ${f.cue}\n${f.cue}: ${v}\n`)]);
	const dir = work();
	try {
		const file = join(dir, "s.jsonl");
		const rec = (extra: object[]) => {
			writeFileSync(file, [...runs, ...extra, user(s.probes[0].prompt)].map((e) => JSON.stringify(e)).join("\n"));
			return hardFactRecord(s, fp, { score: scoreFact(`ANSWER: ${f.value}`, f.value, "number") }, file)!;
		};
		const clean = rec([]);
		assert.equal(clean.void, false);
		assert.equal(clean.runsInTranscript, 6);
		// A source read or grep that prints the cue line but no value is not a run, and leaves the fact countable.
		assert.equal(rec([user("w"), tool(`metric: ${f.cue}\nno new reading`)]).void, false);
		// The state file read in another step: the value is in two tool results.
		const seen = rec([user("w"), tool(`${f.runs![1]}\n`)]);
		assert.equal(seen.void, true);
		assert.deepEqual(seen.runs!.map((r) => r.own), [true, false, true, true, true, true]);
		// The engine's own retrieval quoting an earlier run is not a second copy (the r2b criteria): counted apart.
		const ctxHit = { type: "message", message: { role: "toolResult", toolName: "context_search", content: [{ type: "text", text: `- ab12cd34 · turn 3 · tool result bash · ${f.cue}: ${f.runs![1]}` }] } };
		const searched = rec([user("w"), ctxHit]);
		assert.equal(searched.void, false);
		assert.equal(searched.runs![1].contextHits, 1);
		assert.equal(searched.runsInTranscript, 6);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
