/**
 * The fixed floor of decision version 4, read by hand from published tarballs (fixes-6). Read-only.
 *
 *   node scripts/floor-check.ts <run: folder or tarball> <reference: folder or tarball> [--decision configs/decision-v4.json]
 *
 * The gate pins its floor reference (r2) by the digest of r2's stored run.json and units/ (`inputsSha256`). A
 * packed copy has mapped paths and only the published files, so it never hashes as pinned, and a rebuild from the
 * tarballs reads the floor as NOT EVALUATED. This script prints what a reviewer needs to check the floor anyway:
 *
 *   - the reference read on its own kept pairs, beside the figures the decision pins for it (pairs, exact facts
 *     without the left-out facts, compliance on the named tasks);
 *   - both runs on the sessions kept in both: the run's treatment arm and the reference arm, in total and per session;
 *   - the floor arithmetic (how far below the reference, against the points the decision allows).
 *
 * It uses the gate's own code (prepareArms, keptSessions, partialOn, flaggedProbes), so its figures are the ones a
 * rebuild from the stored reference prints. It is NOT the gated reading: the gate also needs the reference's inputs to
 * hash as pinned, and its verdict is the one in the run's own summary.json.
 *
 * A tarball is unpacked into a temporary folder and removed afterwards; the run is the one folder in it that holds a
 * run.json and is not the reference, and the reference is the folder the decision names. Check the tarball first:
 * `tar -xzf <t>.tar.gz && cd <name> && sha256sum -c SHA256SUMS`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type DecisionFile, loadDecision } from "../src/config.ts";
import { readingInputsSha256 } from "../src/rulesv4.ts";
import { flaggedProbes } from "../src/scan.ts";
import { keptSessions, loadResults, partialOn, prepareArms, registeredSessions } from "../src/summarize.ts";
import { readJson } from "../src/util.ts";

type KN = { k: number; n: number };
const pct = (x: KN) => (x.n ? `${((100 * x.k) / x.n).toFixed(1)}%` : "n/a");
const kn = (x: KN) => `${x.k}/${x.n}`;
const share = (x: KN) => (x.n ? x.k / x.n : Number.NaN);

/** Run folders (holding run.json) at the top of a folder or one level down. */
function runDirs(root: string): string[] {
	const out: string[] = [];
	const look = (d: string, depth: number) => {
		if (existsSync(join(d, "run.json"))) out.push(d);
		else if (depth < 2) for (const n of readdirSync(d)) if (statSync(join(d, n)).isDirectory()) look(join(d, n), depth + 1);
	};
	look(root, 0);
	return out;
}

/** A folder as given, or a tarball unpacked into `tmp`. */
function open(path: string, tmp: string[]): string {
	if (!statSync(path).isFile()) return resolve(path);
	const d = mkdtempSync(join(tmpdir(), "floor-check-"));
	tmp.push(d);
	execFileSync("tar", ["-xzf", resolve(path), "-C", d]);
	return d;
}

export function floorCheck(runArg: string, refArg: string, decision: DecisionFile): string[] {
	const partial = decision.fixedFloor?.reference && "inputsSha256" in decision.fixedFloor.reference ? decision.fixedFloor.reference : undefined;
	if (!decision.fixedFloor || !partial) throw new Error("this decision has no partial fixed floor with a pinned reference");
	const f = decision.fixedFloor;
	const g = decision.shipGate;
	const tmp: string[] = [];
	try {
		const refRoot = open(refArg, tmp);
		const runRoot = open(runArg, tmp);
		const refDir = runDirs(refRoot).find((d) => basename(d) === partial.run);
		if (!refDir) throw new Error(`no folder named ${partial.run} with a run.json in ${refArg}`);
		const runs = runDirs(runRoot).filter((d) => basename(d) !== partial.run);
		if (runs.length !== 1) throw new Error(`${runArg} holds ${runs.length} runs other than the reference; give the run's own folder`);
		const runDir = runs[0];
		const read = (dir: string) => {
			const info = readJson<Record<string, unknown>>(join(dir, "run.json"));
			return { info, byArm: prepareArms(dir, loadResults(dir), decision, info).byArm };
		};
		const now = read(runDir);
		const ref = read(refDir);
		const T = now.byArm.get(g.treatment) ?? [];
		const kept = keptSessions(T, now.byArm.get(g.baseline) ?? [], registeredSessions(now.info));
		const refT = ref.byArm.get(partial.arm) ?? [];
		const refKept = keptSessions(refT, ref.byArm.get(g.baseline) ?? [], registeredSessions(ref.info));
		const flagged = flaggedProbes(refDir, partial.arm);
		const whole = partialOn(refT, refKept, partial, f.reading, flagged);
		const e = partial.expected;
		const asPinned = refKept.size === e.pairs && whole.facts.k === e.facts.k && whole.facts.n === e.facts.n && whole.compliance.k === e.compliance.k && whole.compliance.n === e.compliance.n;
		const digest = readingInputsSha256(refDir);
		const both = [...kept].filter((s) => refKept.has(s)).sort();
		const on = (units: typeof T, sessions: Iterable<string>, fl?: Set<string>) => partialOn(units, new Set(sessions), partial, f.reading, fl);
		const a = on(T, both);
		const b = on(refT, both, flagged);
		const what = `exact fact recall without ${partial.leaveOutFacts.join(", ") || "none"}; compliance (${f.reading} reading) on ${partial.tasks.join(", ")}`;
		const lines = [
			"# Fixed floor, checked by hand (NOT the gated reading)",
			"",
			`This is not the gated reading. The gate also needs ${partial.run}'s inputs to hash as pinned, and its verdict is the one in the run's own summary.json. These are the figures the gate's own code gives from the files given here.`,
			"",
			`- run: ${basename(runDir)} (${g.treatment}), ${kept.size} kept pairs`,
			`- reference: ${partial.run} (${partial.arm}); flagged reference probes left out: ${flagged.size}${flagged.size ? ` (${[...flagged].sort().join(", ")})` : ""}`,
			`- inputs digest of the reference given: ${digest.slice(0, 12)}; pinned: ${partial.inputsSha256.slice(0, 12)}; ${digest === partial.inputsSha256 ? "matches (the stored run)" : "does not match (expected for a packed copy: mapped paths, only the published files)"}`,
			`- the reference on its own kept pairs: ${refKept.size} pairs, facts ${kn(whole.facts)}, compliance ${kn(whole.compliance)}; the decision pins ${e.pairs} pairs, facts ${e.facts.k}/${e.facts.n}, compliance ${e.compliance.k}/${e.compliance.n}: ${asPinned ? "the same" : "DIFFERENT"}`,
			`- measured: ${what}`,
			"",
			`On the ${both.length} sessions kept in both runs:`,
			"",
			`| | ${g.treatment} (${basename(runDir)}) | ${partial.arm} (${partial.run}) | below the reference (negative: above) | allowed |`,
			"|---|---|---|---|---|",
			`| facts | ${pct(a.facts)} (${kn(a.facts)}) | ${pct(b.facts)} (${kn(b.facts)}) | ${(100 * (share(b.facts) - share(a.facts))).toFixed(1)} points | ${(100 * f.factPoints).toFixed(0)} points |`,
			`| compliance | ${pct(a.compliance)} (${kn(a.compliance)}) | ${pct(b.compliance)} (${kn(b.compliance)}) | ${(100 * (share(b.compliance) - share(a.compliance))).toFixed(1)} points | ${(100 * f.compliancePoints).toFixed(0)} points |`,
			"",
			`Per session ("run" is ${basename(runDir)}'s ${g.treatment}, "reference" ${partial.run}'s ${partial.arm}):`,
			"",
			"| session | run facts | reference facts | run compliance | reference compliance |",
			"|---|---|---|---|---|",
			...both.map((s) => {
				const x = on(T, [s]);
				const y = on(refT, [s], flagged);
				return `| ${s} | ${kn(x.facts)} | ${kn(y.facts)} | ${kn(x.compliance)} | ${kn(y.compliance)} |`;
			}),
			"",
			"Not the gated reading (see the top).",
		];
		return lines;
	} finally {
		for (const d of tmp) rmSync(d, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const at = args.indexOf("--decision");
	const decisionPath = at >= 0 ? args[at + 1] : join(dirname(fileURLToPath(import.meta.url)), "..", "configs", "decision-v4.json");
	const pos = at >= 0 ? args.filter((_, i) => i !== at && i !== at + 1) : args;
	if (pos.length !== 2) {
		console.error("usage: node scripts/floor-check.ts <run: folder or tarball> <reference: folder or tarball> [--decision <file>]");
		process.exit(2);
	}
	console.log(floorCheck(pos[0], pos[1], loadDecision(resolve(decisionPath))).join("\n"));
}
