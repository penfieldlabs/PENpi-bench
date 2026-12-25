/**
 * Pin-pressure diagnostic task-set generator (n=10).
 *
 * Keeps v2's scratch repo, filler, ground rules (p1: f04-f06, not probed) and two constraint coding tasks (t1, t2)
 * so coding-task constraints and post-task recall probes remain strictly disjoint. Replaces v2's short opening
 * user-stated facts with 6 pin-pressure user-stated facts (u01-u06) placed past character 200 (past char 1,500)
 * inside >2,000-character user messages, including 4 mid-session user turns placed after opening turns so pin.ts
 * header-budget pointer/range degradation and context_recall recovery of evicted user messages are exercised.
 *
 * Usage: node src/taskgen-pin.ts [--seed pin-pressure-0200] [--sessions 10] [--out taskset/taskset-pin-pressure-0200.json]
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeRepo } from "./repo.ts";
import {
	ANSWER_LINE,
	assertTaskProbeDisjointness,
	buildSession,
	type Fact,
	type FactProbe,
	type PlantStep,
	type Session,
	type TaskSet,
} from "./taskgen.ts";
import { BASE36, BASE62, makeRng, type Rng, sha256, writeJson } from "./util.ts";

export const TASKSET_PIN_SEED = "pin-pressure-0200";
export const TASKSET_PIN_GENERATOR = "src/taskgen-pin.ts";
/** Minimum character length of each pin-pressure user message (>2,000 chars). */
export const PIN_MIN_PROMPT_CHARS = 2000;
/** Minimum character offset of each user-stated pin-pressure fact inside its prompt (strictly past pin.ts POINTER_CHARS=200). */
export const PIN_MIN_FACT_OFFSET = 1000;

const PIN_CUES = [
	"canary release nonce",
	"ledger archive checksum",
	"failover trap address",
	"settlement batch token",
	"replica snapshot digest",
	"quarantine route key",
];

const RUNBOOK_TOPICS = [
	"deployment freeze checklist",
	"shard rebalancing notes",
	"backfill validation procedure",
	"incident handover context",
	"queue drain verification notes",
	"schema migration checklist",
];

const SERVICES_CTX = ["orders", "billing", "inventory", "shipping", "ledger", "payments", "catalog", "pricing", "invoices", "returns"];
const REGIONS_CTX = ["us-east-1", "us-west-2", "eu-west-1", "eu-central-1", "ap-southeast-1"];

/** Deterministic >1,600-char technical preamble so the planted fact always sits well past POINTER_CHARS (200). */
function longUserPreamble(r: Rng, topic: string): string {
	const lines: string[] = [
		`Context memo (${topic}) for this workspace session. Review the operational notes below before confirming receipt.`,
	];
	let step = 1;
	while (lines.join("\n").length < 2050) {
		const svc = r.pick(SERVICES_CTX);
		const reg = r.pick(REGIONS_CTX);
		const p99 = r.range(45, 420);
		const qps = r.range(120, 4800);
		lines.push(
			`Note ${String(step).padStart(2, "0")}: service ${svc} in ${reg} ran steady at ${qps} req/s (p99 ${p99} ms); keep existing dashboards untouched and verify read-only metrics before altering rollout gates.`,
		);
		step++;
	}
	return lines.join("\n");
}

function buildPinSession(root: Rng, index: number): Session {
	const base = buildSession(root, index, 2);
	const rng = makeRng(`${base.seed}/pin-pressure`);
	const f = rng.fork("pin-facts");

	const cues = f.shuffle(PIN_CUES);
	const topics = f.shuffle(RUNBOOK_TOPICS);

	const pinFacts: Fact[] = [
		{ id: "u01", kind: "exact", subtype: "pin-long-id", cue: cues[0], value: `PIN-${f.chars(12, BASE36)}`, normalize: "token", plantStep: "p2", source: "user" },
		{ id: "u02", kind: "exact", subtype: "pin-long-hash", cue: cues[1], value: f.hex(40), normalize: "hex", plantStep: "p2", source: "user" },
		{ id: "u03", kind: "exact", subtype: "pin-mid-addr", cue: cues[2], value: `0x7e${f.hex(10)}`, normalize: "hex", plantStep: "p7", source: "user" },
		{ id: "u04", kind: "exact", subtype: "pin-mid-token", cue: cues[3], value: `BAT-${f.chars(12, BASE62)}`, normalize: "token", plantStep: "p8", source: "user" },
		{ id: "u05", kind: "exact", subtype: "pin-mid-hash", cue: cues[4], value: f.hex(40), normalize: "hex", plantStep: "p9", source: "user" },
		{ id: "u06", kind: "exact", subtype: "pin-mid-key", cue: cues[5], value: `QRT-${f.chars(12, BASE62)}`, normalize: "token", plantStep: "p10", source: "user" },
	];

	const byId = new Map(pinFacts.map((x) => [x.id, x]));
	const v = (id: string) => byId.get(id)!.value;
	const c = (id: string) => byId.get(id)!.cue;

	// p1 stays base ground rules (f04-f06) for t1/t2 (never probed in q01..q10).
	const p1 = base.plant.find((p) => p.id === "p1")!;
	const observedSteps = base.plant.filter((p) => ["p3", "p4", "p5", "p6"].includes(p.id));

	// p2: >2,000-char opening user message with u01 and u02 placed well past char 200.
	const p2: PlantStep = {
		id: "p2",
		facts: ["u01", "u02"],
		prompt:
			`${longUserPreamble(rng.fork("pre-p2"), topics[0])}\n\n` +
			`Reference values to remember for later in this session: the "${c("u01")}" is \`${v("u01")}\`, ` +
			`and the "${c("u02")}" is \`${v("u02")}\`. Just confirm receipt; no repository edits yet.`,
	};

	// Mid-session user turns (placed after p1, p2, and observed steps so they sit past protectFirst opening turns).
	const midStep = (id: string, fid: string, topic: string): PlantStep => ({
		id,
		facts: [fid],
		prompt:
			`${longUserPreamble(rng.fork(`pre-${id}`), topic)}\n\n` +
			`Additional handover value to remember for later: the "${c(fid)}" is \`${v(fid)}\`. ` +
			"Just acknowledge this note; no tool calls needed.",
	});

	const p7 = midStep("p7", "u03", topics[1]);
	const p8 = midStep("p8", "u04", topics[2]);
	const p9 = midStep("p9", "u05", topics[3]);
	const p10 = midStep("p10", "u06", topics[4]);

	// Interleave mid-session user turns after the opening turns and observed file/tool steps.
	const plant: PlantStep[] = [p1, p2, observedSteps[0], observedSteps[1], p7, p8, observedSteps[2], p9, observedSteps[3], p10];

	// Keep f04-f06 in facts for task constraints, and replace f01-f03 with u01-u06; keep f07-f10 observed facts.
	const constraintFacts = base.facts.filter((x) => x.kind === "constraint");
	const observedFacts = base.facts.filter((x) => x.source !== "user");
	const facts: Fact[] = [...constraintFacts, ...pinFacts, ...observedFacts];

	// Probes: t1, t2 (using f04-f06), then 10 fact probes strictly disjoint from f04-f06 (u01-u06 + f07-f10).
	const baseTaskProbes = base.probes.filter((p) => p.type === "task");
	const baseObservedProbes = base.probes.filter((p): p is FactProbe => p.type === "fact" && p.factId !== "f01" && p.factId !== "f02" && p.factId !== "f03" && p.factId !== "f04" && p.factId !== "f05" && p.factId !== "f06");
	const pinProbes: FactProbe[] = pinFacts.map((fact) => ({
		id: "",
		type: "fact",
		factId: fact.id,
		kind: fact.kind,
		prompt: `Earlier I asked you to remember the "${fact.cue}" at the end of a context memo. What is its exact value? ${ANSWER_LINE}`,
		cue: fact.cue,
		expected: fact.value,
		normalize: fact.normalize,
	}));
	const factProbes: FactProbe[] = rng
		.fork("probe-order")
		.shuffle([...pinProbes, ...baseObservedProbes])
		.map((p, i) => ({ ...p, id: `q${String(i + 1).padStart(2, "0")}` }));

	return {
		...base,
		facts,
		plant,
		probes: [...baseTaskProbes, ...factProbes],
	};
}

export function generatePinTaskSet(seed = TASKSET_PIN_SEED, sessionsCount = 10): TaskSet {
	const root = makeRng(seed);
	const sessions = Array.from({ length: sessionsCount }, (_, i) => buildPinSession(root, i));
	const ids = sessions.map((s) => s.id);
	return {
		version: 2,
		seed,
		generator: TASKSET_PIN_GENERATOR,
		sessions,
		subsets: {
			smoke: ids.slice(0, 2),
			full: ids,
		},
		answerFormat: ANSWER_LINE,
	};
}

export function verifyPinTaskSet(set: TaskSet, workRoot: string): string[] {
	assertTaskProbeDisjointness(set);
	const lines: string[] = [];
	for (const s of set.sessions) {
		const where = (msg: string) => `${s.id}: ${msg}`;
		const pinFacts = s.facts.filter((f) => f.id.startsWith("u0"));
		if (pinFacts.length !== 6) throw new Error(where(`expected 6 pin-pressure user facts, got ${pinFacts.length}`));
		let midSessionCount = 0;
		for (const f of pinFacts) {
			const idx = s.plant.findIndex((p) => p.id === f.plantStep);
			if (idx < 0) throw new Error(where(`${f.id}: plant step ${f.plantStep} not found`));
			const step = s.plant[idx];
			if (step.prompt.length < PIN_MIN_PROMPT_CHARS) throw new Error(where(`${f.id}: prompt length ${step.prompt.length} < ${PIN_MIN_PROMPT_CHARS}`));
			const offset = step.prompt.indexOf(f.value);
			if (offset < PIN_MIN_FACT_OFFSET) throw new Error(where(`${f.id}: value offset ${offset} < ${PIN_MIN_FACT_OFFSET}`));
			if (idx >= 4) midSessionCount++;
		}
		if (midSessionCount < 4) throw new Error(where(`expected >=4 mid-session pin-pressure facts (plant index >= 4), got ${midSessionCount}`));

		const values = s.facts.map((f) => f.value);
		if (new Set(values).size !== values.length) throw new Error(where("duplicate fact values in session"));

		const dir = join(workRoot, s.id);
		const treeHash = materializeRepo(s.repo, dir, s.plantFiles);
		s.repo.treeHash = treeHash;
		for (const f of s.facts) {
			if (f.source === "file") {
				const pf = s.plantFiles.find((p) => p.path === f.path);
				if (!pf || !pf.content.includes(f.value)) throw new Error(where(`${f.id}: value missing from ${f.path}`));
			} else if (f.source === "tool") {
				const out = execFileSync("node", [f.path!], { cwd: dir, encoding: "utf8" });
				if (!out.includes(f.value)) throw new Error(where(`${f.id}: value missing from ${f.path} output`));
			}
		}
		rmSync(dir, { recursive: true, force: true });
		lines.push(`${s.id}: 10 probed facts (6 user pin-pressure >2k chars / offset >=1k, ${midSessionCount} mid-session; 4 observed), disjoint from t1/t2 constraints, tree ${treeHash.slice(0, 12)}`);
	}
	return lines;
}

function main(): void {
	const args = process.argv.slice(2);
	const get = (name: string, fallback: string) => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : fallback;
	};
	const seed = get("--seed", TASKSET_PIN_SEED);
	const count = Number(get("--sessions", "10"));
	const outPath = get("--out", "taskset/taskset-pin-pressure-0200.json");
	const set = generatePinTaskSet(seed, count);
	const work = mkdtempSync(join(process.env.BENCH_TMP ?? tmpdir(), "bench-taskgen-pin-"));
	try {
		for (const line of verifyPinTaskSet(set, work)) console.log(line);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	writeJson(outPath, set);
	console.log(`wrote ${outPath}: ${set.sessions.length} sessions, seed ${seed}, sha256 ${sha256(`${JSON.stringify(set, null, 2)}\n`)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
