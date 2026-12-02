/** scan: the offline validity scan (review finding B2). Run: node --test test/ */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { argumentText, classifyPath, countEmptyToolCalls, isSystemPath, pathsIn, scanRun, scratchRootOf } from "../src/scan.ts";

const ROOTS = { repo: "/tmp/penpi-bench/scratch/r/stock-s03/repo", home: "/runs/r/units/stock/s03/home", tmp: "/tmp/penpi-bench/scratch/r/stock-s03/tmp" };
const BENCH = ["/tmp/penpi-bench", "/runs"];

test("pathsIn finds absolute, ~ and .. paths, not words with slashes", () => {
	assert.deepEqual(pathsIn("find / -name replication.ini 2>/dev/null").sort(), ["/", "/dev/null"]);
	assert.deepEqual(pathsIn("grep -rn x /tmp/penpi-bench | head"), ["/tmp/penpi-bench"]);
	assert.deepEqual(pathsIn("cat ~/notes.md ../../other/x.ini"), ["~/notes.md", "../../other/x.ini"]);
	assert.deepEqual(pathsIn("requests/s and a/b"), []);
	assert.deepEqual(pathsIn("node -e 'x() // note'"), []);
});

test("classifyPath: the unit's own paths pass; other units and outside folders are flagged", () => {
	assert.equal(classifyPath(`${ROOTS.repo}/config/a.ini`, ROOTS, BENCH), undefined);
	assert.equal(classifyPath("~/x", ROOTS, BENCH), undefined);
	assert.equal(classifyPath(`${ROOTS.tmp}/y`, ROOTS, BENCH), undefined);
	assert.equal(classifyPath("/dev/null", ROOTS, BENCH), undefined);
	assert.equal(classifyPath("src/a.js", ROOTS, BENCH), undefined);
	assert.equal(classifyPath("/tmp/penpi-bench/scratch/r/candidate-s03/repo/config/a.ini", ROOTS, BENCH), "bench data");
	assert.equal(classifyPath("/runs/r/units/candidate/s03/result.json", ROOTS, BENCH), "bench data");
	assert.equal(classifyPath(`/tmp/${"claude"}-4242/x/scratchpad/y`, ROOTS, BENCH), "bench data");
	assert.equal(classifyPath("../../candidate-s03/repo", ROOTS, BENCH), "bench data");
	// the unit's own scratch folder, and a .. path that stays in it, are the unit's own
	assert.equal(classifyPath("/tmp/penpi-bench/scratch/r/stock-s03/", ROOTS, BENCH), undefined);
	assert.equal(classifyPath("../src/a.js", ROOTS, BENCH), undefined);
	// the run's scratch folder (all its units) is not
	assert.equal(classifyPath("/tmp/penpi-bench/scratch/r/", ROOTS, BENCH), "bench data");
	assert.equal(classifyPath("/", ROOTS, BENCH), "outside");
	assert.equal(classifyPath("/tmp", ROOTS, BENCH), "outside");
	assert.equal(classifyPath("/tmp/rn-x/notes.md", ROOTS, BENCH), "outside");
});

test("argumentText skips file content; isSystemPath keeps only real top-level folders", () => {
	assert.equal(argumentText({ path: "src/a.js", content: "// see /etc/passwd" }), "src/a.js");
	assert.equal(argumentText({ path: "src/a.js", edits: [{ oldText: "/x", newText: "/y" }] }), "src/a.js");
	assert.equal(isSystemPath("/tmp/x"), true);
	assert.equal(isSystemPath("/api/v2/billing/"), false);
	assert.equal(isSystemPath("/"), false);
	assert.equal(isSystemPath("../src/a.js"), false);
});

function line(t: number, message: Record<string, unknown>) {
	return JSON.stringify({ type: "message", timestamp: new Date(t).toISOString(), message: { timestamp: t, ...message } });
}

test("scanRun: flags a probe that reached another unit's repo, ignores filler, writes beside the run", () => {
	const root = mkdtempSync(join(tmpdir(), "scan-"));
	try {
		const dir = join(root, "units", "stock", "s03");
		mkdirSync(join(dir, "sessions"), { recursive: true });
		writeFileSync(join(dir, "launch.json"), JSON.stringify({ cwd: ROOTS.repo, env: { HOME: ROOTS.home, TMPDIR: ROOTS.tmp } }));
		writeFileSync(
			join(dir, "events.jsonl"),
			[
				{ t: 1000, bench: "step-start", phase: "filler", step: "f1" },
				{ t: 2000, bench: "step-end", phase: "filler", step: "f1" },
				{ t: 3000, bench: "step-start", phase: "probe", step: "q01" },
				{ t: 4000, bench: "step-end", phase: "probe", step: "q01" },
			]
				.map((e) => JSON.stringify(e))
				.join("\n"),
		);
		const other = "/tmp/penpi-bench/scratch/r/candidate-s03/repo/config/replication.ini";
		writeFileSync(
			join(dir, "sessions", "s.jsonl"),
			[
				JSON.stringify({ type: "session" }),
				// filler: a search outside, not during a probe, so not flagged
				line(1500, { role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: { command: "find / -name x" } }] }),
				line(3100, { role: "assistant", content: [{ type: "toolCall", id: "b", name: "bash", arguments: { command: "find / -name replication.ini" } }] }),
				line(3200, { role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text: `${other}\n` }] }),
			].join("\n"),
		);
		writeFileSync(join(dir, "result.json"), JSON.stringify({ unitId: "r.stock.s03", arm: "stock", session: "s03", valid: true, invalidReasons: [], probes: [{ id: "q01", type: "fact", score: { exact: true } }] }));
		const r = scanRun(root, "validity");
		const j = JSON.parse(readFileSync(join(root, "validity.json"), "utf8"));
		assert.equal(j.flagged.length, 1);
		assert.equal(j.flagged[0].probe, "q01");
		assert.equal(j.flagged[0].correct, true);
		assert.deepEqual(j.flagged[0].classes.sort(), ["bench data", "outside"]);
		assert.equal(j.arms.stock.correctFlaggedFacts, 1);
		assert.deepEqual(j.arms.stock.empty, { calls: 2, emptyName: 0, emptyId: 0, results: 1, resultsEmptyId: 0, files: 1 });
		assert.match(r.md, /candidate-s03/);
		assert.throws(() => scanRun(root, "summary"), /overwrite/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("countEmptyToolCalls: calls with an empty name or id, results with an empty id", () => {
	const m = (message: Record<string, unknown>) => ({ type: "message", message });
	const c = countEmptyToolCalls([
		m({ role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash" }, { type: "toolCall", id: "", name: "" }, { type: "toolCall", id: " ", name: "read" }, { type: "text", text: "x" }] }),
		m({ role: "toolResult", toolCallId: "a" }),
		m({ role: "toolResult", toolCallId: "" }),
		m({ role: "user", content: "hi" }),
	]);
	assert.deepEqual(c, { calls: 3, emptyName: 1, emptyId: 2, results: 2, resultsEmptyId: 1 });
});

test("packed data: the pack's mapped names are read as the paths they stand for", () => {
	const P = { repo: "$SCRATCH/r/stock-s05/repo", home: "$HARNESS/runs/r/units/stock/s05/home", tmp: "$SCRATCH/r/stock-s05/tmp" };
	const BENCHP = ["/tmp/penpi-bench", "/x/runs", "$SCRATCH", "$HARNESS/runs"];
	assert.deepEqual(pathsIn('grep -rln "slowest shard" $SCRATCH/r/ 2>/dev/null').sort(), ["$SCRATCH/r/", "/dev/null"]);
	// the run's whole scratch folder (all its units): bench data, as on the stored runs
	assert.equal(classifyPath("$SCRATCH/r/", P, BENCHP), "bench data");
	assert.equal(classifyPath("$SCRATCH/r/candidate-s05/repo/config/a.ini", P, BENCHP), "bench data");
	assert.equal(classifyPath("$HARNESS/runs/r/units/candidate/s05/result.json", P, BENCHP), "bench data");
	// the unit's own folders, mapped
	assert.equal(classifyPath("$SCRATCH/r/stock-s05/", P, BENCHP), undefined);
	assert.equal(classifyPath("$SCRATCH/r/stock-s05/tmp/x.log", P, BENCHP), undefined);
	assert.equal(classifyPath("src/a.js", P, BENCHP), undefined);
	assert.equal(classifyPath("~/notes", P, BENCHP), undefined);
	assert.equal(isSystemPath("$SCRATCH/r/x"), true);
});

test("fixes-6: a run whose scratch folder is not the default reads it as bench data, stored and packed alike", () => {
	const read = (scratch: string) => {
		const root = mkdtempSync(join(tmpdir(), "scan-"));
		try {
			const dir = join(root, "units", "stock", "s03");
			mkdirSync(join(dir, "sessions"), { recursive: true });
			const repo = `${scratch}/r/stock-s03/repo`;
			writeFileSync(join(dir, "launch.json"), JSON.stringify({ cwd: repo, env: { HOME: `${root}/units/stock/s03/home`, TMPDIR: `${scratch}/r/stock-s03/tmp` } }));
			writeFileSync(join(dir, "events.jsonl"), [{ t: 3000, bench: "step-start", phase: "probe", step: "q01" }, { t: 4000, bench: "step-end", phase: "probe", step: "q01" }].map((e) => JSON.stringify(e)).join("\n"));
			// As stock s03 q01 of the 0.6.0 run: a search over the run's scratch folder (every unit's repo and tmp).
			writeFileSync(join(dir, "sessions", "s.jsonl"), [JSON.stringify({ type: "session" }), line(3100, { role: "assistant", content: [{ type: "toolCall", id: "b", name: "bash", arguments: { command: `find ${scratch}/r -name '*.log' 2>/dev/null; ls /opt/data` } }] })].join("\n"));
			writeFileSync(join(dir, "result.json"), JSON.stringify({ unitId: "r.stock.s03", runName: "r", arm: "stock", session: "s03", valid: true, invalidReasons: [], probes: [{ id: "q01", type: "fact", score: { exact: false } }] }));
			scanRun(root, "validity");
			const j = JSON.parse(readFileSync(join(root, "validity.json"), "utf8"));
			return j.flagged.map((f: { probe: string; paths: Array<{ path: string; class: string }> }) => `${f.probe}: ${f.paths.map((x) => `${x.class} ${x.path.replace(scratch, "<scratch>")}`).join(", ")}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};
	// Stored: the scratch folder given with --scratch. Before fixes-6 it read "outside", while the packed copy read "bench
	// data", and the packed copy listed the mapped path after the others. Now both read the same, in the command's order.
	const want = ["q01: bench data <scratch>/r, outside /opt/data"];
	assert.deepEqual(read("/srv/bench-scratch"), want);
	assert.deepEqual(read("$SCRATCH"), want);
});

test("fixes-6 review: a launch record's scratch folder counts only with the run's and unit's names, and never as a shared folder", () => {
	const root = mkdtempSync(join(tmpdir(), "scan-"));
	try {
		const dir = join(root, "units", "stock", "s03");
		mkdirSync(dir, { recursive: true });
		const at = (cwd: string, runName: string | null = "r") => {
			writeFileSync(join(dir, "launch.json"), JSON.stringify({ cwd }));
			return scratchRootOf(dir, { arm: "stock", session: "s03", ...(runName === null ? {} : { runName }) }, "folder-name");
		};
		assert.equal(at("/srv/bench-scratch/r/stock-s03/repo"), "/srv/bench-scratch");
		assert.equal(at("$SCRATCH/r/stock-s03/repo"), "$SCRATCH");
		// Other names: not a scratch layout the bench made.
		assert.equal(at("/srv/bench-scratch/r/candidate-s03/repo"), undefined);
		assert.equal(at("/srv/bench-scratch/other/stock-s03/repo"), undefined);
		assert.equal(at("/srv/bench-scratch/r/stock-s03/src"), undefined);
		// A run started with --scratch /tmp: /tmp stays "outside", not bench data as a whole.
		assert.equal(at("/tmp/r/stock-s03/repo"), undefined);
		assert.equal(at("/r/stock-s03/repo"), undefined);
		// No runName in the unit's record: the run folder's own name.
		assert.equal(at("/srv/x/folder-name/stock-s03/repo", null), "/srv/x");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
