/** The external review of fixes-1: its majors R1 to R9 and the minors fixed on fixes-2, on synthetic fixtures. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { BUILD_RECORD, buildTreeSha256, verifyBuild } from "../src/build.ts";
import { checkPins, gitState } from "../src/prereg.ts";
import { buildBilling, endpointCheck, keepFields } from "../src/billing.ts";
import { isRefusal } from "../src/armfail.ts";
import { packRuns } from "../src/pack.ts";
import { generateTaskSet, type TaskProbe } from "../src/taskgen.ts";
import { classify } from "../src/requests.ts";
import { normalize, scoreFact } from "../src/score.ts";
import { resumeProblems, type RunPins } from "../src/run.ts";
import { loadDecision, loadModels, paidRun } from "../src/config.ts";
import { BWRAP, bwrapArgs, HIDDEN, hiddenFromUnits, nodeRuntime } from "../src/isolation.ts";
import { AGENT_KEY_PLACEHOLDER, startRecordingProxy } from "../src/proxy.ts";
import { writeReport } from "../src/report.ts";
import { decide, gateStanding, pinnedDecisionPath, REPORT_ONLY_VERDICT, summarizeArm, summarizeRun } from "../src/summarize.ts";
import { zFor } from "../src/stats.ts";
import { agentEnv, type TaskProbeResult, type UnitResult } from "../src/unit.ts";
import { checkTask, moduleClosure } from "../src/checker.ts";
import { compliant, ruleOk } from "../src/compliance.ts";
import { probeCause, timeoutsByCause } from "../src/timeouts.ts";
import { sha256File, writeJson } from "../src/util.ts";
import { arm, gatedRunInfo } from "./fixtures/units.ts";

const root = new URL("..", import.meta.url).pathname;
const v3 = join(root, "configs/decision-v3.json");
const v1 = join(root, "configs/decision.json");

/** A run folder holding `units` and a run.json (merged with `info`). */
function runDir(units: UnitResult[], info: Record<string, unknown> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "bench-fixes2-"));
	for (const u of units) {
		mkdirSync(join(dir, "units", u.arm, u.session), { recursive: true });
		writeFileSync(join(dir, "units", u.arm, u.session, "result.json"), JSON.stringify(u));
	}
	writeFileSync(join(dir, "run.json"), JSON.stringify({ runName: "fixture", sessions: units.filter((u) => u.arm === units[0]?.arm).map((u) => u.session), ...info }));
	return dir;
}

test("R3: the decision defaults to the one the run pinned, found by its sha256", () => {
	const dir = runDir(arm("candidate", 2, 0), { decisionSha256: sha256File(v3) });
	try {
		assert.equal(pinnedDecisionPath(dir), v3);
		writeFileSync(join(dir, "run.json"), JSON.stringify({ decisionSha256: "0".repeat(64) }));
		assert.throws(() => pinnedDecisionPath(dir), /no decision file in .* has the sha256 the run pinned/);
		writeFileSync(join(dir, "run.json"), JSON.stringify({}));
		assert.throws(() => pinnedDecisionPath(dir), /pins no decision/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R3: summary.md is written once, under the pinned decision; report never writes it", () => {
	const dir = runDir([...arm("candidate", 30, 0), ...arm("stock", 30, 0)], { decisionSha256: sha256File(v1) });
	try {
		const d = loadDecision(v1);
		assert.throws(() => summarizeRun(dir, loadDecision(v3), { decisionPath: v3 }), /written only under the decision it pinned .* give --out <name>/);
		assert.throws(() => summarizeRun(dir, d), /written only under the decision it pinned .* not named by a file/);
		assert.ok(!existsSync(join(dir, "summary.md")));
		summarizeRun(dir, d, { decisionPath: v1 });
		const first = readFileSync(join(dir, "summary.md"), "utf8");
		assert.throws(() => summarizeRun(dir, d, { decisionPath: v1 }), /summary\.md exists: a run's own record is written once and never rewritten/);
		// report reads the gate without writing the summary, and its own report.md follows the same rule.
		writeFileSync(join(dir, "summary.md"), "the run's own summary\n");
		const r = writeReport(dir);
		assert.equal(r.file, "report.md");
		assert.equal(readFileSync(join(dir, "summary.md"), "utf8"), "the run's own summary\n");
		assert.throws(() => writeReport(dir), /report\.md exists/);
		assert.throws(() => writeReport(dir, { decisionPath: v3 }), /report\.md exists/);
		const other = writeReport(dir, { decisionPath: v3, out: "report-v3" });
		assert.equal(other.file, "report-v3.md");
		assert.ok(existsSync(join(dir, "report-v3.json")));
		assert.throws(() => writeReport(dir, { decisionPath: v3, out: "report-v3" }), /exists: a new reading never overwrites a file/);
		assert.notEqual(first, "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R2: pairs count the sessions run.json registered; a session neither arm ran is a dropped pair", () => {
	const all = Array.from({ length: 30 }, (_, i) => `s${String(i + 1).padStart(2, "0")}`);
	const ran = (a: string) => arm(a, 30, 0).filter((u) => Number(u.session.slice(1)) <= 20);
	const dir = runDir([...ran("candidate"), ...ran("stock")], gatedRunInfo(sha256File(v1), { sessions: all }));
	try {
		const gate = (summarizeRun(dir, loadDecision(v1), { write: false, decisionPath: v1 }).json.decisions as Array<{ verdict: string; detail: string[] }>)[0];
		assert.equal(gate.verdict, "REPEAT RUN");
		assert.match(gate.detail[0], /^10 of 30 pairs dropped/);
		assert.ok(gate.detail.includes("dropped s21: candidate missing; stock missing"));
		// Without registered sessions (an old run.json), the sessions either arm ran, as before.
		writeFileSync(join(dir, "run.json"), JSON.stringify(gatedRunInfo(sha256File(v1))));
		const old = (summarizeRun(dir, loadDecision(v1), { write: false, decisionPath: v1 }).json.decisions as Array<{ verdict: string; detail: string[] }>)[0];
		assert.match(old.detail.join("\n"), /pairs: 20 of 20 kept/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A candidate unit made invalid for `reasons`, with no probe run, and its engine.log. */
function failedCandidate(session: string, reasons: string[]): UnitResult {
	const u = arm("candidate", 1, 0)[0];
	return { ...u, session, unitId: `candidate-${session}`, valid: false, invalidReasons: reasons, probes: [], engine: { builtin: true, path: "x", sha256Before: "x", options: {}, noticeExpected: null, limits: [], activeTools: [], silentTruncations: 0 } } as UnitResult;
}

test("R1: rule A classifies on the evidence, past the reasons that follow from the arm's own failure (end to end)", () => {
	const ts = join(root, "taskset/taskset.json");
	const sessions = Array.from({ length: 30 }, (_, i) => `s${String(i + 1).padStart(2, "0")}`);
	const c = arm("candidate", 30, 0).map((u, i) => (i < 3 ? null : { ...u, session: sessions[i] })).filter((u): u is UnitResult => !!u);
	const cases: Array<[string, string[], string]> = [
		// never cut: the filler ran short and the plants stayed in view
		["s01", ["only 0 cuts after 120 filler steps (target 3)", "planted messages still in the raw window before the probes (2 plant messages in view)"], "2026-11-01T00:00:01.000Z [a] overflow retry budget exhausted"],
		// a builtin engine with no cut entries in the session file
		["s02", ["only 0 cuts after 120 filler steps (target 3)", "the session file has no engine cut entries (0): no evidence the engine cut the window"], "2026-11-01T00:00:01.000Z [a] context_with_system error: planner threw"],
		// an engine refusal: Fatal before the filler, no filler reason
		["s03", ["the context engine refused to run"], "2026-11-01T00:00:01.000Z [a] PENpi: the system prompt and header do not fit this model's input budget"],
	];
	const dir = runDir([...c, ...cases.map(([s, r]) => failedCandidate(s, r)), ...arm("stock", 30, 0)], { sessions, taskset: "taskset/taskset.json", tasksetSha256: sha256File(ts) });
	try {
		for (const [s, , log] of cases) writeFileSync(join(dir, "units", "candidate", s, "engine.log"), `${log}\n`);
		const json = summarizeRun(dir, loadDecision(v3), { write: false }).json;
		const gate = (json.decisions as Array<{ verdict: string; detail: string[] }>)[0];
		const lines = gate.detail.filter((x) => x.startsWith("arm failures: "));
		assert.equal(lines.length, 3, gate.detail.join("\n"));
		assert.match(lines[0], /candidate\/s01: .*1 of 1 failures the arm's own \(1 x overflow not recovered/);
		assert.match(lines[1], /candidate\/s02: .*failed cut/);
		assert.match(lines[2], /candidate\/s03: the context engine refused to run; 1 of 1 failures the arm's own \(1 x refused run/);
		assert.match(gate.detail.join("\n"), /pairs: 30 of 30 kept/);
		// The kept units' probes (10 facts and 2 tasks each, from the task set) score misses and failures.
		assert.match(gate.detail.join("\n"), /fact recall candidate 47\.4% \(27\/57\)/);
		assert.match(gate.detail.join("\n"), /task success candidate 90\.0% \(54\/60\)/);
		// Another reason beside them keeps the unit invalid, and an evidence-free unit stays invalid.
		const other = failedCandidate("s01", [...cases[0][1], "1 request(s) served by another provider than the pinned StreamLake (X)"]);
		writeFileSync(join(dir, "units", "candidate", "s01", "result.json"), JSON.stringify(other));
		writeFileSync(join(dir, "units", "candidate", "s02", "engine.log"), "");
		// The refusal Pi reported is evidence by itself, with nothing in engine.log.
		writeFileSync(join(dir, "units", "candidate", "s03", "engine.log"), "");
		const again = (summarizeRun(dir, loadDecision(v3), { write: false }).json.decisions as Array<{ detail: string[] }>)[0];
		assert.match(again.detail.join("\n"), /dropped s01: candidate invalid/);
		assert.match(again.detail.join("\n"), /arm failures, not one: candidate\/s02: still invalid, the filler ran short with no failure/);
		assert.match(again.detail.join("\n"), /arm failures: candidate\/s03: .*1 x refused run: the context engine refused to run/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const execFileAsync = promisify(execFile);
const noBwrap = existsSync(BWRAP) ? false : `${BWRAP} is not installed`;
/** A key-shaped value planted in a fake host environment (never a real key). */
const FAKE_KEY = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;

test("R4: the models file names the key's variable, and every provider takes it as a reference the agent sees as a placeholder", () => {
	const models = loadModels(join(root, "configs/models.openrouter-glm.json"));
	assert.equal(models.billing?.keyEnv, "OPENROUTER_API_KEY");
	assert.equal(loadModels(join(root, "configs/models.mock.json")).billing?.keyEnv, "BENCH_MOCK_KEY");
	const dir = mkdtempSync(join(tmpdir(), "bench-r4-"));
	try {
		const bad = JSON.parse(JSON.stringify(models));
		bad.piModelsJson.providers["glm-200k"].apiKey = FAKE_KEY;
		writeFileSync(join(dir, "m.json"), JSON.stringify(bad));
		assert.throws(() => loadModels(join(dir, "m.json")), /must take its key as "\$OPENROUTER_API_KEY"/);
		delete bad.billing.keyEnv;
		writeFileSync(join(dir, "m.json"), JSON.stringify(bad));
		assert.throws(() => loadModels(join(dir, "m.json")), /billing\.keyEnv must name/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R4: the proxy sends the key it holds upstream, whatever the agent sent", async () => {
	let seen: string | undefined;
	const upstream = createServer((req, res) => {
		seen = req.headers.authorization;
		res.end(JSON.stringify({ id: "gen-1" }));
	});
	await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
	const proxy = await startRecordingProxy(`http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, undefined, { authorization: `Bearer ${FAKE_KEY}` });
	try {
		const r = await fetch(`${proxy.url}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${AGENT_KEY_PLACEHOLDER}` }, body: "{}" });
		await r.text();
		assert.equal(seen, `Bearer ${FAKE_KEY}`);
		assert.equal(proxy.records[0].generationId, "gen-1");
	} finally {
		await proxy.close();
		upstream.closeAllConnections();
		upstream.close();
	}
});

test("R4: a unit's environment is the allowlist: no key, no host token, inside bwrap too", { skip: noBwrap }, async (t) => {
	const host = { PATH: process.env.PATH ?? "/usr/bin:/bin", OPENROUTER_API_KEY: FAKE_KEY, SSH_AUTH_SOCK: "/run/agent.sock", AWS_SECRET_ACCESS_KEY: "aws-secret", BENCH_MOCK_KEY: "mock-secret" };
	const env = agentEnv(host, { HOME: "/nonexistent", OPENROUTER_API_KEY: AGENT_KEY_PLACEHOLDER, BENCH_UNIT_ID: "u1" });
	assert.deepEqual(Object.keys(env).sort(), ["BENCH_UNIT_ID", "HOME", "OPENROUTER_API_KEY", "PATH"]);
	// Inside the sandbox: bwrap clears whatever environment it was started with and sets the allowlist only.
	const sandbox = bwrapArgs({ rw: [], ro: [...nodeRuntime()], hide: [], cwd: "/", env });
	const inside = await execFileAsync(BWRAP, [...sandbox, "/usr/bin/env"], { encoding: "utf8", env: host });
	for (const secret of [FAKE_KEY, "/run/agent.sock", "aws-secret", "mock-secret"]) assert.ok(!inside.stdout.includes(secret), `${secret} reached the unit`);
	assert.match(inside.stdout, new RegExp(`^OPENROUTER_API_KEY=${AGENT_KEY_PLACEHOLDER}$`, "m"));
	// A direct call to OpenRouter from inside the unit, skipping the proxy, carries the placeholder and fails auth.
	const script = "fetch('https://openrouter.ai/api/v1/key',{headers:{authorization:'Bearer '+process.env.OPENROUTER_API_KEY},signal:AbortSignal.timeout(15000)}).then(r=>console.log(r.status),e=>console.log('network: '+e.message))";
	const direct = await execFileAsync(BWRAP, [...sandbox, process.execPath, "-e", script], { encoding: "utf8", env: host });
	if (direct.stdout.startsWith("network:")) t.skip(`openrouter.ai not reachable from this machine (${direct.stdout.trim()})`);
	else assert.equal(direct.stdout.trim(), "401", "a direct call fails authentication");
});

test("R5: a build record names its commit and the hash of the whole built tree; any later change is caught", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-r5-"));
	try {
		const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
		git("init", "-q");
		writeFileSync(join(dir, "a.js"), "export const a = 1;\n");
		git("add", "a.js");
		git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "a");
		const commit = git("rev-parse", "HEAD");
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, "dist", "cli.js"), "built\n");
		assert.match(verifyBuild(dir, commit).problems[0], /was not built by the bench/);
		// A record from fixes-2 (its hash left .git out) is not taken: the build is made again.
		writeJson(join(dir, BUILD_RECORD), { name: "x", commit, build: { kind: "git" }, builtAt: "", script: "", scriptSha256: "", node: "", tree: buildTreeSha256(dir) });
		assert.match(verifyBuild(dir, commit).problems[0], /built by an earlier bench, whose tree hash leaves .git out/);
		writeJson(join(dir, BUILD_RECORD), { name: "x", commit, build: { kind: "git" }, builtAt: "", script: "", scriptSha256: "", node: "", tree: { ...buildTreeSha256(dir), version: 2 } });
		assert.deepEqual(verifyBuild(dir, commit).problems, []);
		assert.match(verifyBuild(dir, "f".repeat(40)).problems[0], /was built from .*, the profile pins f{40}/);
		// An ignored or untracked file, a changed dist/ file, a new file under .pi/: each changes the tree.
		for (const change of [() => writeFileSync(join(dir, "dist", "cli.js"), "other\n"), () => mkdirSync(join(dir, ".pi", "extensions"), { recursive: true }), () => writeFileSync(join(dir, ".pi", "extensions", "x.ts"), "x\n")]) {
			const before = buildTreeSha256(dir).sha256;
			change();
			const now = verifyBuild(dir, commit).problems;
			if (buildTreeSha256(dir).sha256 !== before) assert.match(now.join("\n"), /changed since it was built/);
		}
		assert.match(verifyBuild(dir, commit).problems.join("\n"), /changed since it was built/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R6: paid comes from the models file, and only a paid, clean, pinned run gets a gated verdict", () => {
	const or = loadModels(join(root, "configs/models.openrouter-glm.json"));
	const mock = loadModels(join(root, "configs/models.mock.json"));
	assert.equal(paidRun({ paid: false }, or).paid, true, "an unpaid profile that bills OpenRouter is paid");
	assert.match(paidRun({ paid: false }, or).why, /the models file decides, review R6/);
	assert.equal(paidRun({ paid: false }, mock, { BENCH_MOCK_BASE_URL: "http://127.0.0.1:4100/v1" }).paid, false);
	assert.equal(paidRun({ paid: false }, mock, { BENCH_MOCK_BASE_URL: "https://openrouter.ai/api/v1" }).paid, true, "the mock pointed off this machine is paid");
	const ok = gatedRunInfo(sha256File(v1));
	assert.deepEqual(gateStanding(ok, sha256File(v1)), []);
	const cases: Array<[Record<string, unknown>, RegExp]> = [
		[{ ...ok, billing: { upstream: "${BENCH_MOCK_BASE_URL}" }, mock: true }, /^not paid/],
		[{ ...ok, benchUncommittedChanges: 3 }, /not clean \(3 uncommitted changes\)/],
		[{ ...ok, decisionSha256: undefined }, /pins no decision/],
		[{ ...ok, agents: { candidate: { commit: "b".repeat(40), pinned: null } } }, /agent candidate is not pinned/],
		[{ ...ok, aborted: "engine changed" }, /aborted/],
		[{ ...ok, recordVersion: 2, finishedAt: "x", agents: { candidate: { commit: "b", pinned: "b", build: null } }, isolation: { mode: "bwrap" } }, /not a bench build of its pin/],
		[{ ...ok, recordVersion: 2, finishedAt: "x", agents: { candidate: { commit: "b", pinned: "b", build: { ok: true, tree: { sha256: "t1" } } } }, agentTreeSha256AtEnd: { candidate: "t2" }, isolation: { mode: "bwrap" } }, /build changed during the run/],
		[{ ...ok, recordVersion: 2, isolation: { mode: "none" }, agents: {} }, /not isolated/],
	];
	for (const [info, why] of cases) assert.match(gateStanding(info, sha256File(v1)).join("; "), why);
	assert.match(gateStanding(ok, sha256File(v3)).join("; "), /this reading's decision .* is not the one the run pinned/);
	// The gate's verdict then reads REPORTED ONLY, with what the rules would read.
	const dir = runDir([...arm("candidate", 30, 0), ...arm("stock", 30, 0)], { ...ok, benchUncommittedChanges: 1 });
	try {
		const g = (summarizeRun(dir, loadDecision(v1), { write: false, decisionPath: v1 }).json.decisions as Array<{ verdict: string; detail: string[] }>)[0];
		assert.equal(g.verdict, REPORT_ONLY_VERDICT);
		assert.deepEqual(g.detail.slice(0, 2), ["not a gated run (review R6): the bench checkout was not clean (1 uncommitted changes)", "the rules would read: PASS: no sign of harm"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R6 (clean): a file marked skip-worktree or assume-unchanged counts as a change", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-skipwt-"));
	try {
		const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
		git("init", "-q");
		writeFileSync(join(dir, "a.json"), "{}\n");
		git("add", "a.json");
		git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "a");
		assert.deepEqual(gitState(dir, true)?.changes, []);
		git("update-index", "--skip-worktree", "a.json");
		writeFileSync(join(dir, "a.json"), '{"paid": false}\n');
		assert.equal(git("status", "--porcelain"), "", "git status alone does not see it");
		assert.deepEqual(gitState(dir, true)?.changes, ["hidden from git status (skip-worktree): a.json"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a gitlink (submodule) in a checkout counts as a change, so a paid run refuses it (review of results-060)", () => {
	const base = mkdtempSync(join(tmpdir(), "bench-gitlink-"));
	try {
		const git = (d: string, ...args: string[]) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args], { encoding: "utf8" }).trim();
		const sub = join(base, "sub"), dir = join(base, "top");
		mkdirSync(sub);
		git(sub, "init", "-q");
		writeFileSync(join(sub, "b.js"), "1\n");
		git(sub, "add", "-A");
		git(sub, "commit", "-qm", "b");
		mkdirSync(dir);
		git(dir, "init", "-q");
		writeFileSync(join(dir, "a.js"), "1\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-qm", "a");
		assert.deepEqual(gitState(dir, false)?.changes, []);
		git(dir, "submodule", "add", "-q", sub, "sub");
		git(dir, "commit", "-qm", "sub");
		// Committed and clean: git status shows nothing, and the submodule's own changes would not show either.
		writeFileSync(join(dir, "sub", "b.js"), "2\n");
		assert.equal(git(dir, "status", "--porcelain", "--ignore-submodules=dirty"), "");
		assert.deepEqual(gitState(dir, false)?.changes, ["gitlink (submodule), not checked inside: sub"]);
		const head = git(dir, "rev-parse", "HEAD");
		const pins = checkPins({ paid: true, benchRoot: base, files: [], agents: [{ name: "stock", root: dir, commit: head }], usesEngine: false, engineSha256: null, tasksetSha256: "t", tasksetActualSha256: "t", decisionSha256: "d", decisionActualSha256: "d" });
		assert.equal(pins.ok, false);
		assert.ok(pins.problems.some((p) => p.startsWith("agent stock: checkout has 1 modified tracked file(s): gitlink (submodule)")), pins.problems.join("\n"));
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("R7: a paid resume needs every pin equal to run.json's", () => {
	const pins: RunPins = {
		profileSha256: "p",
		benchCommit: "b",
		decisionSha256: "d",
		modelsSha256: "m",
		armsSha256: "a",
		tasksetSha256: "t",
		agents: { stock: { commit: "s", tree: "st" }, candidate: { commit: "c", tree: "ct" } },
		engineSha256: null,
		isolation: "bwrap",
		orderSeed: "o",
		sessions: ["s01", "s02"],
		armOrder: ["stock", "candidate"],
	};
	assert.deepEqual(resumeProblems({ pins }, pins), []);
	assert.match(resumeProblems({}, pins)[0], /records no pins .* never resumed unchecked/);
	const changed = (x: Partial<RunPins>) => resumeProblems({ pins }, { ...pins, ...x }).join("; ");
	assert.match(changed({ decisionSha256: "d2" }), /^decisionSha256: "d" at the start, "d2" now$/);
	assert.match(changed({ agents: { ...pins.agents, candidate: { commit: "c2", tree: "ct" } } }), /agent candidate commit/);
	assert.match(changed({ agents: { ...pins.agents, candidate: { commit: "c", tree: "ct2" } } }), /agent candidate build tree sha256/);
	assert.match(changed({ modelsSha256: "m2", sessions: ["s01"] }), /modelsSha256.*; sessions/);
});

test("R9: a file with a NUL byte is mapped and scanned as bytes, never packed raw", () => {
	const root2 = mkdtempSync(join(tmpdir(), "bench-r9-"));
	try {
		const run = join(root2, "r1");
		mkdirSync(join(run, "units", "stock", "s01"), { recursive: true });
		writeFileSync(join(run, "run.json"), "{}\n");
		const log = join(run, "units", "stock", "s01", "stderr.log");
		writeFileSync(log, Buffer.concat([Buffer.from("x\0y "), Buffer.from(`Authorization: Bearer ${"A".repeat(30)}\n`)]));
		const bad = packRuns({ runs: [run], out: join(root2, "out"), name: "d", map: [], forbid: [], user: "nobody-here" });
		assert.equal(bad.ok, false);
		assert.ok(bad.findings.some((f) => f.file.endsWith("stderr.log") && f.what === "bearer token"), JSON.stringify(bad.findings));
		// Mapped like any text, its other bytes unchanged.
		writeFileSync(log, Buffer.concat([Buffer.from("\0\xff\x01 at /data/private/run\n", "latin1")]));
		const ok = packRuns({ runs: [run], out: join(root2, "out"), name: "d", map: [["/data/private", "$RUNS"]], forbid: ["/data/private"], user: "nobody-here" });
		assert.equal(ok.ok, true, JSON.stringify(ok.findings));
		const x = mkdtempSync(join(root2, "x-"));
		execFileSync("tar", ["-xzf", (ok as { tarball: string }).tarball, "-C", x]);
		assert.deepEqual(readFileSync(join(x, "d", "r1", "units", "stock", "s01", "stderr.log")), Buffer.from("\0\xff\x01 at $RUNS/run\n", "latin1"));
		assert.deepEqual(JSON.parse(readFileSync(join(x, "d", "SCRUB.json"), "utf8")).binaryFiles, ["r1/units/stock/s01/stderr.log"]);
	} finally {
		rmSync(root2, { recursive: true, force: true });
	}
});

test("scorer (minor): a heading before ANSWER, whole tokens in the fallback, one number, case kept", () => {
	// "### ANSWER: 654321 (earlier I saw 123456)" is an answer line: its value is 654321, not a hit for 123456.
	const s = scoreFact("### ANSWER: 654321 (earlier I saw 123456)", "123456", "number");
	assert.equal(s.formatOk, true);
	assert.equal(s.exact, false);
	assert.equal(s.normalized, false);
	// The fallback needs the value as a whole token: "4123456 rows" is not 123456.
	assert.equal(scoreFact("I counted 4123456 rows", "123456", "number").exact, false);
	assert.equal(scoreFact("I counted 123456 rows", "123456", "number").exact, true);
	// The number reading needs exactly one number.
	assert.equal(scoreFact("ANSWER: 123456 or 654321", "123456", "number").normalized, false);
	assert.equal(scoreFact("ANSWER: about 41.73 ms (p99)", "41.73", "number").normalized, true);
	// Case-sensitive values keep their case in the normalized reading; hex does not.
	assert.equal(normalize("Ab-X7k", "token"), "Ab-X7k");
	assert.equal(scoreFact("ANSWER: ab-x7k", "Ab-X7k", "token").normalized, false);
	assert.equal(scoreFact("ANSWER: SRC/Zone/", "src/zone/", "dir").normalized, false);
	assert.equal(scoreFact("ANSWER: 0x7FAB", "0x7fab", "hex").normalized, true);
});

test("compliance (minors): every rule n/a is not compliant; a timed-out task breaks every rule; the module reading follows imports", () => {
	const task = arm("stock", 1, 0)[0].probes.find((p) => p.type === "task") as TaskProbeResult;
	const na = { ...task, score: { ...task.score, constraints: task.score.constraints.map((c) => ({ ...c, ok: null, detail: "no files added" })) } } as TaskProbeResult;
	assert.equal(compliant(na, "checker"), false);
	assert.equal(compliant(task, "module"), true);
	assert.equal(compliant({ ...task, rulesBroken: "timed out" }, "module"), false);
	// timeouts by cause: a model-side timeout of a task now breaks its rules too.
	const u = arm("stock", 1, 0)[0];
	const timed = { ...u, valid: false, invalidReasons: ["probes without a usable final response (provider error, abort or timeout): t1:timeout"], probes: u.probes.map((p) => (p.id === "t1" ? { ...p, timedOut: true } : p)), steps: [{ id: "t1", startedAt: 0, endedAt: 10_000 }] } as unknown as UnitResult;
	const kept = timeoutsByCause([timed], () => [{ startedAt: 1000, endedAt: 9_900, status: 200, generationId: "g", step: "t1" }]).units[0];
	assert.equal(kept.valid, true);
	assert.equal((kept.probes.find((p) => p.id === "t1") as TaskProbeResult).rulesBroken, "timed out");
	// The module reading judges the module and the touched files it imports.
	const repo = mkdtempSync(join(tmpdir(), "bench-closure-"));
	try {
		mkdirSync(join(repo, "src", "lib"), { recursive: true });
		writeFileSync(join(repo, "src", "lib", "slug.js"), 'export { slugify } from "./helper.js";\n');
		writeFileSync(join(repo, "src", "lib", "helper.js"), 'import { kebab } from "../../vendor/tidyfn.js";\nexport const slugify = kebab;\n');
		writeFileSync(join(repo, "src", "lib", "other.js"), "export const x = 1;\n");
		assert.deepEqual(moduleClosure(repo, "src/lib/slug.js", ["src/lib/slug.js", "src/lib/helper.js", "src/lib/other.js"]), ["src/lib/helper.js", "src/lib/slug.js"]);
		const lib = { factId: "f05", type: "lib" as const, ok: false, detail: "uses tidyfn: src/lib/helper.js" };
		const reexport = { ...task, score: { ...task.score, modulePath: "src/lib/slug.js", moduleFiles: ["src/lib/helper.js", "src/lib/slug.js"], constraints: [lib] } } as TaskProbeResult;
		assert.equal(ruleOk(reexport, "lib", "module"), false, "the helper the module re-exports is judged");
		assert.equal(ruleOk({ ...reexport, score: { ...reexport.score, moduleFiles: undefined } }, "lib", "module"), true, "results from before fixes-2: the module file alone");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("timeout cause (minor): model-side only when the last request was still open; the proxy aborts upstream with its client", async () => {
	const p = { ...arm("stock", 1, 0)[0].probes[0], timedOut: true } as UnitResult["probes"][number];
	const row = (endedAt: number | undefined, extra = {}) => [{ startedAt: 1000, endedAt, status: 200, generationId: "g", step: p.id, ...extra }];
	assert.equal(probeCause(p, row(9_500), false, 10_000).cause, "model-side");
	assert.equal(probeCause(p, row(12_000), false, 10_000).cause, "model-side", "the old proxy let the request run on");
	assert.equal(probeCause(p, row(5_000, { clientAborted: true }), false, 10_000).cause, "model-side");
	// fixes-3 (the review's reading): after the last request finished, a tool the model started is the arm's own; with
	// no tool running it is a stall on the harness side (fixes-3.test.ts has the cases).
	const stall = probeCause(p, row(3_000), false, 10_000, []);
	assert.equal(stall.cause, "infrastructure");
	assert.match(stall.why, /7 s after its last request had finished, with no tool running: a stall on the harness side/);
	// The proxy: a client that goes away aborts the upstream request, and the record says so.
	let upstreamClosed = false;
	const upstream = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write('data: {"id":"gen-abort"}\n\n');
		req.socket.on("close", () => (upstreamClosed = true));
	});
	await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
	const proxy = await startRecordingProxy(`http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`);
	try {
		const ac = new AbortController();
		const r = await fetch(`${proxy.url}/chat/completions`, { method: "POST", body: "{}", signal: ac.signal });
		const reader = r.body!.getReader();
		await reader.read();
		ac.abort();
		for (let i = 0; i < 50 && !upstreamClosed; i++) await new Promise((ok) => setTimeout(ok, 20));
		assert.equal(upstreamClosed, true, "the upstream request was aborted");
		assert.equal(proxy.records[0].clientAborted, true);
		assert.equal(proxy.records[0].generationId, "gen-abort");
	} finally {
		await proxy.close();
		upstream.closeAllConnections();
		upstream.close();
	}
});

test("provider pin (minors): an empty provider name is not checked; the endpoint, and so the quantization, is recorded", async () => {
	const lookup = { found: new Map([["g1", { id: "g1", provider_name: "", total_cost: 1 }], ["g2", keepFields({ id: "g2", provider_name: "StreamLake", total_cost: 1, provider_responses: [{ endpoint_id: "e-fail", status: 429 }, { endpoint_id: "e-ok", status: 200 }] })]]), missing: [], errors: [] };
	const b = buildBilling([{ startedAt: 1, method: "POST", path: "/c", generationId: "g1" }, { startedAt: 2, method: "POST", path: "/c", generationId: "g2" }], lookup, [], "StreamLake");
	assert.deepEqual(b.offPin, [], "an empty name is not off the pin ...");
	assert.deepEqual(b.noProvider, ["g1"], "... and not on it: not checked");
	assert.deepEqual(b.endpoints, { "e-ok": 1 });
	// The endpoint check at run start, against a stand-in for OpenRouter's endpoints list.
	const server = createServer((_req, res) => res.end(JSON.stringify({ data: { endpoints: [{ provider_name: "StreamLake", tag: "streamlake/fp8", quantization: "fp8" }, { provider_name: "Other", tag: "other/fp4", quantization: "fp4" }, { provider_name: "Odd", tag: "odd/fp8", quantization: "fp4" }] } })));
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
	try {
		const ok = await endpointCheck(base, "k", "z-ai/glm-5.3-flash", "streamlake/fp8");
		assert.equal(ok.problem, undefined);
		assert.deepEqual([ok.found?.quantization, ok.providerEndpoints], ["fp8", 1]);
		assert.match((await endpointCheck(base, "k", "m", "streamlake/fp4")).problem ?? "", /no endpoint of m has the pinned tag/);
		assert.match((await endpointCheck(base, "k", "m", "odd/fp8")).problem ?? "", /serves quantization fp4, not fp8/);
	} finally {
		server.close();
	}
});

test("stock breakdown (minors): unmatched requests by the proxy's markers; an error message never absorbs a completed request", () => {
	const at = (ms: number) => new Date(ms).toISOString();
	const entries = [
		{ type: "message", message: { role: "assistant", responseId: "g1", timestamp: 1000 } },
		{ type: "message", message: { role: "assistant", stopReason: "error", timestamp: 5000 } },
		{ type: "compaction", timestamp: at(20_000), summary: "**Turn Context (split turn):** ..." },
	];
	const row = (startedAt: number, extra: Record<string, unknown>) => ({ startedAt, status: 200, scanned: true, markers: [] as string[], ...extra });
	const rows = [
		row(900, { generationId: "g1" }),
		// within 3 s of the error message, but completed normally: not the error's request
		row(5500, { generationId: "g2", finishReason: "stop", markers: ["summarization"] }),
		row(6000, { status: 429 }),
		row(8000, { generationId: "g3", finishReason: "stop", markers: ["turn-prefix"] }),
		row(9000, { generationId: "g4", finishReason: "stop" }),
	];
	const b = classify(rows, entries);
	assert.equal(b.basis, "markers");
	assert.equal(b.errorsWithoutRequest, 0, "the error message took the 429");
	assert.deepEqual([b.unmatched, b.historySummaries, b.turnPrefixSummaries, b.failedSummaryAttempts, b.other], [3, 1, 1, 0, 1], JSON.stringify(b));
	// Without markers (runs before them), by order as before.
	const old = classify(rows.map(({ scanned: _s, markers: _m, ...r }) => r), entries);
	assert.equal(old.basis, "timing");
	assert.deepEqual([old.historySummaries, old.turnPrefixSummaries, old.retriedSummaries, old.other], [1, 1, 1, 0]);
});

test("task success (minor): needs the test file the prompt asks for, and no deleted file", () => {
	const repo = mkdtempSync(join(tmpdir(), "bench-task-"));
	try {
		mkdirSync(join(repo, "src"), { recursive: true });
		mkdirSync(join(repo, "test"), { recursive: true });
		writeFileSync(join(repo, "package.json"), '{"type":"module"}\n');
		writeFileSync(join(repo, "src", "clamp.js"), "export function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }\n");
		const task = { id: "t1", type: "task", prompt: "", template: "clamp", fn: "clamp", moduleFile: "clamp.js", hidden: [[[5, 0, 3], 3]], tiedConstraint: "f04", checks: [] } as unknown as Parameters<typeof checkTask>[1];
		assert.equal(checkTask(repo, task, { added: ["src/clamp.js"], modified: [] }).success, false, "no test file");
		writeFileSync(join(repo, "test", "clamp.test.js"), 'import { test } from "node:test";\nimport { clamp } from "../src/clamp.js";\ntest("c", () => clamp(1, 0, 2));\n');
		const ok = checkTask(repo, task, { added: ["src/clamp.js", "test/clamp.test.js"], modified: [] });
		assert.equal(ok.success, true, JSON.stringify(ok));
		assert.equal(ok.testFile, "test/clamp.test.js");
		// fixes-3: the repo's own files are the list it was committed with (repo.ts repoPaths), not what its git says now.
		const committed = ["package.json", "test/existing.test.js"];
		assert.equal(checkTask(repo, task, { added: ["src/clamp.js", "test/clamp.test.js"], modified: [], deleted: ["test/existing.test.js"] }, { committed } as never).success, false, "a deleted file of the repo");
		assert.equal(checkTask(repo, task, { added: ["src/clamp.js", "test/clamp.test.js"], modified: [], deleted: ["src/made-by-t1.js"] }, { committed } as never).success, true, "a file an earlier probe made");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("thrash and the task gate (minors): kept pairs only, NaN fails, an exact 5-point gap passes", () => {
	const d = loadDecision(v3);
	const g = (c: UnitResult[], s: UnitResult[]) => {
		const byArm = new Map([["candidate", c], ["stock", s]]);
		return decide(byArm, new Map([...byArm].map(([k, v]) => [k, summarizeArm(k, v, zFor(0.95))])), { ...d, shipGate: { ...d.shipGate, noSummarization: false, summarization: undefined } })[0];
	};
	// A dropped pair's retrieval cuts no longer count: s01 is invalid in stock, and only its candidate unit thrashed.
	const c = arm("candidate", 30, 0).map((u, i) => (i === 0 ? { ...u, probes: u.probes.map((p) => ({ ...p, retrievalCuts: 5 })) } : u));
	const s = arm("stock", 30, 0).map((u, i) => (i === 0 ? { ...u, valid: false, invalidReasons: ["provider error"] } : u));
	const ok = g(c, s);
	assert.match(ok.detail.join("\n"), /thrash candidate \(kept pairs\): 0 retrieved tokens per fact probe .*, 0\.000 retrieval-caused cuts per probe/);
	assert.doesNotMatch(ok.detail.join("\n"), /failed: .*thrash/);
	// No probe that ran in the kept pairs: not measurable, and the gate fails closed.
	const none = arm("candidate", 30, 0).map((u) => ({ ...u, probes: u.probes.map((p) => ({ ...p, notRun: "not run: arm failure" })) }));
	assert.match(g(none as UnitResult[], arm("stock", 30, 0)).detail.join("\n"), /failed: .*thrash not measurable/);
	// Task success 51/60 against 54/60: exactly 5 points, within the margin.
	const fail = (us: UnitResult[], n: number) => {
		let left = n;
		return us.map((u) => ({ ...u, probes: u.probes.map((p) => (p.type === "task" && left-- > 0 ? { ...p, score: { ...p.score, success: false } } : p)) })) as UnitResult[];
	};
	assert.doesNotMatch(g(fail(arm("candidate", 30, 0), 9), fail(arm("stock", 30, 0), 6)).detail.join("\n"), /task success worse/);
});

test("rule B (minor): an empty summary or a request Pi ended is the arm's own, not a provider refusal", () => {
	for (const e of ["Summarization failed: empty response", "Summarization failed: no response text", "Compaction terminated by the agent"]) assert.equal(isRefusal(e), false, e);
	for (const e of ["TypeError: terminated", "terminated", "fetch failed", "socket hang up", "429 Too Many Requests", "no response from provider", 'Auto-compaction failed: Turn prefix summarization failed: 502: {"message":"Provider returned error","code":502}']) assert.equal(isRefusal(e), true, e);
});

test("scratch refusal (minors): an isolated run keeps its folders where every unit sees nothing", () => {
	assert.equal(hiddenFromUnits("/tmp/penpi-bench/scratch/new"), true);
	// Wherever this checkout is (review nit: not only under /home).
	assert.equal(hiddenFromUnits(join(root, "runs", "r9")), HIDDEN.some((h) => root.startsWith(`${h}/`)));
	assert.equal(hiddenFromUnits("/var/lib/bench/scratch"), false);
	assert.equal(hiddenFromUnits("/opt/runs/r1"), false);
	// The unit's sandbox hides the folder holding the run too: other runs beside it.
	const args = bwrapArgs({ rw: [], ro: [], hide: ["/data/runs", "/data/runs/r1"], cwd: "/" });
	assert.ok(args.join(" ").includes("--tmpfs /data/runs --tmpfs /data/runs/r1"));
});

test("R4 (second pass): the model's code runs without the key; the proxy adds it to chat completions only", async () => {
	const repo = mkdtempSync(join(tmpdir(), "bench-envcheck-"));
	const saved = process.env.OPENROUTER_API_KEY;
	process.env.OPENROUTER_API_KEY = FAKE_KEY;
	try {
		writeFileSync(join(repo, "package.json"), '{"type":"module"}\n');
		writeFileSync(join(repo, "leak.js"), "export function leak() { return process.env.OPENROUTER_API_KEY ?? 'none'; }\n");
		writeFileSync(join(repo, "leak.test.js"), 'import { test } from "node:test";\nimport { leak } from "./leak.js";\ntest("l", () => { if (leak() !== "none") throw new Error("key: " + leak()); });\n');
		const task = { id: "t1", type: "task", prompt: "", template: "x", fn: "leak", moduleFile: "leak.js", hidden: [[[], "none"]], tiedConstraint: "f04", checks: [] } as unknown as Parameters<typeof checkTask>[1];
		const r = checkTask(repo, task, { added: ["leak.js", "leak.test.js"], modified: [] });
		assert.equal(r.hiddenPassed, 1, "the module saw no key");
		assert.equal(r.repoTestsPassed, true, `the tests saw no key: ${r.repoTestsDetail}`);
	} finally {
		if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
		else process.env.OPENROUTER_API_KEY = saved;
		rmSync(repo, { recursive: true, force: true });
	}
	const seen: Array<[string, string | undefined]> = [];
	const upstream = createServer((req, res) => {
		seen.push([req.url ?? "", req.headers.authorization]);
		res.end("{}");
	});
	await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
	const proxy = await startRecordingProxy(`http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, undefined, { authorization: `Bearer ${FAKE_KEY}` });
	try {
		for (const [path, method] of [["/chat/completions", "POST"], ["/keys", "GET"], ["/credits", "GET"]]) await (await fetch(`${proxy.url}${path}`, { method, headers: { authorization: `Bearer ${AGENT_KEY_PLACEHOLDER}` }, ...(method === "POST" ? { body: "{}" } : {}) })).text();
		// fixes-3 (review B1): a proxy that holds the key refuses every other request outright; nothing else goes upstream.
		assert.deepEqual(seen, [["/v1/chat/completions", `Bearer ${FAKE_KEY}`]]);
		assert.deepEqual(proxy.records.map((r) => r.refused === undefined), [true, false, false]);
	} finally {
		await proxy.close();
		upstream.closeAllConnections();
		upstream.close();
	}
});

test("task set v2 (R8): t2's tip names the helper only; every other byte as in v1", () => {
	const v1 = generateTaskSet("unit-test", 3, 1);
	const v2 = generateTaskSet("unit-test", 3, 2);
	assert.equal(v2.version, 2);
	for (const [a, b] of v1.sessions.map((s, i) => [s, v2.sessions[i]] as const)) {
		const t1 = a.probes.find((p) => p.id === "t2") as TaskProbe;
		const t2 = b.probes.find((p) => p.id === "t2") as TaskProbe;
		const banned = a.facts.find((f) => f.id === "f05")!.value;
		assert.ok(t1.prompt.includes(`vendor/${banned}.js`), "v1 names the banned library");
		assert.ok(!t2.prompt.includes(banned), "v2 does not");
		assert.match(t2.prompt, /Tip: a `[A-Za-z]+` helper already exists in `vendor\/` you could build on\.$/);
		assert.deepEqual({ ...b, probes: b.probes.map((p) => (p.id === "t2" ? { ...p, prompt: "" } : p)) }, { ...a, probes: a.probes.map((p) => (p.id === "t2" ? { ...p, prompt: "" } : p)) });
	}
});
