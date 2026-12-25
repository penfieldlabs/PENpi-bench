/**
 * PENpi-bench command line.
 *
 *   node src/cli.ts run --profile configs/profiles/release-gate.json --agent stock=<dir> --agent candidate=<dir> [--run runs/<name>]
 *   node src/cli.ts run --profile configs/profiles/mock.json --pi <dir> --engine <file>     (prototype: an engine file)
 *   node src/cli.ts summarize <run> [--decision <file>] [--baseline-run <run>] [--out <name>]   (--out: <run>/<name>.md, .json, and .probes.jsonl)
 *   node src/cli.ts finalize-run <run> [--archive-dir <dir>]... [--decision <file>] [--reference-runs <dir>]   archive stale pre-resume summaries, write canonical root summary.{md,json} + probes.jsonl + attempt-ledger.json
 *   node src/cli.ts report <run> [--treatment <arm>] [--decision <file>] [--baseline-run <run>] [--out <name>]
 *   node src/cli.ts rebuild <run> [--decision <file>] [--baseline-run <run>] [--out <name>]   summarize + report from raw data
 *     (summarize, report, rebuild: the decision defaults to the one the run pinned, found by run.json's sha256. The run's
 *     own summary.md and report.md are written once, under that decision, and never rewritten: any other reading, or a
 *     second one, needs --out <name>, written as <name>.md and .json; rebuild's report goes to <name>-report.md.)
 *     (summarize, report, rebuild: --reference-runs <dir>, where a version 4 decision's earlier runs are; default the folder
 *     run.json records, else the one holding the run)
 *   node src/cli.ts relib <run> --decision <file> --out <name>    the lib rule read again from the session files (src/relib.ts);
 *                                                  writes <run>/<name>.md and .json, read-only on everything else
 *   node src/cli.ts scan <run> --out <name>        validity scan: probes that reached outside their unit (src/scan.ts);
 *                                                  writes <run>/<name>.md and .json, read-only on everything else
 *   node src/cli.ts estimate [--profile <file>] [--arms stock,engine] [--sessions all]
 *   node src/cli.ts check --profile <file> --agent <name>=<dir>... [--engine <file>]   checks every pin, starts nothing
 *   node src/cli.ts build --profile <file> --out <dir> [--source <name>=<git repo>]... [--commit <name>=<sha>]...
 *                                                  builds each agent from a fresh clone of its pin and records a hash
 *                                                  of the built tree (src/build.ts; heavy: run it under the lock)
 *   node src/cli.ts pack --out <dir> --name <name> [--map <abs-prefix>=<NAME>]... [--forbid <text>]... [--redact <rules.json>] [--supplement <dir>[=<dest>]]... [<run>...]
 *                                                  raw data tarball + SHA256SUMS for publication (src/pack.ts)
 *   node src/taskgen.ts --seed e4-v1 --sessions 30 --out taskset/taskset.json --measure   (task set generator)
 *
 * `run` options: --resume, --concurrency n, --prompt-timeout-ms n, --probe-invalid, --keep-repos,
 * --log-deltas, --cap-chars n (event-log string cap; 0 keeps everything; default 4096),
 * --scratch <dir> (default <tmp>/penpi-bench/scratch), --unisolated (no bubblewrap; development only, never paid). --arms and --sessions narrow a non-paid profile.
 * The key: --key-file <file> (mode 0600: the key, or one NAME=value line) or --key-stdin; never the environment (src/key.ts).
 * --reference-runs <dir>: where a version 4 decision's earlier runs are, for the run's own summary (default: the folder
 * holding the run); units get it hidden.
 * Agent builds: --agent <name>=<dir> for each build the profile's arms use (the release gate: stock and candidate);
 * --pi <dir> (or BENCH_PI_ROOT) is shorthand for --agent stock=<dir>.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEnv, loadArms, loadDecision, loadModels, loadProfile, paidRun, piCli, planningWindow } from "./config.ts";
import { buildAgent, verifyBuild } from "./build.ts";
import { estimate } from "./estimate.ts";
import { GATE_SETS, gateMarkdown, KNOWN_TASK_SETS, readGate, runGateCli, type TaskSetKey } from "./gate.ts";
import { checkIsolation } from "./isolation.ts";
import { gateSubRuns, isGateDir, packRuns, type RedactRule, type SupplementSpec } from "./pack.ts";
import { relibRun } from "./relib.ts";
import { scanRun } from "./scan.ts";
import { checkPins, gitState } from "./prereg.ts";
import { writeReport } from "./report.ts";
import { runProfile } from "./run.ts";
import { finalizeRun, pinnedDecisionPath, summarizeRun } from "./summarize.ts";
import { readJson, sha256, sha256File } from "./util.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parse(argv: string[]): { cmd: string; pos: string[]; flags: Record<string, string | boolean> } {
	const [cmd = "help", ...rest] = argv;
	const pos: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			if (eq > 2) {
				const name = a.slice(2, eq);
				flags[name] = a.slice(eq + 1);
				continue;
			}
			const name = a.slice(2);
			const next = rest[i + 1];
			if (next === undefined || next.startsWith("--")) flags[name] = true;
			else {
				flags[name] = next;
				i++;
			}
		} else pos.push(a);
	}
	return { cmd, pos, flags };
}

export function parseMaxSpendUsd(flags: Record<string, string | boolean>): number | undefined {
	if (!("max-spend-usd" in flags)) return undefined;
	const raw = flags["max-spend-usd"];
	if (typeof raw !== "string" || raw.trim() === "") {
		throw new Error("--max-spend-usd requires a finite positive number (e.g. --max-spend-usd 2 or --max-spend-usd=2)");
	}
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) {
		throw new Error(`--max-spend-usd must be a finite number > 0 (got ${JSON.stringify(raw)})`);
	}
	return n;
}

function requireFlagValue(flags: Record<string, string | boolean>, name: string): string | undefined {
	if (!(name in flags)) return undefined;
	const v = flags[name];
	if (typeof v !== "string") throw new Error(`--${name} requires a value`);
	return v;
}

function str(flags: Record<string, string | boolean>, name: string, fallback: string): string {
	const v = requireFlagValue(flags, name);
	return v !== undefined ? v : fallback;
}

function opt(flags: Record<string, string | boolean>, name: string): string | undefined {
	return requireFlagValue(flags, name);
}

async function main(): Promise<void> {
	const { cmd, pos, flags } = parse(process.argv.slice(2));
	const profilePath = resolve(str(flags, "profile", join(ROOT, "configs/profiles/penpi-0200-v3-twostep-r3.json")));
	const piRoot = resolve(str(flags, "pi", process.env.BENCH_PI_ROOT ?? join(ROOT, "pi")));
	const argvAll = process.argv.slice(3);
	const agentRoots: Record<string, string> = { stock: piRoot };
	argvAll.forEach((x, i) => {
		let v: string | undefined;
		if (x === "--agent") v = argvAll[i + 1] ?? "";
		else if (x.startsWith("--agent=")) v = x.slice("--agent=".length);
		else return;
		const at = v.indexOf("=");
		if (at <= 0) throw new Error(`--agent needs <name>=<dir>: ${v}`);
		agentRoots[v.slice(0, at)] = resolve(v.slice(at + 1));
	});
	const decisionFlag = opt(flags, "decision");
	const baselineFlag = opt(flags, "baseline-run");
	const baselineRun = baselineFlag ? resolve(baselineFlag) : undefined;
	switch (cmd) {
		case "run": {
			const profile = loadProfile(profilePath, ROOT);
			const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
			const concurrency = opt(flags, "concurrency");
			const timeout = opt(flags, "prompt-timeout-ms");
			await runProfile({
				profile,
				profilePath,
				benchRoot: ROOT,
				armIds: opt(flags, "arms")?.split(",").map((s) => s.trim()).filter(Boolean),
				sessions: opt(flags, "sessions"),
				runDir: str(flags, "run", join(ROOT, "runs", `${profile.name}-${stamp}`)),
				agentRoots,
				enginePath: opt(flags, "engine"),
				concurrency: concurrency ? Number(concurrency) : undefined,
				resume: flags.resume === true,
				promptTimeoutMs: timeout ? Number(timeout) : undefined,
				probeInvalid: flags["probe-invalid"] === true,
				keepRepos: flags["keep-repos"] === true,
				logDeltas: flags["log-deltas"] === true,
				capChars: Number(str(flags, "cap-chars", "4096")),
				scratchRoot: str(flags, "scratch", process.env.BENCH_SCRATCH ?? join(tmpdir(), "penpi-bench", "scratch")),
				unisolated: flags.unisolated === true,
				key: { file: opt(flags, "key-file"), stdin: flags["key-stdin"] === true },
				referenceRuns: opt(flags, "reference-runs"),
				tokenizerDir: opt(flags, "tokenizer-dir"),
				maxSpendUsd: parseMaxSpendUsd(flags),
			});
			break;
		}
		case "summarize":
		case "report":
		case "rebuild": {
			const runDir = pos[0];
			if (!runDir) throw new Error(`usage: ${cmd} <run-dir>`);
			const resolvedDir = resolve(runDir);
			const referenceRuns = opt(flags, "reference-runs") ? resolve(opt(flags, "reference-runs")!) : undefined;
			const out = opt(flags, "out");
			if (cmd === "rebuild" && isGateDir(resolvedDir)) {
				const subs = gateSubRuns(resolvedDir).filter((d) => existsSync(join(d, "run.json")));
				if (!subs.length) throw new Error(`${runDir}: gate directory has no sub-runs with run.json under runs/`);
				const first = new Map<TaskSetKey, string>();
				const rerun = new Map<TaskSetKey, string>();
				const retry = new Map<TaskSetKey, string[]>();
				let gateDecisionPath: string | undefined = decisionFlag ? resolve(decisionFlag) : undefined;
				const subOut = out ?? "rebuilt";
				for (const sub of subs) {
					const dPath = decisionFlag ? resolve(decisionFlag) : pinnedDecisionPath(sub, ROOT);
					if (!gateDecisionPath) gateDecisionPath = dPath;
					summarizeRun(sub, loadDecision(dPath), { baselineRun, out: subOut, decisionPath: dPath, referenceRuns });
					writeReport(sub, { treatment: opt(flags, "treatment"), decisionPath: dPath, baselineRun, referenceRuns, out: `${subOut}-report` });
					const name = basename(sub);
					for (const ts of KNOWN_TASK_SETS) {
						if (name === ts || name === `first-${ts}` || name.endsWith(`-first-${ts}`)) first.set(ts, sub);
						else if (name === `rerun-${ts}` || name.endsWith(`-rerun-${ts}`)) rerun.set(ts, sub);
						else if (name === `retry-${ts}` || name.startsWith(`retry-${ts}-`) || name.includes(`-retry-${ts}`)) retry.set(ts, [...(retry.get(ts) ?? []), sub]);
					}
				}
				if (first.size && gateDecisionPath) {
					const stopped: string[] = [];
					let startMeta: Record<string, unknown> = {};
					if (existsSync(join(resolvedDir, "start.json"))) {
						try {
							startMeta = readJson<Record<string, unknown>>(join(resolvedDir, "start.json"));
						} catch {}
					}
					if (existsSync(join(resolvedDir, "early-stop.json"))) {
						try {
							const es = readJson<Record<string, unknown>>(join(resolvedDir, "early-stop.json"));
							const reason = typeof es.reason === "string" ? es.reason : typeof es.why === "string" ? es.why : JSON.stringify(es);
							stopped.push(`early-stop: ${reason}`);
						} catch {
							stopped.push("early-stop.json present");
						}
					}
					if (!existsSync(join(resolvedDir, "end.json")) && !stopped.length) {
						stopped.push("gate did not finish (no end.json)");
					}
					if (existsSync(join(resolvedDir, "reading.json"))) {
						try {
							const prev = readJson<{ stopped?: unknown }>(join(resolvedDir, "reading.json"));
							if (Array.isArray(prev.stopped)) {
								for (const s of prev.stopped) if (typeof s === "string" && !stopped.includes(s)) stopped.push(s);
							}
						} catch {}
					}
					const startSets = Array.isArray(startMeta.taskSets) && startMeta.taskSets.every((x) => (KNOWN_TASK_SETS as readonly string[]).includes(String(x))) ? (startMeta.taskSets as TaskSetKey[]) : undefined;
					const taskSets = opt(flags, "sets") === "given" ? [...first.keys()] : (startSets ?? GATE_SETS);
					const g = readGate({
						first,
						rerun,
						retry,
						stopped,
						decision: loadDecision(gateDecisionPath),
						decisionSha256: sha256File(gateDecisionPath),
						benchRoot: ROOT,
						baselineArm: opt(flags, "baseline-arm") ?? (typeof startMeta.baselineArm === "string" ? startMeta.baselineArm : "reference"),
						candidateArm: opt(flags, "candidate-arm") ?? (typeof startMeta.candidateArm === "string" ? startMeta.candidateArm : "candidate"),
						taskSets,
					});
					const readingBase = join(resolvedDir, out ? `reading-${out}` : "reading-rebuilt");
					writeFileSync(`${readingBase}.md`, gateMarkdown(g));
					writeFileSync(`${readingBase}.json`, `${JSON.stringify(g, (_k, v) => (v instanceof Map ? Object.fromEntries(v) : Number.isNaN(v) ? null : v), 2)}\n`);
					console.log(`rebuilt ${subs.length} gate sub-run(s) and wrote ${readingBase}.md / .json (verdict: ${g.verdict})`);
				} else {
					console.log(`rebuilt ${subs.length} gate sub-run(s) under ${resolvedDir}/runs/`);
				}
				break;
			}
			// Review R3: the decision the run pinned (run.json) unless --decision names another; the run's own summary.md
			// and report.md are written once, under that decision, and any other reading goes to --out <name>.
			const decisionPath = decisionFlag ? resolve(decisionFlag) : pinnedDecisionPath(resolvedDir, ROOT);
			console.error(`decision: ${decisionPath}${decisionFlag ? "" : " (the one the run pinned)"}`);
			if (cmd !== "report") {
				const { markdown } = summarizeRun(resolvedDir, loadDecision(decisionPath), { baselineRun, out, decisionPath, referenceRuns });
				if (out) console.log(`wrote ${join(runDir, `${out}.md`)}, ${out}.json, and ${out}.probes.jsonl (summary.md, summary.json and probes.jsonl untouched)`);
				else if (cmd === "summarize") console.log(markdown);
				else console.log(`wrote ${join(runDir, "summary.md")}, summary.json, probes.jsonl`);
			}
			if (cmd !== "summarize") {
				const r = writeReport(runDir, { treatment: opt(flags, "treatment"), decisionPath, baselineRun, referenceRuns, out: out === undefined ? undefined : cmd === "rebuild" ? `${out}-report` : out });
				console.log(`wrote ${join(runDir, r.file)} and its .json; ship gate (${r.treatment}): ${r.gate.verdict}`);
				if (r.contingency) console.log(`contingency: ${r.contingency.note}`);
			}
			break;
		}
		case "finalize-run": {
			const runDir = pos[0];
			if (!runDir) throw new Error("usage: finalize-run <run-dir> [--archive-dir <dir>]... [--decision <file>] [--reference-runs <dir>]");
			const resolvedDir = resolve(runDir);
			const archiveDirs: string[] = [];
			for (let i = 0; i < argvAll.length; i++) {
				if (argvAll[i] === "--archive-dir" && argvAll[i + 1] !== undefined) archiveDirs.push(resolve(argvAll[i + 1]));
				else if (argvAll[i].startsWith("--archive-dir=")) archiveDirs.push(resolve(argvAll[i].slice("--archive-dir=".length)));
			}
			const referenceRuns = opt(flags, "reference-runs") ? resolve(opt(flags, "reference-runs")!) : undefined;
			const res = finalizeRun(resolvedDir, {
				archiveDirs,
				decisionPath: decisionFlag ? resolve(decisionFlag) : undefined,
				referenceRuns,
				benchRoot: ROOT,
			});
			if (res.historyDir) console.log(`archived ${res.moved.length} pre-resume file(s) to ${res.historyDir}: ${res.moved.join(", ")}`);
			console.log(`wrote canonical ${join(resolvedDir, "summary.md")}, summary.json, probes.jsonl (${res.probeRows} rows), and attempt-ledger.json (${res.ledger.finalValidUnits}/${res.ledger.scheduledUnits} valid, ${res.ledger.totalAttempts} total attempts, ${res.ledger.archivedInvalidAttempts} archived invalid totaling $${res.ledger.archivedBilledUsd.toFixed(6)})`);
			break;
		}
		case "relib": {
			const runDir = pos[0];
			const out = opt(flags, "out");
			const decisionFile = opt(flags, "decision");
			if (!runDir || !out || !decisionFile) throw new Error("usage: relib <run> --decision <file> --out <name>");
			const r = relibRun(resolve(runDir), loadDecision(resolve(decisionFile)), out);
			console.log(r.md);
			console.log(`wrote ${join(runDir, `${out}.md`)} and ${out}.json`);
			if (r.mismatches) {
				console.error(`relib: the ${r.rule} rule, which the run used, does not reproduce ${r.mismatches} stored lib result(s); see ${out}.md`);
				process.exitCode = 1;
			}
			break;
		}
		case "scan": {
			const runDir = pos[0];
			const out = opt(flags, "out");
			if (!runDir || !out) throw new Error("usage: scan <run> --out <name>");
			const r = scanRun(resolve(runDir), out);
			console.log(r.md);
			console.log(`wrote ${join(runDir, `${out}.md`)} and ${out}.json`);
			break;
		}
		case "estimate": {
			const profile = loadProfile(profilePath, ROOT);
			console.log(
				estimate({
					arms: loadArms(profile.paths.arms),
					models: loadModels(profile.paths.models),
					armIds: str(flags, "arms", profile.armIds.join(",")).split(","),
					tasksetPath: profile.paths.taskset,
					measurementsPath: resolve(str(flags, "measurements", join(dirname(profile.paths.taskset), "measurements.json"))),
					sessions: str(flags, "sessions", profile.sessions),
					secondsPerRequest: Number(str(flags, "seconds-per-request", "6")),
					cacheHit: Number(str(flags, "cache-hit", "0.85")),
					fixedFillerSteps: profile.fixedFillerSteps,
					fixedPreReplantSteps: profile.fixedPreReplantSteps,
					fixedPostReplantSteps: profile.fixedPostReplantSteps,
					minFillerEvents: profile.minFillerEvents,
				}),
			);
			break;
		}
		case "check": {
			const profile = loadProfile(profilePath, ROOT);
			const models = loadModels(profile.paths.models);
			const arms = loadArms(profile.paths.arms);
			loadDecision(profile.paths.decision);
			const engineFlag = opt(flags, "engine");
			const enginePath = engineFlag ? resolve(engineFlag) : undefined;
			const selected = profile.armIds.flatMap((id) => arms.arms.filter((a) => a.id === id));
			const usesEngine = selected.some((a) => a.engine && !a.engine.builtin);
			const agentNames = [...new Set(selected.map((a) => a.agent ?? "stock"))];
			const charged = paidRun(profile, models);
			console.log(`profile ${profile.name} (${charged.paid ? "paid" : "free"}: ${charged.why}): arms ${profile.armIds.join(", ")}, sessions ${profile.sessions}`);
			for (const n of agentNames) console.log(`agent ${n}: ${agentRoots[n] ? (existsSync(agentRoots[n]) ? piCli(agentRoots[n]) : `${agentRoots[n]} MISSING`) : "no checkout given (--agent " + n + "=<dir>)"}`);
			const pins = checkPins({
				paid: charged.paid,
				benchRoot: ROOT,
				files: [profilePath, profile.paths.arms, profile.paths.models, profile.paths.decision, profile.paths.taskset, ...(profile.paths.criteria ? [profile.paths.criteria] : [])],
				agents: agentNames.flatMap((n) => (agentRoots[n] ? [{ name: n, root: agentRoots[n], commit: profile.agents[n]?.commit ?? null }] : [])),
				usesEngine,
				engineSha256: profile.engine.sha256,
				engineActualSha256: enginePath && existsSync(enginePath) ? sha256File(enginePath) : undefined,
				tasksetSha256: profile.taskset.sha256,
				tasksetActualSha256: sha256(readFileSync(profile.paths.taskset)),
				decisionSha256: profile.decisionSha256,
				decisionActualSha256: sha256File(profile.paths.decision),
				criteriaSha256: profile.criteria?.sha256,
				criteriaActualSha256: profile.paths.criteria && existsSync(profile.paths.criteria) ? sha256File(profile.paths.criteria) : undefined,
			});
			for (const n of agentNames) console.log(`agent ${n} commit: ${pins.agents[n]?.commit ?? "unknown"} (pinned ${profile.agents[n]?.commit ?? "not yet"})`);
			for (const n of agentNames.filter((x) => agentRoots[x])) {
				const v = verifyBuild(agentRoots[n], profile.agents[n]?.commit ?? null);
				console.log(`agent ${n} build: ${v.problems.length ? `NOT OK (${v.problems.join("; ")})` : `bench build of ${v.record!.commit}, tree sha256 ${v.record!.tree.sha256.slice(0, 12)} unchanged`}`);
				if (v.problems.length && charged.paid) process.exitCode = 1;
			}
			if (usesEngine) console.log(`engine: ${enginePath ?? "not given (--engine)"} (pinned ${profile.engine.sha256 ?? "not yet"})`);
			if (profile.criteria) console.log(`criteria: ${profile.criteria.path} (pinned ${profile.criteria.sha256.slice(0, 12)}, ${profile.paths.criteria && existsSync(profile.paths.criteria) ? (sha256File(profile.paths.criteria) === profile.criteria.sha256 ? "matches" : "DIFFERS") : "MISSING"})`);
			console.log(`this repository: ${pins.bench ? `${pins.bench.commit}, ${pins.bench.changes.length} uncommitted change(s)` : "not a git checkout"}`);
			const missing = checkEnv(models);
			console.log(`models config ${models.name}: ${missing.length ? `missing env ${missing.join(", ")}` : "env ok"}; billing ${models.billing ? `OpenRouter, provider pinned to ${models.billing.provider}` : "none (Pi-computed cost)"}`);
			for (const id of profile.armIds) {
				const a = arms.arms.find((x) => x.id === id);
				const role = a ? models.roles[a.modelRole] : undefined;
				if (!a) console.log(`arm ${id}: NOT IN ${profile.arms}`);
				else console.log(`arm ${a.id}: ${a.label}; agent ${a.agent ?? "stock"}; role ${a.modelRole} -> ${role ? `${role.provider}/${role.model} thinking ${role.thinking ?? "off"}` : "UNDEFINED"}; planning window ${planningWindow(a, models) ?? "?"}`);
			}
			console.log(pins.ok ? "pins: ok" : `pins: NOT OK\n  - ${pins.problems.join("\n  - ")}`);
			if (!pins.ok) process.exitCode = 1;
			const iso = checkIsolation();
			console.log(iso.problems.length ? `isolation: NOT AVAILABLE\n  - ${iso.problems.join("\n  - ")}` : `isolation: ok (${iso.info.bwrap?.version}${iso.info.apparmorProfile ? `, AppArmor profile sha256 ${iso.info.apparmorProfile.sha256.slice(0, 12)}` : ", no AppArmor profile needed here"})`);
			if (iso.problems.length) process.exitCode = 1;
			break;
		}
		case "build": {
			const profile = loadProfile(profilePath, ROOT);
			const out = opt(flags, "out");
			if (!out) throw new Error("usage: build --profile <file> --out <dir> [--source <name>=<git repo>]... [--commit <name>=<sha>]...");
			const many = (name: string) =>
				Object.fromEntries(
					argvAll.flatMap((x, i) => {
						if (x !== `--${name}`) return [];
						const v = argvAll[i + 1] ?? "";
						const at = v.indexOf("=");
						if (at <= 0) throw new Error(`--${name} needs <name>=<value>: ${v}`);
						return [[v.slice(0, at), v.slice(at + 1)]];
					}),
				) as Record<string, string>;
			const sources = many("source");
			const commits = many("commit");
			const arms = loadArms(profile.paths.arms);
			const names = [...new Set(profile.armIds.flatMap((id) => arms.arms.filter((x) => x.id === id).map((x) => x.agent ?? "stock")))];
			const bench = gitState(ROOT, true);
			for (const n of names) {
				const spec = profile.agents[n];
				if (!spec?.build) throw new Error(`profile ${profile.name}: agents.${n}.build says how to build it ("pi-release" with a version, or "git")`);
				if (commits[n] && (paidRun(profile, loadModels(profile.paths.models)).paid || spec.commit)) throw new Error(`--commit ${n}: only for a profile that is not paid and pins no commit for ${n}`);
				const commit = spec.commit ?? commits[n];
				if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`agent ${n}: no full commit to build (the profile pins none; a dry run gives --commit ${n}=<sha>)`);
				const dir = resolve(out, `${n}-${commit.slice(0, 12)}`);
				console.log(`building agent ${n} at ${commit} into ${dir}`);
				const r = buildAgent({ benchRoot: ROOT, name: n, commit, build: spec.build, source: sources[n] ? resolve(sources[n]) : undefined, dir, benchCommit: bench?.commit });
				const v = verifyBuild(dir, commit);
				if (v.problems.length) throw new Error(v.problems.join("; "));
				console.log(`agent ${n}: built ${r.commit}, tree sha256 ${r.tree.sha256} (${r.tree.files} files); pass --agent ${n}=${dir}`);
			}
			break;
		}
		case "gate": {
			runGateCli(process.argv.slice(3), ROOT);
			break;
		}
		case "pack": {
			// Repeated flags: --map, --forbid, and --supplement may be given several times.
			const argv = process.argv.slice(3);
			const many = (name: string) => argv.flatMap((x, i) => (x === `--${name}` && argv[i + 1] !== undefined ? [argv[i + 1]] : []));
			const map = many("map").map((m): [string, string] => {
				const at = m.lastIndexOf("=");
				if (at <= 0) throw new Error(`--map needs <from>=<to>: ${m}`);
				return [m.slice(0, at), m.slice(at + 1)];
			});
			const supplements: SupplementSpec[] = many("supplement").map((s) => {
				const at = s.indexOf("=");
				if (at < 0) return { path: resolve(s) };
				if (at === 0 || at === s.length - 1) throw new Error(`--supplement needs <dir> or <dir>=<dest>: ${s}`);
				return { path: resolve(s.slice(0, at)), dest: s.slice(at + 1) };
			});
			const out = opt(flags, "out");
			const name = opt(flags, "name");
			const runs = argv.filter((x, i) => !x.startsWith("--") && !(argv[i - 1] ?? "").startsWith("--"));
			if (!out || !name || (!runs.length && !supplements.length)) throw new Error("usage: pack --out <dir> --name <name> [--map <from>=<to>]... [--forbid <text>]... [--redact <rules.json>] [--supplement <dir>[=<dest>]]... [<run>...]");
			const redactFile = opt(flags, "redact");
			const redact = redactFile ? (JSON.parse(readFileSync(resolve(redactFile), "utf8")) as RedactRule[]) : [];
			const user = opt(flags, "user");
			const r = packRuns({ runs: runs.map((x) => resolve(x)), supplements, out: resolve(out), name, map, forbid: many("forbid"), redact, ...(user !== undefined ? { user } : {}) });
			if (!r.ok) {
				console.error(`NOT packed: ${r.findings.length} finding(s) in ${r.files} files`);
				for (const f of r.findings.slice(0, 50)) console.error(`  ${f.file}: ${f.what}: ${f.sample}`);
				process.exitCode = 1;
			} else console.log(`${r.tarball}: ${r.bytes} bytes, sha256 ${r.sha256}, ${r.files} files; replacements ${map.map(([, to], i) => `${to} ${r.replacements[i]}`).join(", ")}`);
			break;
		}
		default:
			console.log("usage: node src/cli.ts <run|summarize|finalize-run|report|rebuild|estimate|check|pack> [flags]\n  see the header of src/cli.ts and README.md");
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`penpi-bench: ${error instanceof Error ? error.message : error}`);
		process.exit(1);
	});
}
