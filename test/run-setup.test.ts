/** Run setup: the interleaved unit order, the input pins and pre-registration. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engineTelemetry } from "../src/collector.ts";
import { isBuiltinEngine, loadArms, loadDecision, loadModels, loadProfile } from "../src/config.ts";
import { unitOrder } from "../src/order.ts";
import { checkPins } from "../src/prereg.ts";
import { sha256File } from "../src/util.ts";
import { builtinEngineEvidence, builtinEntryPath } from "../src/unit.ts";

const sessions = Array.from({ length: 30 }, (_, i) => ({ id: `s${String(i + 1).padStart(2, "0")}` }));
const arms = [{ id: "stock" }, { id: "engine" }];

test("unit order: every unit once, both arms of a session back to back, seeded and not sorted", () => {
	const a = unitOrder(sessions, arms, "seed-1");
	assert.equal(a.length, 60);
	assert.equal(new Set(a.map((u) => `${u.arm.id}/${u.session.id}`)).size, 60);
	for (let i = 0; i < a.length; i += 2) assert.equal(a[i].session.id, a[i + 1].session.id, "a session's arms are adjacent");
	assert.deepEqual(unitOrder(sessions, arms, "seed-1"), a, "same seed, same order");
	assert.notDeepEqual(unitOrder(sessions, arms, "seed-2"), a);
	const sessionOrder = a.filter((_, i) => i % 2 === 0).map((u) => u.session.id);
	assert.notDeepEqual(sessionOrder, sessions.map((s) => s.id), "sessions are shuffled");
	const firsts = a.filter((_, i) => i % 2 === 0).map((u) => u.arm.id);
	const stockFirst = firsts.filter((x) => x === "stock").length;
	assert.ok(stockFirst > 5 && stockFirst < 25, `arm order varies by session (stock first in ${stockFirst} of 30)`);
});

function git(dir: string, ...args: string[]) {
	return execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "bench-prereg-"));
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "t");
	git(dir, "config", "user.email", "t@example.invalid");
	git(dir, "config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "decision.json"), "{}\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

test("pins and pre-registration: a paid run needs a clean, committed checkout and every pin", () => {
	const bench = repo();
	const agent = repo();
	try {
		const agentCommit = git(agent, "rev-parse", "HEAD");
		const base = {
			paid: true,
			benchRoot: bench,
			files: [join(bench, "decision.json")],
			agents: [{ name: "stock", root: agent, commit: agentCommit }],
			usesEngine: true,
			engineSha256: "a".repeat(64),
			engineActualSha256: "a".repeat(64),
			tasksetSha256: "t",
			tasksetActualSha256: "t",
			decisionSha256: "d".repeat(64),
			decisionActualSha256: "d".repeat(64),
		};
		assert.deepEqual(checkPins(base).problems, []);
		// Uncommitted change in this repository (an edited decision file).
		writeFileSync(join(bench, "decision.json"), '{"changed":true}\n');
		assert.match(checkPins(base).problems.join("\n"), /uncommitted changes/);
		assert.equal(checkPins({ ...base, paid: false }).ok, true, "a free run may run from a dirty checkout");
		git(bench, "checkout", "--", "decision.json");
		// An untracked config is not committed.
		writeFileSync(join(bench, "new.json"), "{}\n");
		const p = checkPins({ ...base, files: [join(bench, "new.json")] }).problems.join("\n");
		assert.match(p, /uncommitted changes/);
		assert.match(p, /new\.json is not committed/);
		rmSync(join(bench, "new.json"));
		// Wrong agent commit, a modified agent file, wrong engine, wrong task set, missing pins.
		assert.match(checkPins({ ...base, agents: [{ name: "stock", root: agent, commit: "b".repeat(40) }] }).problems.join(), /agent stock: checkout is at .* pins b{40}/);
		writeFileSync(join(agent, "decision.json"), "x\n");
		assert.match(checkPins(base).problems.join(), /modified tracked file/);
		git(agent, "checkout", "--", "decision.json");
		assert.match(checkPins({ ...base, engineActualSha256: "c".repeat(64) }).problems.join(), /engine sha256/);
		assert.match(checkPins({ ...base, tasksetActualSha256: "u" }).problems.join(), /task set sha256/);
		assert.match(checkPins({ ...base, decisionActualSha256: "e".repeat(64) }).problems.join(), /decision file sha256 e{64} differs from the pinned d{64}: the rules are frozen/);
		assert.match(checkPins({ ...base, decisionSha256: null }).problems.join(), /does not pin the decision rules/);
		assert.equal(checkPins({ ...base, paid: false, decisionSha256: null }).ok, true, "a free run needs no decision pin");
		assert.match(checkPins({ ...base, agents: [{ name: "stock", root: agent, commit: null }] }).problems.join(), /does not pin agent stock's commit/);
		// Two builds: the candidate unpinned is refused for a paid run; pinned and clean, both pass.
		const two = { ...base, usesEngine: false, agents: [{ name: "stock", root: agent, commit: agentCommit }, { name: "candidate", root: bench, commit: null }] };
		assert.match(checkPins(two).problems.join(), /agents\.candidate\.commit is null/);
		const pinned = checkPins({ ...two, agents: [two.agents[0], { name: "candidate", root: bench, commit: git(bench, "rev-parse", "HEAD") }] });
		assert.deepEqual(pinned.problems, []);
		assert.equal(pinned.agents.candidate?.commit, git(bench, "rev-parse", "HEAD"));
		assert.match(checkPins({ ...base, engineSha256: null }).problems.join(), /does not pin the engine/);
		assert.equal(checkPins({ ...base, usesEngine: false, engineSha256: null }).ok, true, "a run without engine arms needs no engine pin");
	} finally {
		rmSync(bench, { recursive: true, force: true });
		rmSync(agent, { recursive: true, force: true });
	}
});

test("shipped configs: the release gate compares two builds, stock pinned, candidate pinned at RC time; OpenRouter models pin the provider", () => {
	const root = new URL("..", import.meta.url).pathname;
	const gate = loadProfile(join(root, "configs/profiles/release-gate.json"), root);
	assert.equal(gate.paid, true);
	assert.deepEqual(gate.armIds, ["stock", "candidate"]);
	assert.equal(gate.agents.stock.commit, "abe508e1b89912adde45528136c3221eb69acdd7");
	// Pinned at RC time to the release candidate (a full hash), as both release-gate profiles are.
	assert.match(String(gate.agents.candidate.commit), /^[0-9a-f]{40}$/);
	const arms = loadArms(gate.paths.arms);
	const cand = arms.arms.find((a) => a.id === "candidate")!;
	assert.equal(cand.agent, "candidate");
	assert.equal(isBuiltinEngine(cand), true);
	assert.equal(arms.arms.find((a) => a.id === "stock")!.agent ?? "stock", "stock");
	const ab = loadProfile(join(root, "configs/profiles/d15-ab.json"), root);
	assert.deepEqual(ab.armIds, ["engine-d15-continue", "engine-d15-answer"]);
	const abArms = ab.armIds.map((id) => arms.arms.find((a) => a.id === id)!);
	assert.deepEqual(abArms.map((a) => a.engine?.options), [{ reasoningOnlyContinuation: "continue" }, { reasoningOnlyContinuation: "answer" }]);
	assert.equal(new Set(abArms.map((a) => a.modelRole)).size, 1, "both D15 arms at the same thinking level");
	assert.equal(loadDecision(ab.paths.decision).shipGate.treatment, "engine-d15-answer");
	const high = loadProfile(join(root, "configs/profiles/release-gate-high.json"), root);
	assert.deepEqual(high.armIds, ["stock-high", "candidate-high"]);
	assert.equal(high.sessions.split(",").length, 10);
	assert.equal(high.agents.candidate.commit, gate.agents.candidate.commit);
	assert.equal(loadDecision(high.paths.decision).shipGate.treatment, "candidate-high");
	assert.equal(loadDecision(high.paths.decision).shipGate.baseline, "stock-high");
	assert.equal(gate.taskset.sha256, "1238d6b1d0653690dc947c5a064a2c2b97d5c874c2037eb168158454277e6bdf");
	const models = loadModels(gate.paths.models);
	assert.equal(models.billing?.provider, "StreamLake");
	const d = loadDecision(gate.paths.decision);
	assert.equal(d.shipGate.treatment, "candidate");
	assert.equal(d.shipGate.baseline, "stock");
	const dir = mkdtempSync(join(tmpdir(), "bench-models-"));
	try {
		const bad = JSON.parse(JSON.stringify(models));
		bad.piModelsJson.providers["glm-200k"].models[0].compat.openRouterRouting.allow_fallbacks = true;
		writeFileSync(join(dir, "m.json"), JSON.stringify(bad));
		assert.throws(() => loadModels(join(dir, "m.json")), /allow_fallbacks: false/);
		bad.piModelsJson.providers["glm-200k"].baseUrl = "https://openrouter.ai/api/v1";
		writeFileSync(join(dir, "m.json"), JSON.stringify(bad));
		assert.throws(() => loadModels(join(dir, "m.json")), /billing proxy/);
		const armsFile = JSON.parse(JSON.stringify(arms));
		armsFile.arms.find((a: { id: string }) => a.id === "candidate").engine = { builtin: true, options: { notice: true } };
		writeFileSync(join(dir, "a.json"), JSON.stringify(armsFile));
		assert.throws(() => loadArms(join(dir, "a.json")), /builtin engine .* takes no options/);
		writeFileSync(join(dir, "p.json"), JSON.stringify({ ...gate, agents: {} }));
		assert.throws(() => loadProfile(join(dir, "p.json"), root), /"agents" must name at least one/);
		writeFileSync(join(dir, "d.json"), JSON.stringify({ ...d, shipGate: { ...d.shipGate, baselineRun: "runs/old" } }));
		assert.throws(() => loadDecision(join(dir, "d.json")), /same run/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("builtin engine: a unit without engine.log or without cut entries is invalid; telemetry under context-engine.telemetry is read", () => {
	const dir = mkdtempSync(join(tmpdir(), "bench-builtin-"));
	try {
		const log = join(dir, "engine.log");
		assert.equal(builtinEngineEvidence(log, 3).length, 1);
		assert.match(builtinEngineEvidence(log, 3)[0], /no engine\.log/);
		writeFileSync(log, "");
		assert.match(builtinEngineEvidence(log, 3).join(), /no engine\.log/, "an empty log is no evidence");
		writeFileSync(log, "cut 1\n");
		assert.deepEqual(builtinEngineEvidence(log, 3), []);
		assert.match(builtinEngineEvidence(log, 0).join(), /no engine cut entries \(0\)/);
		assert.match(builtinEngineEvidence(log, undefined).join(), /session file not checked/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const req = JSON.stringify({ cuts: 2, msgs: 40, pin: 900 });
	assert.deepEqual(engineTelemetry("context-engine.telemetry", req), { cuts: 2, msgs: 40, pin: 900 });
	assert.equal(engineTelemetry("context-engine.telemetry", JSON.stringify({ k: "other" })), undefined);
	assert.equal(engineTelemetry("context-engine", req), undefined, "the engine's footer status is not telemetry");
	assert.equal(engineTelemetry("bench", req), undefined, "wrapper lines need k req");
	assert.deepEqual(engineTelemetry("bench", JSON.stringify({ k: "req", cuts: 1 })), { k: "req", cuts: 1 });
	assert.equal(engineTelemetry("context-engine.telemetry", "not json"), undefined);
});
