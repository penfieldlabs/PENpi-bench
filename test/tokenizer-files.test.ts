/**
 * 0.9.0: the candidate's tokenizer files, placed in a unit's agent folder where its engine reads them offline
 * (src/tokenizer-check.ts). The start check that loads one in the sandbox needs a candidate build, so it is in
 * scripts/gate-prepin.mjs, not here.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenizerDir } from "../src/run.ts";
import { placeTokenizers, tokenizerCache } from "../src/tokenizer-check.ts";

const bytes = Buffer.from('{"model":{"type":"BPE"}}');
const sha = createHash("sha256").update(bytes).digest("hex");

test("tokenizer files: a pinned file is placed under the agent folder's cache, named by its sha256", () => {
	const root = mkdtempSync(join(tmpdir(), "tok-"));
	try {
		mkdirSync(join(root, "from"));
		writeFileSync(join(root, "from", sha), bytes);
		const [dest] = placeTokenizers(join(root, "agent"), join(root, "from"), [{ sha256: sha, size: bytes.length }]);
		assert.equal(dest, join(root, "agent", "cache", "penpi", "tokenizers", sha));
		assert.equal(tokenizerCache(join(root, "agent")), join(root, "agent", "cache", "penpi", "tokenizers"));
		assert.deepEqual(readFileSync(dest), bytes);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("tokenizer files: a file of another size or hash, or none, is refused, and nothing is placed", () => {
	const root = mkdtempSync(join(tmpdir(), "tok-"));
	try {
		mkdirSync(join(root, "from"));
		writeFileSync(join(root, "from", sha), bytes);
		assert.throws(() => placeTokenizers(join(root, "a1"), join(root, "from"), [{ sha256: sha, size: bytes.length + 1 }]), /is not a file of/);
		writeFileSync(join(root, "from", sha), Buffer.from('{"model":{"type":"BPF"}}')); // same size, other bytes
		assert.throws(() => placeTokenizers(join(root, "a2"), join(root, "from"), [{ sha256: sha, size: bytes.length }]), /does not hash to its pin/);
		assert.throws(() => placeTokenizers(join(root, "a3"), join(root, "from"), [{ sha256: "0".repeat(64), size: 1 }]), /is not a file of/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("tokenizer files: always a copy, never a link, whatever the source or the cache already holds", () => {
	const root = mkdtempSync(join(tmpdir(), "tok-"));
	try {
		mkdirSync(join(root, "from"));
		mkdirSync(join(root, "real"));
		const pins = [{ sha256: sha, size: bytes.length }];
		// A source that is a symlink to a good file is refused: the bench's folder holds the files themselves.
		writeFileSync(join(root, "real", sha), bytes);
		symlinkSync(join(root, "real", sha), join(root, "from", sha));
		assert.throws(() => placeTokenizers(join(root, "a1"), join(root, "from"), pins), /is not a file of/);
		rmSync(join(root, "from", sha));
		writeFileSync(join(root, "from", sha), bytes);
		// A symlink already at the destination: replaced by a regular file, and its target left as it was.
		const agent = join(root, "a2");
		mkdirSync(tokenizerCache(agent), { recursive: true });
		const other = join(root, "other");
		writeFileSync(other, "untouched");
		symlinkSync(other, join(tokenizerCache(agent), sha));
		const [dest] = placeTokenizers(agent, join(root, "from"), pins);
		const placed = lstatSync(dest);
		assert.ok(placed.isFile() && !placed.isSymbolicLink(), "the placed path is a regular file");
		assert.equal(placed.nlink, 1);
		assert.notEqual(placed.ino, lstatSync(join(root, "from", sha)).ino, "a copy, not a hard link to the source");
		assert.deepEqual(readFileSync(dest), bytes);
		assert.equal(readFileSync(other, "utf8"), "untouched");
		// Placed again over its own earlier copy: still one regular file.
		placeTokenizers(agent, join(root, "from"), pins);
		assert.equal(lstatSync(dest).nlink, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("tokenizer files: a profile that pins files needs --tokenizer-dir, holding every one", () => {
	const root = mkdtempSync(join(tmpdir(), "tok-"));
	try {
		writeFileSync(join(root, sha), bytes);
		const pins = { pins: [{ sha256: sha }] };
		assert.throws(() => tokenizerDir(pins, undefined), /give the folder that holds them with --tokenizer-dir/);
		assert.throws(() => tokenizerDir({ pins: [{ sha256: "f".repeat(64) }] }, root), /lacks ffffffffffff/);
		assert.equal(tokenizerDir(pins, root), root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
