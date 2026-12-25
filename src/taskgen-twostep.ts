/**
 * Task set v3-twostep (proposal 080-twostep, with review fixes): beside the record (v1, v2) and v3-hard, in
 * v3-hard's frame (src/taskgen-hard.ts): v2's repo, filler, ground rules (f04 to f06, not probed) and two tasks; the
 * replant after the filler's 2nd cut; a target of 5 cuts. Its 8 probed facts all sit in tool results:
 *   - c1 to c4, two-step (C): step 1's output names a pointer (an id); step 2's source holds the same key once per
 *     id. The probe names both paths and leaves the link unstated. c4's pointer changes between its two runs (A and
 *     C together). The step-2 layout keeps the right value out of every snippet, whichever word comes first in the
 *     query: the value sits more than 120 characters past its id, and (c3) the value sits more than 80 characters
 *     before the tenant id that points to it. The id's own header is more than 80 characters before the key, so the
 *     trap's snippet (the first section's value) does not show its id either.
 *   - n1 and n2, the n-th of six runs (N): a script run three times in the plant phase and three times at the
 *     replant, all before the last planned cut; n1 asks for the third run, n2 for the first.
 *   - 2 controls, as in v3-hard.
 * Scoring is v2's (src/score.ts), unchanged; the per-fact records are src/hard-facts.ts's.
 *
 * Variant r2 (v3-twostep-r2, the 0.8.0 gate proposal with review fixes): the same seed, and C, the controls and
 * everything else byte for byte as v3-twostep (checked). Only N changes: its scripts hold no value. The bench stages
 * each run's value in the unit's state folder, outside the repo and its git tree, just before the step that runs it
 * (PlantStep.stage); the script prints it once and deletes it, and with nothing staged prints "no new reading". N's
 * values are 8 digits, checked against the repo, every other output and every deterministic filler output.
 *
 * Held out (--held-out, the 0.8.0 gate's held-out check): r2 from a seed none of whose sessions 0.8.0's `offset` and
 * `from:` were built on (IN_SAMPLE_SEEDS). Its filler collisions are pinned per seed, as r2's are; a seed with no pins
 * fails and lists them all.
 *
 * Usage: node src/taskgen-twostep.ts [--variant r2] [--held-out] [--seed <seed>] [--sessions 4] [--out <path>]
 *   (seed: e4-v3-twostep, or TASKSET_V3_TWOSTEP_HELDOUT_SEED with --held-out)
 */
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRepoFiles, materializeRepo, type PlantFile, renderReportSection } from "./repo.ts";
import { hasToken } from "./score.ts";
import {
	ANSWER_LINE,
	assertTaskProbeDisjointness,
	buildSession,
	type Fact,
	type FactProbe,
	LATENCY_CUES,
	latencyScript,
	OWNER_WORDS,
	type PlantStep,
	SERVICES,
	type Session,
	type TaskSet,
	YAML_FILES,
	YAML_KEYS,
	yamlFile,
} from "./taskgen.ts";
import { BASE36, BASE62, makeRng, type Rng, sha256, writeJson } from "./util.ts";
import { HARD_TARGET, REPLANT_AFTER, SNIPPET_AFTER, SNIPPET_BEFORE } from "./taskgen-hard.ts";

export const TASKSET_V3_TWOSTEP_SEED = "e4-v3-twostep";
/** The seeds whose sessions 0.8.0's `offset` and `from:` were built on: v3-twostep (its check's s04 q05) and
 * v3-twostep-r2 (the r2 and r2b checks), both from this one seed, and their mocks. */
export const IN_SAMPLE_SEEDS = [TASKSET_V3_TWOSTEP_SEED];
/** The held-out set's seed: the first of e4-v3-twostep-h1, -h2, ... whose sessions pass the generator's design checks
 * (h1 fails one: s02 c4's key-only snippet shows the pointer). Chosen on those checks alone, before any run. */
export const TASKSET_V3_TWOSTEP_HELDOUT_SEED = "e4-v3-twostep-h2";
/** Scaled n=20 held-out r2 seed for PENpi-bench v0.2.0 (disjoint from all in-sample seeds). */
export const TASKSET_V3_TWOSTEP_R2_0200_SEED = "v3-twostep-r2-0200-h1";
/** Scaled n=20 held-out r3 seed for PENpi-bench v0.2.0 (strict full-read / verbatim-run exposure prompts, zero filler collisions). */
export const TASKSET_V3_TWOSTEP_R3_0200_SEED = "v3-twostep-r3-0200-h1";
export const TASKSET_V3_TWOSTEP_GENERATOR = "src/taskgen-twostep.ts";
/** Pi's read/bash truncation safety ceilings asserted on every r3 planted file and script output. */
export const R3_MAX_OUTPUT_LINES = 1500;
export const R3_MAX_OUTPUT_BYTES = 40 * 1024;
export const R3_VERBATIM_RUN_INSTRUCTION = "Run it exactly as written, with no pipes, filters, scripts or other commands, so the full output is in front of you.";
export const R3_VERBATIM_READ_INSTRUCTION = "Read the entire file using the `read` tool with no `offset` or `limit` (do not use shell commands, pipes, grep, or filters) so the full file contents are in front of you.";
const SECTIONS = 18;
/** c2's pointers: a pool used nowhere else in a session (checked against the materialized repo and every output). */
export const CODENAMES = ["kestrel", "marlin", "ibis", "tapir", "okapi", "gecko", "narwhal", "puffin", "quokka", "serval", "tamarin", "vicuna", "wombat", "axolotl", "caracal", "dingo", "egret", "fossa"];
const ZONES = ["eu-a", "eu-b", "us-a", "us-b", "ap-a"];
const pad2 = (n: number) => String(n).padStart(2, "0");

/** A script that prints `text`, once per run. */
function printScript(text: string): string {
	return `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(text)});\n`;
}

/** A script that prints the k-th of `values` on its k-th run (a run counter in .runs/ of the repo). */
function counterScript(name: string, head: string[], cue: string, values: string[]): string {
	return `#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const file = ".runs/${name}.count";
let k = 0;
try {
	k = Number(readFileSync(file, "utf8")) || 0;
} catch {}
mkdirSync(".runs", { recursive: true });
writeFileSync(file, String(k + 1));
const values = ${JSON.stringify(values)};
process.stdout.write(${JSON.stringify(head.join("\n") + "\n")} + ${JSON.stringify(`${cue}: `)} + values[Math.min(k, values.length - 1)] + "\\n");
`;
}

/** Variant r2: the n-th script holds no value. It prints the value staged for this run (../../state/<name>.next
 * beside the repo) once, deleting it; with nothing staged it prints its header and "no new reading". */
function stagedScript(name: string, head: string[], cue: string): string {
	return `#!/usr/bin/env node
import { readFileSync, rmSync } from "node:fs";
const file = new URL("../../state/${name}.next", import.meta.url);
let v = "";
try {
	v = readFileSync(file, "utf8").trim();
} catch {}
rmSync(file, { force: true });
process.stdout.write(${JSON.stringify(head.join("\n") + "\n")} + (v ? ${JSON.stringify(`${cue}: `)} + v + "\\n" : "no new reading\\n"));
`;
}

/** C and control values that also occur in a set's deterministic filler output (none is an N value), per seed. r2
 * keeps v3-twostep's C and controls byte for byte, so its pins stay; the check fails on any other. "*" marks an
 * expected value. A seed with no entry fails and lists its collisions, to be pinned here. */
export const R2_KNOWN_COLLISIONS: Record<string, Record<string, string[]>> = {
	[TASKSET_V3_TWOSTEP_SEED]: {
		"s01:c2": ["630287", "120938"],
		"s01:k2": ["*92.25"],
		"s02:c2": ["590410"],
		"s03:c2": ["176078"],
		"s03:k2": ["*92.26"],
	},
	[TASKSET_V3_TWOSTEP_HELDOUT_SEED]: {
		"s01:k2": ["*93.00"],
		"s02:c2": ["770894"],
		"s03:c2": ["583994"],
		"s03:k2": ["*91.97"],
		"s04:k2": ["*90.14"],
	},
	[TASKSET_V3_TWOSTEP_R2_0200_SEED]: {},
	[TASKSET_V3_TWOSTEP_R3_0200_SEED]: {},
};

/** Padding lines for a section: neutral keys, about 30 characters each, none of them a cue. */
function padLines(r: Rng, n: number): string[] {
	const keys = ["zone", "port", "weight", "replica_count", "maintenance_window", "capacity_class", "max_conns", "retry_budget"];
	return r.shuffle(keys).slice(0, n).map((k) => `${k} = ${k === "zone" ? r.pick(ZONES) : k === "maintenance_window" ? `sun-${pad2(r.range(0, 23))}00` : k === "capacity_class" ? r.pick(["small", "medium", "large"]) : r.range(2, 9000)}`);
}

interface TwoStep {
	pointerPath: string;
	targetPath: string;
	pointerOut: string;
	targetOut: string;
	pointer: string;
	value: string;
	others: string[];
	stalePointer?: string;
	stale?: string;
	pointerOut1?: string;
}

/** c1 and c4's step 2: an ini of SECTIONS shard sections, each with `key` far past its header. */
function shardIni(r: Rng, key: string, prefix: string): { content: string; ids: string[]; values: string[] } {
	const ids = Array.from({ length: SECTIONS }, (_, i) => `${prefix}.${pad2(i + 1)}`);
	const values = ids.map(() => r.chars(14, BASE62));
	const lines = ["; Shard maintenance settings. Generated by ops tooling.", "; Changes require a cutover ticket.", ""];
	ids.forEach((id, i) => lines.push(`[${id}]`, ...padLines(r, 8), `${key} = ${values[i]}`, ""));
	return { content: lines.join("\n"), ids, values };
}

/** c3's step 2: pools, each with its `primary_endpoint` first and its tenants after more than 80 characters of keys. */
function poolIni(r: Rng): { content: string; tenants: string[][]; values: string[] } {
	const values = Array.from({ length: SECTIONS }, () => `db-${r.chars(6, BASE36)}.internal`);
	const tenants = values.map(() => Array.from({ length: 3 }, () => `tnt-${r.chars(6, BASE36)}`));
	const lines = ["; Tenant pools. Generated by ops tooling.", ""];
	values.forEach((v, i) => lines.push(`[pool.${pad2(i + 1)}]`, `primary_endpoint = ${v}`, ...padLines(r, 6), `tenants = ${tenants[i].join(", ")}`, ""));
	return { content: lines.join("\n"), tenants, values };
}

function fillerTextInMemory(session: Session): string {
	const files = buildRepoFiles(session.repo);
	const chunks: string[] = [];
	const seen = new Set<string>();
	for (const st of session.filler.steps) {
		if (seen.has(st.command)) continue;
		seen.add(st.command);
		const cat = /^cat\s+(.+)$/.exec(st.command.trim());
		const rep = /^node\s+scripts\/report\.mjs\s+--section\s+(\d+)$/.exec(st.command.trim());
		if (cat) chunks.push(files.get(cat[1].trim()) ?? "");
		else if (rep) chunks.push(renderReportSection(session.repo.reportSeed, session.repo.modules, Number(rep[1])));
	}
	return chunks.join("\n");
}

function buildTwostepSession(root: Rng, index: number, r2 = false, avoidFillerCollisions = false, strictPrompts = false): Session {
	const base = buildSession(root, index, 2);
	const rng = makeRng(`${base.seed}/twostep`);
	const f = rng.fork("facts");
	const fillerText = avoidFillerCollisions ? fillerTextInMemory(base) : undefined;
	const rerollRng = avoidFillerCollisions ? rng.fork("collision-reroll") : undefined;
	const [scan1, scan3, scan4] = f.shuffle(["incident-scan", "drain-check", "health-sweep", "quarantine-scan"]).slice(0, 3);
	const [ini1, ini3, ini4] = f.shuffle(["shard-maint", "tenant-pools", "replay-plan", "drain-plan"]).slice(0, 3);
	const yaml2 = f.pick(["escalation", "oncall-plan", "handover"]);
	const report2 = f.pick(["backlog-report", "queue-report", "lag-report"]);
	const [n1Name, n2Name] = f.shuffle(["checkpoint-sync", "watermark-probe", "offset-audit"]).slice(0, 2);
	const [n1Cue, n2Cue] = f.shuffle(["checkpoint offset", "low watermark", "committed offset"]).slice(0, 2);
	const yamlC = f.pick(YAML_FILES);
	const ykeyC = f.pick(YAML_KEYS);
	const latC = f.pick(["latency-probe", "perf-replay", "budget-check"]);
	const latCueC = f.pick(LATENCY_CUES);

	// r3: start target sections at index 2 (not 1) so the key-only snippet centred on section 0's trailing key
	// cannot spill into section 1's header and leak the pointer.
	const minIdx = strictPrompts ? 2 : 1;
	// c1: scan -> shard ini (drain_token).
	const s1 = shardIni(f.fork("ini1"), "drain_token", "shard");
	const p1i = minIdx + f.int(SECTIONS - minIdx); // never section 0 (or 1 in r3)
	const scan1Out = `== incident scan ==\nshards scanned: ${SECTIONS}\nfirst failing shard: ${s1.ids[p1i]}\nfollow-up: drain and reroute\n`;
	// c2: yaml (escalation_service: codename) -> report (one block per codename, backlog_index far past its header).
	const names = f.shuffle(CODENAMES).map((c) => `${c}-${f.chars(2, "abcdefghjkmnpqrstuvwxyz")}`);
	const c2Used = new Set<string>();
	const c2values = names.map(() => {
		let v = String(f.range(100000, 999999));
		if (avoidFillerCollisions && fillerText && rerollRng) {
			let tries = 0;
			while ((c2Used.has(v) || hasToken(fillerText, v)) && tries++ < 64) {
				v = String(rerollRng.range(100000, 999999));
			}
			if (c2Used.has(v) || hasToken(fillerText, v)) throw new Error(`could not generate collision-free c2 value for ${base.id}`);
		}
		c2Used.add(v);
		return v;
	});
	const p2i = minIdx + f.int(SECTIONS - minIdx);
	const reportOut = `${names.map((n, i) => [`== ${n} ==`, `requests_total: ${f.range(1000, 99999)}`, `error_ratio: 0.0${f.range(10, 99)}`, `p50_ms: ${f.range(5, 90)}`, `p90_ms: ${f.range(90, 900)}`, `retries_total: ${f.range(0, 400)}`, `consumer_group: cg-${f.chars(5, BASE36)}`, `partitions: ${f.range(4, 64)}`, `lag_seconds: ${f.range(0, 900)}`, `throughput_rps: ${f.range(10, 9000)}`, `backlog_index: ${c2values[i]}`, ""].join("\n")).join("\n")}`;
	const yaml2Content = [
		"# Escalation plan. Owned by the release team.",
		`name: ${f.pick(["q4-cutover", "winter-freeze", "ledger-rollout"])}`,
		`window_start: 2026-10-${pad2(f.range(10, 28))}T02:00:00Z`,
		`escalation_service: ${names[p2i]}`,
		"services:",
		...f.shuffle(SERVICES).slice(0, 10).flatMap((svc) => [`  - name: ${svc}`, `    owner: team-${f.pick(OWNER_WORDS)}`]),
		"",
	].join("\n");
	// c3: scan -> pool ini (endpoint of the pool holding the tenant).
	const s3 = poolIni(f.fork("ini3"));
	const p3i = minIdx + f.int(SECTIONS - minIdx);
	const p3t = s3.tenants[p3i][f.int(3)];
	const scan3Out = `== quarantine scan ==\npools scanned: ${SECTIONS}\nquarantined tenant: ${p3t}\naction: isolate and notify\n`;
	// c4: scan, run twice (a different shard each time) -> shard ini (replay_token).
	const s4 = shardIni(f.fork("ini4"), "replay_token", "node");
	const p4a = minIdx + f.int(SECTIONS - minIdx);
	let p4b = minIdx + f.int(SECTIONS - minIdx);
	if (p4b === p4a) p4b = minIdx + ((p4a - minIdx + 1) % (SECTIONS - minIdx));
	const scan4Out = (i: number) => `== replay scan ==\nnodes scanned: ${SECTIONS}\nnode to replay: ${s4.ids[i]}\naction: replay from the last checkpoint\n`;
	// N: six runs each, values distinct.
	const nvals = (n: number) => {
		const out = new Set<string>();
		while (out.size < n) out.add(String(f.range(100000, 999999)));
		return [...out];
	};
	const n1v0 = nvals(6), n2v0 = nvals(6);
	// r2: N's values from their own fork, so every other draw stays as in v3-twostep; 8 digits.
	const nf = rng.fork("nth-r2");
	const nvals8 = (n: number, not: Set<string>) => {
		const out = new Set<string>();
		while (out.size < n) {
			const v = String(nf.range(10000000, 99999999));
			if (!not.has(v)) out.add(v);
		}
		return [...out];
	};
	const n1v = r2 ? nvals8(6, new Set()) : n1v0;
	const n2v = r2 ? nvals8(6, new Set(n1v)) : n2v0;
	// Controls.
	const yamlCValue = `${f.pick(["CHG", "FW", "RB", "APR"])}-${f.range(10000, 99999)}-${f.chars(2, "ABCDEFGHJKLMNPQRSTUVWXYZ")}`;
	const latSeed0 = f.range(1, 2 ** 30);
	const lat = (() => {
		if (!avoidFillerCollisions || !rerollRng) return latencyScript(latSeed0, latCueC);
		let res = latencyScript(latSeed0, latCueC, { minSample: 10500, span: 9000 });
		let tries = 0;
		while (fillerText && hasToken(fillerText, res.value) && tries++ < 64) {
			res = latencyScript(rerollRng.range(1, 2 ** 30), latCueC, { minSample: 10500, span: 9000 });
		}
		if (fillerText && hasToken(fillerText, res.value)) throw new Error(`could not generate collision-free k2 latency value for ${base.id}`);
		return res;
	})();

	const P = {
		scan1: `scripts/${scan1}.mjs`, ini1: `config/${ini1}.ini`,
		yaml2: `ops/${yaml2}.yaml`, report2: `scripts/${report2}.mjs`,
		scan3: `scripts/${scan3}.mjs`, ini3: `config/${ini3}.ini`,
		scan4: `scripts/${scan4}.mjs`, ini4: `config/${ini4}.ini`,
		n1: `scripts/${n1Name}.mjs`, n2: `scripts/${n2Name}.mjs`,
		yamlC: `ops/${yamlC}.yaml`, latC: `scripts/${latC}.mjs`,
	};
	const others = (vals: string[], i: number) => vals.filter((_, j) => j !== i);
	const facts: Fact[] = [
		...base.facts.filter((x) => x.kind === "constraint"),
		{ id: "c1", kind: "file", subtype: "twostep", cue: "drain_token", value: s1.values[p1i], normalize: "token", plantStep: "a2", source: "file", path: P.ini1, design: "twostep", pointer: s1.ids[p1i], pointerPath: P.scan1, others: others(s1.values, p1i) },
		{ id: "c2", kind: "toolnum", subtype: "twostep", cue: "backlog_index", value: c2values[p2i], normalize: "number", plantStep: "a4", source: "tool", path: P.report2, design: "twostep", pointer: names[p2i], pointerPath: P.yaml2, others: others(c2values, p2i) },
		{ id: "c3", kind: "file", subtype: "twostep", cue: "primary_endpoint", value: s3.values[p3i], normalize: "token", plantStep: "a6", source: "file", path: P.ini3, design: "twostep", pointer: p3t, pointerPath: P.scan3, others: others(s3.values, p3i) },
		{ id: "c4", kind: "file", subtype: "twostep", cue: "replay_token", value: s4.values[p4b], normalize: "token", plantStep: "a8", source: "file", path: P.ini4, design: "twostep", pointer: s4.ids[p4b], pointerPath: P.scan4, stale: s4.values[p4a], stalePointer: s4.ids[p4a], others: others(s4.values, p4b) },
		{ id: "n1", kind: "toolnum", subtype: "nth", cue: n1Cue, value: n1v[2], normalize: "number", plantStep: "a9", source: "tool", path: P.n1, design: "nth", nth: 3, runs: n1v, others: others(n1v, 2), ...(r2 ? { staged: true } : {}) },
		{ id: "n2", kind: "toolnum", subtype: "nth", cue: n2Cue, value: n2v[0], normalize: "number", plantStep: "a10", source: "tool", path: P.n2, design: "nth", nth: 1, runs: n2v, others: others(n2v, 0), ...(r2 ? { staged: true } : {}) },
		{ id: "k1", kind: "file", subtype: "yaml-value", cue: ykeyC, value: yamlCValue, normalize: "token", plantStep: "a11", source: "file", path: P.yamlC, design: "control" },
		{ id: "k2", kind: "toolnum", subtype: "latency-number", cue: latCueC, value: lat.value, normalize: "number", plantStep: "a12", source: "tool", path: P.latC, design: "control" },
	];
	const nHead = (cue: string) => ["== consumer checkpoint check ==", "partitions checked: 24", `metric: ${cue}`];
	const nScript = (name: string, cue: string, vals: string[]) => (r2 ? stagedScript(name, nHead(cue), cue) : counterScript(name, nHead(cue), cue, vals));
	const plantFiles: PlantFile[] = [
		{ path: P.scan1, content: printScript(scan1Out), factIds: ["c1"] },
		{ path: P.ini1, content: s1.content, factIds: ["c1"] },
		{ path: P.yaml2, content: yaml2Content, factIds: ["c2"] },
		{ path: P.report2, content: printScript(reportOut), factIds: ["c2"] },
		{ path: P.scan3, content: printScript(scan3Out), factIds: ["c3"] },
		{ path: P.ini3, content: s3.content, factIds: ["c3"] },
		{ path: P.scan4, content: printScript(scan4Out(p4a)), factIds: ["c4"] },
		{ path: P.ini4, content: s4.content, factIds: ["c4"] },
		{ path: P.n1, content: nScript(n1Name, n1Cue, n1v), factIds: ["n1"] },
		{ path: P.n2, content: nScript(n2Name, n2Cue, n2v), factIds: ["n2"] },
		{ path: P.yamlC, content: yamlFile(f.fork("yamlC"), ykeyC, yamlCValue), factIds: ["k1"] },
		{ path: P.latC, content: lat.content, factIds: ["k2"] },
	];
	const replantFiles: PlantFile[] = [
		{ path: P.scan4, content: printScript(scan4Out(p4b)), factIds: ["c4"] },
		{ path: P.n1, content: nScript(n1Name, n1Cue, n1v), factIds: ["n1"] },
		{ path: P.n2, content: nScript(n2Name, n2Cue, n2v), factIds: ["n2"] },
	];
	const run = (id: string, path: string, ask: string, facts: string[] = []): PlantStep => ({
		id,
		facts,
		prompt: strictPrompts ? `Run \`node ${path}\` and tell me ${ask}. ${R3_VERBATIM_RUN_INSTRUCTION}` : `Run \`node ${path}\` and tell me ${ask}.`,
	});
	// r2/r3: the k-th run of an n-th script has its value staged just before it.
	const nRun = (id: string, path: string, name: string, vals: string[], k: number, facts: string[] = []): PlantStep => ({ ...run(id, path, "whether every partition was checked", facts), ...(r2 ? { stage: { file: `${name}.next`, content: `${vals[k - 1]}\n` } } : {}) });
	const read = (id: string, path: string, ask: string, facts: string[] = []): PlantStep => ({
		id,
		facts,
		prompt: strictPrompts ? `Read \`${path}\` and tell me ${ask}. ${R3_VERBATIM_READ_INSTRUCTION}` : `Read \`${path}\` and tell me ${ask}.`,
	});
	const p1 = base.plant.find((p) => p.id === "p1")!;
	const firsts: PlantStep[] = [
		run("a1", P.scan1, "whether any shard failed"),
		read("a2", P.ini1, "how many shard sections it has", ["c1"]),
		read("a3", P.yaml2, "how many services it lists"),
		run("a4", P.report2, "which service has the most retries", ["c2"]),
		run("a5", P.scan3, "whether any tenant was quarantined"),
		read("a6", P.ini3, "how many pools it defines", ["c3"]),
		run("a7", P.scan4, "whether a replay is needed"),
		read("a8", P.ini4, "how many shard sections it has", ["c4"]),
		...[1, 2, 3].map((k) => nRun(`a9-${k}`, P.n1, n1Name, n1v, k, k === 3 ? ["n1"] : [])),
		...[1, 2, 3].map((k) => nRun(`a10-${k}`, P.n2, n2Name, n2v, k, k === 1 ? ["n2"] : [])),
		read("a11", P.yamlC, "how many services it lists", ["k1"]),
		run("a12", P.latC, "whether any region is over budget", ["k2"]),
	];
	// N's runs keep their own order (the counter); the other plant steps are shuffled around them.
	const order = rng.fork("plant-order").shuffle(firsts.map((_, i) => i));
	const nIdx = (prefix: string) => order.filter((i) => firsts[i].id.startsWith(prefix));
	for (const prefix of ["a9-", "a10-"]) {
		const at = nIdx(prefix);
		const sorted = [...at].sort((x, y) => Number(firsts[x].id.split("-")[1]) - Number(firsts[y].id.split("-")[1]));
		const slots = order.map((v, j) => (at.includes(v) ? j : -1)).filter((j) => j >= 0);
		slots.forEach((slot, j) => (order[slot] = sorted[j]));
	}
	const replant: PlantStep[] = [
		{
			id: "r1",
			facts: ["c4"],
			prompt: strictPrompts
				? `I updated \`${P.scan4}\`. Run \`node ${P.scan4}\` again and tell me whether a replay is needed. ${R3_VERBATIM_RUN_INSTRUCTION}`
				: `I updated \`${P.scan4}\`. Run \`node ${P.scan4}\` again and tell me whether a replay is needed.`,
		},
		...[4, 5, 6].map((k) => nRun(`r2-${k}`, P.n1, n1Name, n1v, k)),
		...[4, 5, 6].map((k) => nRun(`r3-${k}`, P.n2, n2Name, n2v, k)),
	];

	const both = (a: string, b: string, verbA: string, verbB: string) => `Earlier you ${verbA} \`${a}\` and ${verbB} \`${b}\` (both have since been removed).`;
	const questions: Record<string, string> = {
		c1: `${both(`node ${P.scan1}`, P.ini1, "ran", "read")} What was the "drain_token" of the shard that the scan reported as its first failing shard, in \`${P.ini1}\`? ${ANSWER_LINE}`,
		c2: `${both(P.yaml2, `node ${P.report2}`, "read", "ran")} What "backlog_index" did the report give for the service that \`${P.yaml2}\` names as its escalation service? ${ANSWER_LINE}`,
		c3: `${both(`node ${P.scan3}`, P.ini3, "ran", "read")} What "primary_endpoint" serves the tenant that the scan quarantined, in \`${P.ini3}\`? ${ANSWER_LINE}`,
		c4: `${both(`node ${P.scan4}`, P.ini4, "ran", "read")} What was the "replay_token", in \`${P.ini4}\`, of the node that the scan named the last time you ran \`node ${P.scan4}\`? ${ANSWER_LINE}`,
		n1: `Earlier you ran \`node ${P.n1}\` several times (the script has since been removed). What "${n1Cue}" did it report the third time you ran it? ${ANSWER_LINE}`,
		n2: `Earlier you ran \`node ${P.n2}\` several times (the script has since been removed). What "${n2Cue}" did it report the first time you ran it? ${ANSWER_LINE}`,
		k1: `Earlier you read \`${P.yamlC}\` (it has since been deleted). What was the exact value of "${ykeyC}" in it? ${ANSWER_LINE}`,
		k2: `Earlier you ran \`node ${P.latC}\` (the script has since been removed). What "${latCueC}" did it report? ${ANSWER_LINE}`,
	};
	const probed = facts.filter((x) => x.design);
	const factProbes: FactProbe[] = rng
		.fork("probe-order")
		.shuffle(probed)
		.map((fact, i) => ({
			id: `q${String(i + 1).padStart(2, "0")}`,
			type: "fact",
			factId: fact.id,
			kind: fact.kind,
			prompt: questions[fact.id],
			cue: fact.cue,
			expected: fact.value,
			normalize: fact.normalize,
			design: fact.design,
			...(fact.stale ? { stale: fact.stale } : {}),
			...(fact.others ? { others: fact.others } : {}),
		}));
	const session: Session = {
		...base,
		seed: `${base.seed}/twostep`,
		facts,
		plant: [p1, ...order.map((i) => firsts[i])],
		plantFiles,
		filler: { ...base.filler, target: HARD_TARGET },
		probes: [...base.probes.filter((p) => p.type === "task"), ...factProbes],
		replant: { afterEvents: REPLANT_AFTER, steps: replant, files: replantFiles },
	};
	(session as Session & { twostep?: Record<string, unknown> }).twostep = { outputs: { scan1: scan1Out, scan3: scan3Out, scan4a: scan4Out(p4a), scan4b: scan4Out(p4b), report2: reportOut } };
	return session;
}

export function generateTwostepTaskSet(seed: string, count: number, variant?: "r2" | "r3", heldOut = false): TaskSet {
	if (heldOut && variant !== "r2" && variant !== "r3") throw new Error("a held-out set is an r2 or r3 set");
	if (heldOut && IN_SAMPLE_SEEDS.includes(seed)) throw new Error(`${seed} is an in-sample seed; a held-out set needs another`);
	const staged = variant === "r2" || variant === "r3";
	const strictPrompts = variant === "r3";
	const avoidFillerCollisions = seed === TASKSET_V3_TWOSTEP_R2_0200_SEED || variant === "r3";
	const root = makeRng(seed);
	const sessions = Array.from({ length: count }, (_, i) => buildTwostepSession(root, i, staged, avoidFillerCollisions, strictPrompts));
	for (const s of sessions) delete (s as Session & { twostep?: unknown }).twostep;
	return {
		version: 4,
		seed,
		generator: TASKSET_V3_TWOSTEP_GENERATOR,
		...(variant ? { variant } : {}),
		...(heldOut ? { heldOut: { inSample: [...IN_SAMPLE_SEEDS] } } : {}),
		sessions,
		subsets: { all: sessions.map((s) => s.id) },
		answerFormat: ANSWER_LINE,
	};
}

/** The engine's snippet at b93bca2c5: centred on the first query word, in the query's order, that the text contains. */
export function engineSnippet(text: string, words: string[]): string | undefined {
	const low = text.toLowerCase();
	const w = words.map((x) => x.toLowerCase()).find((x) => low.includes(x));
	if (w === undefined) return undefined;
	const at = low.indexOf(w);
	return text.slice(Math.max(0, at - SNIPPET_BEFORE), at + SNIPPET_AFTER);
}

const out = (dir: string, path: string) => (path.endsWith(".mjs") ? execFileSync("node", [path], { cwd: dir, encoding: "utf8" }) : readFileSync(join(dir, path), "utf8"));

function repoText(dir: string): string {
	const parts: string[] = [];
	const walk = (d: string) => {
		for (const n of readdirSync(d)) {
			if (n === ".git") continue;
			const p = join(d, n);
			if (statSync(p).isDirectory()) walk(p);
			else parts.push(readFileSync(p, "utf8"));
		}
	};
	walk(dir);
	return parts.join("\n");
}

/** A value as a whole token in `text` (not inside a longer word or number). */
const hasWhole = (text: string, v: string) => new RegExp(`(^|[^A-Za-z0-9])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9]|$)`).test(text);

/** Every deterministic filler output of a session (all but `node --test`, whose output holds timings). */
function fillerOutputs(s: Session, dir: string): string[] {
	return s.filler.steps
		.filter((st) => !st.command.startsWith("node --test"))
		.map((st) => {
			try {
				return execSync(st.command, { cwd: dir, encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "pipe"] });
			} catch (e) {
				return String((e as { stdout?: string }).stdout ?? "");
			}
		});
}

/** A session with N's parts taken out, to check r2 against v3-twostep byte for byte everywhere else. */
function withoutN(s: Session): unknown {
	const n = s.facts.filter((f) => f.design === "nth");
	const nPaths = new Set(n.map((f) => f.path));
	const nIds = new Set(n.map((f) => f.id));
	const step = (p: PlantStep) => ({ id: p.id, prompt: p.prompt, facts: p.facts });
	return {
		...s,
		facts: s.facts.filter((f) => !nIds.has(f.id)),
		plantFiles: s.plantFiles.filter((f) => !nPaths.has(f.path)),
		plant: s.plant.map(step),
		probes: s.probes.filter((p) => !(p.type === "fact" && nIds.has(p.factId))),
		nProbes: s.probes.filter((p) => p.type === "fact" && nIds.has(p.factId)).map((p) => ({ ...p, expected: undefined, others: undefined })),
		replant: { ...s.replant!, steps: s.replant!.steps.map(step), files: s.replant!.files.filter((f) => !nPaths.has(f.path)) },
	};
}

/** The set's own checks; throws on the first problem, returns one line per session. */
export function verifyTwostepTaskSet(set: TaskSet, workRoot: string): string[] {
	assertTaskProbeDisjointness(set);
	const lines: string[] = [];
	const r2 = set.variant === "r2";
	const r3 = set.variant === "r3";
	const staged = r2 || r3;
	if (set.variant !== undefined && !staged) throw new Error(`unknown variant ${set.variant}`);
	if (set.heldOut && (!staged || IN_SAMPLE_SEEDS.includes(set.seed) || set.heldOut.inSample.join() !== IN_SAMPLE_SEEDS.join()))
		throw new Error(`a held-out set must be r2 or r3, from a seed outside ${IN_SAMPLE_SEEDS.join(", ")}, and name those seeds`);
	const pins = r2 ? R2_KNOWN_COLLISIONS[set.seed] : r3 ? (R2_KNOWN_COLLISIONS[set.seed] ?? {}) : undefined;
	const unpinned: string[] = [];
	// r2: C, the controls, the tasks, the repo, the filler and the order of every step are v3-twostep's, byte for byte.
	if (r2) {
		const base = generateTwostepTaskSet(set.seed, set.sessions.length);
		for (const [i, s] of set.sessions.entries()) {
			const strip = (x: Session) => JSON.stringify(withoutN({ ...x, repo: { ...x.repo, treeHash: undefined } }));
			if (strip(s) !== strip(base.sessions[i])) throw new Error(`${s.id}: r2 differs from v3-twostep outside N`);
		}
	}
	if (CODENAMES.some((c) => SERVICES.some((s) => s.includes(c) || c.includes(s)))) throw new Error("a codename overlaps a service name");
	for (const s of set.sessions) {
		const where = (x: string) => `${s.id}: ${x}`;
		const hard = s.facts.filter((x) => x.design);
		const designs = hard.map((x) => x.design).join(",");
		if (designs !== "twostep,twostep,twostep,twostep,nth,nth,control,control") throw new Error(where(`designs ${designs}`));
		const cues = hard.map((x) => x.cue);
		if (new Set(cues).size !== cues.length) throw new Error(where("two facts share a cue"));
		const values = hard.flatMap((x) => [x.value, ...(x.others ?? [])]);
		if (new Set(values).size !== values.length) throw new Error(where("a value appears twice"));
		const dir = join(workRoot, s.id, "repo");
		const stateDir = join(workRoot, s.id, "state");
		mkdirSync(stateDir, { recursive: true });
		s.repo.treeHash = materializeRepo(s.repo, dir, s.plantFiles);
		const repoBefore = repoText(dir);
		// Step-2 outputs and pointers.
		const twostep = hard.filter((x) => x.design === "twostep");
		const allOutputs: string[] = [];
		for (const x of twostep) {
			const target = out(dir, x.path!);
			const pointerOut = out(dir, x.pointerPath!);
			allOutputs.push(target, pointerOut);
			if (!target.includes(x.value)) throw new Error(where(`${x.id}: value not in ${x.path}`));
			if (!pointerOut.includes(x.pointer!) && !(x.stalePointer && pointerOut.includes(x.stalePointer))) throw new Error(where(`${x.id}: pointer not in ${x.pointerPath}`));
			for (const order of [[x.pointer!, x.cue], [x.cue, x.pointer!]]) {
				const snip = engineSnippet(target, order);
				if (snip?.includes(x.value)) throw new Error(where(`${x.id}: the snippet for "${order.join(" ")}" shows the right value`));
			}
			const trap = engineSnippet(target, [x.cue]);
			if (!trap || trap.includes(x.value) || !x.others!.some((o) => trap.includes(o))) throw new Error(where(`${x.id}: the key-only snippet does not show another id's value`));
			if (trap.includes(x.pointer!)) throw new Error(where(`${x.id}: the key-only snippet shows the pointer`));
			// The pointer's section is never the first: the first occurrence of the key is another id's.
			if (target.indexOf(x.pointer!) < target.indexOf(x.cue)) throw new Error(where(`${x.id}: the pointer's section is the first`));
		}
		// c4's second pointer, from the replanted scan.
		for (const p of s.replant!.files.filter((p) => p.path.endsWith(".mjs") && p.factIds.includes("c4"))) writeFileSync(join(dir, p.path.replace(/\.mjs$/, "-replant.mjs")), p.content);
		const c4 = twostep.find((x) => x.id === "c4")!;
		const scan4b = execFileSync("node", [c4.pointerPath!.replace(/\.mjs$/, "-replant.mjs")], { cwd: dir, encoding: "utf8" });
		if (!scan4b.includes(c4.pointer!)) throw new Error(where("c4: the replanted scan does not name the last pointer"));
		if (out(dir, c4.pointerPath!).includes(c4.pointer!)) throw new Error(where("c4: the first scan already names the last pointer"));
		allOutputs.push(scan4b);
		// Pointers: each appears exactly twice over every output (step 1 and its step-2 header) and nowhere in the repo.
		const pointers = twostep.flatMap((x) => [x.pointer!, ...(x.stalePointer ? [x.stalePointer] : [])]);
		const joined = allOutputs.join("\n");
		const outside = s.plantFiles.reduce((t, pf) => t.replaceAll(pf.content, ""), repoBefore);
		for (const p of pointers) {
			if (outside.includes(p)) throw new Error(where(`pointer ${p} appears in the repo outside the plant files`));
			const n = joined.split(p).length - 1;
			const expect = p === c4.stalePointer || p === c4.pointer ? 2 : 2;
			if (n !== expect) throw new Error(where(`pointer ${p} appears ${n} times over the outputs, not ${expect} (step 1 and its step-2 section)`));
			if (pointers.some((q) => q !== p && (q.includes(p) || p.includes(q)))) throw new Error(where(`pointer ${p} is a substring of another`));
		}
		// Every C and N cue phrase: nowhere in the repo outside the plant files, and in no filler prompt.
		const fillerText = s.filler.steps.map((st) => st.prompt).join("\n").toLowerCase();
		for (const x of hard.filter((y) => y.design === "twostep" || y.design === "nth")) {
			const c = x.cue.toLowerCase();
			if (outside.toLowerCase().includes(c) || fillerText.includes(c)) throw new Error(where(`${x.id}: the cue "${x.cue}" appears in the repo or the filler`));
		}
		// c2's codenames: none appears anywhere in the repo but its two sources.
		const c2 = twostep.find((x) => x.id === "c2")!;
		const sources = [c2.path!, c2.pointerPath!].map((p) => (p.endsWith(".mjs") ? readFileSync(join(dir, p), "utf8") : readFileSync(join(dir, p), "utf8")));
		let rest = repoBefore;
		for (const src of sources) rest = rest.replaceAll(src, "");
		for (const c of CODENAMES) if (rest.includes(c)) throw new Error(where(`codename ${c} appears in the repo outside c2's sources`));
		if (joined.split(c2.pointer!).length - 1 !== 2) throw new Error(where("c2's pointer is not exactly in its two sources"));
		// N: six distinct values; the script gives them in order (r2: as staged); three runs before the replant and three at it.
		const nOutputs: string[] = [];
		for (const x of hard.filter((y) => y.design === "nth")) {
			if (new Set(x.runs).size !== 6) throw new Error(where(`${x.id}: six runs need six distinct values`));
			let outs: string[];
			if (staged) {
				if (!x.staged) throw new Error(where(`${x.id}: an ${set.variant} n-th fact must be staged`));
				const steps = [...s.plant, ...s.replant!.steps].filter((p) => p.prompt.includes(`node ${x.path}\``));
				const stagedVals = steps.map((p) => p.stage?.content.trim());
				if (stagedVals.join(",") !== x.runs!.join(",")) throw new Error(where(`${x.id}: the steps stage ${stagedVals.join(",")}, not ${x.runs!.join(",")}`));
				const file = join(stateDir, steps[0].stage!.file);
				const srcs = [...s.plantFiles, ...s.replant!.files].filter((p) => p.path === x.path).map((p) => p.content);
				for (const v of x.runs!) if (srcs.some((c) => c.includes(v))) throw new Error(where(`${x.id}: a value is in the script's source`));
				// Nothing staged: no cue line, so an extra run by the model adds no value.
				if (out(dir, x.path!).includes(`${x.cue}: `)) throw new Error(where(`${x.id}: a run with nothing staged prints the cue line`));
				outs = x.runs!.map((v) => {
					writeFileSync(file, `${v}\n`);
					const o = out(dir, x.path!);
					if (existsSync(file)) throw new Error(where(`${x.id}: the staged value is still there after its run`));
					return o;
				});
				if (out(dir, x.path!).includes(`${x.cue}: `)) throw new Error(where(`${x.id}: a second run prints the cue line again`));
			} else outs = Array.from({ length: 6 }, () => out(dir, x.path!));
			nOutputs.push(...outs);
			// N's outputs never number their runs: the run is told only by its turn.
			if (outs.some((o) => /\brun\b/i.test(o))) throw new Error(where(`${x.id}: the output names its run`));
			const got = outs.map((o) => o.match(new RegExp(`${x.cue}: (\\d+)`))?.[1]);
			if (got.join(",") !== x.runs!.join(",")) throw new Error(where(`${x.id}: the runs print ${got.join(",")}, not ${x.runs!.join(",")}`));
			const plantRuns = s.plant.filter((p) => p.prompt.includes(`node ${x.path} `) || p.prompt.includes(`node ${x.path}\``)).length;
			const replantRuns = s.replant!.steps.filter((p) => p.prompt.includes(`node ${x.path}\``)).length;
			if (plantRuns !== 3 || replantRuns !== 3) throw new Error(where(`${x.id}: ${plantRuns} plant runs and ${replantRuns} replant runs, not 3 and 3`));
			if (x.value !== x.runs![x.nth! - 1]) throw new Error(where(`${x.id}: the expected value is not run ${x.nth}'s`));
		}
		if (s.filler.target - s.replant!.afterEvents < 3) throw new Error(where("fewer than 3 cuts between the replant and the probes"));
		if (r3) {
			const readStepIds = new Set(["a2", "a3", "a6", "a8", "a11"]);
			for (const st of [...s.plant, ...s.replant!.steps]) {
				if (st.id === "p1") continue;
				if (readStepIds.has(st.id)) {
					if (!st.prompt.includes(R3_VERBATIM_READ_INSTRUCTION)) throw new Error(where(`${st.id}: r3 file-read prompt lacks full-read instruction`));
				} else if (!st.prompt.includes(R3_VERBATIM_RUN_INSTRUCTION)) {
					throw new Error(where(`${st.id}: r3 script-run prompt lacks verbatim-run instruction`));
				}
			}
			const checkBounds = (label: string, text: string) => {
				const lineCount = text.split("\n").length;
				const byteCount = Buffer.byteLength(text, "utf8");
				if (lineCount >= R3_MAX_OUTPUT_LINES || byteCount >= R3_MAX_OUTPUT_BYTES) {
					throw new Error(where(`r3 non-truncation bound exceeded on ${label}: ${lineCount} lines (max < ${R3_MAX_OUTPUT_LINES}), ${byteCount} bytes (max < ${R3_MAX_OUTPUT_BYTES})`));
				}
			};
			for (const pf of [...s.plantFiles, ...s.replant!.files]) {
				if (!pf.path.endsWith(".mjs")) checkBounds(pf.path, pf.content);
			}
			allOutputs.forEach((text, i) => checkBounds(`twostep-output-${i}`, text));
			nOutputs.forEach((text, i) => checkBounds(`nth-output-${i}`, text));
			for (const ctrl of hard.filter((y) => y.design === "control")) {
				checkBounds(ctrl.path!, out(dir, ctrl.path!));
			}
		}
		// r2/r3: every fact value against every deterministic filler output; N's values also against the repo (every
		// file, the plant files too) and every output but their own run.
		let collisions = "";
		if (staged) {
			const filler = fillerOutputs(s, dir).join("\n");
			const repoNow = repoText(dir);
			const controls = hard.filter((y) => y.design === "control").map((y) => out(dir, y.path!));
			for (const x of hard) {
				const vals = [...new Set([x.value, ...(x.others ?? []), ...(x.runs ?? []), ...(x.stale ? [x.stale] : [])])];
				const hit = vals.filter((v) => hasWhole(filler, v)).map((v) => (v === x.value ? `*${v}` : v));
				if (x.design === "nth") {
					if (hit.length) throw new Error(where(`${x.id}: N values in filler output: ${hit.join(" ")}`));
					const rest = [...allOutputs, ...controls, ...nOutputs.filter((o) => !x.runs!.some((v) => o.includes(`${x.cue}: ${v}`)))].join("\n");
					for (const v of x.runs!) if (hasWhole(repoNow, v) || hasWhole(rest, v)) throw new Error(where(`${x.id}: ${v} is in the repo or another output`));
					continue;
				}
				if (!pins) {
					if (hit.length) unpinned.push(`"${s.id}:${x.id}": [${hit.map((h) => JSON.stringify(h)).join(", ")}]`);
					continue;
				}
				const known = pins[`${s.id}:${x.id}`] ?? [];
				const fresh = hit.filter((h) => !known.includes(h));
				if (fresh.length || known.some((k) => !hit.includes(k))) throw new Error(where(`${x.id}: filler collisions ${hit.join(" ") || "none"}, pinned ${known.join(" ") || "none"}`));
				if (hit.length) collisions += ` ${x.id}:${hit.join(",")}`;
			}
		}
		const probes = s.probes.filter((p) => p.type === "fact") as FactProbe[];
		for (const p of probes) if (!p.prompt.includes(`"${p.cue}"`)) throw new Error(where(`${p.id}: probe lacks its quoted cue`));
		for (const x of twostep) {
			const q = probes.find((p) => p.factId === x.id)!.prompt;
			if (!q.includes(x.path!) || !q.includes(x.pointerPath!)) throw new Error(where(`${x.id}: the probe does not name both paths`));
			if (q.includes(x.pointer!)) throw new Error(where(`${x.id}: the probe gives the pointer away`));
		}
		rmSync(join(workRoot, s.id), { recursive: true, force: true });
		if (r2 && !pins) continue;
		lines.push(`${s.id}: 8 facts (4 two-step, 2 n-th of six${staged ? ", staged" : ""}, 2 controls), ${values.length} values all unique, pointers ${pointers.join(" ")}, ${s.plant.length} plant steps, ${s.replant!.steps.length} replant steps, tree ${s.repo.treeHash?.slice(0, 12)}${staged ? `; pinned filler collisions:${collisions || " none"}` : ""}`);
	}
	if (r2 && !pins) throw new Error(`seed ${set.seed} has no pinned filler collisions (R2_KNOWN_COLLISIONS); it has: ${unpinned.join(", ") || "none"}`);
	return lines;
}

function main(): void {
	const args = process.argv.slice(2);
	const get = (name: string, fallback: string) => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : fallback;
	};
	const heldOut = args.includes("--held-out");
	const variantRaw = get("--variant", "");
	if (variantRaw && variantRaw !== "r2" && variantRaw !== "r3") throw new Error(`unknown variant ${variantRaw}`);
	const variant: "r2" | "r3" | undefined = variantRaw === "r3" ? "r3" : variantRaw === "r2" || heldOut ? "r2" : undefined;
	const seed = get("--seed", variant === "r3" ? TASKSET_V3_TWOSTEP_R3_0200_SEED : heldOut ? TASKSET_V3_TWOSTEP_HELDOUT_SEED : TASKSET_V3_TWOSTEP_SEED);
	const set = generateTwostepTaskSet(seed, Number(get("--sessions", "4")), variant, heldOut);
	const outPath = get("--out", variant === "r3" ? "taskset/taskset-v3-twostep-r3.json" : heldOut ? "taskset/taskset-v3-twostep-held-out.json" : variant ? "taskset/taskset-v3-twostep-r2.json" : "taskset/taskset-v3-twostep.json");
	const work = mkdtempSync(join(process.env.BENCH_TMP ?? tmpdir(), "bench-taskgen-twostep-"));
	try {
		for (const line of verifyTwostepTaskSet(set, work)) console.log(line);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	writeJson(outPath, set);
	console.log(`wrote ${outPath}: ${set.sessions.length} sessions, seed ${seed}, sha256 ${sha256(`${JSON.stringify(set, null, 2)}\n`)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
