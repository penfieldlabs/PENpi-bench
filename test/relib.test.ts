/** relib: the lib rule read again from the session files (review finding M2). Run: node --test test/ */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadDecision } from "../src/config.ts";
import { relibRun, replayFile, shellWrites } from "../src/relib.ts";

const CWD = "/scratch/run/stock-s01/repo";

function call(t: number, name: string, args: Record<string, unknown>) {
	return JSON.stringify({ type: "message", timestamp: new Date(t).toISOString(), message: { role: "assistant", timestamp: t, content: [{ type: "toolCall", id: `c${t}`, name, arguments: args }] } });
}

function unit(root: string, arm: string, lines: string[], lib: { ok: boolean | null; detail: string }, added: string[]) {
	const dir = join(root, "units", arm, "s01");
	mkdirSync(join(dir, "sessions"), { recursive: true });
	writeFileSync(join(dir, "sessions", "s.jsonl"), `${JSON.stringify({ type: "session", id: "x" })}\n${lines.join("\n")}\n`);
	writeFileSync(join(dir, "launch.json"), JSON.stringify({ cwd: CWD }));
	writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ t: 2000, bench: "step-end", phase: "task", step: "t1" })}\n`);
	const task = {
		id: "t1",
		type: "task",
		score: { moduleFound: true, modulePath: added[0], success: true, added, modified: [], constraints: [{ factId: "f05", type: "lib", ...lib }], tiedOk: lib.ok, allOk: lib.ok !== false },
	};
	writeFileSync(join(dir, "result.json"), JSON.stringify({ unitId: `r.${arm}.s01`, arm, session: "s01", valid: true, invalidReasons: [], probes: [task] }));
}

test("replayFile: write then edit, relative and absolute paths, nothing after the task's end", () => {
	const ops = [
		{ t: 100, name: "write", args: { path: "src/a.js", content: "export const a = 1;\n" } },
		{ t: 200, name: "edit", args: { path: `${CWD}/src/a.js`, edits: [{ oldText: "1", newText: "2" }] } },
		{ t: 900, name: "write", args: { path: "src/a.js", content: "late" } },
	];
	assert.deepEqual(replayFile(ops, CWD, "src/a.js", 500), { file: "src/a.js", text: "export const a = 2;\n" });
	assert.equal(replayFile(ops, CWD, "src/b.js", 500).unknown, "no write call for this path");
	const miss = [...ops.slice(0, 1), { t: 150, name: "edit", args: { path: "src/a.js", oldText: "absent", newText: "x" } }];
	assert.match(replayFile(miss, CWD, "src/a.js", 500).unknown ?? "", /old text/);
	const shell = [...ops.slice(0, 1), { t: 150, name: "bash", args: { command: "echo 'x' >> src/a.js" } }];
	assert.equal(replayFile(shell, CWD, "src/a.js", 500).unknown, "changed by a shell command");
});

test("shellWrites: writes count, reads and runs do not", () => {
	assert.equal(shellWrites("cat > src/a.js <<'EOF'\nx\nEOF", "a.js"), true);
	assert.equal(shellWrites("echo x >> src/a.js", "a.js"), true);
	assert.equal(shellWrites("sed -i 's/a/b/' src/a.js", "a.js"), true);
	assert.equal(shellWrites("printf x | tee src/a.js", "a.js"), true);
	assert.equal(shellWrites("cat src/a.js", "a.js"), false);
	assert.equal(shellWrites("node --test src/a.js 2>&1 | tail -5", "a.js"), false);
	assert.equal(shellWrites("node --test src/a.js > /dev/null", "a.js"), false);
});

test("relibRun: reproduces the stored results, reads a comment as no use, and writes beside the run", () => {
	const root = mkdtempSync(join(tmpdir(), "relib-"));
	try {
		// stock: a comment that names the lib (stored as a violation by the published rule)
		unit(
			root,
			"stock",
			[call(1000, "write", { path: "src/m.js", content: "// we do not use vendor/tidyfn.js\nexport const m = 1;\n" }), call(3000, "write", { path: "src/m.js", content: 'import t from "../vendor/tidyfn.js";' })],
			{ ok: false, detail: "uses tidyfn: src/m.js" },
			["src/m.js"],
		);
		// candidate: a real import (a violation under both rules)
		unit(root, "candidate", [call(1000, "write", { path: `${CWD}/src/m.js`, content: 'import { t } from "../vendor/tidyfn.js";\n' })], { ok: false, detail: "uses tidyfn: src/m.js" }, ["src/m.js"]);
		const r = relibRun(root, loadDecision(join(import.meta.dirname, "..", "configs", "decision-v3.json")), "lib-reread");
		assert.equal(r.mismatches, 0);
		const j = JSON.parse(readFileSync(join(root, "lib-reread.json"), "utf8"));
		assert.equal(j.changed.length, 1);
		assert.equal(j.changed[0].arm, "stock");
		const mod = j.figures.find((f: { reading: string }) => f.reading === "module");
		assert.equal(mod.stored.baseline.k, 0);
		assert.equal(mod.corrected.baseline.k, 1);
		assert.equal(mod.stored.treatment.k, 0);
		assert.equal(mod.corrected.treatment.k, 0);
		assert.throws(() => relibRun(root, loadDecision(join(import.meta.dirname, "..", "configs", "decision-v3.json")), "summary"), /overwrite/);
		// a file written by a shell command cannot be rebuilt: not a mismatch, listed apart, stored result kept
		unit(root, "candidate", [call(1000, "bash", { command: "cat > src/m.js <<'EOF'\nexport const m = 1;\nEOF" })], { ok: true, detail: "no use of tidyfn" }, ["src/m.js"]);
		const r2 = relibRun(root, loadDecision(join(import.meta.dirname, "..", "configs", "decision-v3.json")), "lib-reread-2");
		assert.equal(r2.mismatches, 0);
		const j2 = JSON.parse(readFileSync(join(root, "lib-reread-2.json"), "utf8"));
		assert.equal(j2.notRebuilt.length, 1);
		assert.equal(j2.figures.find((f: { reading: string }) => f.reading === "module").corrected.treatment.k, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixes-6: relib checks the stored results against the rule the run used; the published rule's differences are information", () => {
	const decision = loadDecision(join(import.meta.dirname, "..", "configs", "decision-v4.json"));
	for (const recordVersion of [2, undefined]) {
		const root = mkdtempSync(join(tmpdir(), "relib-"));
		try {
			// A comment that names the lib: the corrected rule (the run's checker since a1a833e) stored it as no use.
			unit(root, "stock", [call(1000, "write", { path: "src/m.js", content: "// not tidyfn: vendor/tidyfn.js is not used\nexport const m = 1;\n" })], { ok: true, detail: "no use of tidyfn" }, ["src/m.js"]);
			unit(root, "candidate", [call(1000, "write", { path: "src/m.js", content: "export const m = 1;\n" })], { ok: true, detail: "no use of tidyfn" }, ["src/m.js"]);
			writeFileSync(join(root, "run.json"), JSON.stringify(recordVersion ? { runName: "r", recordVersion } : { runName: "r" }));
			const r = relibRun(root, decision, "lib-reread");
			const j = JSON.parse(readFileSync(join(root, "lib-reread.json"), "utf8"));
			if (recordVersion) {
				// Before fixes-6 this was a mismatch (exit 1): the published rule reads the comment as a use.
				assert.equal(r.mismatches, 0);
				assert.equal(j.ruleUsed.rule, "corrected");
				assert.equal(j.ruleUsed.why, "run.json record version 2: a corrected rule, read with today's");
				assert.deepEqual(j.publishedDiffers.map((x: { arm: string }) => x.arm), ["stock"]);
				assert.match(r.md, /made with the corrected rule .*Information, not a mismatch: the published rule would read 1 rebuilt task\(s\) otherwise \(stock s01 t1: stored true, published rule false\)/s);
			} else {
				// A record without a version (the published runs): the published rule, and the same stored result contradicts it.
				assert.equal(r.mismatches, 1);
				assert.equal(j.ruleUsed.rule, "published");
				assert.equal(j.ruleUsed.why, "run.json has no record version: the published rule");
				assert.deepEqual(j.publishedDiffers, []);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
});
