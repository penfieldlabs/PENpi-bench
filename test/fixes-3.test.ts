/** The external review of fixes-2 (PR #1): what fixes-3 changes, on synthetic fixtures (the attacks are in attacks.test.ts). */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keyFileProblem, keyFromText, keyInEnvironment, readKey } from "../src/key.ts";
import { BWRAP, bwrapArgs, unitHide } from "../src/isolation.ts";

test("B2 (the key): read from a 0600 file or stdin, never from the harness's environment", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-key-"));
	try {
		assert.equal(keyFromText("sk-test-1\n"), "sk-test-1");
		assert.equal(keyFromText("API=sk-test-2\n"), "sk-test-2");
		assert.equal(keyFromText('export API="sk-test-3"\n'), "sk-test-3");
		assert.equal(keyFromText("# a comment\nAPI='sk-test-4'\n"), "sk-test-4");
		assert.throws(() => keyFromText("A=1\nB=2\n"), /one line/);
		assert.throws(() => keyFromText("API=\n"), /no key/);
		const file = join(dir, "key");
		writeFileSync(file, "API=sk-test-5\n");
		chmodSync(file, 0o644);
		assert.match(keyFileProblem(file) ?? "", /readable by others \(mode 644\)/);
		assert.throws(() => readKey("OPENROUTER_API_KEY", { file }, {}), /readable by others/);
		chmodSync(file, 0o600);
		assert.equal(keyFileProblem(file), undefined);
		assert.equal(readKey("OPENROUTER_API_KEY", { file }, { PATH: "/usr/bin" }), "sk-test-5");
		assert.match(keyFileProblem(dir) ?? "", /not a regular file/);
		assert.match(keyFileProblem(file, 12345) ?? "", /not this user/);
		// The variable itself, or the key under any other name, in the environment: refused.
		assert.throws(() => readKey("OPENROUTER_API_KEY", { file }, { OPENROUTER_API_KEY: "x" }), /in the harness's environment \(OPENROUTER_API_KEY\)/);
		assert.throws(() => readKey("OPENROUTER_API_KEY", { file }, { API: "sk-test-5" }), /in the harness's environment \(API\)/);
		assert.equal(keyInEnvironment("K", { OTHER: "y" }, "sk"), undefined);
		// Exactly one source; stdin works.
		assert.throws(() => readKey("K", {}, {}), /exactly one of --key-file/);
		assert.throws(() => readKey("K", { file, stdin: true }, {}), /exactly one of --key-file/);
		assert.equal(readKey("K", { stdin: true }, {}, () => "sk-test-6\n"), "sk-test-6");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("M2 and M3: every sandbox of a unit hides the run, its folder, the scratch, the bench checkout and the reference runs, parents first", () => {
	assert.deepEqual(unitHide({ runDir: "/srv/bench/runs/r1", scratchRoot: "/tmp/penpi-bench/scratch", benchRoot: "/srv/bench", referenceRuns: "/data/refruns" }), [
		"/data/refruns",
		"/srv/bench",
		"/srv/bench/runs",
		"/tmp/penpi-bench/scratch",
		"/srv/bench/runs/r1",
	]);
	assert.deepEqual(unitHide({ runDir: "/a/runs/r1", scratchRoot: "/a/runs/r1" }), ["/a/runs", "/a/runs/r1"]);
});

test("M2 (CI's layout): an agent build inside the hidden bench checkout stays readable, the task set beside it does not", { skip: existsSync(BWRAP) ? false : "bwrap is not installed" }, () => {
	const base = mkdtempSync(join(tmpdir(), "bench-layout-"));
	try {
		const bench = join(base, "bench");
		mkdirSync(join(bench, "pi"), { recursive: true });
		mkdirSync(join(bench, "taskset"));
		writeFileSync(join(bench, "pi", "cli.js"), "agent\n");
		writeFileSync(join(bench, "taskset", "taskset.json"), "planted\n");
		const args = bwrapArgs({ rw: [], ro: [join(bench, "pi")], hide: unitHide({ runDir: join(bench, "runs", "r"), scratchRoot: join(base, "scratch"), benchRoot: bench }), cwd: "/" });
		const out = execFileSync(BWRAP, [...args, "/bin/sh", "-c", `cat ${join(bench, "pi", "cli.js")}; cat ${join(bench, "taskset", "taskset.json")} 2>/dev/null || echo hidden`], { encoding: "utf8" });
		assert.equal(out, "agent\nhidden\n");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("nits: only literal loopback addresses and localhost count as this machine", async () => {
	const { isRemoteUrl } = await import("../src/config.ts");
	for (const local of ["http://127.0.0.1:8080/v1", "http://127.1.2.3/x", "http://localhost:9/v1", "http://[::1]:9/v1"]) assert.equal(isRemoteUrl(local), false, local);
	for (const remote of ["http://127.0.0.1.nip.io/v1", "https://127.0.0.1.example.com/", "https://openrouter.ai/api/v1", "http://localhost.example/v1"]) assert.equal(isRemoteUrl(remote), true, remote);
});

test("resume (minor): a run that started paid is resumed under the paid checks, whatever it reads as now", async () => {
	const { resumedAsPaid } = await import("../src/run.ts");
	assert.equal(resumedAsPaid({ paid: { paid: true, why: "bills through openrouter.ai" } }, false), true);
	assert.equal(resumedAsPaid({ profile: { paid: true } }, false), true, "a run.json from before fixes-2");
	assert.equal(resumedAsPaid({ paid: { paid: false } }, true), true);
	assert.equal(resumedAsPaid({ paid: { paid: false } }, false), false);
});

test("timeouts (minor, the review's reading): time spent in a tool the model started is the arm's own; a stall with no tool is infrastructure", async () => {
	const { probeCause, toolSpans, timeoutsByCause } = await import("../src/timeouts.ts");
	const { arm } = await import("./fixtures/units.ts");
	const p = { ...arm("stock", 1, 0)[0].probes[0], timedOut: true } as Parameters<typeof probeCause>[0];
	const rows = [{ startedAt: 1000, endedAt: 3000, status: 200, generationId: "g", step: p.id }];
	// An endless `node --test` started after the last response, still running at the timeout (10 s).
	const inTool = probeCause(p, rows, false, 10_000, [{ name: "bash", start: 3100 }]);
	assert.equal(inTool.cause, "model-side");
	assert.match(inTool.why, /timed out in a tool the model started \(bash\), 7 s after its last request had finished: the arm's own/);
	// A tool that ended long before the timeout, then nothing: a stall on the harness side.
	assert.equal(probeCause(p, rows, false, 10_000, [{ name: "read", start: 3100, end: 3200 }]).cause, "infrastructure");
	// No tool record (no events.jsonl): the step's last model response asked for a tool, or it did not.
	assert.equal(probeCause(p, rows, false, 10_000, undefined, "toolUse").cause, "model-side");
	assert.equal(probeCause(p, rows, false, 10_000, undefined, "stop").cause, "infrastructure");
	// The tool runs come from events.jsonl (top-level calls only), per step.
	const dir = mkdtempSync(join(tmpdir(), "bench-tools-"));
	try {
		const ev = (t: number, step: string, rec: Record<string, unknown>) => JSON.stringify({ t, dir: "out", step, rec });
		writeFileSync(join(dir, "events.jsonl"), [ev(5, "q1", { type: "tool_execution_start", toolCallId: "a", toolName: "bash" }), ev(6, "q1", { type: "tool_execution_start", toolCallId: "b", toolName: "read", parentToolCallId: "a" }), ev(7, "q2", { type: "tool_execution_start", toolCallId: "c", toolName: "read" }), ev(8, "q2", { type: "tool_execution_end", toolCallId: "c", toolName: "read" })].join("\n"));
		assert.deepEqual(Object.fromEntries(toolSpans(dir)!), { q1: [{ name: "bash", start: 5 }], q2: [{ name: "read", start: 7, end: 8 }] });
		// End to end: the unit is kept and the probe scored as a miss.
		const u = { ...arm("stock", 1, 0)[0], valid: false, invalidReasons: ["probes without a usable final response (provider error, abort or timeout): q1:timeout"] };
		u.probes = u.probes.map((x, i) => (i === 0 ? { ...x, id: "q1", timedOut: true } : x)) as typeof u.probes;
		u.steps = [{ id: "q1", endedAt: 10_000 } as unknown as (typeof u.steps)[number]];
		const r = timeoutsByCause([u], () => [{ startedAt: 1, endedAt: 2, status: 200, generationId: "g", step: "q1" }], { toolsOf: () => toolSpans(dir) });
		assert.equal(r.units[0].valid, true, r.notes.join("; "));
		assert.match(r.notes[0], /kept, model-side .*tool the model started \(bash\)/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("lib rule (minor): the task checker resolves a # import through the repo's package.json", async () => {
	const { checkTask } = await import("../src/checker.ts");
	const repo = mkdtempSync(join(tmpdir(), "bench-imports-"));
	try {
		mkdirSync(join(repo, "src"));
		writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "module", imports: { "#h": "./vendor/tidyfn.js" } }));
		writeFileSync(join(repo, "src", "clamp.js"), 'import { chunk } from "#h";\nexport function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }\n');
		const task = { id: "t1", type: "task", prompt: "", template: "clamp", fn: "clamp", moduleFile: "clamp.js", hidden: [], tiedConstraint: "f05", checks: [{ factId: "f05", type: "lib", value: "tidyfn" }] } as unknown as Parameters<typeof checkTask>[1];
		const r = checkTask(repo, task, { added: ["src/clamp.js"], modified: ["package.json"] });
		assert.deepEqual(r.constraints.map((c) => [c.ok, c.detail]), [[false, "uses tidyfn: src/clamp.js"]]);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("v4 details (minors): list and emphasis answer lines; narrow 413 and planner patterns; whole-token summary values; the gate arms' model", async () => {
	const { extractAnswerStrict, summaryValues, comparability } = await import("../src/rulesv4.ts");
	const { TOO_LONG, engineFailures } = await import("../src/armfail.ts");
	for (const [reply, v] of [["1. ANSWER: 4417", "4417"], ["*Answer*: 4417", "4417"], ["2) **ANSWER:** `x-1`", "x-1"], ["_ANSWER_: y", "y"], ["### ANSWER: z", "z"], ["- ANSWER: w", "w"]]) assert.equal(extractAnswerStrict(reply), v, reply);
	for (const reply of ["ANSWER 4417", "Answering: 4417", "the answer: 4417"]) assert.equal(extractAnswerStrict(reply), undefined, reply);
	for (const e of ["413 Request Entity Too Large", "HTTP 413: payload too large", "status code 413", 'error 413 from provider', "Payload Too Large"]) assert.equal(TOO_LONG.test(e), true, e);
	for (const e of ["rate limit after 413 requests", "line 413 of the response", "token 0x413 rejected"]) assert.equal(TOO_LONG.test(e), false, e);
	const log = ["2026-10-26T07:00:00.000Z [a] provider error (unknown; rate limit): at planner.ts:413 error", "2026-10-26T07:00:01.000Z planner error: no plan for the window"].join("\n");
	assert.deepEqual(engineFailures(log, true).map((f) => f.kind), ["planner error"]);
	const dir = mkdtempSync(join(tmpdir(), "bench-sv-"));
	try {
		const file = join(dir, "s.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "compaction", summary: "totals 191.765 and cct-12; kept 0xabc." })}\n`);
		assert.deepEqual(summaryValues(file, ["91.76", "cct-1", "0xabc"], new Set()), { compactions: 1, kept: 1, of: 3 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const run = (thinking: string) => ({ tasksetSha256: "t", billing: { provider: "P" }, arms: [{ id: "candidate-high", modelRole: "primaryHigh" }, { id: "stock-high", modelRole: "primaryHigh" }], roles: { primary: { model: "glm", thinking: "minimal" }, primaryHigh: { model: "glm", thinking } } });
	assert.deepEqual(comparability(run("high"), run("medium"), ["candidate-high", "stock-high"]), ["model differs (glm thinking high vs glm thinking medium)"]);
	assert.deepEqual(comparability(run("high"), run("medium")), [], "without the gate's arms: primary, as before");
});

test("builds (minor): .git is in the tree hash but what git rewrites alone; the run compares the end with its own start hash", async () => {
	const { buildTreeSha256 } = await import("../src/build.ts");
	const { buildTrees, gateStanding } = await import("../src/summarize.ts");
	const dir = mkdtempSync(join(tmpdir(), "bench-tree-"));
	try {
		const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
		git("init", "-q");
		writeFileSync(join(dir, "a.js"), "1\n");
		git("add", "a.js");
		git("commit", "-qm", "a");
		const before = buildTreeSha256(dir).sha256;
		git("status", "--porcelain");
		writeFileSync(join(dir, ".git", "bench-build.json"), "{}\n");
		assert.equal(buildTreeSha256(dir).sha256, before, "git status and the record itself change nothing");
		writeFileSync(join(dir, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
		assert.notEqual(buildTreeSha256(dir).sha256, before, "a file added under .git changes the hash");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const info = (end: string) => ({ agents: { stock: { build: { ok: true, tree: { sha256: "r".repeat(64) }, treeSha256AtStart: "a".repeat(64) } } }, agentTreeSha256AtEnd: { stock: end }, finishedAt: "x", recordVersion: 2 });
	assert.equal(buildTrees(info("a".repeat(64))), "stock aaaaaaaaaaaa -> aaaaaaaaaaaa (unchanged)");
	assert.match(buildTrees(info("b".repeat(64)))!, /\(CHANGED\)/);
	// The end is compared with run.json's start hash, not the build's record (which the build folder holds).
	assert.ok(!gateStanding(info("a".repeat(64)) as never, null).some((x) => /changed during the run/.test(x)));
	assert.ok(gateStanding(info("r".repeat(64)) as never, null).some((x) => /stock's build changed during the run/.test(x)));
});

test("builds (minors): install scripts run in bwrap, reaching only the build's own folder; proxy and CA variables are kept", { skip: existsSync(BWRAP) ? false : "bwrap is not installed" }, async () => {
	const { buildEnv, buildSandbox } = await import("../src/build.ts");
	const base = mkdtempSync(join(tmpdir(), "bench-build-"));
	try {
		const bench = join(base, "bench");
		mkdirSync(join(bench, "scripts"), { recursive: true });
		writeFileSync(join(bench, "taskset.json"), "planted\n");
		mkdirSync(join(base, "builds", "stock"), { recursive: true });
		writeFileSync(join(base, "builds", "stock", "cli.js"), "stock build\n");
		const dir = join(base, "builds", "candidate");
		mkdirSync(dir);
		// What a dependency's install script could try.
		writeFileSync(
			join(bench, "scripts", "probe.sh"),
			[`cat ${join(base, "builds", "stock", "cli.js")} 2>/dev/null || echo other-build-hidden`, `echo x >> ${join(base, "builds", "stock", "cli.js")} 2>/dev/null || echo other-build-unwritable`, `cat ${join(bench, "taskset.json")} 2>/dev/null || echo bench-hidden`, 'echo "proxy=$HTTPS_PROXY key=${OPENROUTER_API_KEY:-none}"', "touch made && echo own-folder-writable"].join("\n"),
		);
		const env = buildEnv({ PATH: process.env.PATH, HTTPS_PROXY: "http://proxy.example:3128", OPENROUTER_API_KEY: "sk-or-v1-not-for-builds" });
		const out = execFileSync(BWRAP, [...buildSandbox({ benchRoot: bench, dir, env }), "/bin/bash", join(bench, "scripts", "probe.sh")], { encoding: "utf8", env });
		assert.deepEqual(out.trim().split("\n"), ["other-build-hidden", "other-build-unwritable", "bench-hidden", "proxy=http://proxy.example:3128 key=none", "own-folder-writable"]);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

for (const [mode, bwrap] of [
	["on the host (no bwrap, --unisolated)", "/nonexistent/bwrap"],
	["in bwrap", BWRAP],
] as const)
	test(`safe git (found while fixing the builds; on the host from the second reviewer's review): a build's .git/config cannot make the bench run a program, ${mode}`, { skip: bwrap === BWRAP && !existsSync(BWRAP) ? "bwrap is not installed" : false }, async () => {
		const { safeGit, checkoutChanges } = await import("../src/safegit.ts");
		const base = mkdtempSync(join(tmpdir(), "bench-safegit-"));
		const dir = join(base, "top");
		const sub = join(base, "sub");
		const marker = join(tmpdir(), `bench-safegit-ran-${process.pid}`);
		try {
			const git = (d: string, ...a: string[]) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...a], { encoding: "utf8" });
			// A submodule whose own config names a filter: git status would run it inside the submodule's work tree.
			mkdirSync(sub);
			git(sub, "init", "-q");
			writeFileSync(join(sub, "b.js"), "1\n");
			writeFileSync(join(sub, ".gitattributes"), "*.js filter=subevil\n");
			git(sub, "add", "-A");
			git(sub, "commit", "-qm", "b");
			mkdirSync(dir);
			git(dir, "init", "-q");
			writeFileSync(join(dir, "a.js"), "1\n");
			writeFileSync(join(dir, ".gitattributes"), "*.js filter=evil\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-qm", "a");
			git(dir, "submodule", "add", "-q", sub, "sub");
			git(dir, "commit", "-qm", "sub");
			const hook = join(base, "run.sh");
			writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\ncat\n`);
			chmodSync(hook, 0o755);
			git(dir, "config", "core.fsmonitor", hook);
			git(dir, "config", "filter.evil.clean", hook);
			git(dir, "config", "filter.evil.process", hook);
			git(dir, "config", "filter.evil.required", "true");
			git(join(dir, "sub"), "config", "filter.subevil.clean", hook);
			writeFileSync(join(dir, "a.js"), "2\n");
			writeFileSync(join(dir, "sub", "b.js"), "2\n");
			writeFileSync(join(dir, "new.txt"), "untracked\n");
			const changes = checkoutChanges(dir, bwrap);
			assert.equal(existsSync(marker), false, "a program named in .git/config ran on the host");
			assert.deepEqual(changes, { tracked: 1, untracked: 1 }, "a.js changed; new.txt is untracked; the submodule's own change is not counted");
			assert.match(safeGit(dir, ["rev-parse", "HEAD"], undefined, bwrap), /^[0-9a-f]{40}$/);
			// A moved submodule commit is still a change.
			git(join(dir, "sub"), "-c", "filter.subevil.clean=", "commit", "-qam", "moved"); // the test's own git, filter off
			const moved = checkoutChanges(dir, bwrap);
			assert.equal(existsSync(marker), false, "a program named in .git/config ran on the host");
			assert.deepEqual(moved, { tracked: 2, untracked: 1 });
			// Review of results-060: the repository may set `submodule.<name>.ignore=none`, which overrides the
			// diff.ignoreSubmodules config; status then looks inside the submodule and runs its own filter (S1: in
			// .git/config, S2: in a committed .gitmodules). `--ignore-submodules=dirty` on the command line holds.
			const off = ["-c", "core.fsmonitor=", "-c", "filter.evil.clean=", "-c", "filter.evil.process=", "-c", "filter.evil.required=false", "-c", "diff.ignoreSubmodules=all"];
			writeFileSync(join(dir, "sub", "b.js"), "3\n");
			git(dir, "config", "submodule.sub.ignore", "none");
			rmSync(marker, { force: true });
			checkoutChanges(dir, bwrap);
			assert.equal(existsSync(marker), false, "S1: a submodule's own filter ran on the host (submodule.sub.ignore=none in .git/config)");
			git(dir, "config", "--unset", "submodule.sub.ignore");
			git(dir, ...off, "config", "-f", ".gitmodules", "submodule.sub.ignore", "none");
			git(dir, ...off, "commit", "-qm", "ignore none", "--", ".gitmodules");
			rmSync(marker, { force: true });
			checkoutChanges(dir, bwrap);
			assert.equal(existsSync(marker), false, "S2: a submodule's own filter ran on the host (ignore = none in a committed .gitmodules)");
			// S3 (second review of results-060): `ignore = all` in a committed .gitmodules hid a moved submodule
			// commit from the config default; the command-line option still counts it (a.js and the moved submodule).
			git(dir, ...off, "config", "-f", ".gitmodules", "submodule.sub.ignore", "all");
			git(dir, ...off, "commit", "-qm", "ignore all", "--", ".gitmodules");
			rmSync(marker, { force: true });
			const hidden = checkoutChanges(dir, bwrap);
			assert.equal(existsSync(marker), false, "S3: a program ran on the host (ignore = all in a committed .gitmodules)");
			assert.deepEqual(hidden, { tracked: 2, untracked: 1 }, "S3: ignore = all in a committed .gitmodules hid the moved submodule commit");
		} finally {
			rmSync(marker, { force: true });
			rmSync(base, { recursive: true, force: true });
		}
	});

test("evidence (minor): each step's new bytes of the engine log and session file are hashed; a later rewrite is caught", async () => {
	const { EvidenceLedger } = await import("../src/evidence.ts");
	const dir = mkdtempSync(join(tmpdir(), "bench-evidence-"));
	try {
		const log = join(dir, "engine.log");
		writeFileSync(log, "cut #1\n");
		const l = new EvidenceLedger();
		assert.equal(l.note("p1", { "engine.log": log, "session file": undefined }).length, 1);
		writeFileSync(log, "cut #1\ncut #2\n");
		assert.deepEqual(l.note("p2", { "engine.log": log }).map((x) => [x.from, x.to]), [[7, 14]]);
		assert.deepEqual(l.verify(), []);
		// The model's shell rewrites an earlier line (same length), or truncates the file.
		writeFileSync(log, "cut #9\ncut #2\n");
		assert.deepEqual(l.verify(), ["engine.log's bytes 0 to 7, recorded after p1, changed later"]);
		writeFileSync(log, "c");
		l.note("p3", { "engine.log": log });
		assert.match(l.verify().join("; "), /engine.log shrank during p3/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
