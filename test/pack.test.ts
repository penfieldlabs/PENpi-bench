/** pack: the path map, the scan after it, the default forbid list and hand redactions (Hygiene). Run: node --test test/ */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultForbid, isGateDir, packRuns, type RedactRule, redactText, runFiles, scanText, stillParses } from "../src/pack.ts";

const USER = "alice";
const USER_HOME = `/home/${USER}`;

function makeRun(root: string, eventsLine: Record<string, unknown>) {
	const run = join(root, "runs", "r2");
	const u = join(run, "units", "stock", "s05");
	mkdirSync(u, { recursive: true });
	writeFileSync(join(run, "run.json"), JSON.stringify({ runName: "r2", runDir: `${USER_HOME}/PENpi-bench/runs/r2` }));
	writeFileSync(join(u, "result.json"), JSON.stringify({ unitId: "r2.stock.s05", sessionFile: `${USER_HOME}/PENpi-bench/runs/r2/units/stock/s05/sessions/x.jsonl`, reply: "Alicea, I do not know." }));
	writeFileSync(join(u, "events.jsonl"), `${JSON.stringify({ t: 1, bench: "unit-start" })}\n${JSON.stringify(eventsLine)}\n`);
	return run;
}

const MAP: Array<[string, string]> = [[`${USER_HOME}/PENpi-bench/runs`, "$RUNS"]];

test("the forbid scan runs after the path map: a mapped home path does not trip it; an unmapped one does", () => {
	const root = mkdtempSync(join(tmpdir(), "pack-"));
	try {
		const run = makeRun(root, { t: 2, text: "nothing outside" });
		const ok = packRuns({ runs: [run], out: join(root, "out"), name: "data", map: MAP, forbid: [], user: USER });
		assert.equal(ok.ok, true, JSON.stringify(ok.findings));
		const bad = packRuns({ runs: [run], out: join(root, "out2"), name: "data", map: [], forbid: [], user: USER });
		assert.equal(bad.ok, false);
		assert.ok(bad.findings.some((f) => f.what === "forbidden: user name"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("default forbid list: the user name and host name as whole words, home paths, another session's scratch folder, the release-notes temp file", () => {
	const hit = (t: string) => scanText("f.json", t, [], undefined, defaultForbid(USER, "benchbox")).map((f) => f.what);
	// fixes-3 (review minor): the host name and any home folder path the map left.
	assert.deepEqual(hit("ssh benchbox uptime"), ["forbidden: host name"]);
	assert.deepEqual(hit("benchboxes are not the host"), []);
	// Built at run time, so the repository holds no literal home path (scripts/secrets-scan.sh).
	for (const t of [`cat /${"home"}/someone/notes`, `ls /${"Users"}/someone`, "cd /root/.ssh"]) assert.deepEqual(hit(t), ["forbidden: a home folder path left after mapping"], t);
	assert.deepEqual(hit("$RUNS/r1/units and /homework/x"), []);
	assert.deepEqual(hit("Alicea and malice are not the name"), []);
	assert.deepEqual(hit(`-rw-r--r-- 1 ${USER} ${USER} 12 x.js`), ["forbidden: user name"]);
	assert.deepEqual(hit(`// owner: ${USER}`), ["forbidden: user name"]);
	assert.deepEqual(hit(`/tmp/${"claude"}-4242/-home-x/scratchpad`), ["forbidden: another agent session's scratch folder"]);
	assert.deepEqual(hit("cat /tmp/rn-LxUcF6/notes.md"), ["forbidden: an unrelated temporary file"]);
});

test("hand redactions: applied after the map, recorded in SCRUB.json, stale rules and broken JSON stop the pack", () => {
	const root = mkdtempSync(join(tmpdir(), "pack-"));
	try {
		const run = makeRun(root, { t: 2, tool: "bash", output: "$ cat /tmp/rn-AbC123/notes.md\nPENpi 0.5.0 release notes: secret plans\n" });
		const file = "r2/units/stock/s05/events.jsonl";
		const unredacted = packRuns({ runs: [run], out: join(root, "o1"), name: "data", map: MAP, forbid: [], user: USER });
		assert.equal(unredacted.ok, false);
		const rules: RedactRule[] = [{ file, pattern: "cat /tmp/rn-[A-Za-z0-9]+/notes\\.md\\\\nPENpi 0\\.5\\.0 release notes: [^\\\\\"]*", reason: "unrelated release notes the agent read from /tmp" }];
		const packed = packRuns({ runs: [run], out: join(root, "o2"), name: "data", map: MAP, forbid: [], user: USER, redact: rules });
		assert.equal(packed.ok, true, JSON.stringify(packed.findings));
		const x = join(root, "x");
		mkdirSync(x);
		execFileSync("tar", ["-xzf", (packed as { tarball: string }).tarball, "-C", x]);
		const scrub = JSON.parse(readFileSync(join(x, "data", "SCRUB.json"), "utf8"));
		assert.deepEqual(scrub.redactions, [{ file, reason: rules[0].reason, replacements: 1 }]);
		assert.deepEqual(scrub.forbidDefault.filter((x: string) => x !== "host name"), ["user name", "a home folder path left after mapping", "another agent session's scratch folder", "an unrelated temporary file"]);
		const events = readFileSync(join(x, "data", file), "utf8");
		assert.ok(events.includes("[redacted: unrelated release notes"));
		assert.ok(!events.includes("secret plans"));
		assert.ok(stillParses(file, events));
		// the stored run file is untouched
		assert.ok(readFileSync(join(run, "units", "stock", "s05", "events.jsonl"), "utf8").includes("secret plans"));
		const stale = packRuns({ runs: [run], out: join(root, "o3"), name: "data", map: MAP, forbid: [], user: USER, redact: [...rules, { file, find: "not in the file", reason: "stale" }] });
		assert.equal(stale.ok, false);
		assert.ok(stale.findings.some((f) => /matched nothing/.test(f.what)));
		const breaking = packRuns({ runs: [run], out: join(root, "o4"), name: "data", map: MAP, forbid: [], user: USER, redact: [...rules, { file, find: '"bench":', reason: "x" }] });
		assert.equal(breaking.ok, false);
		assert.ok(breaking.findings.some((f) => /broke the file's JSON/.test(f.what)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("redactText counts replacements per rule and only in the named file", () => {
	const rules: RedactRule[] = [{ file: "a", find: "x", reason: "r" }];
	assert.deepEqual(redactText("a", "x y x", rules), { text: "[redacted: r] y [redacted: r]", counts: [2] });
	assert.deepEqual(redactText("b", "x", rules), { text: "x", counts: [0] });
});

test("runFiles: the run's stored summaries, readings, probes.jsonl, and attempt-ledger.json are packed; fix-branch re-readings and report.md are not", () => {
	const root = mkdtempSync(join(tmpdir(), "pack-"));
	try {
		const run = makeRun(root, { t: 2, text: "x" });
		for (const f of ["summary.md", "summary.json", "summary-v1.md", "summary-v1.json", "summary-v2.md", "summary-v4.md", "summary-v4.json", "summary-restated-2.md", "R5-note.md", "summary-fixes1.md", "summary-v1-fixes1.json", "lib-reread-fixes1.md", "scan-fixes1.json", "probes.jsonl", "attempt-ledger.json", "report.md"])
			writeFileSync(join(run, f), "x\n");
		const names = runFiles(run).map((f) => f.slice(run.length + 1)).filter((f) => !f.startsWith("units/"));
		assert.deepEqual(names.sort(), ["R5-note.md", "attempt-ledger.json", "probes.jsonl", "run.json", "summary-restated-2.md", "summary-v1.json", "summary-v1.md", "summary-v2.md", "summary-v4.json", "summary-v4.md", "summary.json", "summary.md"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("supplements: history/ and sibling archive dirs are allowlisted, scrubbed, hashed, and recorded in SCRUB.json", () => {
	const root = mkdtempSync(join(tmpdir(), "pack-sup-"));
	try {
		const hist = join(root, "r2", "history", "pre-resume-2026-12-24");
		mkdirSync(hist, { recursive: true });
		writeFileSync(join(hist, "summary.md"), `# Stale summary\nPath: ${USER_HOME}/PENpi-bench/runs/r2\n`);
		writeFileSync(join(hist, "summary-at-abort-1.json"), JSON.stringify({ aborted: true, dir: `${USER_HOME}/PENpi-bench/runs/r2` }));
		writeFileSync(join(hist, "probes.jsonl"), `${JSON.stringify({ arm: "stock", probe: "q01" })}\n`);
		writeFileSync(join(hist, "ignored.tmp"), "must not be packed\n");

		const archUnit = join(root, "r2-archive", "stock", "s05");
		mkdirSync(join(archUnit, "sessions"), { recursive: true });
		mkdirSync(join(archUnit, "agent"), { recursive: true });
		writeFileSync(join(archUnit, "result.json"), JSON.stringify({ unitId: "r2.stock.s05", valid: false, invalidReasons: ["403"] }));
		writeFileSync(join(archUnit, "launch.json"), JSON.stringify({ env: { PATH: `${USER_HOME}/.local/bin:/usr/bin` } }));
		writeFileSync(join(archUnit, "sessions", "s.jsonl"), `${JSON.stringify({ type: "session", id: "x" })}\n`);
		writeFileSync(join(archUnit, "agent", "auth.json"), "{}\n");
		writeFileSync(join(archUnit, "tool-shell.sh"), "#!/bin/sh\n# excluded\n");

		// Unmapped home path in supplement stops the pack.
		const unmapped = packRuns({
			runs: [],
			supplements: [
				{ path: join(root, "r2", "history"), dest: "r2/history" },
				{ path: join(root, "r2-archive"), dest: "r2-archive" },
			],
			out: join(root, "o1"),
			name: "sup-data",
			map: [],
			forbid: [],
			user: USER,
		});
		assert.equal(unmapped.ok, false);
		assert.ok(unmapped.findings.some((f) => f.file.startsWith("r2/history/") && f.what === "forbidden: user name"));

		// Mapped + filePattern redaction packs cleanly and omits non-allowlisted files.
		const ok = packRuns({
			runs: [],
			supplements: [
				{ path: join(root, "r2", "history"), dest: "r2/history" },
				{ path: join(root, "r2-archive"), dest: "r2-archive" },
			],
			out: join(root, "o2"),
			name: "sup-data",
			map: [
				[`${USER_HOME}/PENpi-bench/runs`, "$RUNS"],
				[`${USER_HOME}/.local/bin`, "$LOCAL_BIN"],
			],
			forbid: [],
			user: USER,
			redact: [{ file: "*", filePattern: "launch\\.json$", find: "$LOCAL_BIN:", reason: "inherited host PATH entry" }],
		});
		assert.equal(ok.ok, true, JSON.stringify(ok.findings));
		const x = join(root, "x");
		mkdirSync(x);
		execFileSync("tar", ["-xzf", (ok as { tarball: string }).tarball, "-C", x]);
		const sums = readFileSync(join(x, "sup-data", "SHA256SUMS"), "utf8");
		assert.ok(sums.includes("  r2/history/pre-resume-2026-12-24/summary.md\n"));
		assert.ok(sums.includes("  r2/history/pre-resume-2026-12-24/probes.jsonl\n"));
		assert.ok(sums.includes("  r2-archive/stock/s05/result.json\n"));
		assert.ok(sums.includes("  r2-archive/stock/s05/agent/auth.json\n"));
		assert.ok(!sums.includes("ignored.tmp"));
		assert.ok(!sums.includes("tool-shell.sh"));
		const launch = readFileSync(join(x, "sup-data", "r2-archive", "stock", "s05", "launch.json"), "utf8");
		assert.ok(launch.includes("[redacted: inherited host PATH entry]"));
		const scrub = JSON.parse(readFileSync(join(x, "sup-data", "SCRUB.json"), "utf8"));
		assert.equal(scrub.supplements.length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("multi-set gate directory: pack maps and scans top-level gate files and preserves runs/<subrun> hierarchy", () => {
	const root = mkdtempSync(join(tmpdir(), "pack-gate-"));
	try {
		const gate = join(root, "gate-0100");
		const sub1 = join(gate, "runs", "first-v2");
		const sub2 = join(gate, "runs", "first-v3-hard");
		for (const sub of [sub1, sub2]) {
			const u = join(sub, "units", "candidate", "s01");
			mkdirSync(u, { recursive: true });
			writeFileSync(join(sub, "run.json"), JSON.stringify({ name: sub.split("/").pop(), runDir: `${USER_HOME}/PENpi-bench/runs/gate` }));
			writeFileSync(join(u, "result.json"), JSON.stringify({ unitId: "u1", valid: true }));
		}
		writeFileSync(join(gate, "start.json"), JSON.stringify({ at: "2026-11-30T00:00:00Z", workDir: `${USER_HOME}/PENpi-bench/runs/gate` }));
		writeFileSync(join(gate, "end.json"), JSON.stringify({ at: "2026-11-30T01:00:00Z", verdict: "PASS" }));
		writeFileSync(join(gate, "status"), "done\n");
		writeFileSync(join(gate, "reading.md"), `# Gate reading\nRun path: ${USER_HOME}/PENpi-bench/runs/gate\n`);
		writeFileSync(join(gate, "reading.json"), JSON.stringify({ verdict: "PASS" }));
		writeFileSync(join(gate, "scratch.tmp"), "should not be packed\n");

		assert.equal(isGateDir(gate), true);
		assert.equal(isGateDir(sub1), false);

		// Unmapped home path inside start.json must fail the scan.
		const unmapped = packRuns({ runs: [gate], out: join(root, "o1"), name: "gate-data", map: [], forbid: [], user: USER });
		assert.equal(unmapped.ok, false);
		assert.ok(unmapped.findings.some((f) => f.file === "gate-0100/start.json" && f.what === "forbidden: user name"));

		// Mapped gate directory packs cleanly preserving <gate>/runs/<subrun> hierarchy.
		const ok = packRuns({ runs: [gate], out: join(root, "o2"), name: "gate-data", map: MAP, forbid: [], user: USER });
		assert.equal(ok.ok, true, JSON.stringify(ok.findings));
		const x = join(root, "unpacked");
		mkdirSync(x);
		execFileSync("tar", ["-xzf", (ok as { tarball: string }).tarball, "-C", x]);
		const sums = readFileSync(join(x, "gate-data", "SHA256SUMS"), "utf8");
		for (const expected of [
			"gate-0100/start.json",
			"gate-0100/end.json",
			"gate-0100/status",
			"gate-0100/reading.md",
			"gate-0100/reading.json",
			"gate-0100/runs/first-v2/run.json",
			"gate-0100/runs/first-v2/units/candidate/s01/result.json",
			"gate-0100/runs/first-v3-hard/run.json",
			"gate-0100/runs/first-v3-hard/units/candidate/s01/result.json",
		]) {
			assert.ok(sums.includes(`  ${expected}\n`), `missing ${expected} in SHA256SUMS`);
		}
		assert.ok(!sums.includes("scratch.tmp"));
		assert.ok(readFileSync(join(x, "gate-data", "gate-0100", "start.json"), "utf8").includes("$RUNS/gate"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pack scan allows systemd template unit names and /dev paths when packing user is 'dev', while still catching real leaks", async () => {
	const { defaultForbid, scanText } = await import("../src/pack.ts");
	const defs = defaultForbid("dev", "localhost");
	const unitA = ["user", "1000.service"].join("@");
	const unitB = ["serial-getty", "ttyS0.service"].join("@");
	const addr = ["real.person", "example.com"].join("@");
	const homePath = ["", "home", "dev", "secret"].join("/");
	assert.deepEqual(scanText("events.jsonl", `${unitA} ${unitB} 2>/dev/null --dev /dev`, [], undefined, defs), []);
	assert.ok(scanText("events.jsonl", addr, [], undefined, defs).some((f) => f.what === "email"));
	assert.ok(scanText("events.jsonl", "drwxrwxr-x 11 dev dev 280 .", [], undefined, defs).some((f) => f.what === "forbidden: user name"));
	assert.ok(scanText("events.jsonl", homePath, [], undefined, defs).some((f) => f.what.includes("home folder")));
});
