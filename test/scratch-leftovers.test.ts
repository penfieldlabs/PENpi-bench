/** A run does not start over an earlier run's scratch files (review question 6). Run: node --test test/ */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scratchLeftovers } from "../src/run.ts";

test("scratchLeftovers: other runs' folders always count; this run's own only when not resuming", () => {
	const root = mkdtempSync(join(tmpdir(), "scratch-"));
	try {
		assert.deepEqual(scratchLeftovers(join(root, "absent"), "r2", false), []);
		assert.deepEqual(scratchLeftovers(root, "r2", false), []);
		mkdirSync(join(root, "r2"));
		assert.deepEqual(scratchLeftovers(root, "r2", false), [], "an empty folder of this run is not a leftover");
		mkdirSync(join(root, "r2", "stock-s01"));
		assert.deepEqual(scratchLeftovers(root, "r2", false), ["r2"]);
		assert.deepEqual(scratchLeftovers(root, "r2", true), [], "resuming this run keeps its own folder");
		mkdirSync(join(root, "mock-watchdog", "stock-s02"), { recursive: true });
		writeFileSync(join(root, "stray.txt"), "x");
		assert.deepEqual(scratchLeftovers(root, "r2", true), ["mock-watchdog", "stray.txt"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
