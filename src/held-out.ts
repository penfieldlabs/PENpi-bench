/**
 * The held-out check's reading (the 0.8.0 gate): a report line, outside the gate's sets and its reproduction rule,
 * like N's. 0.8.0's `context_search` changes (`offset`, and `from:` on a result hit) were built on sessions from the
 * in-sample seeds (src/taskgen-twostep.ts, IN_SAMPLE_SEEDS); this reads the candidate against the reference (0.7.0,
 * which has neither) on a set from another seed, on the probes whose first search hits the cap. Pinned before the run:
 *   - capped: the probe's first context_search reports more full matches than its first page shows ("more not
 *     shown": matches above the hits shown). A partial reply ("no entry has every word") reports no full matches and
 *     is not capped.
 *   - facts right: exact answers, of the capped probes whose fact is not void (src/hard-facts.ts);
 *   - searches to the answer: the probe's context_search calls;
 *   - offset used: probes with a search on a later page (an offset above 0, read from the reply, so a build without
 *     `offset` never counts);
 *   - a sibling's value given: an answer that is another planted value of a like result (miss class wrong-file,
 *     wrong-hop or wrong-occurrence).
 * The same lines are given over every non-void probe of the set, for scale. Only valid units of the named task set
 * are read.
 *
 * Usage: node src/held-out.ts --taskset taskset/taskset-v3-twostep-held-out.json <runDir> [<runDir> ...] [--json <out>]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type DecisionFile, loadDecision } from "./config.ts";
import { pinnedDecisionPath, prepareArms } from "./summarize.ts";
import type { TaskSet } from "./taskgen.ts";
import type { UnitResult } from "./unit.ts";
import { sha256, writeJson } from "./util.ts";

export const HELD_OUT_ARMS = ["candidate", "reference"] as const;
const SIBLING = new Set(["wrong-file", "wrong-hop", "wrong-occurrence"]);

interface Search {
	matches?: number;
	ids?: string[];
	offset?: number;
}
export interface HeldOutProbe {
	type: string;
	factId?: string;
	score?: { exact?: boolean };
	searchCalls?: number;
	searches?: Search[];
	hard?: { design?: string; void?: boolean; missClass?: string };
}
export interface HeldOutUnit {
	arm: string;
	session: string;
	valid: boolean;
	tasksetSha256?: string;
	probes: HeldOutProbe[];
}

/** The first search shows fewer than its full matches. */
export function firstSearchCapped(p: HeldOutProbe): boolean {
	const q = p.searches?.[0];
	return !!q && !q.offset && (q.matches ?? 0) > (q.ids?.length ?? 0);
}

export interface HeldOutLine {
	probes: number;
	exact: number;
	searches: number[];
	meanSearches: number | null;
	offsetUsed: number;
	siblingGiven: number;
	list: string[];
}

function line(probes: Array<HeldOutProbe & { session: string }>): HeldOutLine {
	const searches = probes.map((p) => p.searchCalls ?? p.searches?.length ?? 0);
	return {
		probes: probes.length,
		exact: probes.filter((p) => p.score?.exact).length,
		searches,
		meanSearches: searches.length ? +(searches.reduce((a, b) => a + b, 0) / searches.length).toFixed(2) : null,
		offsetUsed: probes.filter((p) => (p.searches ?? []).some((q) => (q.offset ?? 0) > 0)).length,
		siblingGiven: probes.filter((p) => SIBLING.has(p.hard?.missClass ?? "")).length,
		list: probes.map((p) => `${p.session}:${p.factId} ${p.hard?.missClass ?? "?"}, ${p.searchCalls ?? p.searches?.length ?? 0} searches`),
	};
}

export interface HeldOutReading {
	tasksetSha256: string;
	seed: string;
	inSample: string[];
	arms: Record<string, { units: number; valid: number; capped: Record<string, HeldOutLine>; all: Record<string, HeldOutLine> }>;
}

/** The reading, per arm and per fact design (twostep, nth, control) and over all of them. */
export function readHeldOut(set: TaskSet, tasksetSha256: string, units: HeldOutUnit[]): HeldOutReading {
	if (!set.heldOut) throw new Error(`task set ${set.seed} is not a held-out set`);
	const arms: HeldOutReading["arms"] = {};
	for (const arm of HELD_OUT_ARMS) {
		const us = units.filter((u) => u.arm === arm && u.tasksetSha256 === tasksetSha256).sort((a, b) => a.session.localeCompare(b.session));
		const valid = us.filter((u) => u.valid);
		const facts = valid.flatMap((u) => u.probes.filter((p) => p.type === "fact" && p.hard?.design && !p.hard.void).map((p) => ({ ...p, session: u.session })));
		const by = (xs: typeof facts) => Object.fromEntries([["all", line(xs)], ...["twostep", "nth", "control"].map((d) => [d, line(xs.filter((p) => p.hard?.design === d))])]);
		arms[arm] = { units: us.length, valid: valid.length, capped: by(facts.filter(firstSearchCapped)), all: by(facts) };
	}
	return { tasksetSha256, seed: set.seed, inSample: set.heldOut.inSample, arms };
}

export function heldOutMarkdown(r: HeldOutReading): string {
	const out = [
		"## Held-out check (report only)",
		"",
		`Task set seed \`${r.seed}\` (sha256 \`${r.tasksetSha256.slice(0, 12)}\`), held out from ${r.inSample.map((s) => `\`${s}\``).join(", ")}. Probes whose first search hits the cap; facts not void.`,
		"",
		"| arm | design | capped probes | exact | mean searches | offset used | sibling's value given |",
		"|---|---|---|---|---|---|---|",
	];
	for (const [arm, a] of Object.entries(r.arms))
		for (const [d, l] of Object.entries(a.capped)) out.push(`| ${arm} | ${d} | ${l.probes} | ${l.exact} | ${l.meanSearches ?? "n/a"} | ${l.offsetUsed} | ${l.siblingGiven} |`);
	out.push("", "Over every non-void probe, for scale:", "", "| arm | units valid | probes | exact | mean searches | offset used | sibling's value given |", "|---|---|---|---|---|---|---|");
	for (const [arm, a] of Object.entries(r.arms)) {
		const l = a.all.all;
		out.push(`| ${arm} | ${a.valid} of ${a.units} | ${l.probes} | ${l.exact} | ${l.meanSearches ?? "n/a"} | ${l.offsetUsed} | ${l.siblingGiven} |`);
	}
	return `${out.join("\n")}\n`;
}

export function loadUnits(dirs: string[], decision?: DecisionFile): HeldOutUnit[] {
	const units: HeldOutUnit[] = [];
	for (const dir of dirs) {
		if (!existsSync(`${dir}/units`)) continue;
		const raw: UnitResult[] = [];
		for (const arm of readdirSync(`${dir}/units`))
			for (const s of readdirSync(`${dir}/units/${arm}`)) {
				const f = `${dir}/units/${arm}/${s}/result.json`;
				if (existsSync(f)) raw.push(JSON.parse(readFileSync(f, "utf8")) as UnitResult);
			}
		let d = decision;
		if (!d && existsSync(join(dir, "run.json"))) {
			try {
				d = loadDecision(pinnedDecisionPath(dir));
			} catch {}
		}
		if (d) {
			const info = existsSync(join(dir, "run.json")) ? (JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as Record<string, unknown>) : {};
			units.push(...([...prepareArms(dir, raw, d, info).byArm.values()].flat() as unknown as HeldOutUnit[]));
		} else {
			units.push(...(raw as unknown as HeldOutUnit[]));
		}
	}
	return units;
}

function main(): void {
	const args = process.argv.slice(2);
	const take = (name: string) => {
		const i = args.indexOf(name);
		if (i < 0) return undefined;
		const v = args[i + 1];
		args.splice(i, 2);
		return v;
	};
	const tasksetPath = take("--taskset");
	const jsonOut = take("--json");
	if (!tasksetPath || !args.length) throw new Error("usage: node src/held-out.ts --taskset <held-out set> <runDir> [<runDir> ...] [--json <out>]");
	const text = readFileSync(tasksetPath);
	const reading = readHeldOut(JSON.parse(text.toString("utf8")) as TaskSet, sha256(text), loadUnits(args));
	if (jsonOut) writeJson(jsonOut, reading);
	process.stdout.write(heldOutMarkdown(reading));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
