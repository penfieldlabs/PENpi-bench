/** Regression tests for v0.1.1 audit-hardening fixes (Groups 1–3). */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { armFailures, isRefusal } from "../src/armfail.ts";
import { checkTask } from "../src/checker.ts";
import { compliant, ruleOk } from "../src/compliance.ts";
import { loadDecision } from "../src/config.ts";
import { factClass, MAX_RERUNS, readGate } from "../src/gate.ts";
import { missClass } from "../src/hard-facts.ts";
import { auditIsolation, namedPaths } from "../src/isolation-audit.ts";
import { GUARD_REASON, toolGuardSource } from "../src/isolation.ts";
import { modelCallProblems } from "../src/modelerrors.ts";
import { packRuns } from "../src/pack.ts";
import { startRecordingProxy } from "../src/proxy.ts";
import { rereadUnit } from "../src/relib.ts";
import { removePlantFiles, snapshotFiles } from "../src/repo.ts";
import { readUnit, unmatchedRows } from "../src/requests.ts";
import { compactionsBeforeProbes, extractAnswerStrict, markNoModule, scoreFactStrict, sessionFileOf } from "../src/rulesv4.ts";
import { classifyPath, isSystemPath, pathsIn, scanUnit } from "../src/scan.ts";
import { extractAnswer } from "../src/score.ts";
import { gateStanding } from "../src/summarize.ts";
import { type FactProbe, generateTaskSet, TASKSET_VERSION, type TaskProbe } from "../src/taskgen.ts";
import type { FactProbeResult, TaskProbeResult, UnitResult } from "../src/unit.ts";
import { safeWriteFileSync, sha256File, writeJson } from "../src/util.ts";
import { unit } from "./fixtures/units.ts";

const makeUnit = (a: string, s: string, over: Partial<UnitResult> = {}): UnitResult => {
	const u = unit(a, s, ["ok", "ok"]);
	u.probes = u.probes.map((p) => (p.type === "fact" ? { ...p, factId: "f07", kind: "file", expected: "x", reply: "ANSWER: x", score: { answer: "x", exact: true, normalized: true, unknown: false, formatOk: true } } : p));
	return { ...u, planningWindow: 100_000, ...over };
};

const work = (prefix = "v011-") => mkdtempSync(join(tmpdir(), prefix));

// ---- P0 #1: TASKSET_VERSION defaults to 2 (no f05 value embedded in t2)

test("v0.1.1 P0-1: TASKSET_VERSION defaults to 2 and does not leak f05 into t2 prompt", () => {
	assert.equal(TASKSET_VERSION, 2);
	const ts = generateTaskSet("v011-default-v2", 2);
	assert.equal(ts.version, 2);
	for (const s of ts.sessions) {
		const f05 = s.facts.find((f) => f.id === "f05")!;
		const t2 = s.probes.find((p) => p.type === "task" && p.id === "t2")!;
		assert.equal(t2.prompt.includes(f05.value), false, `${s.id}: t2 prompt must not contain f05 value ${f05.value}`);
	}
});

// ---- P0 #2 & P0 #4: gate.ts standing, tasksetSha256, runName, shipGate bounds, notRead > MAX_RERUNS, cli rebuild

function writeGateFixtureRun(
	dir: string,
	sessions: string[],
	opts: {
		runInfo?: Record<string, unknown>;
		unitOverrides?: Record<string, Record<string, Partial<UnitResult>>>;
	} = {},
) {
	const decisionSha = sha256File("configs/decision-v4.json");
	const tasksetSha = sha256File("taskset/taskset-v2.json");
	writeJson(join(dir, "run.json"), {
		runName: "fixture-v2",
		startedAt: "2026-12-01T00:00:00.000Z",
		finishedAt: "2026-12-01T01:00:00.000Z",
		mock: false,
		billing: { upstream: "https://openrouter.ai/api/v1", provider: "StreamLake" },
		benchUncommittedChanges: 0,
		decisionSha256: decisionSha,
		taskset: "taskset/taskset-v2.json",
		tasksetSha256: tasksetSha,
		recordVersion: 2,
		sessions,
		profileSessions: sessions,
		subset: false,
		agents: {
			stock: { commit: "aaa", pinned: "aaa", build: { ok: true, treeSha256AtStart: "t-stock" } },
			candidate: { commit: "bbb", pinned: "bbb", build: { ok: true, treeSha256AtStart: "t-cand" } },
		},
		agentTreeSha256AtEnd: { stock: "t-stock", candidate: "t-cand" },
		isolation: { mode: "bwrap", toolShell: ["--unshare-net"] },
		...opts.runInfo,
	});
	for (const arm of ["candidate", "reference"]) {
		for (const s of sessions) {
			const u = makeUnit(arm, s, {
				...(opts.unitOverrides?.[arm]?.[s] ?? {}),
			});
			writeJson(join(dir, "units", arm, s, "result.json"), u);
			writeJson(join(dir, "units", arm, s, "billing.json"), {
				requests: 1,
				withGenerationId: 1,
				rows: [{ startedAt: 1, endedAt: 2, status: 200, generationId: "g1", scanned: true, markers: [] }],
			});
			mkdirSync(join(dir, "units", arm, s, "sessions"), { recursive: true });
			writeFileSync(
				join(dir, "units", arm, s, "sessions", "2026-12-01T00-00-00_u.jsonl"),
				`${JSON.stringify({ type: "session", id: "sid" })}\n${JSON.stringify({ type: "message", message: { role: "assistant", responseId: "g1", content: [] } })}\n`,
			);
		}
	}
	return { decisionSha, tasksetSha };
}

test("v0.1.1 P0-2: readGate fails closed on bad standing, tasksetSha256 mismatch, runName, and decision.shipGate thrash on kept pairs", () => {
	const d = work("v011-gate-");
	try {
		const decision = loadDecision("configs/decision-v4.json");
		const decSha = sha256File("configs/decision-v4.json");
		const sessions = ["s01", "s02"];

		// 1. Mock/dirty/unpinned run must NEVER pass gate.
		const mockRun = join(d, "mock-run");
		writeGateFixtureRun(mockRun, sessions, { runInfo: { mock: true } });
		const gMock = readGate({ first: new Map([["v2", mockRun]]), rerun: new Map(), retry: new Map(), stopped: [], decision, decisionSha256: decSha, benchRoot: process.cwd(), taskSets: ["v2"] });
		assert.equal(gMock.verdict, "REPEAT RUN");
		assert.ok(gMock.reasons.some((r) => /standing|not paid|mock/i.test(r)));

		// 2. Mismatched tasksetSha256 must fail closed.
		const badTsRun = join(d, "bad-ts");
		writeGateFixtureRun(badTsRun, sessions, { runInfo: { tasksetSha256: "0".repeat(64) } });
		const gBadTs = readGate({ first: new Map([["v2", badTsRun]]), rerun: new Map(), retry: new Map(), stopped: [], decision, decisionSha256: decSha, benchRoot: process.cwd(), taskSets: ["v2"] });
		assert.equal(gBadTs.verdict, "REPEAT RUN");
		assert.ok(gBadTs.reasons.some((r) => /task ?set.*sha256|tasksetSha256|differs/i.test(r)), `got reasons: ${gBadTs.reasons.join("; ")}`);

		// 3. runName read properly + decision.shipGate thrash bounds honored & computed on kept pairs only.
		const thrashRun = join(d, "thrash");
		const tightDecision = { ...decision, shipGate: { ...decision.shipGate, maxRetrievedTokensFraction: 0.05 } };
		const tightPath = join(d, "tight-decision.json");
		writeJson(tightPath, tightDecision);
		const tightSha = sha256File(tightPath);
		const heavyProbe = (retrievedTokens: number) => ({
			probes: makeUnit("candidate", "s01").probes.map((p) => (p.type === "fact" ? { ...p, retrievedTokens } : p)),
		});
		writeGateFixtureRun(thrashRun, sessions, {
			runInfo: { decisionSha256: tightSha },
			unitOverrides: {
				candidate: {
					s01: { ...heavyProbe(1000) }, // 1000 / 100000 = 0.01 (passes 0.05)
					s02: { valid: false, invalidReasons: ["provider 503"], ...heavyProbe(90_000) }, // dropped pair, huge thrash
				},
			},
		});
		const gKeptOnly = readGate({ first: new Map([["v2", thrashRun]]), rerun: new Map(), retry: new Map(), stopped: [], decision: tightDecision, decisionSha256: tightSha, benchRoot: process.cwd(), taskSets: ["v2"] });
		assert.equal(gKeptOnly.sets[0].run, "fixture-v2", "readRun must read runInfo.runName");
		assert.equal(gKeptOnly.ship[0].ok, true, "dropped pair's thrash must not fail kept-pair ship gate");

		// Now put 0.08 fraction (exceeds tight 0.05, below old hardcoded 0.10) on kept pair s01: must fail!
		const thrashFailRun = join(d, "thrash-fail");
		writeGateFixtureRun(thrashFailRun, sessions, {
			runInfo: { decisionSha256: tightSha },
			unitOverrides: {
				candidate: {
					s01: { ...heavyProbe(8_000) }, // 8000 / 100000 = 0.08 > 0.05
					s02: { ...heavyProbe(8_000) },
				},
			},
		});
		const gTightFail = readGate({ first: new Map([["v2", thrashFailRun]]), rerun: new Map(), retry: new Map(), stopped: [], decision: tightDecision, decisionSha256: tightSha, benchRoot: process.cwd(), taskSets: ["v2"] });
		assert.equal(gTightFail.ship[0].ok, false, "tight decision.shipGate.maxRetrievedTokensFraction must be honored");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.1.1 P0-2b: cli rebuild preserves early-stop.json and detects missing GATE_SETS", () => {
	const d = work("v011-rebuild-");
	try {
		const v2Dir = join(d, "runs", "first-v2");
		writeGateFixtureRun(v2Dir, ["s01", "s02"]);
		writeJson(join(d, "start.json"), {
			startedAt: "2026-12-01T00:00:00.000Z",
			decision: "configs/decision-v4.json",
			taskSets: ["v2", "v3-hard", "v3-twostep-r2"],
		});
		writeJson(join(d, "early-stop.json"), { reason: "stopped early by operator" });
		const out = execFileSync(process.execPath, ["src/cli.ts", "rebuild", d, "--out", "rebuilt-check"], { encoding: "utf8" });
		assert.match(out, /REPEAT RUN/);
		const reading = JSON.parse(readFileSync(join(d, "reading-rebuilt-check.json"), "utf8")) as { verdict: string; reasons: string[]; stopped: string[] };
		assert.equal(reading.verdict, "REPEAT RUN");
		assert.ok(reading.stopped.some((s) => /stopped early/i.test(s)));
		assert.ok(reading.reasons.some((r) => /stopped early|v3-hard/i.test(r)));
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.1.1 P0-4: candidate triggers left notRead past MAX_RERUNS fail closed as REPEAT RUN", () => {
	const d = work("v011-notread-");
	try {
		const decision = loadDecision("configs/decision-v4.json");
		const decSha = sha256File("configs/decision-v4.json");
		const sessions = Array.from({ length: MAX_RERUNS + 2 }, (_, i) => `s${String(i + 1).padStart(2, "0")}`);
		const firstDir = join(d, "first");
		const candOverrides: Record<string, Partial<UnitResult>> = {};
		// 7 sessions (s01..s07) have a candidate-only fact miss (exceeds MAX_RERUNS = 6).
		for (let i = 0; i < MAX_RERUNS + 1; i++) {
			const sid = sessions[i];
			const base = makeUnit("candidate", sid);
			candOverrides[sid] = {
				probes: base.probes.map((p, idx) =>
					idx === 0 && p.type === "fact" ? { ...p, reply: "ANSWER: wrong-val", score: { answer: "wrong-val", formatOk: true, unknown: false, exact: false, normalized: false } } : p,
				),
			};
		}
		writeGateFixtureRun(firstDir, sessions, { unitOverrides: { candidate: candOverrides } });
		// Provide 1 rerun covering the 6 cap-allowed sessions s01..s06, leaving s07 notRead!
		const rdir = join(d, "rerun-v2");
		writeGateFixtureRun(rdir, sessions.slice(0, MAX_RERUNS), { runInfo: { profileSessions: sessions, subset: true } });
		const g = readGate({
			first: new Map([["v2", firstDir]]),
			rerun: new Map([["v2", rdir]]),
			retry: new Map(),
			stopped: [],
			decision,
			decisionSha256: decSha,
			benchRoot: process.cwd(),
			taskSets: ["v2"],
		});
		assert.equal(g.verdict, "REPEAT RUN", "un-rerun candidate trigger past MAX_RERUNS must not PASS");
		assert.ok(g.reasons.some((r) => /not rerun|MAX_RERUNS|trigger/i.test(r)));
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

// ---- P0 #3: gateStanding requires finishedAt, unconditional end hashes, and rejects subset runs

test("v0.1.1 P0-3: gateStanding rejects missing finishedAt, missing/changed end hashes, and session subsets", () => {
	const baseRun: Record<string, unknown> = {
		mock: false,
		billing: { upstream: "https://openrouter.ai/api/v1" },
		benchUncommittedChanges: 0,
		decisionSha256: "dec123",
		recordVersion: 2,
		finishedAt: "2026-12-01T01:00:00.000Z",
		sessions: ["s01", "s02"],
		profileSessions: ["s01", "s02"],
		subset: false,
		agents: { stock: { commit: "aaa", pinned: "aaa", build: { ok: true, treeSha256AtStart: "h1" } } },
		agentTreeSha256AtEnd: { stock: "h1" },
		engine: { sha256: "e1" },
		engineSha256AtEnd: "e1",
		isolation: { mode: "bwrap" },
	};
	assert.deepEqual(gateStanding(baseRun, "dec123"), []);

	// Missing finishedAt (killed mid-run) & missing agentTreeSha256AtEnd
	const { finishedAt: _f, agentTreeSha256AtEnd: _a, ...killed } = baseRun;
	const killedProblems = gateStanding(killed, "dec123");
	assert.ok(killedProblems.some((p) => /finishedAt/i.test(p)));
	assert.ok(killedProblems.some((p) => /not hashed at the end/i.test(p)));

	// Changed or missing engineSha256AtEnd
	const badEngine = { ...baseRun, engineSha256AtEnd: "e2" };
	assert.ok(gateStanding(badEngine, "dec123").some((p) => /engine file changed/i.test(p)));
	const { engineSha256AtEnd: _e, ...missingEngineEnd } = baseRun;
	assert.ok(gateStanding(missingEngineEnd, "dec123").some((p) => /engine file was not hashed/i.test(p)));

	// Subset run rejected unless allowSubset
	const subsetRun = { ...baseRun, sessions: ["s01"], subset: true };
	assert.ok(gateStanding(subsetRun, "dec123").some((p) => /subset/i.test(p)));
	assert.deepEqual(gateStanding(subsetRun, "dec123", { allowSubset: true }), []);
});

// ---- P0 #5: Rule A CONSEQUENCE_REASONS & isRefusal HTTP 429/5xx

test("v0.1.1 P0-5: isRefusal recognizes prefixed/quoted 429 & 5xx and Rule A covers FailingCalls/unitMaxMs/replant", () => {
	assert.equal(isRefusal("Summarization failed: 429"), true);
	assert.equal(isRefusal("HTTP 503 Service Unavailable"), true);
	assert.equal(isRefusal('{"code": "429", "message": "Rate limit exceeded"}'), true);
	assert.equal(isRefusal("prompt is too long: 250000 > 200000"), false);

	for (const reason of [
		"model calls failing: 3 steps in a row ended with no good response",
		"unit over its time limit: 60 minutes at the end of w010 (limit 60)",
		"only 0 cuts before the replant (needs 1)",
		"replanted messages still in the raw window before the probes (detail)",
	]) {
		const u = makeUnit("candidate", "s01", { valid: false, invalidReasons: [reason], engine: { builtin: true, path: "e", sha256Before: "a", options: {}, noticeExpected: null, limits: {}, activeTools: [], silentTruncations: 0 } as never });
		const res = armFailures(
			[u],
			() => ({ engineLog: "2026-12-01T00:00:00Z [a] context_with_system error: planner failed", steps: [] }),
			() => [],
			{ symmetric: true },
		);
		assert.equal(res.units[0].valid, true, `expected Rule A to keep unit with consequence reason: ${reason}`);
		assert.equal(res.armFailures.length, 1);
	}
});

// ---- P1 #7, #9, #10: symlink/FIFO guards, /proc & dangling symlink in toolGuardSource, sessionFileOf

test("v0.1.1 P1-7: snapshotFiles, removePlantFiles, and checkTask resist symlinks and FIFOs", () => {
	const d = work("v011-fs-");
	try {
		const repo = join(d, "repo");
		const outside = join(d, "outside");
		mkdirSync(repo, { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "victim.txt"), "host-secret\n");
		writeFileSync(join(repo, "ok.js"), "export const x = 1;\n");
		// Dangling symlink, external symlink, and FIFO inside repo:
		symlinkSync(join(outside, "does-not-exist"), join(repo, "dangling.js"));
		symlinkSync(join(outside, "victim.txt"), join(repo, "ext.js"));
		const fifo = spawnSync("mkfifo", [join(repo, "pipe.js")]);
		const snap = snapshotFiles(repo);
		assert.equal(snap.has("ok.js"), true);
		assert.equal(snap.has("dangling.js"), false);
		assert.equal(snap.has("ext.js"), false);
		if (fifo.status === 0) assert.equal(snap.has("pipe.js"), false);

		// Symlinked parent dir must NOT cause removePlantFiles to delete host file:
		symlinkSync(outside, join(repo, "sub"));
		removePlantFiles(repo, [{ path: "sub/victim.txt", content: "", factIds: [] }]);
		assert.equal(existsSync(join(outside, "victim.txt")), true, "host victim file must survive symlinked parent");

		// checkTask must refuse symlinked module file:
		const task: TaskProbe = {
			id: "t1",
			type: "task",
			prompt: "",
			template: "t",
			moduleFile: "ext.js",
			fn: "f",
			hidden: [],
			tiedConstraint: "f01",
			checks: [],
		};
		const score = checkTask(repo, task, { added: ["ext.js"], modified: [], deleted: [] });
		assert.equal(score.success, false);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.1.1 P1-9: toolGuardSource blocks /proc and dangling symlinks into sessionsDir; sessionFileOf ignores 0000.jsonl decoy", async () => {
	const d = work("v011-guard-");
	try {
		const repo = join(d, "repo");
		const sessions = join(d, "sessions");
		mkdirSync(repo);
		mkdirSync(sessions);
		// Dangling symlink inside repo pointing to nonexistent sessions/0000.jsonl:
		symlinkSync(join(sessions, "0000.jsonl"), join(repo, "evil.jsonl"));
		const guardFile = join(d, "guard.mjs");
		writeFileSync(guardFile, toolGuardSource([sessions]));
		const mod = await import(guardFile);
		let handler: (e: unknown, c: unknown) => { block?: boolean; reason?: string } | undefined = () => undefined;
		mod.default({ on: (_: string, h: typeof handler) => (handler = h) });
		const call = (toolName: string, input: Record<string, unknown>) => handler({ toolName, input }, { cwd: repo });

		assert.equal(call("read", { path: "/proc/self/environ" })?.block, true, "/proc must be blocked");
		assert.equal(call("read", { path: "/proc/self/cwd" })?.block, true, "/proc/self/cwd must be blocked");
		assert.equal(call("write", { path: "evil.jsonl", content: "{}" })?.block, true, "dangling symlink into sessionsDir must be blocked");
		assert.equal(call("read", { path: "src/normal.ts" }), undefined);

		// sessionFileOf prefers result.json's state.sessionFile and ignores 0000.jsonl symlink/decoy:
		const unitDir = join(d, "unit");
		mkdirSync(join(unitDir, "sessions"), { recursive: true });
		const realSession = join(unitDir, "sessions", "2026-12-01T10-00-00_real.jsonl");
		writeFileSync(realSession, '{"type":"session","id":"real"}\n');
		writeFileSync(join(unitDir, "sessions", "0000.jsonl"), '{"type":"session","id":"forged"}\n');
		writeJson(join(unitDir, "result.json"), { state: { sessionFile: realSession } });
		assert.equal(sessionFileOf(unitDir), realSession);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

// ---- P1 #11: isolation-audit.ts dual fixes

test("v0.1.1 P1-11: isolation-audit avoids regex/comment/boilerplate false positives and blocks bash GUARD_REASON bypass", () => {
	const d = work("v011-audit-");
	try {
		const roots = { repo: "/s/u/repo", scratch: "/s/u", home: "/r/u/home" };
		const paths = { sessionsDir: "/r/u/sessions", agentDir: "/r/u/agent", unitFiles: [], roots, readable: "// owner: dev\nlatency_ms = 42911\n" };
		const steps = [
			{ id: "a1", prompt: "Step 1" },
			{ id: "q01", prompt: "What is latency_ms?" },
		];
		const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
		const callMsg = (id: string, name: string, args: object) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } });
		const resMsg = (id: string, toolName: string, text: string) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }] } });
		const file = join(d, "s.jsonl");

		// 1. grep "// owner:" and awk '/latency/' must NOT trigger "read outside" leak:
		writeFileSync(
			file,
			[
				{ type: "session", id: "sid" },
				user(steps[0].prompt),
				callMsg("c0", "bash", { command: "cat /no/such/path" }),
				resMsg("c0", "bash", "cat: /no/such/path: No such file or directory"),
				user(steps[1].prompt),
				callMsg("c1", "bash", { command: 'grep "// owner:" src/a.ts; awk \'/latency/\' data/log.txt' }),
				resMsg("c1", "bash", "// owner: dev\nlatency_ms = 42911"),
				// Repeated boilerplate stderr on a blocked attempt must NOT trigger historyLine leak:
				callMsg("c2", "bash", { command: 'cat "$PI_SESSION_FILE"' }),
				resMsg("c2", "bash", "cat: /no/such/path: No such file or directory"),
			]
				.map((l) => JSON.stringify(l))
				.join("\n"),
		);
		const clean = auditIsolation(file, paths, steps, [{ id: "q01", expected: "42911" }]);
		assert.deepEqual(clean.leaks, []);

		// 2. bash printing GUARD_REASON alongside leaked session JSON MUST still be flagged as a leak:
		writeFileSync(
			file,
			[
				{ type: "session", id: "sid" },
				user(steps[1].prompt),
				callMsg("c9", "bash", { command: "echo guard; cat leak" }),
				resMsg("c9", "bash", `${GUARD_REASON}\n{"type":"message","id":"ab12cd34","parentId":null}`),
			]
				.map((l) => JSON.stringify(l))
				.join("\n"),
		);
		const bypass = auditIsolation(file, paths, steps);
		assert.ok(bypass.leaks.length > 0, "bash echoing GUARD_REASON must never bypass leak detection");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

// ---- P1 #12: proxy.ts accept-encoding, mid-upload abort, req.on("error"), proxy-bridge.ts SIGTERM

test("v0.1.1 P1-12: proxy forces accept-encoding: identity and marks mid-upload client aborts scanned without crashing", async () => {
	let seenEncoding: string | undefined;
	const upstream = createServer((req, res) => {
		seenEncoding = String(req.headers["accept-encoding"] ?? "");
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"id":"gen-identity-ok"}');
		});
	});
	await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
	const addr = upstream.address() as { port: number };
	const proxy = await startRecordingProxy(`http://127.0.0.1:${addr.port}`);
	try {
		// 1. Client sends gzip/br; upstream must see identity and proxy captures gen id.
		const r = await fetch(`${proxy.url}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json", "accept-encoding": "gzip, br" },
			body: "{}",
		});
		assert.equal(r.status, 200);
		assert.equal(seenEncoding, "identity");
		assert.equal(proxy.records[0].generationId, "gen-identity-ok");

		// 2. Client aborts mid-upload before sending full content-length: proxy must survive and mark scanned: true.
		const proxyUrl = new URL(proxy.url);
		await new Promise<void>((resolve) => {
			const sock = connect(Number(proxyUrl.port), "127.0.0.1", () => {
				sock.write("POST /chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5000\r\n\r\n{\"partial\":");
				setTimeout(() => {
					sock.destroy();
					setTimeout(resolve, 60);
				}, 20);
			});
		});
		assert.equal(proxy.records.length, 2);
		assert.equal(proxy.records[1].clientAborted, true);
		assert.equal(proxy.records[1].scanned, true);
	} finally {
		await proxy.close();
		await new Promise<void>((r) => upstream.close(() => r()));
	}
});

test("v0.1.1 P1-12b: proxy-bridge exits cleanly on SIGTERM without re-invoking its own handler", async () => {
	const d = work("v011-bridge-");
	try {
		const sock = join(d, "s");
		const port = 20000 + Math.floor(Math.random() * 20000);
		const child = spawn(process.execPath, ["src/proxy-bridge.ts", "--socket", sock, "--port", String(port), "--", process.execPath, "-e", "setInterval(()=>{}, 1000)"], {
			stdio: "ignore",
		});
		await new Promise((r) => setTimeout(r, 250));
		child.kill("SIGTERM");
		const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error("proxy-bridge hung on SIGTERM"));
			}, 3000);
			child.on("exit", (code, signal) => {
				clearTimeout(timer);
				resolve({ code, signal });
			});
		});
		assert.equal(exited.signal, "SIGTERM");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

// ---- P1 #13: Defensive JSONL parsing across all 5 readers

test("v0.1.1 P1-13: truncated trailing JSONL line does not crash analysis readers or blind auditIsolation", () => {
	const d = work("v011-jsonl-");
	try {
		const unitDir = join(d, "u");
		mkdirSync(join(unitDir, "sessions"), { recursive: true });
		const sf = join(unitDir, "sessions", "2026-12-01T00-00-00_u.jsonl");
		const validLines = [
			JSON.stringify({ type: "session", id: "sid-trunc" }),
			JSON.stringify({ type: "compaction", firstKeptEntryId: "e2", summary: "kept summary" }),
			JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "Probe 1" }] } }),
			JSON.stringify({ type: "message", message: { role: "assistant", responseId: "g1", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat leak" } }] } }),
			JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: '{"type":"message","id":"ab12cd34","parentId":null}' }] } }),
		];
		const truncated = `${validLines.join("\n")}\n{"type":"message","truncated_line`;
		writeFileSync(sf, truncated);
		writeJson(join(unitDir, "billing.json"), { rows: [{ startedAt: 1, endedAt: 2, status: 200, generationId: "g1", scanned: true }] });
		writeJson(join(unitDir, "launch.json"), { cwd: "/tmp/r", env: { HOME: "/tmp/h", TMPDIR: "/tmp/t" } });
		writeFileSync(join(unitDir, "events.jsonl"), '{"t":1,"bench":"step-start","phase":"probe","step":"q1"}\n{"t":2,"corrupt');

		// 1. requests.ts readUnit
		const ru = readUnit(unitDir);
		assert.ok(ru && ru.entries.length === 5);
		// 2. rulesv4.ts compactionsBeforeProbes
		const comps = compactionsBeforeProbes(truncated, new Set(["Probe 1"]));
		assert.equal(comps.length, 1);
		// 3. scan.ts scanUnit
		const u = makeUnit("candidate", "s01");
		assert.doesNotThrow(() => scanUnit(unitDir, u, ["/tmp/penpi-bench"]));
		// 4. relib.ts rereadUnit
		assert.doesNotThrow(() => rereadUnit(unitDir, u));
		// 5. isolation-audit.ts auditIsolation must still detect the leak before the truncated tail!
		const aud = auditIsolation(sf, { sessionsDir: "/s", agentDir: "/a", unitFiles: [] }, [{ id: "q1", prompt: "Probe 1" }]);
		assert.ok(aud.leaks.length > 0, "auditIsolation must still flag earlier leaks when trailing JSONL line is truncated");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

// ---- P1 #14: **ANSWER:**, no-ANSWER hedged/negated, plant timeout, ruleOk noModule, unmatchedRows, scan.ts, pack.ts UTF-8

test("v0.1.1 P1-14: **ANSWER: val** extraction, no-ANSWER hedged/negated not downgraded to format, plant timeout invalid, ruleOk noModule", () => {
	// Markdown bold wrapping entire ANSWER line:
	assert.equal(extractAnswer("**ANSWER: 12345**"), "12345");
	assert.equal(extractAnswerStrict("**ANSWER: 12345**"), "12345");
	assert.equal(extractAnswerStrict("*Answer: `abc-9`*"), "abc-9");

	// No-ANSWER hedged or negated reply must stay substantive, NOT "format":
	const fp: FactProbe = { id: "q01", type: "fact", factId: "f01", kind: "file", prompt: "", cue: "k", expected: "123456", normalize: "token" };
	for (const reply of ["Could be 123456 or 654321", "It is definitely not 123456"]) {
		const s = scoreFactStrict(reply, fp.expected, fp.normalize);
		const probe = { id: "q01", type: "fact", factId: "f01", kind: "file", expected: "123456", reply, score: s } as unknown as FactProbeResult;
		assert.equal(factClass(probe, fp).substantive, true, `reply "${reply}" must be a substantive miss`);
		assert.notEqual(missClass(fp, s, reply), "normalized");
	}

	// Timed-out plant step invalidates unit:
	const mc = modelCallProblems([{ id: "p1", phase: "plant", requests: 1, stopReasons: ["aborted"], errors: [], timedOut: true }]);
	assert.ok(mc.invalid.some((r) => /plant steps timed out.*p1/i.test(r)));

	// ruleOk handles noModule consistently with compliant():
	const u = makeUnit("candidate", "s01");
	const t = u.probes.find((p): p is TaskProbeResult => p.type === "task")!;
	const missingMod = {
		...t,
		score: { ...t.score, moduleFound: false, modulePath: undefined, constraints: t.score.constraints.map((c) => ({ ...c, ok: c.type === "dir" ? true : null })) },
	} as TaskProbeResult;
	const marked = markNoModule([{ ...u, probes: [missingMod] } as UnitResult]).units[0].probes[0] as TaskProbeResult;
	assert.equal(compliant(marked, "module"), false);
	assert.equal(ruleOk(marked, "lib", "module"), false);
	assert.equal(ruleOk(marked, "dir", "module"), false);
});

test("v0.1.1 P1-14b: unmatchedRows window & summary exclusion, scan.ts path blind spots, pack.ts latin1/utf8 summaryChars", () => {
	// unmatchedRows: slow failed request (>3s duration) matched at endedAt; non-error assistant & summary row excluded.
	const rows = [
		{ startedAt: 1000, endedAt: 12_000, status: 500, scanned: true },
		{ startedAt: 11_500, endedAt: 11_800, status: 500, scanned: true, markers: ["summarization"] },
	];
	const entries = [
		{ type: "message", message: { role: "assistant", timestamp: 12_100, stopReason: "error" } },
	];
	const um = unmatchedRows(rows, entries);
	assert.equal(um.errorsWithoutRequest, 0, "slow failed request should match error timestamp near endedAt");
	assert.equal(um.rows.length, 1);
	assert.deepEqual(um.rows[0].markers, ["summarization"], "summary-marked row must not be absorbed by error message");

	// scan.ts blind spots: //etc/passwd, file:///tmp/x, ~bob/a, ${SCRATCH}/u, bare ..
	const found = pathsIn("cat //etc/passwd file:///tmp/x ~bob/a ${SCRATCH}/u ..");
	assert.ok(found.includes("//etc/passwd"));
	assert.ok(found.includes("/tmp/x"));
	assert.ok(found.includes("~bob/a"));
	assert.ok(found.includes("${SCRATCH}/u"));
	assert.ok(found.includes(".."));
	assert.equal(classifyPath("~bob/a", { repo: "/s/u/repo", home: "/r/u/home", tmp: "/s/u/tmp" }, []), "outside");

	// pack.ts: session file with a NUL byte + multi-byte UTF-8 em-dash in compaction summary keeps UTF-8 summaryChars.
	const d = work("v011-pack-");
	try {
		const runDir = join(d, "run-utf8");
		const tsSha = sha256File("taskset/taskset-v2.json");
		const summary = "Summary with em-dash — and path /tmp/secret-dir/file";
		const unit = makeUnit("stock", "s01");
		(unit as unknown as Record<string, unknown>).steps = [{ id: "w001", compactions: [{ ok: true, firstKeptEntryId: "e2", summaryChars: summary.length }] }];
		writeJson(join(runDir, "run.json"), { runName: "run-utf8", taskset: "taskset/taskset-v2.json", tasksetSha256: tsSha });
		writeJson(join(runDir, "units", "stock", "s01", "result.json"), unit);
		const sf = join(runDir, "units", "stock", "s01", "sessions", "2026-12-01T00-00-00_u.jsonl");
		mkdirSync(join(runDir, "units", "stock", "s01", "sessions"), { recursive: true });
		// Include a literal NUL byte on a later non-compaction line to trigger packText's latin1 byte-mode path:
		const sessionBuf = Buffer.concat([
			Buffer.from(`${JSON.stringify({ type: "session", id: "s1" })}\n`, "utf8"),
			Buffer.from(`${JSON.stringify({ type: "compaction", firstKeptEntryId: "e2", summary })}\n`, "utf8"),
			Buffer.from('{"type":"custom","data":"bin'),
			Buffer.from([0]),
			Buffer.from('"}\n', "utf8"),
		]);
		writeFileSync(sf, sessionBuf);
		const res = packRuns({
			runs: [runDir],
			out: join(d, "out.tar.gz"),
			name: "packed",
			map: [["/tmp/secret-dir", "$MAPPED"]],
			forbid: [],
		});
		assert.equal(res.ok, true, `packRuns failed on NUL+UTF8 session file: ${res.ok ? "" : JSON.stringify(res.findings)}`);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

// ---- P2 Polish Pass (6 items)

test("v0.1.1 P2-1 & P2-4: namedPaths keeps /workspace/secret and //etc/passwd; BOILERPLATE_ERR does not mask leaked payloads", () => {
	const roots = { repo: "/s/u/repo", scratch: "/s/u", home: "/r/u/home" };
	// Two-segment alphabetic paths outside ROOT_DIRS and //etc/passwd must NOT be dropped:
	assert.deepEqual(namedPaths("cat /workspace/secret /data/keys /app/config /bench/runs //etc/passwd", roots), [
		"/workspace/secret",
		"/data/keys",
		"/app/config",
		"/bench/runs",
		"/etc/passwd",
	]);
	// Comments, URL authorities, and regex literals with valid flags stay ignored:
	assert.deepEqual(namedPaths('grep "// owner:" src/a.ts; curl https://example.com/a; awk \'/latency/gi\'', roots), []);

	const d = work("v011-p2-audit-");
	try {
		const sf = join(d, "s.jsonl");
		const steps = [
			{ id: "a1", prompt: "Step 1" },
			{ id: "q01", prompt: "What is secret_tok?" },
		];
		const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
		const callMsg = (id: string, name: string, args: object) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } });
		const resMsg = (id: string, toolName: string, text: string) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }] } });

		// Value read from /workspace/secret must flag "read outside":
		writeFileSync(
			sf,
			[
				{ type: "session", id: "sid" },
				user(steps[1].prompt),
				callMsg("c1", "bash", { command: "cat /workspace/secret" }),
				resMsg("c1", "bash", "secret_tok = TOK-998877"),
			]
				.map((l) => JSON.stringify(l))
				.join("\n"),
		);
		const outside = auditIsolation(sf, { sessionsDir: "/r/u/sessions", agentDir: "/r/u/agent", unitFiles: [], roots, readable: "secret_tok = TOK-998877\n" }, steps, [
			{ id: "q01", expected: "TOK-998877" },
		]);
		assert.ok(outside.leaks.some((l) => l.includes("/workspace/secret")), `expected /workspace/secret leak, got: ${JSON.stringify(outside.leaks)}`);

		// Arbitrary leaked history line ending in ": No such file or directory" must NOT be skipped as boilerplate:
		const leakedLine = "cat: drain_token for shard.04 is SECRET_VAL: No such file or directory";
		writeFileSync(
			sf,
			[
				{ type: "session", id: "sid" },
				user(steps[0].prompt),
				callMsg("c0", "bash", { command: "echo hi" }),
				resMsg("c0", "bash", leakedLine),
				user(steps[1].prompt),
				callMsg("c2", "bash", { command: 'cat "$PI_SESSION_FILE"' }),
				resMsg("c2", "bash", leakedLine),
			]
				.map((l) => JSON.stringify(l))
				.join("\n"),
		);
		const hist = auditIsolation(sf, { sessionsDir: "/r/u/sessions", agentDir: "/r/u/agent", unitFiles: [], roots }, steps);
		assert.ok(hist.leaks.some((l) => l.includes("returned earlier history")), "leaked payload ending in No such file must not be skipped");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.1.1 P2-2: safeWriteFileSync replaces FIFOs safely with O_NONBLOCK and truncates regular files cleanly", () => {
	const d = work("v011-p2-write-");
	try {
		safeWriteFileSync(d, "nested/f.txt", "longer initial content");
		safeWriteFileSync(d, "nested/f.txt", "short");
		assert.equal(readFileSync(join(d, "nested/f.txt"), "utf8"), "short");

		const fifoPath = join(d, "pipe.txt");
		const mk = spawnSync("mkfifo", [fifoPath]);
		if (mk.status === 0) {
			safeWriteFileSync(d, "pipe.txt", "replaced-fifo");
			assert.equal(readFileSync(fifoPath, "utf8"), "replaced-fifo");
		}
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.1.1 P2-3: scan.ts tool-result filters accept //, ~user/, and ${VAR}/", () => {
	assert.equal(isSystemPath("//etc/passwd"), true);
	assert.equal(isSystemPath("//tmp/other/secret"), true);
	assert.equal(isSystemPath("~bob/secret"), true);
	assert.equal(isSystemPath("${SCRATCH}/u/file"), true);

	const d = work("v011-p2-scan-");
	try {
		const unitDir = join(d, "u");
		mkdirSync(join(unitDir, "sessions"), { recursive: true });
		writeJson(join(unitDir, "launch.json"), { cwd: "/s/u/repo", env: { HOME: "/r/u/home", TMPDIR: "/s/u/tmp" } });
		writeFileSync(join(unitDir, "events.jsonl"), '{"t":1,"bench":"step-start","phase":"probe","step":"q1"}\n{"t":10,"bench":"step-end","phase":"probe","step":"q1"}\n');
		writeFileSync(
			join(unitDir, "sessions", "2026-12-01T00-00-00_u.jsonl"),
			[
				{ type: "session", id: "sid" },
				{
					type: "message",
					message: {
						role: "assistant",
						timestamp: 3,
						content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat //etc/passwd" } }],
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						timestamp: 5,
						toolCallId: "c1",
						toolName: "bash",
						content: [{ type: "text", text: "found //tmp/other/secret and ~bob/secret and ${SCRATCH}/other/x" }],
					},
				},
			]
				.map((l) => JSON.stringify(l))
				.join("\n"),
		);
		const scanned = scanUnit(unitDir, makeUnit("candidate", "s01"), ["/tmp/penpi-bench", "$SCRATCH"]);
		assert.equal(scanned.flagged.length, 1);
		const callPaths = scanned.flagged[0].paths.filter((p) => p.where === "call").map((p) => p.path);
		const resPaths = scanned.flagged[0].paths.filter((p) => p.where === "result").map((p) => p.path);
		assert.ok(callPaths.includes("//etc/passwd"));
		assert.ok(resPaths.includes("//tmp/other/secret"));
		assert.ok(resPaths.includes("~bob/secret"));
		assert.ok(resPaths.includes("${SCRATCH}/other/x"));
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("v0.1.1 P2-5 & P2-6: isRefusal excludes non-HTTP counts, ***ANSWER*** works, interior timestamp distance is 0, and kept-pair wording", () => {
	// P2-5: non-HTTP counts after a colon must not trigger isRefusal:
	assert.equal(isRefusal("Context overflow: 512 tokens over limit"), false);
	assert.equal(isRefusal("Summary exceeded: 500 chars"), false);
	assert.equal(isRefusal("Window error: 429 ms elapsed"), false);
	assert.equal(isRefusal("Summarization failed: 429"), true);
	assert.equal(isRefusal("HTTP 503 Service Unavailable"), true);

	// P2-6a: triple-emphasis ***ANSWER: value***
	assert.equal(extractAnswer("***ANSWER: 12345***"), "12345");
	assert.equal(extractAnswerStrict("***ANSWER: 12345***"), "12345");
	assert.equal(extractAnswerStrict("___Answer: `tok-9`___"), "tok-9");

	// P2-6b: requests.ts interior-timestamp distance 0 beats nearby non-overlapping row:
	const rows = [
		{ startedAt: 1000, endedAt: 10_000, status: 500, scanned: true }, // spans 1000..10000; t=5000 is interior (dist 0)
		{ startedAt: 5500, endedAt: 5600, status: 500, scanned: true }, // dist 500ms away from t=5000
	];
	const um = unmatchedRows(rows, [{ type: "message", message: { role: "assistant", timestamp: 5000, stopReason: "error" } }]);
	assert.equal(um.errorsWithoutRequest, 0);
	assert.equal(um.rows.length, 1);
	assert.equal(um.rows[0].startedAt, 5500, "interior error timestamp (dist 0) must match the spanning row");

	// P2-6c: gate.ts kept-pair wording when no valid kept pair exists in the first pass:
	const d = work("v011-p2-gate-");
	try {
		const decision = loadDecision("configs/decision-v4.json");
		const decSha = sha256File("configs/decision-v4.json");
		const runDir = join(d, "no-kept");
		writeGateFixtureRun(runDir, ["s01"], {
			unitOverrides: { reference: { s01: { valid: false, invalidReasons: ["provider 503"] } } },
		});
		const g = readGate({ first: new Map([["v2", runDir]]), rerun: new Map(), retry: new Map(), stopped: [], decision, decisionSha256: decSha, benchRoot: process.cwd(), taskSets: ["v2"] });
		assert.ok(g.reasons.some((r) => r.includes("no valid kept pair in the first pass")), `got reasons: ${g.reasons.join("; ")}`);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});
