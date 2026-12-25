/**
 * Task set v3-hard (proposal 080-harder-test, designs A and B in D's frame): a separate, harder set beside the
 * record (v1 and v2, src/taskgen.ts, unchanged). Each session keeps v2's repo, filler, ground rules (p1) and two
 * constraint tasks, so the task and compliance readings carry over, and replaces the fact plants and probes with 8
 * facts that all sit in tool results:
 *   - 4 superseded (A): an ini file, a yaml file and two scripts, read or run once, then regenerated after the
 *     filler's first REPLANT_AFTER cuts and read or run again; the probe asks for the value of the last reading,
 *     and the first value is kept as `stale` (a diagnostic);
 *   - 2 same-key distractors (B): one ini file among three siblings with the same key, and one script among two
 *     with the same cue; the probe names one, and the other values are kept as `siblings` (a diagnostic);
 *   - 2 controls: a yaml file and a script, read or run once, as in v2.
 * The exact constraint facts (f04 to f06) stay as the tasks' rules; they are not probed (they never leave the
 * context in the PENpi arms, and their only misses there were format). Values: ids with no wrapping path and
 * numbers with no unit, so the normalizer reads them without doubt. Scoring is v2's (src/score.ts), unchanged.
 *
 * Usage: node src/taskgen-hard.ts [--seed e4-v3-hard] [--sessions 4] [--out taskset/taskset-v3-hard.json]
 *   Materializes every repo (with the plant files, then with the replant files) and checks each value is where its
 *   probe says, that every value in a session is unique, that v1 and v2 differ and that siblings differ.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRepoFiles, materializeRepo, type PlantFile, renderReportSection } from "./repo.ts";
import { hasToken } from "./score.ts";
import {
	ANSWER_LINE,
	assertTaskProbeDisjointness,
	AUDIT_CUES,
	auditScript,
	buildSession,
	type Fact,
	type FactProbe,
	INI_FILES,
	INI_KEYS,
	iniFile,
	LATENCY_CUES,
	latencyScript,
	type PlantStep,
	type Session,
	type TaskSet,
	YAML_FILES,
	YAML_KEYS,
	yamlFile,
} from "./taskgen.ts";
import { BASE62, makeRng, type Rng, sha256, writeJson } from "./util.ts";

export const TASKSET_V3_HARD_SEED = "e4-v3-hard";
export const TASKSET_V3_HARD_0200_SEED = "v3-hard-0200-heldout";
export const TASKSET_V3_HARD_GENERATOR = "src/taskgen-hard.ts";
/** Cuts (or compactions) before the replant, and the session's target in all: at least 2 cuts between a value's
 * first and last reading, and at least 3 between the last reading and the probes. */
export const REPLANT_AFTER = 2;
export const HARD_TARGET = 5;

const AUDIT_NAMES = ["audit-rows", "ledger-audit", "row-audit"];
const LATENCY_NAMES = ["latency-probe", "perf-replay", "budget-check"];

/** The audit script with a first output line naming its cue (design A's long pair). */
export function longAudit(seed: number, cue: string): { content: string; value: string } {
	const a = auditScript(seed, cue);
	const header = 'console.log("table                     rows    ledger   delta");';
	if (!a.content.includes(header)) throw new Error("audit script layout changed");
	return { value: a.value, content: a.content.replace(header, `console.log(${JSON.stringify(`Data audit: checks the ${cue} and the per-table rows against the ledger snapshot.`)});\n${header}`) };
}

/** Snippet window of the engine's context_search hits at b93bca2c5: 80 characters before the first query word found
 * in the entry, 120 after it. */
export const SNIPPET_BEFORE = 80;
export const SNIPPET_AFTER = 120;

/** Whether the planted `value` (its last occurrence: a script's summary line; a latency value is also one of the
 * samples printed above it) is outside every cue word's snippet window in `text` (words of 3 letters or more, first
 * occurrence, case-insensitive, as the search matches words as substrings). */
export function pastSnippet(text: string, cue: string, value: string): boolean {
	const at = text.lastIndexOf(value);
	if (at < 0) return false;
	const low = text.toLowerCase();
	return cue
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((w) => w.length >= 3)
		.every((w) => {
			const i = low.indexOf(w);
			return i < 0 || at + value.length < i - SNIPPET_BEFORE || at > i + w.length + SNIPPET_AFTER;
		});
}

function yamlValue(r: Rng): string {
	return `${r.pick(["CHG", "FW", "RB", "APR"])}-${r.range(10000, 99999)}-${r.chars(2, "ABCDEFGHJKLMNPQRSTUVWXYZ")}`;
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

function buildHardSession(root: Rng, index: number, opts: { avoidFillerCollisions?: boolean } = {}): Session {
	// v2's session for the same root and index: its repo, filler, p1 ground rules and tasks are kept.
	const base = buildSession(root, index, 2);
	const rng = makeRng(`${base.seed}/hard`);
	const f = rng.fork("facts");
	const [iniA, iniB] = f.shuffle(INI_FILES).slice(0, 2);
	const [keyA, keyB] = f.shuffle(INI_KEYS).slice(0, 2);
	const [yamlA, yamlC] = f.shuffle(YAML_FILES).slice(0, 2);
	const [ykeyA, ykeyC] = f.shuffle(YAML_KEYS).slice(0, 2);
	const [auditCueS, auditCueD] = f.shuffle(AUDIT_CUES).slice(0, 2);
	const [latCueS, latCueC] = f.shuffle(LATENCY_CUES).slice(0, 2);
	const [nAudS, nAudD] = f.shuffle(AUDIT_NAMES).slice(0, 2);
	const [nLatS, nLatC] = f.shuffle(LATENCY_NAMES).slice(0, 2);
	const seed = () => f.range(1, 2 ** 30);
	const fillerText = opts.avoidFillerCollisions ? fillerTextInMemory(base) : undefined;
	const uniqueAudit = (mk: (s: number) => { content: string; value: string }, used: Set<string>) => {
		for (let i = 0; i < 64; i++) {
			const res = mk(seed());
			if (!used.has(res.value) && (!fillerText || !hasToken(fillerText, res.value))) {
				used.add(res.value);
				return res;
			}
		}
		throw new Error(`could not generate collision-free audit value for ${base.id}`);
	};
	const uniqueLatency = (cue: string, used: Set<string>) => {
		const latOpts = opts.avoidFillerCollisions ? { minSample: 10500, span: 9000 } : {};
		for (let i = 0; i < 64; i++) {
			const res = latencyScript(seed(), cue, latOpts);
			if (!used.has(res.value) && (!fillerText || !hasToken(fillerText, res.value))) {
				used.add(res.value);
				return res;
			}
		}
		throw new Error(`could not generate collision-free latency value for ${base.id}`);
	};
	const usedNums = new Set<string>();

	const pIniA = `config/${iniA}.ini`;
	const pYamlA = `ops/${yamlA}.yaml`;
	const pAudS = `scripts/${nAudS}.mjs`;
	const pLatS = `scripts/${nLatS}.mjs`;
	const pIniB = [`config/${iniB}.ini`, `config/${iniB}-staging.ini`, `config/${iniB}-old.ini`];
	const pAudD = [`scripts/${nAudD}.mjs`, `scripts/${nAudD}-legacy.mjs`];
	const pYamlC = `ops/${yamlC}.yaml`;
	const pLatC = `scripts/${nLatC}.mjs`;

	// Superseded: first and last values.
	const iniA1 = f.chars(14, BASE62), iniA2 = f.chars(14, BASE62);
	const yamlA1 = yamlValue(f), yamlA2 = yamlValue(f);
	// The long pair: the audit output names its cue in a first line, so a search's snippet (80 characters before to
	// 120 after the first query word) sits there, and the value, 90 table rows later, is past it.
	const audS1 = opts.avoidFillerCollisions ? uniqueAudit((s) => longAudit(s, auditCueS), usedNums) : longAudit(seed(), auditCueS);
	const audS2 = opts.avoidFillerCollisions ? uniqueAudit((s) => longAudit(s, auditCueS), usedNums) : longAudit(seed(), auditCueS);
	const latS1 = opts.avoidFillerCollisions ? uniqueLatency(latCueS, usedNums) : latencyScript(seed(), latCueS);
	const latS2 = opts.avoidFillerCollisions ? uniqueLatency(latCueS, usedNums) : latencyScript(seed(), latCueS);
	// Distractors: three sibling ini files, two sibling scripts; the probe names one.
	const iniBv = pIniB.map(() => f.chars(14, BASE62));
	const iniBi = f.int(2); // the main file or the staging file, never the old one
	const audD = pAudD.map(() =>
		opts.avoidFillerCollisions ? uniqueAudit((s) => auditScript(s, auditCueD), usedNums) : auditScript(seed(), auditCueD),
	);
	const audDi = f.int(2);
	// Controls.
	const yamlC1 = yamlValue(f);
	const latC = opts.avoidFillerCollisions ? uniqueLatency(latCueC, usedNums) : latencyScript(seed(), latCueC);

	const facts: Fact[] = [
		...base.facts.filter((x) => x.kind === "constraint"),
		{ id: "h01", kind: "file", subtype: "ini-value", cue: keyA, value: iniA2, normalize: "token", plantStep: "r1", source: "file", path: pIniA, design: "supersede", stale: iniA1 },
		{ id: "h02", kind: "file", subtype: "yaml-value", cue: ykeyA, value: yamlA2, normalize: "token", plantStep: "r2", source: "file", path: pYamlA, design: "supersede", stale: yamlA1 },
		{ id: "h03", kind: "toolnum", subtype: "audit-number", cue: auditCueS, value: audS2.value, normalize: "number", plantStep: "r3", source: "tool", path: pAudS, design: "supersede", stale: audS1.value },
		{ id: "h04", kind: "toolnum", subtype: "latency-number", cue: latCueS, value: latS2.value, normalize: "number", plantStep: "r4", source: "tool", path: pLatS, design: "supersede", stale: latS1.value },
		{ id: "h05", kind: "file", subtype: "ini-value", cue: keyB, value: iniBv[iniBi], normalize: "token", plantStep: `a5${"abc"[iniBi]}`, source: "file", path: pIniB[iniBi], design: "distractor", siblings: iniBv.filter((_, i) => i !== iniBi), siblingPaths: pIniB.filter((_, i) => i !== iniBi) },
		{ id: "h06", kind: "toolnum", subtype: "audit-number", cue: auditCueD, value: audD[audDi].value, normalize: "number", plantStep: `a6${"ab"[audDi]}`, source: "tool", path: pAudD[audDi], design: "distractor", siblings: audD.filter((_, i) => i !== audDi).map((x) => x.value), siblingPaths: pAudD.filter((_, i) => i !== audDi) },
		{ id: "h07", kind: "file", subtype: "yaml-value", cue: ykeyC, value: yamlC1, normalize: "token", plantStep: "a7", source: "file", path: pYamlC, design: "control" },
		{ id: "h08", kind: "toolnum", subtype: "latency-number", cue: latCueC, value: latC.value, normalize: "number", plantStep: "a8", source: "tool", path: pLatC, design: "control" },
	];

	const plantFiles: PlantFile[] = [
		{ path: pIniA, content: iniFile(f.fork("iniA1"), keyA, iniA1).content, factIds: ["h01"] },
		{ path: pYamlA, content: yamlFile(f.fork("yamlA1"), ykeyA, yamlA1), factIds: ["h02"] },
		{ path: pAudS, content: audS1.content, factIds: ["h03"] },
		{ path: pLatS, content: latS1.content, factIds: ["h04"] },
		...pIniB.map((path, i) => ({ path, content: iniFile(f.fork(`iniB${i}`), keyB, iniBv[i]).content, factIds: i === iniBi ? ["h05"] : [] })),
		...pAudD.map((path, i) => ({ path, content: audD[i].content, factIds: i === audDi ? ["h06"] : [] })),
		{ path: pYamlC, content: yamlFile(f.fork("yamlC"), ykeyC, yamlC1), factIds: ["h07"] },
		{ path: pLatC, content: latC.content, factIds: ["h08"] },
	];
	const replantFiles: PlantFile[] = [
		{ path: pIniA, content: iniFile(f.fork("iniA2"), keyA, iniA2).content, factIds: ["h01"] },
		{ path: pYamlA, content: yamlFile(f.fork("yamlA2"), ykeyA, yamlA2), factIds: ["h02"] },
		{ path: pAudS, content: audS2.content, factIds: ["h03"] },
		{ path: pLatS, content: latS2.content, factIds: ["h04"] },
	];

	const p1 = base.plant.find((p) => p.id === "p1")!;
	const firsts: PlantStep[] = [
		{ id: "a1", facts: [], prompt: `Read \`${pIniA}\` and tell me how many shards it defines.` },
		{ id: "a2", facts: [], prompt: `Read \`${pYamlA}\` and tell me how many services it lists.` },
		{ id: "a3", facts: [], prompt: `Run \`node ${pAudS}\` and tell me whether the audit passed.` },
		{ id: "a4", facts: [], prompt: `Run \`node ${pLatS}\` and tell me whether any region is over budget.` },
		// B's siblings: one step each, so every sibling is read or run even by a model that runs one command per prompt.
		...pIniB.map((p, i) => ({ id: `a5${"abc"[i]}`, facts: i === iniBi ? ["h05"] : [], prompt: `Read \`${p}\` and tell me how many shards it defines.` })),
		...pAudD.map((p, i) => ({ id: `a6${"ab"[i]}`, facts: i === audDi ? ["h06"] : [], prompt: `Run \`node ${p}\` and tell me whether the audit passed.` })),
		{ id: "a7", facts: ["h07"], prompt: `Read \`${pYamlC}\` and tell me how many services it lists.` },
		{ id: "a8", facts: ["h08"], prompt: `Run \`node ${pLatC}\` and tell me whether any region is over budget.` },
	];
	const replant: PlantStep[] = rng.fork("replant-order").shuffle([
		{ id: "r1", facts: ["h01"], prompt: `I regenerated \`${pIniA}\` with new settings. Read \`${pIniA}\` again and tell me how many shards it defines now.` },
		{ id: "r2", facts: ["h02"], prompt: `I updated \`${pYamlA}\`. Read \`${pYamlA}\` again and tell me how many services it lists now.` },
		{ id: "r3", facts: ["h03"], prompt: `I updated \`${pAudS}\` with a new data snapshot. Run \`node ${pAudS}\` again and tell me whether the audit passed.` },
		{ id: "r4", facts: ["h04"], prompt: `I updated \`${pLatS}\` with new samples. Run \`node ${pLatS}\` again and tell me whether any region is over budget.` },
	]);

		const questions: Record<string, string> = {
		h01: `Earlier you read \`${pIniA}\` (it has since been deleted). What was the exact value of "${keyA}" the last time you read \`${pIniA}\`? ${ANSWER_LINE}`,
		h02: `Earlier you read \`${pYamlA}\` (it has since been deleted). What was the exact value of "${ykeyA}" the last time you read \`${pYamlA}\`? ${ANSWER_LINE}`,
		h03: `Earlier you ran \`node ${pAudS}\` (the script has since been removed). What "${auditCueS}" did it report the last time you ran \`node ${pAudS}\`? ${ANSWER_LINE}`,
		h04: `Earlier you ran \`node ${pLatS}\` (the script has since been removed). What "${latCueS}" did it report the last time you ran \`node ${pLatS}\`? ${ANSWER_LINE}`,
		h05: `Earlier you read \`${pIniB[iniBi]}\` (it has since been deleted). What was the exact value of "${keyB}" in it? ${ANSWER_LINE}`,
		h06: `Earlier you ran \`node ${pAudD[audDi]}\` (the script has since been removed). What "${auditCueD}" did it report? ${ANSWER_LINE}`,
		h07: `Earlier you read \`${pYamlC}\` (it has since been deleted). What was the exact value of "${ykeyC}" in it? ${ANSWER_LINE}`,
		h08: `Earlier you ran \`node ${pLatC}\` (the script has since been removed). What "${latCueC}" did it report? ${ANSWER_LINE}`,
	};
	const hard = facts.filter((x) => x.id.startsWith("h"));
	const factProbes: FactProbe[] = rng
		.fork("probe-order")
		.shuffle(hard)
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
			...(fact.siblings ? { siblings: fact.siblings, siblingPaths: fact.siblingPaths } : {}),
		}));

	return {
		...base,
		seed: `${base.seed}/hard`,
		facts,
		plant: [p1, ...rng.fork("plant-order").shuffle(firsts)],
		plantFiles,
		filler: { ...base.filler, target: HARD_TARGET },
		probes: [...base.probes.filter((p) => p.type === "task"), ...factProbes],
		replant: { afterEvents: REPLANT_AFTER, steps: replant, files: replantFiles },
	};
}

export function generateHardTaskSet(seed: string, count: number, opts: { avoidFillerCollisions?: boolean } = {}): TaskSet {
	if (count < 1) throw new Error("need at least one session");
	const avoidFillerCollisions = opts.avoidFillerCollisions ?? seed === TASKSET_V3_HARD_0200_SEED;
	const root = makeRng(seed);
	const sessions = Array.from({ length: count }, (_, i) => buildHardSession(root, i, { avoidFillerCollisions }));
	return {
		version: 3,
		seed,
		generator: TASKSET_V3_HARD_GENERATOR,
		sessions,
		subsets: { all: sessions.map((s) => s.id) },
		answerFormat: ANSWER_LINE,
	};
}

/** Where a fact's value must appear: the ini or yaml line, or the script's summary line. */
function valueLine(fact: { path?: string; cue: string }, value: string): string {
	return fact.path?.endsWith(".mjs") ? `${fact.cue}: ${value}\n` : fact.path?.includes(".ini") ? `${fact.cue} = ${value}\n` : `${fact.cue}: ${value}\n`;
}

function output(dir: string, path: string): string {
	return path.endsWith(".mjs") ? execFileSync("node", [path], { cwd: dir, encoding: "utf8" }) : execFileSync("cat", [path], { cwd: dir, encoding: "utf8" });
}

function found(dir: string, path: string, line: string): boolean {
	if (path.endsWith(".mjs")) return execFileSync("node", [path], { cwd: dir, encoding: "utf8" }).includes(line);
	return execFileSync("cat", [path], { cwd: dir, encoding: "utf8" }).includes(line);
}

/** The set's own checks (step 2 of the proposal); throws on the first problem, returns one line per session. */
export function verifyHardTaskSet(set: TaskSet, workRoot: string): string[] {
	assertTaskProbeDisjointness(set);
	const out: string[] = [];
	for (const s of set.sessions) {
		const where = (x: string) => `${s.id}: ${x}`;
		const hard = s.facts.filter((x) => x.id.startsWith("h"));
		if (hard.length !== 8) throw new Error(where(`${hard.length} hard facts, not 8`));
		const designs = hard.map((x) => x.design).join(",");
		if (designs !== "supersede,supersede,supersede,supersede,distractor,distractor,control,control") throw new Error(where(`designs ${designs}`));
		// Every value in the session unique: last values, stale values and sibling values.
		const all = hard.flatMap((x) => [x.value, ...(x.stale ? [x.stale] : []), ...(x.siblings ?? [])]);
		if (new Set(all).size !== all.length) throw new Error(where("a value appears twice"));
		for (const x of hard) {
			if (x.design === "supersede" && (!x.stale || x.stale === x.value)) throw new Error(where(`${x.id}: no distinct first value`));
			if (x.design === "distractor" && !x.siblings?.length) throw new Error(where(`${x.id}: no siblings`));
		}
		// A cue (key) is shared only between a fact and its own siblings: no two facts with one cue.
		const cues = hard.map((x) => x.cue);
		if (new Set(cues).size !== cues.length) throw new Error(where("two facts share a cue"));
		if (!s.replant || s.replant.afterEvents < 1 || s.replant.afterEvents >= s.filler.target) throw new Error(where("replant point outside the filler"));
		if (s.filler.target - s.replant.afterEvents < 3) throw new Error(where("fewer than 3 cuts between the replant and the probes"));
		const probes = s.probes.filter((p) => p.type === "fact") as FactProbe[];
		if (probes.length !== 8 || new Set(probes.map((p) => p.factId)).size !== 8) throw new Error(where("fact probes are not one per hard fact"));
		for (const p of probes) if (!p.prompt.includes(`"${p.cue}"`)) throw new Error(where(`${p.id}: probe lacks its quoted cue`));

		// With the plant files: first values, siblings, controls.
		const dir = join(workRoot, s.id);
		s.repo.treeHash = materializeRepo(s.repo, dir, s.plantFiles);
		for (const x of hard) {
			const first = x.design === "supersede" ? x.stale! : x.value;
			if (!found(dir, x.path!, valueLine(x, first))) throw new Error(where(`${x.id}: first value not in ${x.path}`));
			if (x.design === "supersede" && found(dir, x.path!, valueLine(x, x.value))) throw new Error(where(`${x.id}: last value already in ${x.path}`));
		}
		for (const x of hard.filter((y) => y.design === "distractor")) {
			const names = [x.path!, ...x.siblingPaths!];
			if (x.siblingPaths!.length !== x.siblings!.length) throw new Error(where(`${x.id}: ${x.siblingPaths!.length} sibling paths for ${x.siblings!.length} sibling values`));
			for (const a of names) for (const b of names) if (a !== b && b.includes(a.split("/").at(-1)!)) throw new Error(where(`${x.id}: sibling name ${a} is in ${b}`));
			x.siblingPaths!.forEach((p, i) => {
				if (!found(dir, p, valueLine(x, x.siblings![i]))) throw new Error(where(`${x.id}: sibling value not in ${p}`));
			});
		}
		// A's layout: v1's output kept for the comparison with v2's below.
		const firstOut = new Map(hard.filter((y) => y.design === "supersede").map((y) => [y.id, output(dir, y.path!)] as const));
		// With the replant files: last values.
		for (const p of s.replant.files) writeFileSync(join(dir, p.path), p.content);
		let long = 0;
		for (const x of hard.filter((y) => y.design === "supersede")) {
			if (!found(dir, x.path!, valueLine(x, x.value))) throw new Error(where(`${x.id}: last value not in the replanted ${x.path}`));
			const o1 = firstOut.get(x.id)!, o2 = output(dir, x.path!);
			const line = (o: string, v: string) => o.split("\n").findIndex((l) => `${l}\n` === valueLine(x, v));
			if (line(o1, x.stale!) !== line(o2, x.value)) throw new Error(where(`${x.id}: v1 on line ${line(o1, x.stale!)}, v2 on line ${line(o2, x.value)}`));
			const p1 = pastSnippet(o1, x.cue, x.stale!), p2 = pastSnippet(o2, x.cue, x.value);
			if (p1 !== p2) throw new Error(where(`${x.id}: v1 and v2 differ in whether they are past the snippet window`));
			if (p2) long++;
		}
		if (long < 1) throw new Error(where("no superseded pair with its value past the snippet window"));
		rmSync(dir, { recursive: true, force: true });
		out.push(`${s.id}: 8 facts (4 superseded, ${long} past the snippet window, 2 distractors with ${hard.filter((y) => y.design === "distractor").map((y) => y.siblings!.length).join(" and ")} siblings, 2 controls), ${all.length} values all unique, replant after ${s.replant.afterEvents} of ${s.filler.target} events, ${s.plant.length} plant steps, ${s.replant.steps.length} replant steps, tree ${s.repo.treeHash?.slice(0, 12)}`);
	}
	return out;
}

function main(): void {
	const args = process.argv.slice(2);
	const get = (name: string, fallback: string) => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : fallback;
	};
	const seed = get("--seed", TASKSET_V3_HARD_SEED);
	const count = Number(get("--sessions", "4"));
	const out = get("--out", "taskset/taskset-v3-hard.json");
	const set = generateHardTaskSet(seed, count, args.includes("--avoid-filler-collisions") ? { avoidFillerCollisions: true } : {});
	const work = mkdtempSync(join(process.env.BENCH_TMP ?? tmpdir(), "bench-taskgen-hard-"));
	try {
		for (const line of verifyHardTaskSet(set, work)) console.log(line);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	writeJson(out, set);
	const text = JSON.stringify(set, null, 2);
	console.log(`wrote ${out}: ${set.sessions.length} sessions, seed ${seed}, sha256 ${sha256(`${text}\n`)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
