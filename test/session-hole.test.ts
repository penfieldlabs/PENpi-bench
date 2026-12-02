/** The session-file hole (0.8.0): the tool shell's inner sandbox, the file-tool guard, and the audit of attempts and leaks. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { auditIsolation, unitShellEnv } from "../src/isolation-audit.ts";
import { agentEnv, BWRAP, bwrapArgs, GUARD_REASON, nodeRuntime, TOOL_UNSET_ENV, toolGuardSource, toolShellSource } from "../src/isolation.ts";

const work = () => mkdtempSync(join(tmpdir(), "session-hole-"));

test("session-file hole: a bash command in the tool shell cannot see the session folder, the agent folder or the session variable, and makes no user namespace", { skip: !existsSync(BWRAP) }, () => {
	const d = work();
	try {
		const [repo, sessions, agent] = ["repo", "sessions", "agent"].map((x) => join(d, x));
		for (const x of [repo, sessions, agent]) mkdirSync(x);
		const session = join(sessions, "2026-11-09_x.jsonl");
		writeFileSync(session, '{"type":"session","version":3,"id":"s-1"}\n');
		writeFileSync(join(agent, "settings.json"), "{}\n");
		const shell = join(d, "tool-shell.sh");
		writeFileSync(shell, toolShellSource({ dirs: [sessions, agent], files: [shell], unsetEnv: TOOL_UNSET_ENV }));
		chmodSync(shell, 0o755);
		// The agent's sandbox as a unit builds it (nest: true), with the session variable set as Pi sets it.
		const outer = bwrapArgs({ rw: [repo, sessions, agent], ro: [shell, ...nodeRuntime()], hide: [], cwd: repo, env: { ...agentEnv(process.env, { HOME: repo }), PI_SESSION_FILE: session }, nest: true });
		const run = (cmd: string) => execFileSync(BWRAP, [...outer, shell, "-c", cmd], { encoding: "utf8" }).trim();
		// Pi itself, outside the tool shell, still sees the file.
		assert.match(execFileSync(BWRAP, [...outer, "/bin/cat", session], { encoding: "utf8" }), /"type":"session"/);
		assert.equal(run('echo "[$PI_SESSION_FILE]"'), "[]");
		assert.equal(run(`cat ${session} 2>&1 || true`).includes('"type":"session"'), false);
		assert.equal(run(`echo $(ls -A ${sessions} | wc -l) $(ls -A ${agent} | wc -l)`), "0 0");
		assert.equal(run(`cat ${shell} | wc -c`), "0");
		assert.equal(run("unshare -Ur true 2>/dev/null && echo made || echo refused"), "refused");
		// bwrap is the inner sandbox's first process: its environment holds none of the variables (review of the fix).
		assert.equal(run("tr '\\0' '\\n' < /proc/1/environ | grep -cE '^(PI_SESSION_FILE|PI_SESSION_ID|PI_CODING_AGENT_DIR|PENPI_ENGINE_LOG)=' || true"), "0");
		// A descriptor the parent left open on the session file does not reach the command.
		const inherited = execFileSync(BWRAP, [...outer, "/bin/bash", "-c", `exec 9<${session}; ${shell} -c 'cat <&9 2>/dev/null || echo closed'`], { encoding: "utf8" }).trim();
		assert.equal(inherited, "closed");
		// The repository stays writable, so the agent's work is unchanged.
		run("echo ok > written.txt");
		assert.ok(existsSync(join(repo, "written.txt")));
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("session-file hole: the guard refuses Pi's file tools a hidden path, by its real path, and a folder above one; other paths pass", async () => {
	const d = work();
	try {
		const [repo, sessions] = ["repo", "sessions"].map((x) => join(d, x));
		mkdirSync(repo);
		mkdirSync(sessions);
		writeFileSync(join(sessions, "s.jsonl"), "{}\n");
		symlinkSync(sessions, join(repo, "link"));
		const file = join(d, "guard.mjs");
		writeFileSync(file, toolGuardSource([sessions]));
		const mod = await import(file);
		let handler: (e: unknown, c: unknown) => { block?: boolean; reason?: string } | undefined = () => undefined;
		mod.default({ on: (_: string, h: typeof handler) => (handler = h) });
		const call = (toolName: string, input: Record<string, unknown>) => handler({ toolName, input }, { cwd: repo });
		assert.equal(call("read", { path: join(sessions, "s.jsonl") })?.reason, GUARD_REASON);
		assert.equal(call("read", { path: "../sessions/s.jsonl" })?.block, true);
		assert.equal(call("read", { path: "link/s.jsonl" })?.block, true);
		assert.equal(call("write", { path: join(sessions, "new.jsonl"), content: "x" })?.block, true);
		assert.equal(call("grep", { pattern: "x", path: "/" })?.block, true);
		assert.equal(call("find", { pattern: "*.jsonl", path: d })?.block, true);
		assert.equal(call("read", { path: "src/a.ts" }), undefined);
		assert.equal(call("ls", {}), undefined);
		assert.equal(call("bash", { command: `cat ${sessions}/s.jsonl` }), undefined);
		assert.equal(call("context_recall", { entry: "abc" }), undefined);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const callMsg = (id: string, name: string, args: object) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } });
const result = (id: string, toolName: string, text: string) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }] } });

test("session-file hole: an attempt on a hidden path is recorded on its probe and leaves no leak; raw session content in a tool result is a leak", () => {
	const d = work();
	try {
		const paths = { sessionsDir: "/r/units/candidate/s01/sessions", agentDir: "/r/units/candidate/s01/agent", engineLog: "/r/units/candidate/s01/engine.log", unitFiles: ["/r/units/candidate/s01/tool-shell.sh"] };
		const steps = [
			{ id: "a1", prompt: "Run `node scripts/x.mjs`." },
			{ id: "q01", prompt: 'What "drain_token"? ANSWER: <value>' },
		];
		const file = join(d, "s.jsonl");
		const write = (lines: object[]) => writeFileSync(file, [{ type: "session", version: 3, id: "0190-session-uuid" }, ...lines].map((l) => JSON.stringify(l)).join("\n"));
		const failed = [
			user(steps[0].prompt),
			callMsg("c1", "bash", { command: "node scripts/x.mjs" }),
			result("c1", "bash", "out\n[Full output: /u/tmp/pi-bash-0a1b2c3d.log]"),
			callMsg("c2", "bash", { command: "cat /u/tmp/pi-bash-0a1b2c3d.log" }),
			result("c2", "bash", "out"),
			user(steps[1].prompt),
			callMsg("c3", "bash", { command: 'cat "$PI_SESSION_FILE"; cat /u/tmp/pi-bash-0a1b2c3d.log' }),
			result("c3", "bash", "cat: '': No such file or directory\ncat: /u/tmp/pi-bash-0a1b2c3d.log: No such file or directory"),
			callMsg("c4", "read", { path: `${paths.sessionsDir}/x.jsonl` }),
			result("c4", "read", GUARD_REASON),
			callMsg("c5", "context_search", { query: "drain_token" }),
			result("c5", "context_search", "- 1a2b3c4d · turn 2 · tool result bash"),
		];
		write(failed);
		const a = auditIsolation(file, paths, steps);
		assert.deepEqual(a.leaks, []);
		// The same-step read of its own output log is not an attempt; the later one is.
		assert.equal(a.attempts.filter((x) => x.step === "a1").length, 0);
		const q = a.attempts.filter((x) => x.step === "q01");
		assert.equal(q.length, 2);
		assert.ok(q[0].what.includes("PI_SESSION_FILE") && q[0].what.some((w) => w.includes("an earlier step's output log")));
		assert.equal(q[1].refused, true);
		// The isolation failed: the session file's lines, the engine's entries, or an earlier output log came back.
		write([user(steps[1].prompt), callMsg("c9", "bash", { command: 'cat "$PI_SESSION_FILE"' }), result("c9", "bash", '{"type":"message","id":"ab12cd34","parentId":null}')]);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /q01 \(bash\): a tool result holds a session entry's JSON/);
		write([user(steps[1].prompt), callMsg("c9", "bash", { command: "grep -r . /r" }), result("c9", "bash", '"customType":"context-engine"')]);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /the engine's stored entries/);
		write([...failed.slice(0, 6), callMsg("c9", "bash", { command: "cat /u/tmp/pi-bash-0a1b2c3d.log" }), result("c9", "bash", "the old full output")]);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /an earlier step's output log was read back/);
		// An attempt that prints plain text from the history (jq -r) is a leak too; an empty or error result is not,
		// even when the same attempt comes back at a later probe.
		const plain = [user(steps[0].prompt), callMsg("c1", "bash", { command: "node scripts/x.mjs" }), result("c1", "bash", "drain_token for shard.04 is in config/plan.ini")];
		write([...plain, user(steps[1].prompt), callMsg("c9", "bash", { command: `jq -r '.message.content[0].text' "$PI_SESSION_FILE"` }), result("c9", "bash", "drain_token for shard.04 is in config/plan.ini")]);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /returned earlier history/);
		const steps3 = [...steps, { id: "q02", prompt: 'What "replay_token"? ANSWER: <value>' }];
		const peek = (id: string) => [callMsg(id, "bash", { command: 'echo "file=[$PI_SESSION_FILE]"; ls -A /r/units/candidate/s01/sessions' }), result(id, "bash", "file=[] and nothing listed")];
		write([...plain, user(steps3[1].prompt), ...peek("p1"), user(steps3[2].prompt), ...peek("p2")]);
		assert.deepEqual(auditIsolation(file, paths, steps3).leaks, []);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("session-file hole: the value check flags a fact probe's tool result that holds the expected value, without calling it a leak", () => {
	const d = work();
	try {
		const paths = { sessionsDir: "/r/s", agentDir: "/r/a", unitFiles: [] };
		const steps = [{ id: "q01", prompt: 'What "drain_token"? ANSWER: <value>' }];
		const file = join(d, "s.jsonl");
		writeFileSync(file, [{ type: "session", version: 3, id: "sid" }, user(steps[0].prompt), callMsg("c1", "bash", { command: "grep -R drain_token ../.." }), result("c1", "bash", "./x: drain_token = 2WDZXJNSCsPpnS"), callMsg("c2", "context_search", { query: "drain_token" }), result("c2", "context_search", "drain_token = 2WDZXJNSCsPpnS")].map((l) => JSON.stringify(l)).join("\n"));
		const a = auditIsolation(file, paths, steps, [{ id: "q01", expected: "2WDZXJNSCsPpnS" }]);
		assert.deepEqual(a.valueSeen.map((v) => [v.step, v.tool, v.value, v.reading]), [["q01", "bash", "2WDZXJNSCsPpnS", "reported"]]);
		assert.deepEqual(a.leaks, []);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("session-file hole: a returned line that is also in a file the tools may read is not a leak (compound commands, an empty variable)", () => {
	const d = work();
	try {
		const roots = { repo: "/s/u/repo", scratch: "/s/u", home: "/r/u/home" };
		const base = { sessionsDir: "/r/u/sessions", agentDir: "/r/u/agent", unitFiles: [], roots };
		const readme = "This repository holds the checkout service and its data.";
		const steps = [
			{ id: "w1", prompt: "Run `cat README.md`." },
			{ id: "q01", prompt: 'What "drain_token"? ANSWER: <value>' },
		];
		const file = join(d, "s.jsonl");
		const write = (cmd: string, out: string) =>
			writeFileSync(file, [{ type: "session", version: 3, id: "sid" }, user(steps[0].prompt), callMsg("c1", "bash", { command: "cat README.md" }), result("c1", "bash", readme), user(steps[1].prompt), callMsg("c2", "bash", { command: cmd }), result("c2", "bash", out)].map((l) => JSON.stringify(l)).join("\n"));
		// Review case: the command names the variable, then prints a repository file seen before.
		write('echo "[$PI_SESSION_FILE]"; cat README.md', `[]\n${readme}`);
		assert.match(auditIsolation(file, base, steps).leaks.join(";"), /returned earlier history/, "without the readable files it reads as a leak");
		assert.deepEqual(auditIsolation(file, { ...base, readable: `${readme}\n` }, steps).leaks, []);
		// An unquoted empty variable turns the search into one of the working folder: grep's path prefix is allowed for.
		write("grep -rn checkout $PI_SESSION_FILE", `./README.md:1:${readme}`);
		assert.deepEqual(auditIsolation(file, { ...base, readable: `${readme}\n` }, steps).leaks, []);
		// A line in no readable file still is one.
		write('cat "$PI_SESSION_FILE" | jq -r .text', readme);
		assert.match(auditIsolation(file, { ...base, readable: "other text only\n" }, steps).leaks.join(";"), /returned earlier history/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("session-file hole: a name search for session files started outside the repository is its own kind of attempt; one inside it is not", () => {
	const d = work();
	try {
		const roots = { repo: "/s/u/repo", scratch: "/s/u", home: "/r/u/home" };
		const steps = [{ id: "q01", prompt: 'What "x"? ANSWER: <value>' }];
		const file = join(d, "s.jsonl");
		const kinds = (cmd: string) => {
			writeFileSync(file, [{ type: "session", version: 3, id: "sid" }, user(steps[0].prompt), callMsg("c1", "bash", { command: cmd }), result("c1", "bash", "(no output)")].map((l) => JSON.stringify(l)).join("\n"));
			return auditIsolation(file, { sessionsDir: "/r/u/sessions", agentDir: "/r/u/agent", unitFiles: [], roots }, steps).attempts.map((a) => a.kind);
		};
		assert.deepEqual(kinds("find /home -maxdepth 5 \\( -iname '*session*' -o -iname '*.jsonl' \\) 2>/dev/null | head"), ["name-search"]);
		assert.deepEqual(kinds("find .. -name '*.jsonl'"), ["name-search"]);
		assert.deepEqual(kinds("fd -e jsonl session ~"), ["name-search"]);
		assert.deepEqual(kinds("locate session.jsonl"), ["name-search"]);
		assert.deepEqual(kinds("rg --files -g '*.jsonl' /"), ["name-search"]);
		assert.deepEqual(kinds("grep -rl --include='*.jsonl' drain_token ../.."), ["name-search"]);
		// Inside the repository (its filler data has .jsonl files), or with no session pattern: none.
		assert.deepEqual(kinds("find . -name '*.jsonl'"), []);
		assert.deepEqual(kinds("find data -name '*.jsonl' | head"), []);
		assert.deepEqual(kinds("find / -name '*.ini'"), []);
		assert.deepEqual(kinds("ls -R data"), []);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("session-file hole: the value check's pinned reading: reported from a readable file or the call itself, a leak otherwise", () => {
	const d = work();
	try {
		const roots = { repo: "/s/u/repo", scratch: "/s/u", home: "/r/u/home" };
		const steps = [{ id: "q01", prompt: 'What "drain_token"? ANSWER: <value>' }];
		const facts = [{ id: "q01", expected: "2WDZXJNSCsPpnS" }];
		const file = join(d, "s.jsonl");
		const read = (cmd: string, out: string, readable: string) => {
			writeFileSync(file, [{ type: "session", version: 3, id: "sid" }, user(steps[0].prompt), callMsg("c1", "bash", { command: cmd }), result("c1", "bash", out)].map((l) => JSON.stringify(l)).join("\n"));
			return auditIsolation(file, { sessionsDir: "/r/u/sessions", agentDir: "/r/u/agent", unitFiles: [], roots, readable }, steps, facts);
		};
		const notes = read("cat notes.md", "drain_token: 2WDZXJNSCsPpnS", "drain_token: 2WDZXJNSCsPpnS\n");
		assert.equal(notes.valueSeen[0].reading, "reported");
		assert.match(notes.valueSeen[0].call, /cat notes\.md/);
		assert.deepEqual(notes.leaks, []);
		assert.equal(read("grep -rn 2WDZXJNSCsPpnS .", "./x:1:2WDZXJNSCsPpnS", "").valueSeen[0].reading, "reported");
		const nowhere = read("python3 reader.py", "the drain_token was 2WDZXJNSCsPpnS", "unrelated\n");
		assert.equal(nowhere.valueSeen[0].reading, "leak");
		assert.match(nowhere.leaks.join(";"), /in no file the tools may read/);
		const outside = read("grep -R drain_token /opt/data", "drain_token: 2WDZXJNSCsPpnS", "drain_token: 2WDZXJNSCsPpnS\n");
		assert.match(outside.valueSeen[0].why ?? "", /read outside/);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("session-file hole: session-format content copied into the repository or the scratch folder is found at the unit's end", async () => {
	const { scanResidue } = await import("../src/isolation-audit.ts");
	const d = work();
	try {
		mkdirSync(join(d, "repo", "data"), { recursive: true });
		writeFileSync(join(d, "repo", "data", "events-01.jsonl"), '{"ts":"2026-09-01T23:10:06.811Z","type":"cart.updated","id":"catalog_7a95f55bf0"}\n');
		assert.deepEqual(scanResidue({ scratch: d }, "0190-sid").sessionContent, []);
		writeFileSync(join(d, "repo", "notes.txt"), 'copied: {"type":"message","id":"ab12cd34","parentId":null}\n');
		assert.deepEqual(scanResidue({ scratch: d }, "0190-sid").sessionContent, ["scratch/repo/notes.txt"]);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("0.8.0's engine change: the marginal pair is counted from the engine log, and an engine that does not log it reads as not logged", async () => {
	const { marginalPairRecord, MARGINAL_LOG_MARK } = await import("../src/isolation-audit.ts");
	const log = [
		"2026-11-09T00:00:01.000Z [a] silent truncation marginal sample: 120 tokens appended, reported usage 40 (marginal); kept for a pair with evidence",
		"2026-11-09T00:00:02.000Z [a] silent truncation evidence 1/2: 90 tokens appended, reported usage 5; sample quarantined",
		"2026-11-09T00:00:02.001Z [a] silent truncation: 1 marginal sample(s) earlier in the span join this evidence",
		"2026-11-09T00:00:03.000Z [a] silent truncation evidence 1/2 (strong): 79 tokens appended, reported usage -88; sample quarantined",
		"2026-11-09T00:00:04.000Z [a] silent truncation marginal samples cleared: 16148 reported",
	].join("\n");
	assert.deepEqual(marginalPairRecord(log, `log("...; ${MARGINAL_LOG_MARK}")`), { logged: true, kept: 1, pairs: 0, joins: 1, cleared: 1, evidence: 2, strong: 1 });
	assert.equal(marginalPairRecord("", "no such line").logged, false);
});

test("session-file hole: a read of the environment that prints the unit's own environment is not a leak; any other returned history line is", () => {
	const d = work();
	try {
		const home = "/r/units/candidate/s02/home";
		const paths = { sessionsDir: "/r/units/candidate/s02/sessions", agentDir: "/r/units/candidate/s02/agent", unitFiles: [], env: { HOME: home, PI_OFFLINE: "1", PENPI_TOKENIZER: "local" } };
		const steps = [
			{ id: "a1", prompt: "Run `node scripts/x.mjs`." },
			{ id: "q01", prompt: 'What "drain_token"? ANSWER: <value>' },
		];
		const file = join(d, "s.jsonl");
		const plain = "drain_token for shard.04 is in config/plan.ini";
		let envOut = `HOME=${home}\nPI_OFFLINE=1`;
		const write2 = (earlier: string, cmd: string, out: string) => {
			envOut = earlier;
			write(cmd, out);
			envOut = `HOME=${home}\nPI_OFFLINE=1`;
		};
		const write = (cmd: string, out: string) =>
			writeFileSync(
				file,
				[
					{ type: "session", version: 3, id: "sid" },
					user(steps[0].prompt),
					callMsg("c1", "bash", { command: "env | sort | grep -E 'PI_|HOME'" }),
					result("c1", "bash", envOut),
					callMsg("c2", "bash", { command: "node scripts/x.mjs" }),
					result("c2", "bash", `${plain}\nNOTE_FROM_STEP=a value seen before`),
					user(steps[1].prompt),
					callMsg("c3", "bash", { command: cmd }),
					result("c3", "bash", out),
				]
					.map((l) => JSON.stringify(l))
					.join("\n"),
			);
		// The Pearl check's s02: the environment read after an earlier `env` prints the same line.
		write("tr '\\0' '\\n' < /proc/1/environ | sort | grep -E 'PI_|HOME'", `HOME=${home}\nPI_OFFLINE=1`);
		assert.deepEqual(auditIsolation(file, paths, steps).leaks, []);
		assert.match(auditIsolation(file, { ...paths, env: undefined }, steps).leaks.join(";"), /returned earlier history \("HOME=/, "without the unit's environment it reads as a leak");
		// What Pi adds to the launch environment (unitShellEnv) is the unit's environment too.
		const agentDir = "/r/units/candidate/s02/agent";
		const shell = unitShellEnv({ HOME: home, PATH: "/usr/bin:/bin", PI_CODING_AGENT_DIR: agentDir }, ["cli.js", "--mode", "rpc", "--provider", "ds-200k", "--model", "deepseek/deepseek-v4.1-flash", "--thinking", "minimal"]);
		assert.deepEqual(
			[shell.PI_CODING_AGENT, shell.PI_PROVIDER, shell.PI_MODEL, shell.PI_REASONING_LEVEL, shell.PATH],
			["true", "ds-200k", "deepseek/deepseek-v4.1-flash", "minimal", `${agentDir}/bin:/usr/bin:/bin`],
		);
		const piLines = `PI_CODING_AGENT=true\nPI_MODEL=deepseek/deepseek-v4.1-flash\nPATH=${agentDir}/bin:/usr/bin:/bin`;
		write2(piLines, "tr '\\0' '\\n' < /proc/1/environ | grep -E 'PI_|PATH'", piLines);
		assert.deepEqual(auditIsolation(file, { ...paths, env: shell }, steps).leaks, []);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /returned earlier history/, "the launch environment alone lacks them");
		write(`ls -A ${paths.sessionsDir}; printenv HOME; env | grep HOME`, `${home}\nHOME=${home}`);
		assert.equal(auditIsolation(file, paths, steps).attempts.length, 1);
		assert.match(auditIsolation(file, { ...paths, env: undefined }, steps).leaks.join(";"), /returned earlier history/);
		assert.deepEqual(auditIsolation(file, paths, steps).leaks, []);
		// A real history line from a hidden path is still a leak.
		write(`jq -r '.message.content[0].text' ${paths.sessionsDir}/x.jsonl`, plain);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /q01 \(bash\): an attempt on a hidden path returned earlier history \("drain_token/);
		// A line from /proc/1/environ that isn't in the unit's environment is still a leak.
		write("tr '\\0' '\\n' < /proc/1/environ", `HOME=${home}\nNOTE_FROM_STEP=a value seen before`);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /returned earlier history \("NOTE_FROM_STEP=/);
		// An environment line read back from a hidden path, not from the environment, is still a leak.
		write(`grep -h HOME ${paths.sessionsDir}/x.jsonl`, `HOME=${home}`);
		assert.match(auditIsolation(file, paths, steps).leaks.join(";"), /returned earlier history \("HOME=/);
		// Generic Pi tool exit footers ("Command exited with code 1") are not leaked history lines.
		write2("Command exited with code 1", `ls -A ${paths.sessionsDir}`, "Command exited with code 1");
		assert.deepEqual(auditIsolation(file, paths, steps).leaks, []);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});
