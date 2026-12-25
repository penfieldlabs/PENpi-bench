/** Engine identity and the agent checkout's cleanliness, as recorded per unit (the reviewer's RC review). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zFor } from "../src/stats.ts";
import { renderMarkdown, summarizeArm } from "../src/summarize.ts";
import type { UnitResult } from "../src/unit.ts";
import { treeSha256 } from "../src/util.ts";
import { checkoutChanges } from "../src/safegit.ts";
import { arm } from "./fixtures/units.ts";

test("treeSha256 identifies the whole extension tree: any imported module changes it, node_modules does not", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-tree-"));
	try {
		mkdirSync(join(dir, "engine"));
		mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
		writeFileSync(join(dir, "engine-only.ts"), "import './engine/core.ts';\n");
		writeFileSync(join(dir, "engine", "core.ts"), "export const a = 1;\n");
		writeFileSync(join(dir, "node_modules", "dep", "index.js"), "x");
		const a = treeSha256(dir);
		assert.equal(a.files, 2, "node_modules is not part of the tree");
		assert.deepEqual(treeSha256(dir), a, "deterministic");
		writeFileSync(join(dir, "node_modules", "dep", "index.js"), "y");
		assert.equal(treeSha256(dir).sha256, a.sha256);
		// The entry file is unchanged, but a module it imports changed: the tree hash changes.
		writeFileSync(join(dir, "engine", "core.ts"), "export const a = 2;\n");
		assert.notEqual(treeSha256(dir).sha256, a.sha256);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("checkoutChanges: a clean checkout, a modified tracked file, an untracked file, and no git checkout", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-checkout-"));
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
	try {
		assert.equal(checkoutChanges(dir), null);
		git("init", "-q");
		writeFileSync(join(dir, "a.ts"), "1");
		git("add", "a.ts");
		git("commit", "-qm", "a");
		assert.deepEqual(checkoutChanges(dir), { tracked: 0, untracked: 0 });
		writeFileSync(join(dir, "a.ts"), "2");
		writeFileSync(join(dir, "new.ts"), "3");
		assert.deepEqual(checkoutChanges(dir), { tracked: 1, untracked: 1 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the summary labels the entry file's hash as such, beside the tree hash and the checkout's changes", () => {
	const z = zFor(0.95);
	const withIdentity = arm("candidate", 2, 0).map(
		(u) => ({ ...u, engine: { builtin: true, path: "x/engine-only.ts", sha256Before: "e".repeat(64), tree: { root: "x", files: 40, sha256Before: "f".repeat(64) }, options: {}, noticeExpected: null, limits: [], activeTools: [], silentTruncations: 0 }, pi: { name: "candidate", root: "x", commit: "c", cli: "x", changes: { tracked: 0, untracked: 2 } } }) as UnitResult,
	);
	const old = arm("stock", 2, 0).map((u) => ({ ...u, engine: { builtin: true, path: "x", sha256Before: "d".repeat(64), options: {}, noticeExpected: null, limits: [], activeTools: [], silentTruncations: 0 } }) as UnitResult);
	const byArm = new Map([
		["candidate", withIdentity],
		["old", old],
	]);
	const md = renderMarkdown("t", {}, [...byArm].map(([k, v]) => summarizeArm(k, v, z)), [], byArm, 0.95, []);
	assert.match(md, /\| arm \| label \| model \| planning window \| units \| valid \| engine entry file sha256 \| extension tree sha256 \| checkout changes \(tracked\) \|/);
	assert.match(md, /\| candidate \|.*\| eeeeeeeeeeee \| ffffffffffff \| 0 \|/);
	assert.match(md, /\| old \|.*\| dddddddddddd \| not recorded \| not recorded \|/, "units from before the tree hash say so");
	assert.doesNotMatch(md, /\| engine sha256 \|/);
});
