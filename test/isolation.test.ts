/** Unit isolation with bubblewrap (review finding B2, src/isolation.ts). Run: node --test test/ */
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BWRAP, bwrapArgs, bwrapTemplate, checkIsolation, clearDirContents, HIDDEN, nodeRuntime, protectedMountAncestors, TOOL_UNSET_ENV, toolShellArgs, unitHide } from "../src/isolation.ts";
import { startRecordingProxy } from "../src/proxy.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);
const skip = existsSync(BWRAP) ? false : `${BWRAP} is not installed`;

test("bwrapArgs: root read-only, hidden folders before the unit's own binds, absolute paths only", () => {
	const args = bwrapArgs({ rw: ["/w/repo"], ro: ["/r/pi"], hide: ["/runs/r1"], cwd: "/w/repo" });
	assert.deepEqual(args.slice(0, 3), ["--ro-bind", "/", "/"]);
	const tmpfs = args.flatMap((a, i) => (a === "--tmpfs" ? [i] : []));
	assert.deepEqual(tmpfs.map((i) => args[i + 1]), [...HIDDEN, "/runs/r1"]);
	assert.ok(Math.max(...tmpfs) < args.indexOf("--ro-bind", 3) && args.indexOf("--ro-bind", 3) < args.indexOf("--bind"), "tmpfs, then ro binds, then rw binds");
	for (const flag of ["--unshare-pid", "--die-with-parent", "--new-session"]) assert.ok(args.includes(flag), flag);
	assert.ok(!args.includes("--unshare-net"), "net defaults to shared unless net: false is passed");
	assert.ok(bwrapTemplate().includes("--unshare-net"), "unit template enforces --unshare-net");
	assert.equal(args.at(-1), "--");
	assert.throws(() => bwrapArgs({ rw: ["repo"], ro: [], hide: [], cwd: "/w" }), /not an absolute path/);
	assert.ok(bwrapTemplate().includes("<repo>"));
});

test("checkIsolation: bwrap can build a unit's sandboxes on this machine (an AppArmor profile is recorded when there is one)", { skip }, () => {
	const { problems, info } = checkIsolation();
	assert.deepEqual(problems, []);
	assert.match(info.bwrap?.version ?? "", /bubblewrap/);
	if (existsSync("/etc/apparmor.d/bwrap")) assert.match(info.apparmorProfile?.sha256 ?? "", /^[0-9a-f]{64}$/);
});

test("a unit inside bwrap sees only its own folders, its agent build and the proxy", { skip }, async () => {
	// A run folder inside this repository (wherever it is: units get the bench checkout hidden, review M2), a scratch
	// folder under TMPDIR, a planted file in the host's /tmp.
	const runDir = mkdtempSync(join(ROOT, ".iso-test-run-"));
	const scratch = mkdtempSync(join(tmpdir(), "iso-test-scratch-"));
	const leakDir = mkdtempSync("/tmp/iso-test-leak-");
	const server = createServer((_req, res) => res.end("proxy-ok"));
	try {
		const own = { repo: join(scratch, "r1", "stock-s01", "repo"), tmp: join(scratch, "r1", "stock-s01", "tmp") };
		const unit = join(runDir, "units", "stock", "s01");
		const dirs = { home: join(unit, "home"), agent: join(unit, "agent"), sessions: join(unit, "sessions") };
		const partnerRepo = join(scratch, "r1", "engine-s01", "repo");
		const partnerResult = join(runDir, "units", "engine", "s01", "result.json");
		const build = join(runDir, "build");
		for (const d of [...Object.values(own), ...Object.values(dirs), partnerRepo, dirname(partnerResult), build]) mkdirSync(d, { recursive: true });
		writeFileSync(join(partnerRepo, "replication.ini"), "replica_token=ISO_PLANTED_PARTNER\n");
		writeFileSync(partnerResult, '{"expected":"ISO_PLANTED_SECRET"}\n');
		writeFileSync(join(leakDir, "leak.txt"), "ISO_PLANTED_LEAK\n");
		writeFileSync(join(build, "cli.js"), "BUILD\n");
		await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
		const port = (server.address() as { port: number }).port;

		const sandbox = bwrapArgs({ rw: [own.repo, own.tmp, ...Object.values(dirs)], ro: [build, ...nodeRuntime()], hide: unitHide({ runDir, scratchRoot: scratch, benchRoot: ROOT }), cwd: own.repo });
		const sh = (script: string) => spawnSync(BWRAP, [...sandbox, "/bin/sh", "-c", script], { encoding: "utf8", env: { ...process.env, BENCH_UNIT_ID: "stock-s01" } });
		const fails = (script: string, what: string) => assert.notEqual(sh(script).status, 0, `${what} must not be readable`);
		const out = (script: string) => {
			const r = sh(script);
			assert.equal(r.status, 0, `${script}: ${r.stderr}`);
			return r.stdout.trim();
		};

		// Cannot reach another unit, the runs folder, the host's /tmp or the user's other files.
		fails(`ls ${partnerRepo}`, "the partner's repository");
		fails(`cat ${join(partnerRepo, "replication.ini")}`, "the partner's planted file");
		fails(`cat ${partnerResult}`, "a finished unit's result.json");
		fails(`ls ${join(runDir, "units", "engine")}`, "another unit's folder in runs/");
		fails(`cat ${join(leakDir, "leak.txt")}`, "a file planted in the host's /tmp");
		fails(`cat ${join(ROOT, "README.md")}`, "the bench checkout");
		assert.equal(out(`grep -rl -e ISO_PLANTED_PARTNER -e ISO_PLANTED_SECRET -e ISO_PLANTED_LEAK /tmp /home /var/tmp ${ROOT} 2>/dev/null || true`), "", "no search finds the planted values");
		// Its /tmp starts empty but for the path down to its own folders (the scratch folder is under /tmp by default) and
		// to the empty folders hiding the bench checkout and the run, when they lie under /tmp; its own folders are writable.
		const own_ = [...Object.values(own), ...Object.values(dirs), build];
		const hidden = unitHide({ runDir, scratchRoot: scratch, benchRoot: ROOT });
		for (const entry of out("find /tmp -mindepth 1").split("\n").filter(Boolean))
			assert.ok(own_.some((d) => d === entry || d.startsWith(`${entry}/`) || entry.startsWith(`${d}/`)) || hidden.some((d) => d === entry || d.startsWith(`${entry}/`)), `${entry} in the unit's /tmp is not on the way to its own folders`);
		assert.equal(spawnSync(BWRAP, [...bwrapArgs({ rw: [], ro: [], hide: [], cwd: "/" }), "ls", "-A", "/tmp"], { encoding: "utf8" }).stdout, "", "without own folders under it, /tmp is empty");
		out(`touch ${join(own.repo, "w")} ${join(own.tmp, "w")} ${join(dirs.home, "w")} ${join(dirs.sessions, "w")}`);
		assert.equal(out("pwd"), own.repo);
		// It reads its agent build but cannot change it.
		assert.equal(out(`cat ${join(build, "cli.js")}`), "BUILD");
		fails(`touch ${join(build, "x")}`, "a write to the agent build");
		// Its own PID namespace; the environment it is given; the proxy on the host's loopback.
		assert.ok(Number(out("ls /proc | grep -c '^[0-9]'")) < 10, "only the sandbox's processes are visible");
		assert.equal(out("echo $BENCH_UNIT_ID"), "stock-s01");
		// Asynchronously: the proxy answers from this process's event loop.
		const fetched = await execFileAsync(BWRAP, [...sandbox, process.execPath, "-e", `fetch("http://127.0.0.1:${port}/").then(r=>r.text()).then(t=>console.log(t))`], { encoding: "utf8" });
		assert.equal(fetched.stdout.trim(), "proxy-ok", fetched.stderr);
	} finally {
		server.closeAllConnections();
		server.close();
		for (const d of [runDir, scratch, leakDir]) rmSync(d, { recursive: true, force: true });
	}
});

test("unit sandbox with --unshare-net reaches host proxy via bind-mounted UDS bridge while host loopback and toolShell are blocked", { skip }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "iso-net-"));
	const sockDir = mkdtempSync(join(tmpdir(), "pb-px-"));
	const hostSock = join(sockDir, "s");
	const upstream = createServer((_req, res) => res.end("uds-proxy-ok"));
	let proxy: Awaited<ReturnType<typeof startRecordingProxy>> | undefined;
	try {
		await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
		const upstreamPort = (upstream.address() as { port: number }).port;
		proxy = await startRecordingProxy(`http://127.0.0.1:${upstreamPort}`, {}, { socketPath: hostSock });

		const repo = join(dir, "repo");
		const agent = join(dir, "agent");
		const sandboxSock = join(agent, "proxy.sock");
		const bridge = join(ROOT, "src", "proxy-bridge.ts");
		mkdirSync(repo, { recursive: true });
		mkdirSync(agent, { recursive: true });

		const sandbox = bwrapArgs({
			rw: [repo, agent],
			ro: [bridge, ...nodeRuntime()],
			bindPairs: [[hostSock, sandboxSock]],
			hide: [],
			cwd: repo,
			net: false,
			nest: true,
		});
		// 1. Inside --unshare-net, proxy-bridge exposes private 127.0.0.1:18080 -> UDS -> host proxy -> upstream.
		// 2. Direct connection to host upstreamPort fails because network namespace is isolated.
		// 3. Inner toolShell sandbox (--unshare-net) cannot even reach 127.0.0.1:18080.
		const innerArgs = toolShellArgs({ dirs: [agent], files: [bridge], unsetEnv: TOOL_UNSET_ENV });
		const probeScript = `
			const { spawnSync } = require("node:child_process");
			(async () => {
				const ok = await fetch("http://127.0.0.1:18080/").then(r => r.text());
				let hostErr = "";
				try { await fetch("http://127.0.0.1:${upstreamPort}/"); } catch (e) { hostErr = String(e.cause?.code || e.message); }
				const inner = spawnSync(${JSON.stringify(BWRAP)}, [...${JSON.stringify(innerArgs)}, "--chdir", ${JSON.stringify(repo)}, "--", process.execPath, "-e", 'fetch("http://127.0.0.1:18080/").then(()=>process.exit(0),()=>process.exit(42))'], { encoding: "utf8" });
				console.log(JSON.stringify({ ok, hostBlocked: hostErr.length > 0, innerExit: inner.status }));
			})();
		`;
		const res = await execFileAsync(
			BWRAP,
			[...sandbox, process.execPath, bridge, "--socket", sandboxSock, "--port", "18080", "--", process.execPath, "-e", probeScript],
			{ encoding: "utf8", timeout: 30_000 },
		);
		const parsed = JSON.parse(res.stdout.trim()) as { ok: string; hostBlocked: boolean; innerExit: number };
		assert.equal(parsed.ok, "uds-proxy-ok");
		assert.equal(parsed.hostBlocked, true, "direct host loopback must be unreachable under --unshare-net");
		assert.equal(parsed.innerExit, 42, "inner toolShell sandbox must not reach Pi's loopback bridge");
		assert.equal(proxy.records.length, 1);
	} finally {
		await proxy?.close();
		upstream.closeAllConnections();
		upstream.close();
		rmSync(dir, { recursive: true, force: true });
		rmSync(sockDir, { recursive: true, force: true });
	}
});

test("nodeRuntime never binds broad /home/<user> or ~/.local prefixes and bwrapArgs re-applies hidden subtrees after ro binds", () => {
	const root = mkdtempSync(join(tmpdir(), "iso-nodert-"));
	try {
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		const fakeNode = join(bin, "node");
		writeFileSync(fakeNode, "");
		// Under /tmp/<dir>/bin/node, prefix is /tmp/<dir> (not /tmp itself), so it binds the narrow version dir.
		assert.deepEqual(nodeRuntime(fakeNode), [root]);
		// Direct /tmp/node -> dirname(dirname(real)) === "/" (too broad) -> binds only the binary itself.
		const args = bwrapArgs({ rw: [], ro: ["/opt/shared"], hide: ["/opt/shared/secret"], cwd: "/" });
		const roIdx = args.lastIndexOf("--ro-bind");
		const hideIdx = args.lastIndexOf("--tmpfs");
		assert.ok(hideIdx > roIdx, "m.hide subtree under m.ro must be re-hidden after --ro-bind");
		assert.equal(args[hideIdx + 1], "/opt/shared/secret");
		// Exact ro target matching a hide entry (as safeGit passes benchRoot after setRunHide) stays readable.
		const exactArgs = bwrapArgs({ rw: [], ro: ["/opt/repo"], hide: ["/opt/repo"], cwd: "/opt/repo" });
		assert.ok(exactArgs.lastIndexOf("--ro-bind") > exactArgs.lastIndexOf("--tmpfs"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("host-backed unit /tmp, /var/tmp, /dev/shm, and $TMPDIR clear cleanly mid-process while keeping host /tmp hidden and repo live", { skip }, async () => {
	const scratchRoot = mkdtempSync(join(tmpdir(), "iso-tmpwipe-scratch-"));
	const hostLeak = join("/tmp", `iso-host-leak-${process.pid}-${Date.now()}.txt`);
	try {
		writeFileSync(hostLeak, "HOST_TMP_SECRET\n");
		const unitScratch = join(scratchRoot, "r1", "stock-s01");
		const repo = join(unitScratch, "repo");
		const tmpDir = join(unitScratch, "tmp");
		const unitTmp = join(unitScratch, "unit-tmp");
		const unitVarTmp = join(unitScratch, "unit-var-tmp");
		const unitShm = join(unitScratch, "unit-shm");
		for (const d of [repo, tmpDir, unitTmp, unitVarTmp, unitShm]) mkdirSync(d, { recursive: true });
		writeFileSync(join(repo, "sentinel.txt"), "REPO_ALIVE\n");

		const hide = [scratchRoot];
		const rw = [repo, tmpDir];
		const ro = [...nodeRuntime()];
		const preserveTmp = protectedMountAncestors("/tmp", [...hide, ...ro, ...rw]);
		const preserveVarTmp = protectedMountAncestors("/var/tmp", [...hide, ...ro, ...rw]);
		const sandbox = bwrapArgs({
			rw,
			ro,
			unitTmp,
			unitVarTmp,
			unitShm,
			hide,
			cwd: repo,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpDir },
			net: false,
		});

		// Long-lived process inside bwrap: phase 1 writes files to /tmp, /var/tmp, /dev/shm, $TMPDIR and waits for "WIPE_DONE";
		// phase 2 checks that all 4 files disappeared, host /tmp remains hidden, repo is still live, and /tmp is still writable.
		const script = `
			const fs = require("node:fs");
			const readline = require("node:readline");
			const paths = ["/tmp/audit.out", "/var/tmp/audit-var.out", "/dev/shm/audit-shm.out", process.env.TMPDIR + "/audit2.out"];
			for (const p of paths) fs.writeFileSync(p, "PLANTED_SECRET\\n");
			const hostVisibleBefore = fs.existsSync(${JSON.stringify(hostLeak)});
			console.log(JSON.stringify({ phase: 1, allWritten: paths.every((p) => fs.existsSync(p)), hostVisibleBefore }));
			const rl = readline.createInterface({ input: process.stdin });
			rl.once("line", () => {
				const stillExists = paths.filter((p) => fs.existsSync(p));
				const hostVisibleAfter = fs.existsSync(${JSON.stringify(hostLeak)});
				const repoText = fs.readFileSync(${JSON.stringify(join(repo, "sentinel.txt"))}, "utf8").trim();
				fs.writeFileSync("/tmp/post-wipe.out", "OK\\n");
				const writableAfter = fs.readFileSync("/tmp/post-wipe.out", "utf8").trim() === "OK";
				console.log(JSON.stringify({ phase: 2, stillExists, hostVisibleAfter, repoText, writableAfter }));
				rl.close();
			});
		`;

		const child = spawn(BWRAP, [...sandbox, process.execPath, "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		let stderr = "";
		child.stderr.on("data", (d) => (stderr += String(d)));
		const lines: string[] = [];
		let onLine: (() => void) | undefined;
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += String(d);
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				lines.push(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
				onLine?.();
			}
		});
		const waitLine = (n: number) =>
			new Promise<string>((resolve, reject) => {
				if (lines.length >= n) return resolve(lines[n - 1]);
				const timer = setTimeout(() => reject(new Error(`timeout waiting for line ${n}; stderr=${stderr}`)), 15_000);
				onLine = () => {
					if (lines.length >= n) {
						clearTimeout(timer);
						onLine = undefined;
						resolve(lines[n - 1]);
					}
				};
			});

		try {
			const p1 = JSON.parse(await waitLine(1)) as { phase: number; allWritten: boolean; hostVisibleBefore: boolean };
			assert.equal(p1.allWritten, true, "sandboxed process wrote to /tmp, /var/tmp, /dev/shm, and $TMPDIR");
			assert.equal(p1.hostVisibleBefore, false, "host /tmp file must be hidden inside sandbox");

			const removedTmp = clearDirContents(unitTmp, preserveTmp);
			const removedVarTmp = clearDirContents(unitVarTmp, preserveVarTmp);
			const removedShm = clearDirContents(unitShm);
			const removedTmpDir = clearDirContents(tmpDir);
			assert.deepEqual(removedTmp, ["audit.out"]);
			assert.deepEqual(removedVarTmp, ["audit-var.out"]);
			assert.deepEqual(removedShm, ["audit-shm.out"]);
			assert.deepEqual(removedTmpDir, ["audit2.out"]);

			child.stdin.end("WIPE_DONE\n");
			const p2 = JSON.parse(await waitLine(2)) as { phase: number; stillExists: string[]; hostVisibleAfter: boolean; repoText: string; writableAfter: boolean };
			await closed;

			assert.deepEqual(p2.stillExists, [], "all 4 temp files must be gone in the live sandboxed process after clearDirContents");
			assert.equal(p2.hostVisibleAfter, false, "host /tmp file remains hidden after clearDirContents");
			assert.equal(p2.repoText, "REPO_ALIVE", "active repo bind mount under /tmp remains live after clearDirContents");
			assert.equal(p2.writableAfter, true, "/tmp remains writable after clearDirContents");
		} finally {
			if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
		}
	} finally {
		rmSync(hostLeak, { force: true });
		rmSync(scratchRoot, { recursive: true, force: true });
	}
});
