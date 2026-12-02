/** The 0.8.0 model screen: its criteria are pinned in each profile, as a decision file is, and checked before a run. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPins } from "../src/prereg.ts";
import { loadProfile } from "../src/config.ts";

const base = { paid: false, benchRoot: "/nonexistent", files: [], agents: [], usesEngine: false, engineSha256: null, tasksetSha256: "t", tasksetActualSha256: "t", decisionSha256: "d", decisionActualSha256: "d" };

test("screen 0.8.0: a pinned criteria file must match its sha256; a profile without criteria is unchanged", () => {
	assert.deepEqual(checkPins(base).problems, []);
	assert.deepEqual(checkPins({ ...base, criteriaSha256: "c", criteriaActualSha256: "c" }).problems, []);
	assert.match(checkPins({ ...base, criteriaSha256: "c", criteriaActualSha256: "c2" }).problems.join("; "), /^criteria file sha256 c2 differs from the pinned c: the criteria are written first/);
	assert.match(checkPins({ ...base, criteriaSha256: "c" }).problems.join("; "), /^criteria file sha256 \(no file\) differs/);
});

test("screen 0.8.0: the loader resolves the criteria path and refuses a criteria pin without a full sha256", () => {
	const dir = mkdtempSync(join(tmpdir(), "screen-080-"));
	try {
		const profile = { name: "p", paid: false, models: "m.json", arms: "a.json", armIds: ["candidate"], sessions: "s04", decision: "d.json", taskset: { path: "t.json", sha256: "0".repeat(64) }, agents: { candidate: { commit: null } }, engine: { sha256: null }, concurrency: 1, orderSeed: "o" };
		const write = (x: object) => {
			writeFileSync(join(dir, "p.json"), JSON.stringify(x));
			return () => loadProfile(join(dir, "p.json"), dir);
		};
		assert.equal(write(profile)().paths.criteria, undefined);
		assert.equal(write({ ...profile, criteria: { path: "configs/c.md", sha256: "a".repeat(64) } })().paths.criteria, join(dir, "configs/c.md"));
		assert.throws(write({ ...profile, criteria: { path: "configs/c.md", sha256: "abc" } }), /criteria needs a path and its full sha256/);
		assert.throws(write({ ...profile, criteria: { sha256: "a".repeat(64) } }), /criteria needs a path and its full sha256/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
