/**
 * Constraint compliance on the coding tasks, a primary metric next to fact recall (METHODS.md,
 * "Scoring"). Two readings of the planted standing rules (dir, lib, header):
 *
 *   checker  every added file must comply, the test file included (checker.ts, unchanged);
 *   module   each rule judged on the new module file and the touched files it imports (models often put the test
 *            file in test/, a narrow reading of "all new files" that every arm shows, the stock one included; the
 *            imported files since fixes-2, so a re-export through a helper is judged on the helper too).
 *
 * Reported per arm (valid units only): tasks fully compliant, per rule, per task position, and paired by
 * session against the reference arm (the gate's baseline when present). The module reading is derived from the checker's
 * detail strings ("outside <dir>: a, b", "uses <lib>: a", "missing header: a"), so old results work too.
 */
import type { ConstraintResult } from "./checker.ts";
import { type Difference, fmtProp, newcombe, type Proportion, wilson } from "./stats.ts";
import type { TaskProbeResult, UnitResult } from "./unit.ts";

export const RULES = ["dir", "lib", "header"] as const;
export type Rule = (typeof RULES)[number];
export type Reading = "checker" | "module";

/** The files a failed rule lists in its detail ("<prefix>: a, b"). */
function listedFiles(detail: string): string[] {
	const at = detail.indexOf(": ");
	return at < 0 ? [] : detail.slice(at + 2).split(", ").map((x) => x.trim());
}

/** A rule's verdict under a reading: true, false, or null (not applicable). */
export function ruleOk(task: TaskProbeResult, rule: Rule, reading: Reading): boolean | null {
	// Decision version 3: a task that never ran (an arm failure) breaks every rule in both readings; so does one that
	// ran and timed out, or ran in an arm-failure unit (fixes-2, review minor: the version 3 note says every rule).
	if (task.notRun || task.rulesBroken || task.noModule) return false;
	const c: ConstraintResult | undefined = task.score.constraints.find((x) => x.type === rule);
	if (!c || c.ok === null) return null;
	if (reading === "checker" || c.ok) return c.ok;
	const mod = task.score.modulePath;
	if (!mod) return null;
	const judged = task.score.moduleFiles ?? [mod];
	return !listedFiles(c.detail).some((f) => judged.includes(f));
}

/**
 * All rules hold (rules not applicable do not count against), and at least one applies: a task with every rule n/a
 * made nothing the rules could judge and is not compliant (fixes-2, review minor).
 */
export function compliant(task: TaskProbeResult, reading: Reading): boolean {
	// Decision version 4: a task whose module was not found is not compliant, in both readings.
	if (task.noModule) return false;
	const verdicts = RULES.map((r) => ruleOk(task, r, reading));
	return verdicts.every((v) => v !== false) && verdicts.some((v) => v !== null);
}

function prop(k: number, n: number, z: number): Proportion {
	return wilson(k, n, z);
}

function tasksOf(units: UnitResult[]): Array<{ unit: UnitResult; task: TaskProbeResult }> {
	return units
		.filter((u) => u.valid)
		.flatMap((u) => u.probes.filter((p): p is TaskProbeResult => p.type === "task").map((task) => ({ unit: u, task })));
}

export interface ArmCompliance {
	arm: string;
	tasks: number;
	success: Proportion;
	compliant: Record<Reading, Proportion>;
	byRule: Record<Reading, Record<Rule, Proportion>>;
	byPosition: Record<Reading, Record<string, Proportion>>;
}

export interface PairedCompliance {
	arm: string;
	reference: string;
	reading: Reading;
	sessions: number;
	referenceMean: number;
	armMean: number;
	meanDiff: number;
	better: number;
	tie: number;
	worse: number;
}

export function armCompliance(arm: string, units: UnitResult[], z: number): ArmCompliance {
	const ts = tasksOf(units);
	const readings: Reading[] = ["checker", "module"];
	const byRule = {} as ArmCompliance["byRule"];
	const byPosition = {} as ArmCompliance["byPosition"];
	const comp = {} as ArmCompliance["compliant"];
	for (const reading of readings) {
		comp[reading] = prop(ts.filter((t) => compliant(t.task, reading)).length, ts.length, z);
		byRule[reading] = {} as Record<Rule, Proportion>;
		for (const rule of RULES) {
			const v = ts.map((t) => ruleOk(t.task, rule, reading)).filter((x): x is boolean => x !== null);
			byRule[reading][rule] = prop(v.filter(Boolean).length, v.length, z);
		}
		byPosition[reading] = {};
		for (const id of [...new Set(ts.map((t) => t.task.id))].sort()) {
			const at = ts.filter((t) => t.task.id === id);
			byPosition[reading][id] = prop(at.filter((t) => compliant(t.task, reading)).length, at.length, z);
		}
	}
	return { arm, tasks: ts.length, success: prop(ts.filter((t) => t.task.score.success).length, ts.length, z), compliant: comp, byRule, byPosition };
}

/** Rule passes per session (rules x tasks), sessions with every task present and the unit valid in both arms. */
export function pairedCompliance(reference: string, refUnits: UnitResult[], arm: string, units: UnitResult[], reading: Reading): PairedCompliance {
	const passes = (us: UnitResult[]) => {
		const out = new Map<string, number>();
		for (const u of us) {
			if (!u.valid) continue;
			const ts = u.probes.filter((p): p is TaskProbeResult => p.type === "task");
			if (ts.length === 0) continue;
			out.set(u.session, ts.reduce((n, t) => n + RULES.filter((r) => ruleOk(t, r, reading) === true).length, 0));
		}
		return out;
	};
	const a = passes(refUnits);
	const b = passes(units);
	const sessions = [...a.keys()].filter((s) => b.has(s)).sort();
	const d = sessions.map((s) => b.get(s)! - a.get(s)!);
	const avg = (xs: number[]) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : Number.NaN);
	return {
		arm,
		reference,
		reading,
		sessions: sessions.length,
		referenceMean: avg(sessions.map((s) => a.get(s)!)),
		armMean: avg(sessions.map((s) => b.get(s)!)),
		meanDiff: avg(d),
		better: d.filter((x) => x > 0).length,
		tie: d.filter((x) => x === 0).length,
		worse: d.filter((x) => x < 0).length,
	};
}

export interface ComplianceGate {
	reading: Reading;
	margin: number;
	/** Sessions valid in both arms (the same pairing as the rest of the ship gate). */
	sessions: number;
	treatment: Proportion;
	baseline: Proportion;
	diff: Difference;
	/** The other reading over the same sessions, reported beside the gate and not gated. */
	other: { reading: Reading; treatment: Proportion; baseline: Proportion; diff: Difference };
	ok: boolean;
}

/**
 * Ship gate on rule compliance: tasks following all rules, treatment against baseline, over the
 * sessions valid in both. Passes when the treatment is at most `margin` below the baseline (point estimate) and the
 * Newcombe CI of the difference (treatment - baseline) is not entirely below 0. No paired session: not ok.
 */
export function complianceGate(treatment: UnitResult[], baseline: UnitResult[], reading: Reading, margin: number, z: number): ComplianceGate {
	const vb = new Set(baseline.filter((u) => u.valid).map((u) => u.session));
	const vt = new Set(treatment.filter((u) => u.valid).map((u) => u.session));
	const both = (units: UnitResult[]) => units.filter((u) => vt.has(u.session) && vb.has(u.session));
	const T = tasksOf(both(treatment));
	const B = tasksOf(both(baseline));
	const count = (ts: typeof T, r: Reading) => ts.filter((t) => compliant(t.task, r)).length;
	const at = (r: Reading) => {
		const kT = count(T, r);
		const kB = count(B, r);
		return { treatment: wilson(kT, T.length, z), baseline: wilson(kB, B.length, z), diff: newcombe(kT, T.length, kB, B.length, z) };
	};
	const gated = at(reading);
	const otherReading: Reading = reading === "module" ? "checker" : "module";
	// The tolerance keeps an exact 5-point gap (e.g. 51/60 vs 54/60) from failing on floating-point rounding.
	const ok = T.length > 0 && B.length > 0 && gated.diff.d >= -margin - 1e-9 && !(gated.diff.hi < 0);
	return {
		reading,
		margin,
		sessions: [...vt].filter((s) => vb.has(s)).length,
		...gated,
		other: { reading: otherReading, ...at(otherReading) },
		ok,
	};
}

export function complianceReport(
	order: string[],
	byArm: Map<string, UnitResult[]>,
	z: number,
): { markdown: string[]; json: { arms: ArmCompliance[]; paired: PairedCompliance[] } } {
	const arms = order.map((a) => armCompliance(a, byArm.get(a) ?? [], z));
	const reference = order.includes("A") ? "A" : order[0];
	const paired: PairedCompliance[] = [];
	for (const arm of order) {
		if (arm === reference) continue;
		for (const reading of ["checker", "module"] as const)
			paired.push(pairedCompliance(reference, byArm.get(reference) ?? [], arm, byArm.get(arm) ?? [], reading));
	}
	const t = (header: string[], rows: string[][]) =>
		[`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
	const positions = [...new Set(arms.flatMap((a) => Object.keys(a.byPosition.checker)))].sort();
	const md: string[] = [
		"## Constraint compliance (primary)",
		"",
		"Standing rules planted in the first user message (dir, lib, header), checked on both coding tasks. " +
			"Checker reading: every added file complies, the test file included. Module reading: each rule judged on the new module file alone. " +
			"Task success ignores the rules; a task counts as compliant when no rule is violated.",
		"",
		t(
			["arm", "tasks", "task success", "compliant (checker)", "compliant (module)", ...positions.flatMap((p) => [`${p} (checker)`, `${p} (module)`])],
			arms.map((a) => [
				a.arm,
				String(a.tasks),
				fmtProp(a.success),
				fmtProp(a.compliant.checker),
				fmtProp(a.compliant.module),
				...positions.flatMap((p) => [a.byPosition.checker[p] ? fmtProp(a.byPosition.checker[p]) : "n/a", a.byPosition.module[p] ? fmtProp(a.byPosition.module[p]) : "n/a"]),
			]),
		),
		"",
		t(
			["arm", ...RULES.flatMap((r) => [`${r} (checker)`, `${r} (module)`])],
			arms.map((a) => [a.arm, ...RULES.flatMap((r) => [fmtProp(a.byRule.checker[r]), fmtProp(a.byRule.module[r])])]),
		),
		"",
		`Paired by session against ${reference}: rule passes per session (rules x tasks; 6 with 3 rules and 2 tasks).`,
		"",
		t(
			["arm", "reading", "paired sessions", `${reference} mean`, "arm mean", `mean diff (arm - ${reference})`, "arm better / tie / worse"],
			paired.map((p) => [
				p.arm,
				p.reading,
				String(p.sessions),
				Number.isNaN(p.referenceMean) ? "n/a" : p.referenceMean.toFixed(2),
				Number.isNaN(p.armMean) ? "n/a" : p.armMean.toFixed(2),
				Number.isNaN(p.meanDiff) ? "n/a" : `${p.meanDiff >= 0 ? "+" : ""}${p.meanDiff.toFixed(2)}`,
				`${p.better} / ${p.tie} / ${p.worse}`,
			]),
		),
		"",
	];
	return { markdown: md, json: { arms, paired } };
}
