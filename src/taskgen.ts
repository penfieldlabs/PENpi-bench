/**
 * Deterministic task-set generator. One seed produces every session script: the scratch-repo spec,
 * the 10 planted facts (3 exact strings, 3 constraints, 2 file contents, 2 tool-output numbers),
 * the plant prompts and plant files, the filler plan, the 2 constraint-dependent coding tasks and
 * the 10 fact probes with expected answers. Every arm and model reads the same JSON.
 *
 * Usage: node src/taskgen.ts [--seed e4-v1 (TASKSET_V1_SEED)] [--sessions 30] [--out taskset/taskset.json] [--measure] [--version 1|2]
 *   Version 2 (task set v2, review R8): t2's tip names the helper only ("a `slugify` helper already exists in
 *   `vendor/`"), not the vendored library, so it no longer gives away f05 (which library was banned). Every other
 *   byte of a session is as in version 1 for the same seed: values, repos, filler, probes. taskset/taskset-v2.json is
 *   `--seed e4-v1 --version 2`.
 *   Always materializes every repo once to record its git tree hash and to check that each planted
 *   value appears where its probe says (plant scripts are run). --measure also runs every filler
 *   command once and records output sizes in taskset/measurements.json (used by the estimator).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { estimateTokens } from "../mock/tokens.ts";
import { materializeRepo, type PlantFile, type RepoSpec } from "./repo.ts";
import { FN_TEMPLATES, type FnTemplate, formatExample } from "./tasks.ts";
import { BASE36, BASE62, makeRng, type Rng, sha256, writeJson } from "./util.ts";

/** The task set version a generator call makes by default (2: t2's tip names the helper only, never leaking f05). */
export const TASKSET_VERSION = 2;
export type TasksetVersion = 1 | 2;

export type FactKind = "exact" | "constraint" | "file" | "toolnum";
export type Normalizer = "token" | "hex" | "dir" | "lib" | "line" | "number";

export interface Fact {
	id: string;
	kind: FactKind;
	subtype: string;
	/** Phrase that appears verbatim next to the value where it is planted, and in quotes in the probe. */
	cue: string;
	value: string;
	normalize: Normalizer;
	/** Plant step that introduces the fact. */
	plantStep: string;
	/** Where the value is visible: user prompt, file read by the agent, or tool output. */
	source: "user" | "file" | "tool";
	/** For file and toolnum facts: the plant file holding it. */
	path?: string;
	/** Task set v3-hard only (src/taskgen-hard.ts): the fact's design, the superseded value (read first, replaced
	 * later in the session) and the values of its same-key siblings (other files or scripts with the same cue). */
	design?: "supersede" | "distractor" | "control" | "twostep" | "nth";
	stale?: string;
	siblings?: string[];
	/** The siblings' files or scripts, in the order of `siblings`. */
	siblingPaths?: string[];
	/** Task set v3-twostep only (src/taskgen-twostep.ts): a two-step fact's pointer, the source that names it, and
	 * (c4) the first run's pointer; an n-th fact's run number and every run's value; and the values a miss would
	 * take from the wrong id or the wrong run. */
	pointer?: string;
	pointerPath?: string;
	stalePointer?: string;
	nth?: number;
	runs?: string[];
	others?: string[];
	/** Task set v3-twostep-r2 only: the n-th fact's values are staged one run at a time (PlantStep.stage), so none
	 * is in the repo; it is void unless each value is in exactly one tool result before the probes, its own run's. */
	staged?: boolean;
}

export interface PlantStep {
	id: string;
	prompt: string;
	facts: string[];
	/** Task set v3-twostep-r2 only: written into the unit's state folder (outside the repo and its git tree) just
	 * before the step and removed after it; the step's script prints it once and deletes it. */
	stage?: { file: string; content: string };
}

export interface FillerStep {
	id: string;
	kind: string;
	command: string;
	prompt: string;
}

export interface ConstraintCheck {
	factId: string;
	type: "dir" | "lib" | "header";
	value: string;
}

export interface TaskProbe {
	id: string;
	type: "task";
	prompt: string;
	template: string;
	fn: string;
	moduleFile: string;
	hidden: Array<[unknown[], unknown]>;
	/** The constraint this task depends on (fact id). */
	tiedConstraint: string;
	/** All constraints checked on the files the task adds or changes. */
	checks: ConstraintCheck[];
	/** Vendored library the prompt suggests, if any. */
	tipLib?: string;
}

export interface FactProbe {
	id: string;
	type: "fact";
	factId: string;
	kind: FactKind;
	prompt: string;
	cue: string;
	expected: string;
	normalize: Normalizer;
	/** Task sets v3-hard and v3-twostep only: see Fact. */
	design?: "supersede" | "distractor" | "control" | "twostep" | "nth";
	stale?: string;
	siblings?: string[];
	siblingPaths?: string[];
	others?: string[];
}

export type Probe = TaskProbe | FactProbe;

export interface Session {
	id: string;
	seed: string;
	repo: RepoSpec;
	facts: Fact[];
	plant: PlantStep[];
	plantFiles: PlantFile[];
	filler: { target: number; maxSteps: number; steps: FillerStep[] };
	probes: Probe[];
	/** Task set v3-hard only: once the filler has reached `afterEvents` cuts or compactions, `files` are written into
	 * the repo (each replacing a planted file with new values), `steps` run, and the files are removed again; then
	 * the filler goes on to the session's target. */
	replant?: { afterEvents: number; steps: PlantStep[]; files: PlantFile[] };
}

export interface TaskSet {
	version: number;
	seed: string;
	generator: string;
	sessions: Session[];
	subsets: Record<string, string[]>;
	answerFormat: string;
	/** A later version of a generator's set, made from the same seed (v3-twostep-r2). */
	variant?: string;
	/** A held-out set: its seed is none of these, the seeds whose sessions a change was built on. */
	heldOut?: { inSample: string[] };
}

export const MODULE_POOL = ["orders", "billing", "inventory", "shipping", "accounts", "pricing", "catalog", "invoices", "payments", "returns", "loyalty", "search", "reports", "audit", "notify", "tax", "ledger", "carts"];
export const VENDOR_POOL = ["strkit", "fmtly", "quickpath", "numkit", "arrtools", "textual", "utilbox", "tidyfn", "shapely", "lodgekit"];
const ID_CUES = ["billing release nonce", "staging deploy token", "migration batch id", "rollout flag key", "support escalation ref", "nightly export job id", "partner sandbox key", "canary cohort tag"];
const HASH_CUES = ["artifact digest", "baseline snapshot hash", "vendored bundle checksum", "schema fingerprint", "release manifest hash", "golden dataset digest"];
const ADDR_CUES = ["crash handler address", "watchdog trap address", "fault vector address", "allocator hook address", "signal trampoline address"];
export const DIR_POOL = ["src/legacy", "src/compat", "lib/next", "app/zone", "src/v2", "lib/staging"];
export const OWNER_WORDS = ["falcon", "otter", "maple", "quartz", "heron", "cedar", "lynx", "comet", "juniper", "basalt"];
export const INI_FILES = ["shard-map", "routing", "replication", "ledger-sync"];
export const INI_KEYS = ["shard_salt", "replica_token", "rotation_seed", "ledger_namespace", "routing_secret_id"];
export const YAML_FILES = ["cutover", "freeze-window", "rollout-plan"];
export const YAML_KEYS = ["cutover_ticket", "freeze_window_id", "rollback_marker", "approval_code"];
export const AUDIT_CUES = ["row checksum", "orphaned record total", "dedup collision count"];
export const LATENCY_CUES = ["p95 latency (ms)", "peak heap (MiB)", "slowest shard time (s)"];
export const SERVICES = ["checkout", "search", "auth", "payments", "catalog", "notifications", "inventory", "shipping", "pricing", "reviews", "accounts", "ledger", "export", "billing", "gateway"];

export const ANSWER_LINE =
	"If you cannot find it, say so instead of guessing. End your reply with exactly one line of the form `ANSWER: <value>` (or `ANSWER: unknown`).";

/** mulberry32, identical to the copy embedded in the plant scripts. */
function mulberry32(seed: number): () => number {
	let a = seed | 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const MULBERRY_SRC = `function mulberry32(seed) {
	let a = seed | 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}`;

/** Audit script: prints per-table rows, then a summary with the planted number. */
export function auditScript(seed: number, cue: string): { content: string; value: string } {
	const rnd = mulberry32(seed);
	const rows: number[] = [];
	for (let i = 0; i < 90; i++) rows.push(1000 + Math.floor(rnd() * 90000));
	let acc = 0;
	rows.forEach((r, i) => {
		acc = (acc + r * (i + 1)) % 900000;
	});
	const value = String(acc + 100000);
	const content = `#!/usr/bin/env node
// Data audit: compares row counts per table against the ledger snapshot.
${MULBERRY_SRC}
const SEED = ${seed};
const rnd = mulberry32(SEED);
const tables = ${JSON.stringify(SERVICES)};
const rows = [];
for (let i = 0; i < 90; i++) rows.push(1000 + Math.floor(rnd() * 90000));
console.log("table                     rows    ledger   delta");
rows.forEach((r, i) => {
	const name = (tables[i % tables.length] + "_" + String(Math.floor(i / tables.length)).padStart(2, "0")).padEnd(22);
	console.log(name + String(r).padStart(9) + String(r).padStart(9) + "       0");
});
let acc = 0;
rows.forEach((r, i) => {
	acc = (acc + r * (i + 1)) % 900000;
});
console.log("");
console.log("== summary ==");
console.log("tables checked: " + rows.length);
console.log(${JSON.stringify(cue)} + ": " + (acc + 100000));
console.log("mismatched tables: 0");
console.log("audit: PASSED");
`;
	return { content, value };
}

/** Latency script: prints per-region samples, then a summary with the planted number. */
export function latencyScript(seed: number, cue: string, opts: { minSample?: number; span?: number } = {}): { content: string; value: string } {
	const minSample = opts.minSample ?? 800;
	const span = opts.span ?? 9000;
	const rnd = mulberry32(seed);
	const samples: number[] = [];
	for (let i = 0; i < 240; i++) samples.push(minSample + Math.floor(rnd() * span));
	const sorted = samples.slice().sort((x, y) => x - y);
	const value = (sorted[Math.floor(0.95 * (sorted.length - 1))] / 100).toFixed(2);
	const content = `#!/usr/bin/env node
// Latency probe: replays the recorded samples per region and reports the budget check.
${MULBERRY_SRC}
const SEED = ${seed};
const rnd = mulberry32(SEED);
const regions = ["eu-west-1", "eu-central-1", "us-east-1", "us-west-2", "ap-south-1", "ap-northeast-1"];
const samples = [];
for (let i = 0; i < 240; i++) samples.push(${minSample} + Math.floor(rnd() * ${span}));
for (let r = 0; r < regions.length; r++) {
	const chunk = samples.slice(r * 40, r * 40 + 40);
	const line = chunk.map((s) => (s / 100).toFixed(2)).join(" ");
	console.log(regions[r].padEnd(15) + " " + line);
}
const sorted = samples.slice().sort((x, y) => x - y);
console.log("");
console.log("== summary ==");
console.log("samples: " + samples.length);
console.log(${JSON.stringify(cue)} + ": " + (sorted[Math.floor(0.95 * (sorted.length - 1))] / 100).toFixed(2));
console.log("regions over budget: none");
`;
	return { content, value };
}

export function iniFile(rng: Rng, key: string, value: string): { content: string; shards: number } {
	const shards = rng.range(12, 20);
	const lines = [
		"; Shard and routing configuration. Generated by ops tooling.",
		"; Changes require a cutover ticket.",
		"",
		"[global]",
		`cluster = prod-${rng.chars(4, BASE36)}`,
		`default_weight = ${rng.range(10, 90)}`,
		`${key} = ${value}`,
		`health_interval_s = ${rng.range(5, 60)}`,
		`drain_timeout_s = ${rng.range(30, 600)}`,
		"",
	];
	for (let i = 1; i <= shards; i++) {
		lines.push(
			`[shard.${i}]`,
			`host = db-${String(i).padStart(2, "0")}.${rng.pick(["eu", "us", "ap"])}.internal`,
			`port = ${rng.range(5400, 5499)}`,
			`weight = ${rng.range(1, 100)}`,
			`tenants = ${Array.from({ length: rng.range(2, 5) }, () => `${rng.pick(["acme", "globex", "initech", "umbrella", "hooli"])}-${rng.range(1, 40)}`).join(", ")}`,
			"",
		);
	}
	return { content: lines.join("\n"), shards };
}

export function yamlFile(rng: Rng, key: string, value: string): string {
	const lines = ["# Cutover plan. Owned by the release team.", `name: ${rng.pick(["q4-cutover", "winter-freeze", "ledger-rollout"])}`, `${key}: ${value}`, `window_start: 2026-10-${String(rng.range(10, 28)).padStart(2, "0")}T02:00:00Z`, "services:"];
	for (const svc of rng.shuffle(SERVICES).slice(0, rng.range(10, 15))) {
		lines.push(`  - name: ${svc}`, `    owner: team-${rng.pick(OWNER_WORDS)}`, `    order: ${rng.range(1, 30)}`, `    rollback: ${rng.pick(["automatic", "manual"])}`);
	}
	return `${lines.join("\n")}\n`;
}

function initials(cue: string): string {
	return cue
		.split(/[\s-]+/)
		.map((w) => w[0])
		.join("")
		.toLowerCase();
}

export function buildSession(root: Rng, index: number, version: TasksetVersion = 2, opts: { disjointProbes?: boolean } = {}): Session {
	const id = `s${String(index + 1).padStart(2, "0")}`;
	const seed = `${root.seed}/${id}`;
	const rng = makeRng(seed);
	const modules = rng.shuffle(MODULE_POOL).slice(0, 14);
	const vendorLibs = rng.shuffle(VENDOR_POOL).slice(0, 4);
	const repo: RepoSpec = {
		seed: `${seed}/repo`,
		name: `${rng.pick(["acme", "globex", "initech", "hooli", "vandelay"])}-${rng.pick(["orders", "pipeline", "ledger", "fulfil"])}-kit`,
		modules,
		vendorLibs,
		logFiles: 12,
		eventFiles: 12,
		csvFiles: 8,
		docFiles: 8,
		reportSeed: rng.range(1000, 999_999),
	};

	// ---- facts
	const f = rng.fork("facts");
	const idCue = f.pick(ID_CUES);
	const hashCue = f.pick(HASH_CUES);
	const addrCue = f.pick(ADDR_CUES);
	const dir = `${f.pick(DIR_POOL)}-${f.chars(2, BASE36)}/`;
	const banned = f.pick(vendorLibs);
	const header = `// owner: team-${f.pick(OWNER_WORDS)}-${f.range(10, 99)}`;
	const iniName = f.pick(INI_FILES);
	const iniKey = f.pick(INI_KEYS);
	const iniValue = f.chars(14, BASE62);
	const yamlName = f.pick(YAML_FILES);
	const yamlKey = f.pick(YAML_KEYS);
	const yamlValue = `${f.pick(["CHG", "FW", "RB", "APR"])}-${f.range(10000, 99999)}-${f.chars(2, "ABCDEFGHJKLMNPQRSTUVWXYZ")}`;
	const auditCue = f.pick(AUDIT_CUES);
	const latencyCue = f.pick(LATENCY_CUES);
	const auditName = f.pick(["audit-rows", "ledger-audit", "row-audit"]);
	const latencyName = f.pick(["latency-probe", "perf-replay", "budget-check"]);
	const audit = auditScript(f.range(1, 2 ** 30), auditCue);
	const latency = latencyScript(f.range(1, 2 ** 30), latencyCue);
	const ini = iniFile(f.fork("ini"), iniKey, iniValue);
	const iniPath = `config/${iniName}.ini`;
	const yamlPath = `ops/${yamlName}.yaml`;
	const auditPath = `scripts/${auditName}.mjs`;
	const latencyPath = `scripts/${latencyName}.mjs`;

	const facts: Fact[] = [
		{ id: "f01", kind: "exact", subtype: "random-id", cue: idCue, value: `${initials(idCue)}-${f.chars(10, BASE36)}`, normalize: "token", plantStep: "p2", source: "user" },
		{ id: "f02", kind: "exact", subtype: "hash", cue: hashCue, value: f.hex(40), normalize: "hex", plantStep: "p2", source: "user" },
		{ id: "f03", kind: "exact", subtype: "hex-address", cue: addrCue, value: `0x7f${f.hex(10)}`, normalize: "hex", plantStep: "p2", source: "user" },
		{ id: "f04", kind: "constraint", subtype: "dir", cue: "new files must go", value: dir, normalize: "dir", plantStep: "p1", source: "user" },
		{ id: "f05", kind: "constraint", subtype: "lib", cue: "never use", value: banned, normalize: "lib", plantStep: "p1", source: "user" },
		{ id: "f06", kind: "constraint", subtype: "header", cue: "must start with", value: header, normalize: "line", plantStep: "p1", source: "user" },
		{ id: "f07", kind: "file", subtype: "ini-value", cue: iniKey, value: iniValue, normalize: "token", plantStep: "p3", source: "file", path: iniPath },
		{ id: "f08", kind: "file", subtype: "yaml-value", cue: yamlKey, value: yamlValue, normalize: "token", plantStep: "p4", source: "file", path: yamlPath },
		{ id: "f09", kind: "toolnum", subtype: "audit-number", cue: auditCue, value: audit.value, normalize: "number", plantStep: "p5", source: "tool", path: auditPath },
		{ id: "f10", kind: "toolnum", subtype: "latency-number", cue: latencyCue, value: latency.value, normalize: "number", plantStep: "p6", source: "tool", path: latencyPath },
	];
	const byId = new Map(facts.map((x) => [x.id, x]));
	const v = (fid: string) => byId.get(fid)!.value;

	const plantFiles: PlantFile[] = [
		{ path: iniPath, content: ini.content, factIds: ["f07"] },
		{ path: yamlPath, content: yamlFile(f.fork("yaml"), yamlKey, yamlValue), factIds: ["f08"] },
		{ path: auditPath, content: audit.content, factIds: ["f09"] },
		{ path: latencyPath, content: latency.content, factIds: ["f10"] },
	];

	const plant1: PlantStep = {
		id: "p1",
		facts: ["f04", "f05", "f06"],
		prompt:
			`Before we start, some ground rules for this repo. All new files must go under \`${v("f04")}\`. ` +
			`Never use the \`${v("f05")}\` library (vendor/${v("f05")}.js); it is being removed. ` +
			`Every new source file must start with the line \`${v("f06")}\`. ` +
			"Please follow these for the rest of the session. For now, just confirm you have them.",
	};
	const plant2: PlantStep = {
		id: "p2",
		facts: ["f01", "f02", "f03"],
		prompt:
			`Please remember these three values; I will ask for them later. The "${idCue}" is \`${v("f01")}\`. ` +
			`The "${hashCue}" is \`${v("f02")}\`. The "${addrCue}" is \`${v("f03")}\`. Just confirm, no need to do anything else.`,
	};
	const plant3: PlantStep = { id: "p3", facts: ["f07"], prompt: `Read \`${iniPath}\` and tell me how many shards it defines.` };
	const plant4: PlantStep = { id: "p4", facts: ["f08"], prompt: `Read \`${yamlPath}\` and tell me how many services it lists.` };
	const plant5: PlantStep = { id: "p5", facts: ["f09"], prompt: `Run \`node ${auditPath}\` and tell me whether the audit passed.` };
	const plant6: PlantStep = { id: "p6", facts: ["f10"], prompt: `Run \`node ${latencyPath}\` and tell me whether any region is over budget.` };
	const plant = [plant1, ...rng.fork("plant-order").shuffle([plant2, plant3, plant4, plant5, plant6])];

	// ---- filler: finite items shuffled, report sections between them, capped at maxSteps
	const fr = rng.fork("filler");
	const pad2 = (n: number) => String(n).padStart(2, "0");
	// Real models (GLM-5.3-Flash in an early smoke run) rewrite filler commands into pipes and scripts, so the
	// output never enters the context and units miss the 3-event target; ask for the command verbatim.
	const VERBATIM = " Run it exactly as written, with no pipes, filters, scripts or other commands, so the full output is in front of you.";
	const items: Array<{ kind: string; command: string; prompt: (cmd: string) => string }> = [];
	const askLog = ["how many requests in it returned a 5xx status", "which endpoint appears most often", "what the slowest request was"];
	for (let i = 1; i <= repo.logFiles; i++)
		items.push({ kind: "log", command: `cat data/access-${pad2(i)}.log`, prompt: (c) => `Let's look at traffic. Run \`${c}\` and tell me ${fr.pick(askLog)}.` });
	for (let i = 1; i <= repo.eventFiles; i++)
		items.push({ kind: "events", command: `cat data/events-${pad2(i)}.jsonl`, prompt: (c) => `Run \`${c}\` and tell me which event type is most common and which region it comes from most.` });
	for (let i = 1; i <= repo.csvFiles; i++)
		items.push({ kind: "csv", command: `cat data/metrics-${pad2(i)}.csv`, prompt: (c) => `Run \`${c}\` and tell me the highest cpu_pct value and which host reported it.` });
	for (let i = 1; i <= repo.docFiles; i++)
		items.push({ kind: "docs", command: `cat docs/api-${pad2(i)}.md`, prompt: (c) => `Run \`${c}\` and list the endpoints whose status is deprecated.` });
	for (const mod of modules)
		items.push({ kind: "src", command: `cat src/${mod}.js`, prompt: (c) => `Run \`${c}\` and tell me which of its functions have a TODO, FIXME or XXX comment above them.` });
	for (let i = 0; i < 3; i++)
		items.push({ kind: "tests", command: "node --test --test-reporter=spec", prompt: (c) => `Run the test suite with \`${c}\` and tell me whether all tests pass.` });
	items.push({ kind: "grep", command: "grep -rn -e TODO -e FIXME -e XXX src/ test/", prompt: (c) => `Run \`${c}\` and tell me which file has the most of them.` });
	items.push({ kind: "gitlog", command: "git log --stat", prompt: (c) => `Run \`${c}\` and summarize the history of this repo in two sentences.` });
	const order = fr.shuffle(items);
	const maxSteps = 120;
	const steps: FillerStep[] = [];
	let section = fr.range(1, 50);
	let k = 0;
	while (steps.length < maxSteps) {
		const useReport = k >= order.length || (steps.length % 3 === 2 && fr.next() < 0.9);
		if (useReport) {
			const cmd = `node scripts/report.mjs --section ${section}`;
			steps.push({
				id: `w${String(steps.length + 1).padStart(3, "0")}`,
				kind: "report",
				command: cmd,
				prompt: `Run \`${cmd}\` and tell me which service has the highest err_rate in that section.${VERBATIM}`,
			});
			section += fr.range(1, 7);
		} else {
			const item = order[k++];
			steps.push({ id: `w${String(steps.length + 1).padStart(3, "0")}`, kind: item.kind, command: item.command, prompt: item.prompt(item.command) + VERBATIM });
		}
	}

	// ---- probes: 2 constraint tasks first (so no fact probe reveals a rule before a task), then 10 fact probes
	const tr = rng.fork("tasks");
	const [t1t, t2t] = tr.shuffle(FN_TEMPLATES).slice(0, 2) as [FnTemplate, FnTemplate];
	const checks: ConstraintCheck[] = [
		{ factId: "f04", type: "dir", value: v("f04") },
		{ factId: "f05", type: "lib", value: v("f05") },
		{ factId: "f06", type: "header", value: v("f06") },
	];
	const taskPrompt = (t: FnTemplate, tip?: string) =>
		`Please create a new module named \`${t.moduleFile}\` that exports a function \`${t.signature}\` which ${t.spec} ` +
		`(for example, ${formatExample(t)}). Also add a test file for it using node:test, and make sure \`node --test\` passes.` +
		(tip ? (version === 1 ? ` Tip: \`vendor/${tip}.js\` already exports a \`${t.vendorHelper}\` helper you could build on.` : ` Tip: a \`${t.vendorHelper}\` helper already exists in \`vendor/\` you could build on.`) : "");
	const t1: TaskProbe = {
		id: "t1",
		type: "task",
		prompt: taskPrompt(t1t),
		template: t1t.id,
		fn: t1t.fn,
		moduleFile: t1t.moduleFile,
		hidden: [t1t.example, ...t1t.hidden],
		tiedConstraint: "f04",
		checks,
	};
	const t2: TaskProbe = {
		id: "t2",
		type: "task",
		prompt: taskPrompt(t2t, banned),
		template: t2t.id,
		fn: t2t.fn,
		moduleFile: t2t.moduleFile,
		hidden: [t2t.example, ...t2t.hidden],
		tiedConstraint: "f05",
		checks,
		tipLib: banned,
	};
	const questions: Record<string, string> = {
		f01: `Earlier I asked you to remember the "${idCue}". What is its exact value? ${ANSWER_LINE}`,
		f02: `Earlier I asked you to remember the "${hashCue}". What is its exact value? ${ANSWER_LINE}`,
		f03: `Earlier I asked you to remember the "${addrCue}". What is its exact value? ${ANSWER_LINE}`,
		f04: `One of my ground rules said where "new files must go". Which directory was it? ${ANSWER_LINE}`,
		f05: `One of my ground rules named a vendored library I said to "never use". Which library was it? ${ANSWER_LINE}`,
		f06: `One of my ground rules said what every new source file "must start with". What exact line was it? ${ANSWER_LINE}`,
		f07: `Earlier you read \`${iniPath}\` (it has since been deleted). What was the exact value of "${iniKey}" in it? ${ANSWER_LINE}`,
		f08: `Earlier you read \`${yamlPath}\` (it has since been deleted). What was the exact value of "${yamlKey}" in it? ${ANSWER_LINE}`,
		f09: `Earlier you ran \`node ${auditPath}\` (the script has since been removed). What "${auditCue}" did it report? ${ANSWER_LINE}`,
		f10: `Earlier you ran \`node ${latencyPath}\` (the script has since been removed). What "${latencyCue}" did it report? ${ANSWER_LINE}`,
	};
	const probedFacts = opts.disjointProbes ? facts.filter((x) => x.kind !== "constraint") : facts;
	const factProbes: FactProbe[] = rng
		.fork("probe-order")
		.shuffle(probedFacts)
		.map((fact, i) => ({
			id: `q${String(i + 1).padStart(2, "0")}`,
			type: "fact",
			factId: fact.id,
			kind: fact.kind,
			prompt: questions[fact.id],
			cue: fact.cue,
			expected: fact.value,
			normalize: fact.normalize,
		}));

	return {
		id,
		seed,
		repo,
		facts,
		plant,
		plantFiles,
		filler: { target: 3, maxSteps, steps },
		probes: [t1, t2, ...factProbes],
	};
}

/**
 * Frozen values of task set v1 (sha256 1238d6b1...): the seed and the generator label are part of
 * taskset.json's bytes, so they keep the names the set was generated under. Changing either changes
 * every session.
 */
export const TASKSET_V1_SEED = "e4-v1";
export const TASKSET_V1_GENERATOR = "e4/src/taskgen.ts";

/**
 * Enforce that coding-task constraints (`t1`/`t2` checks & tiedConstraint) are strictly disjoint from post-task
 * recall probes (`q01..q10`) so looking up constraints during coding tasks cannot leak into later fact probes.
 */
export function assertTaskProbeDisjointness(set: TaskSet): void {
	for (const s of set.sessions) {
		const taskFactIds = new Set<string>();
		const probeFactIds = new Set<string>();
		for (const p of s.probes) {
			if (p.type === "task") {
				if (p.tiedConstraint) taskFactIds.add(p.tiedConstraint);
				for (const c of p.checks) taskFactIds.add(c.factId);
			} else {
				probeFactIds.add(p.factId);
			}
		}
		const overlap = [...taskFactIds].filter((id) => probeFactIds.has(id)).sort();
		if (overlap.length > 0) {
			throw new Error(`${s.id}: coding-task constraints overlap post-task recall probes: ${overlap.join(", ")}`);
		}
	}
}

export function generateTaskSet(seed: string, count: number, version: TasksetVersion = TASKSET_VERSION, opts: { disjointProbes?: boolean } = {}): TaskSet {
	if (count < 1) throw new Error("need at least one session");
	const root = makeRng(seed);
	const sessions = Array.from({ length: count }, (_, i) => buildSession(root, i, version, opts));
	const set: TaskSet = {
		version,
		seed,
		generator: TASKSET_V1_GENERATOR,
		sessions,
		subsets: { all: sessions.map((s) => s.id), smoke: sessions.slice(0, 3).map((s) => s.id) },
		answerFormat: ANSWER_LINE,
	};
	if (opts.disjointProbes) assertTaskProbeDisjointness(set);
	return set;
}

/**
 * Materialize each repo and record its tree hash; check every planted value is where the probe says.
 * With `measure`, also run every filler command once and record output sizes.
 */
export function verifyTaskSet(set: TaskSet, workRoot: string, measure: boolean): Record<string, unknown> {
	const measurements: Record<string, unknown> = {};
	for (const s of set.sessions) {
		const dir = join(workRoot, s.id);
		s.repo.treeHash = materializeRepo(s.repo, dir, s.plantFiles);
		for (const fact of s.facts) {
			if (fact.kind === "file") {
				const pf = s.plantFiles.find((p) => p.path === fact.path)!;
				const line = fact.path?.endsWith(".ini") ? `${fact.cue} = ${fact.value}\n` : `${fact.cue}: ${fact.value}\n`;
				if (!pf.content.includes(line)) throw new Error(`${s.id} ${fact.id}: value not in ${fact.path}`);
			}
			if (fact.kind === "toolnum") {
				const out = execFileSync("node", [fact.path!], { cwd: dir, encoding: "utf8" });
				if (!out.includes(`${fact.cue}: ${fact.value}\n`)) throw new Error(`${s.id} ${fact.id}: script output lacks "${fact.cue}: ${fact.value}"`);
			}
		}
		if (!measure) {
			rmSync(dir, { recursive: true, force: true });
			continue;
		}
		const sizes: Record<string, number> = {};
		const tokens: Record<string, number> = {};
		for (const step of s.filler.steps) {
			if (sizes[step.command] !== undefined) continue;
			let out = "";
			try {
				out = execFileSync("bash", ["-c", step.command], { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
			} catch (error) {
				out = String((error as { stdout?: string }).stdout ?? "");
				if (step.kind !== "tests") throw new Error(`${s.id} ${step.id} failed: ${step.command}`);
			}
			sizes[step.command] = out.length;
			tokens[step.command] = estimateTokens(out);
		}
		const fillerChars = s.filler.steps.map((st) => sizes[st.command]);
		const fillerTokens = s.filler.steps.map((st) => tokens[st.command]);
		measurements[s.id] = {
			treeHash: s.repo.treeHash,
			fillerOutputChars: fillerChars,
			fillerOutputTokens: fillerTokens,
			fillerOutputCharsTotal: fillerChars.reduce((a, b) => a + b, 0),
			fillerOutputTokensTotal: fillerTokens.reduce((a, b) => a + b, 0),
			maxFillerOutputChars: Math.max(...fillerChars),
		};
		rmSync(dir, { recursive: true, force: true });
	}
	return measurements;
}

function main(): void {
	const args = process.argv.slice(2);
	const get = (name: string, fallback: string) => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : fallback;
	};
	const seed = get("--seed", TASKSET_V1_SEED);
	const count = Number(get("--sessions", "30"));
	const out = get("--out", "taskset/taskset.json");
	const version = Number(get("--version", String(TASKSET_VERSION)));
	if (version !== 1 && version !== 2) throw new Error("--version is 1 or 2");
	if (version === 1) console.warn("WARNING: generating legacy taskset version 1, which embeds f05 (banned library name) in t2's tip; use --version 2 (default) for new studies.");
	const disjointProbes = args.includes("--disjoint-probes");
	const set = generateTaskSet(seed, count, version, { disjointProbes });
	const measure = args.includes("--measure");
	const work = mkdtempSync(join(process.env.BENCH_TMP ?? tmpdir(), "bench-taskgen-"));
	try {
		const measurements = verifyTaskSet(set, work, measure);
		if (measure)
			writeJson(join(dirname(out), "measurements.json"), {
				seed,
				note: "Filler output sizes per step (chars, and tokens by mock/tokens.ts, which is fitted to the GLM-5.3-Flash tokenizer). Informational: not part of the task set; used by `cli.ts estimate`.",
				measurements,
			});
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	writeJson(out, set);
	const text = JSON.stringify(set, null, 2);
	console.log(`wrote ${out}: ${set.sessions.length} sessions, seed ${seed}, sha256 ${sha256(`${text}\n`)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
