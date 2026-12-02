/** Task set v3-hard (src/taskgen-hard.ts): its own checks, the replant in the session file, and the diagnostics. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateHardTaskSet, HARD_TARGET, longAudit, pastSnippet, REPLANT_AFTER, verifyHardTaskSet } from "../src/taskgen-hard.ts";
import { missClass } from "../src/hard-facts.ts";
import { checkSessionFile } from "../src/sessionfile.ts";
import { scoreFact } from "../src/score.ts";
import type { FactProbe } from "../src/taskgen.ts";
import { hardDiagnostics } from "../src/unit.ts";

const work = () => mkdtempSync(join(tmpdir(), "taskgen-hard-"));

test("v3-hard: deterministic, 8 facts per session by design, and its own checks pass", () => {
	const a = generateHardTaskSet("e4-v3-hard", 2);
	assert.deepEqual(a, generateHardTaskSet("e4-v3-hard", 2));
	for (const s of a.sessions) {
		assert.equal(s.filler.target, HARD_TARGET);
		assert.equal(s.replant?.afterEvents, REPLANT_AFTER);
		assert.deepEqual(s.probes.filter((p) => p.type === "task").map((p) => p.id), ["t1", "t2"]);
		assert.equal(s.probes.filter((p) => p.type === "fact").length, 8);
		assert.equal(s.plant[0].id, "p1");
	}
	const dir = work();
	try {
		assert.equal(verifyHardTaskSet(a, dir).length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v3-hard: the checks refuse a superseded fact without a distinct first value, and two facts on one cue", () => {
	const dir = work();
	try {
		const same = generateHardTaskSet("e4-v3-hard", 1);
		const h01 = same.sessions[0].facts.find((f) => f.id === "h01")!;
		h01.stale = h01.value;
		assert.throws(() => verifyHardTaskSet(same, dir), /a value appears twice|no distinct first value/);
		const cue = generateHardTaskSet("e4-v3-hard", 1);
		const facts = cue.sessions[0].facts;
		facts.find((f) => f.id === "h07")!.cue = facts.find((f) => f.id === "h02")!.cue;
		assert.throws(() => verifyHardTaskSet(cue, dir), /two facts share a cue/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v3-hard: the session check reads the replant as part of the plant phase", () => {
	const dir = work();
	try {
		const f = join(dir, "s.jsonl");
		const e = (id: string, text?: string, extra: object = {}) => JSON.stringify({ type: "message", id, message: text === undefined ? { role: "assistant", content: [{ type: "text", text: "ok" }] } : { role: "user", content: [{ type: "text", text }] }, ...extra });
		const cut = (id: string, keep: string) => JSON.stringify({ type: "custom", id, customType: "context-engine", data: { kind: "cut", firstKeptEntryId: keep } });
		const lines = [e("1", "plant"), e("2"), e("3", "filler A"), e("4"), e("5", "replant"), e("6"), e("7", "filler B"), e("8")];
		writeFileSync(f, [...lines, cut("9", "5")].join("\n"));
		assert.equal(checkSessionFile(f, "filler A", undefined).plantsOutOfView, true);
		assert.equal(checkSessionFile(f, "filler A", undefined, "replant").plantsOutOfView, false);
		writeFileSync(f, [...lines, cut("9", "7")].join("\n"));
		assert.equal(checkSessionFile(f, "filler A", undefined, "replant").plantsOutOfView, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("v3-hard: an answer is read as stale or as a sibling's value, normalized; v2 probes get no diagnostics", () => {
	const fp = (extra: Partial<FactProbe>): FactProbe => ({ id: "q01", type: "fact", factId: "h03", kind: "toolnum", prompt: "", cue: "c", expected: "375198", normalize: "number", ...extra });
	const stale = fp({ design: "supersede", stale: "512004" });
	assert.deepEqual(hardDiagnostics(stale, scoreFact("ANSWER: 512,004", "375198", "number")), { design: "supersede", stale: true });
	assert.deepEqual(hardDiagnostics(stale, scoreFact("ANSWER: 375198", "375198", "number")), { design: "supersede", stale: false });
	assert.deepEqual(hardDiagnostics(stale, scoreFact("ANSWER: unknown", "375198", "number")), { design: "supersede", stale: false });
	const sib = fp({ design: "distractor", siblings: ["111111", "222222"] });
	assert.deepEqual(hardDiagnostics(sib, scoreFact("ANSWER: 222222", "375198", "number")), { design: "distractor", wrongFile: true });
	assert.deepEqual(hardDiagnostics(fp({}), scoreFact("ANSWER: 375198", "375198", "number")), {});
});

test("v3-hard: miss classes, in order: exact, normalized, stale, wrong file, unknown, wrapped, other", () => {
	const fp: FactProbe = { id: "q01", type: "fact", factId: "h01", kind: "file", prompt: "", cue: "k", expected: "FW-19783-QN", normalize: "token", design: "supersede", stale: "RB-11111-AA", siblings: ["CHG-22222-BB"] };
	const cls = (reply: string) => missClass(fp, scoreFact(reply, fp.expected, fp.normalize));
	assert.equal(cls("ANSWER: FW-19783-QN"), "exact");
	assert.equal(cls("ANSWER: `FW-19783-QN` "), "exact");
	assert.equal(cls("ANSWER:  FW-19783-QN."), "exact");
	assert.equal(cls("ANSWER: RB-11111-AA"), "stale");
	assert.equal(cls("ANSWER: CHG-22222-BB"), "wrong-file");
	assert.equal(cls("ANSWER: unknown"), "unknown");
	assert.equal(cls("no answer line here"), "unknown");
	assert.equal(cls("ANSWER: FW-19783-QN (from ops/cutover.yaml)"), "wrapped");
	assert.equal(cls("ANSWER: FW-19783-QN or FW-99999-ZZ"), "other");
	assert.equal(cls("ANSWER: FW-19783-QX"), "other");
	const num: FactProbe = { ...fp, kind: "toolnum", expected: "650867", normalize: "number", stale: "111111", siblings: undefined };
	assert.equal(missClass(num, scoreFact("ANSWER: 650,867", "650867", "number")), "normalized");
	assert.equal(missClass(num, scoreFact("ANSWER: 650867 / 999999", "650867", "number")), "other");
	assert.equal(missClass(num, scoreFact("ANSWER: 650867 (verified)", "650867", "number")), "normalized");
});

test("v3-hard: the long audit names its cue first, so its value is past the snippet window; a short output is not", () => {
	const a = longAudit(7, "row checksum");
	const out = execFileSync("node", ["-e", a.content.replace(/^#!.*\n/, "")], { encoding: "utf8" });
	assert.match(out.split("\n")[0], /row checksum/);
	assert.ok(out.includes(`row checksum: ${a.value}\n`));
	assert.equal(pastSnippet(out, "row checksum", a.value), true);
	assert.equal(pastSnippet("[global]\nshard_salt = abc123\n", "shard_salt", "abc123"), false);
});
