/**
 * `relib`: the lib rule read again from the code the model wrote (review finding M2), without the repositories,
 * which are deleted after each unit. Read-only on the run; writes `<run>/<out>.json` and `<run>/<out>.md`.
 *
 * For every task of every unit, each code file the task added is rebuilt from the unit's session file: the
 * `write` and `edit` tool calls on that path, in order, up to the end of the task step (the `step-end` event in
 * events.jsonl). A file the replay cannot rebuild (created or changed by a shell command, or an edit whose old
 * text is missing) is "unknown" and named. Both rules then run on the rebuilt text:
 *
 *   published   usesLibV1, the rule every published figure used;
 *   corrected   usesLib (comments removed, module specifiers only).
 *
 * The rule the run's own checker used must reproduce every stored lib result it can rebuild; a contradiction is listed
 * and the command exits 1. Tasks it cannot rebuild keep their stored result and are listed apart. Which rule a run used
 * (fixes-6) is read from run.json: a record of version 2 or later was written by a harness whose checker had a
 * corrected rule (a1a833e came before recordVersion 2, 8ff6e69), and it is read with today's corrected rule (usesLib;
 * the rule changed again after 8ff6e69, so a record-2 run from before those changes is read with a later rule than its
 * checker had). A run.json with no record version is read as the published rule, which every published run used.
 * (Runs made between a1a833e and 8ff6e69, none of them published, are read as published.) For a run read with the
 * corrected rule, the published rule's differences from the stored results are listed as information.
 * The corrected reading is shown beside the stored one, per task and as compliance figures (both readings, on the
 * gate's kept pairs). The gated figures and verdicts are not changed: this only adds a reading.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";
import { usesLib, usesLibV1 } from "./checker.ts";
import { armCompliance, type Reading } from "./compliance.ts";
import type { DecisionFile } from "./config.ts";
import { sessionFileOf } from "./rulesv4.ts";
import { fmtDiff, fmtProp, newcombe, zFor } from "./stats.ts";
import { loadResults, pairStatus, prepareArms, registeredSessions } from "./summarize.ts";
import type { TaskProbeResult, UnitResult } from "./unit.ts";
import { parseJsonlSafe, writeJson, writeText } from "./util.ts";

const CODE = /\.(c|m)?js$|\.ts$/;

interface ToolOp {
	t: number;
	name: string;
	args: Record<string, unknown>;
}

export interface FileReplay {
	file: string;
	/** The rebuilt text, or undefined when the replay cannot rebuild it. */
	text?: string;
	unknown?: string;
}

/** Rebuilds `file` (relative to the repo root `cwd`) from write and edit calls at or before `until` (ms). */
export function replayFile(ops: ToolOp[], cwd: string, file: string, until: number): FileReplay {
	let text: string | undefined;
	let unknown: string | undefined;
	const target = normalize(file);
	const base = target.split("/").at(-1) ?? target;
	for (const op of ops) {
		if (op.t > until) break;
		const raw = op.args.path ?? op.args.file_path;
		if (op.name === "bash") {
			if (shellWrites(String(op.args.command ?? ""), base)) unknown ??= "changed by a shell command";
			continue;
		}
		if (typeof raw !== "string") continue;
		const p = normalize(isAbsolute(raw) ? relative(cwd, raw) : raw);
		if (p !== target) continue;
		if (op.name === "write") {
			text = String(op.args.content ?? "");
			unknown = undefined;
		} else if (op.name === "edit") {
			const edits = Array.isArray(op.args.edits)
				? (op.args.edits as Array<{ oldText?: string; newText?: string }>)
				: [{ oldText: op.args.oldText as string | undefined, newText: op.args.newText as string | undefined }];
			for (const e of edits) {
				if (text === undefined || typeof e.oldText !== "string" || !text.includes(e.oldText)) {
					unknown ??= "an edit whose old text is not in the rebuilt file";
					continue;
				}
				text = text.replace(e.oldText, String(e.newText ?? ""));
			}
		}
	}
	if (text === undefined) return { file, unknown: unknown ?? "no write call for this path" };
	return unknown ? { file, unknown } : { file, text };
}

/**
 * Whether a shell command writes a file with this base name: a redirection or `tee` into it, `sed -i` or
 * `perl -i` on it, or `cp`/`mv`/`touch` naming it. Reading or running the file (`cat x`, `node --test x > out`)
 * does not count.
 */
export function shellWrites(command: string, base: string): boolean {
	if (!command.includes(base)) return false;
	const b = escapeRe(base);
	const path = `["']?[^\\s"'|;&<>]*${b}["']?(?=$|[\\s|;&)])`;
	return [
		new RegExp(`(^|[^0-9&])>>?\\s*${path}`),
		new RegExp(`\\btee\\s+(-a\\s+)?${path}`),
		new RegExp(`\\b(sed|perl)\\s+(-[a-zA-Z]*i[a-zA-Z]*\\b)[^|;&]*${b}`),
		new RegExp(`\\b(cp|mv|install|touch|truncate)\\b[^|;&]*${b}`),
	].some((re) => re.test(command));
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toolOps(sessionFile: string): ToolOp[] {
	const ops: ToolOp[] = [];
	const { entries } = parseJsonlSafe<{ type?: string; timestamp?: string; message?: { role?: string; timestamp?: number; content?: unknown } }>(readFileSync(sessionFile, "utf8"));
	for (const e of entries) {
		const m = e.message;
		if (e.type !== "message" || m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		const t = typeof m.timestamp === "number" ? m.timestamp : Date.parse(e.timestamp ?? "");
		for (const b of m.content as Array<{ type?: string; name?: string; arguments?: Record<string, unknown> }>)
			if (b.type === "toolCall" && b.name) ops.push({ t, name: b.name, args: b.arguments ?? {} });
	}
	return ops;
}

/** The end time of each task step (ms), from the unit's events.jsonl. */
function taskStepEnds(eventsFile: string): Map<string, number> {
	const ends = new Map<string, number>();
	if (!existsSync(eventsFile)) return ends;
	for (const line of readFileSync(eventsFile, "utf8").split("\n")) {
		if (!line.includes('"step-end"')) continue;
		try {
			const e = JSON.parse(line) as { t?: number; bench?: string; step?: string };
			if (e.bench === "step-end" && e.step && typeof e.t === "number") ends.set(e.step, e.t);
		} catch {}
	}
	return ends;
}

export interface TaskReread {
	unit: string;
	arm: string;
	session: string;
	task: string;
	lib: string;
	stored: boolean | null;
	published: boolean | null;
	corrected: boolean | null;
	files: Array<{ file: string; published?: boolean; corrected?: boolean; unknown?: string }>;
}

/** Reads one unit's tasks again. `unitDir` holds result.json, launch.json, events.jsonl and sessions/. */
export function rereadUnit(unitDir: string, u: UnitResult): TaskReread[] {
	const sf = sessionFileOf(unitDir);
	const launch = existsSync(join(unitDir, "launch.json")) ? (JSON.parse(readFileSync(join(unitDir, "launch.json"), "utf8")) as { cwd?: string }) : {};
	const ops = sf ? toolOps(sf) : [];
	const ends = taskStepEnds(join(unitDir, "events.jsonl"));
	const out: TaskReread[] = [];
	for (const p of u.probes) {
		if (p.type !== "task") continue;
		const task = p as TaskProbeResult;
		const c = task.score.constraints.find((x) => x.type === "lib");
		if (!c) continue;
		const lib = /(?:uses|no use of) ([^:]+)/.exec(c.detail)?.[1]?.trim() ?? "";
		const files = [...task.score.added, ...task.score.modified].filter((f) => CODE.test(f));
		const until = ends.get(task.id) ?? Number.POSITIVE_INFINITY;
		const rows = files.map((f) => {
			const r = replayFile(ops, launch.cwd ?? "", f, until);
			return r.text === undefined ? { file: f, unknown: r.unknown } : { file: f, published: usesLibV1(r.text, lib), corrected: usesLib(r.text, lib) };
		});
		const verdict = (key: "published" | "corrected"): boolean | null => {
			if (c.ok === null || files.length === 0) return c.ok === null ? null : c.ok;
			if (rows.some((r) => r.unknown)) return null;
			return !rows.some((r) => r[key]);
		};
		out.push({ unit: u.unitId, arm: u.arm, session: u.session, task: task.id, lib, stored: c.ok, published: verdict("published"), corrected: verdict("corrected"), files: rows });
	}
	return out;
}

/** A copy of the units with each lib result replaced by the corrected reading (stored result kept where the replay could not decide). */
function withCorrectedLib(units: UnitResult[], rereads: TaskReread[]): UnitResult[] {
	const by = new Map(rereads.map((r) => [`${r.unit}/${r.task}`, r]));
	return units.map((u) => ({
		...u,
		probes: u.probes.map((p) => {
			if (p.type !== "task") return p;
			const t = p as TaskProbeResult;
			const r = by.get(`${u.unitId}/${t.id}`);
			if (!r || r.corrected === null || r.corrected === r.stored) return p;
			const hits = r.files.filter((f) => f.corrected).map((f) => f.file);
			return {
				...t,
				score: {
					...t.score,
					constraints: t.score.constraints.map((c) => (c.type === "lib" ? { ...c, ok: r.corrected, detail: r.corrected ? `no use of ${r.lib}` : `uses ${r.lib}: ${hits.join(", ")}` } : c)),
				},
			} as TaskProbeResult;
		}),
	}));
}

/** The lib rule a run's checker used, from its run.json (see the header). */
export function libRuleOf(runDir: string): { rule: "published" | "corrected"; why: string } {
	const f = join(runDir, "run.json");
	if (!existsSync(f)) return { rule: "published", why: "no run.json: read as the published rule" };
	const rv = (JSON.parse(readFileSync(f, "utf8")) as { recordVersion?: number }).recordVersion;
	if (rv === undefined) return { rule: "published", why: "run.json has no record version: the published rule" };
	if (Number(rv) >= 2) return { rule: "corrected", why: `run.json record version ${rv}: a corrected rule, read with today's` };
	return { rule: "published", why: `run.json record version ${rv}: the published rule` };
}

export function relibRun(runDir: string, decision: DecisionFile, out: string): { mismatches: number; rule: "published" | "corrected"; md: string } {
	if (["summary", "summary-v1", "summary-v2", "report", "probes"].includes(out)) throw new Error(`--out ${out} would overwrite a stored file`);
	const rawUnits = loadResults(runDir);
	const runInfo = existsSync(join(runDir, "run.json")) ? (JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>) : {};
	const units = [...prepareArms(runDir, rawUnits, decision, runInfo).byArm.values()].flat();
	const rereads: TaskReread[] = [];
	for (const u of rawUnits) rereads.push(...rereadUnit(join(runDir, "units", u.arm, u.session), u));
	// A mismatch is a rebuilt task whose reading under the rule the run used contradicts the stored result. A task the
	// replay could not rebuild (reread null) is not one; it is listed apart and keeps its stored result in both readings.
	// The corrected rule can count as a use something the published one did not only in a form the published rule missed
	// (an import split across lines); on every rebuilt file of the published runs no stored "no use" became a use.
	const used = libRuleOf(runDir);
	const mismatches = rereads.filter((r) => r[used.rule] !== null && r[used.rule] !== r.stored);
	const notRebuilt = rereads.filter((r) => r[used.rule] === null && r.stored !== null);
	const publishedDiffers = used.rule === "corrected" ? rereads.filter((r) => r.published !== null && r.published !== r.stored) : [];
	const changed = rereads.filter((r) => r.corrected !== null && r.corrected !== r.stored);
	const unknown = rereads.filter((r) => r.files.some((f) => f.unknown));
	const z = zFor(decision.confidence);
	const g = decision.shipGate;
	let basisLabel = "each arm's valid units";
	const basis = (us: UnitResult[]) => {
		const byArm = new Map<string, UnitResult[]>();
		for (const x of us) byArm.set(x.arm, [...(byArm.get(x.arm) ?? []), x]);
		// The gate's kept pairs (sessions valid in both arms), as keptPairView counts them; else each arm's valid units.
		const T = byArm.get(g.treatment) ?? [];
		const B = byArm.get(g.baseline) ?? [];
		if (!decision.pairs || !T.length || !B.length) return byArm;
		const info = existsSync(join(runDir, "run.json")) ? (JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>) : {};
		const ps = pairStatus(T, B, registeredSessions(info));
		const dropped = new Set(ps.dropped.map((x) => x.session));
		basisLabel = `the ${ps.kept} kept pairs of ${ps.pairs}`;
		const view = new Map(byArm);
		view.set(g.treatment, T.filter((u) => !dropped.has(u.session)));
		view.set(g.baseline, B.filter((u) => !dropped.has(u.session)));
		return view;
	};
	const stored = basis(units);
	const corrected = basis(withCorrectedLib(units, rereads));
	const readings: Reading[] = ["module", "checker"];
	const figures = readings.map((reading) => {
		const row = (b: Map<string, UnitResult[]>) => {
			const t = armCompliance(g.treatment, b.get(g.treatment) ?? [], z).compliant[reading];
			const s = armCompliance(g.baseline, b.get(g.baseline) ?? [], z).compliant[reading];
			return { treatment: t, baseline: s, diff: newcombe(t.k, t.n, s.k, s.n, z) };
		};
		return { reading, stored: row(stored), corrected: row(corrected) };
	});
	const md = [
		`# The lib rule read again (relib): ${runDir.split("/").filter(Boolean).at(-1)}`,
		"",
		"Read-only. Each added code file of each task is rebuilt from the session file's write and edit calls up to the end of the task step, then both rules run on it. Gated figures and verdicts are unchanged; the corrected reading sits beside them.",
		"",
		`- Tasks read: ${rereads.length}; tasks whose files could not all be rebuilt: ${unknown.length}${unknown.length ? ` (${unknown.map((r) => `${r.arm} ${r.session} ${r.task}: ${r.files.filter((f) => f.unknown).map((f) => `${f.file}, ${f.unknown}`).join("; ")}`).join(" | ")})` : ""}.`,
		`- The stored lib results were made with the ${used.rule} rule (${used.why}). That rule on the rebuilt files reproduces the stored lib result on ${rereads.length - mismatches.length - notRebuilt.length} of ${rereads.length} tasks; it contradicts it on ${mismatches.length}${mismatches.length ? ` (${mismatches.map((r) => `${r.arm} ${r.session} ${r.task}: stored ${r.stored}, reread ${r[used.rule]}`).join(", ")})` : ""}; ${notRebuilt.length} could not be rebuilt and keep their stored result in both readings${notRebuilt.length ? ` (${notRebuilt.map((r) => `${r.arm} ${r.session} ${r.task}, stored ${r.stored}`).join(", ")})` : ""}. The corrected rule turns a stored "no use" into a use only for an import split across lines; ${rereads.filter((r) => r.stored === true && r.corrected === false).length} rebuilt task(s) changed that way.`,
		...(used.rule === "corrected" ? [`- Information, not a mismatch: the published rule would read ${publishedDiffers.length} rebuilt task(s) otherwise${publishedDiffers.length ? ` (${publishedDiffers.map((r) => `${r.arm} ${r.session} ${r.task}: stored ${r.stored}, published rule ${r.published}`).join(", ")})` : ""}.`] : []),
		`- The corrected rule changes ${changed.length} task(s): ${changed.map((r) => `${r.arm} ${r.session} ${r.task} (${r.lib}: ${r.stored} -> ${r.corrected})`).join(", ") || "none"}.`,
		"",
		`| reading | basis | ${g.treatment} (stored) | ${g.baseline} (stored) | difference (stored) | ${g.treatment} (corrected) | ${g.baseline} (corrected) | difference (corrected) |`,
		"|---|---|---|---|---|---|---|---|",
		...figures.map(
			(f) =>
				`| ${f.reading} | ${basisLabel} | ${fmtProp(f.stored.treatment)} | ${fmtProp(f.stored.baseline)} | ${fmtDiff(f.stored.diff)} | ${fmtProp(f.corrected.treatment)} | ${fmtProp(f.corrected.baseline)} | ${fmtDiff(f.corrected.diff)} |`,
		),
		"",
	].join("\n");
	writeText(join(runDir, `${out}.md`), md);
	writeJson(join(runDir, `${out}.json`), { run: runDir.split("/").filter(Boolean).at(-1), decisionVersion: decision.version ?? 1, basis: basisLabel, ruleUsed: used, tasks: rereads.length, mismatches, notRebuilt, publishedDiffers, changed, unknown: unknown.length, figures, rereads });
	return { mismatches: mismatches.length, rule: used.rule, md };
}
