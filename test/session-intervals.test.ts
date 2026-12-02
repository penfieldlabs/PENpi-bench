/** Session-level paired intervals (review finding M4). Run: node --test test/ */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bootstrapPaired, newcombe, pairedT, tCdf, tQuantile } from "../src/stats.ts";
import { sessionIntervals } from "../src/summarize.ts";
import type { UnitResult } from "../src/unit.ts";

const close = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test("t distribution: CDF and quantiles match tables", () => {
	close(tQuantile(0.975, 28), 2.0484);
	close(tQuantile(0.975, 9), 2.2622);
	close(tQuantile(0.975, 1000), 1.9623);
	close(tCdf(0, 5), 0.5, 1e-9);
	close(tCdf(2.0484, 28), 0.975);
});

test("pairedT: mean of per-session differences with a t half-width", () => {
	// differences 0.1, 0.3, 0.2, 0.4: mean 0.25, sd 0.1291, se 0.06455, t(0.975, 3) = 3.1824
	const pairs = [0.1, 0.3, 0.2, 0.4].map((d) => ({ kA: Math.round((0.5 + d) * 10), nA: 10, kB: 5, nB: 10 }));
	const r = pairedT(pairs, 0.95);
	close(r.d, 0.25, 1e-9);
	close(r.hi - r.d, 3.1824 * (0.12910 / 2), 1e-3);
	assert.equal(r.sessions, 4);
});

test("bootstrapPaired: reproducible, pooled point estimate, interval around it", () => {
	const pairs = Array.from({ length: 29 }, (_, i) => ({ kA: 9 + (i % 2), nA: 10, kB: i % 5 === 0 ? 0 : 7, nB: 10 }));
	const a = bootstrapPaired(pairs, 0.95);
	const b = bootstrapPaired(pairs, 0.95);
	assert.deepEqual(a, b);
	const kA = pairs.reduce((s, p) => s + p.kA, 0);
	const kB = pairs.reduce((s, p) => s + p.kB, 0);
	close(a.d, kA / 290 - kB / 290, 1e-12);
	assert.ok(a.lo < a.d && a.d < a.hi);
	// clustering (whole sessions lost) makes the session interval wider than Newcombe's
	const nc = newcombe(kA, 290, kB, 290);
	assert.ok(a.hi - a.lo > nc.hi - nc.lo);
});

function unit(arm: string, session: string, facts: boolean[], tasks: boolean[]): UnitResult {
	return {
		unitId: `r.${arm}.${session}`,
		arm,
		session,
		valid: true,
		invalidReasons: [],
		probes: [
			...facts.map((exact, i) => ({ id: `q${i}`, type: "fact", score: { exact, normalized: exact } })),
			...tasks.map((success, i) => ({ id: `t${i}`, type: "task", score: { success, constraints: [] } })),
		],
	} as unknown as UnitResult;
}

test("sessionIntervals: Newcombe as gated, beside the paired t and the bootstrap, on sessions valid in both arms", () => {
	const byArm = new Map<string, UnitResult[]>([
		["candidate", [unit("candidate", "s01", [true, true], [true]), unit("candidate", "s02", [true, false], [true]), unit("candidate", "s03", [true, true], [true])]],
		["stock", [unit("stock", "s01", [false, false], [true]), unit("stock", "s02", [true, false], [false]), { ...unit("stock", "s03", [true, true], [true]), valid: false } as UnitResult]],
	]);
	const r = sessionIntervals(byArm, { treatment: "candidate", baseline: "stock" }, 0.95);
	const facts = r.json[0];
	assert.equal(facts.sessions, 2);
	assert.deepEqual([facts.treatment, facts.baseline], [{ k: 3, n: 4 }, { k: 1, n: 4 }]);
	assert.deepEqual(facts.newcombe, newcombe(3, 4, 1, 4));
	close(facts.pairedT.d, 0.5, 1e-12);
	assert.match(r.markdown.join("\n"), /not gated/);
	// task success: every task passed in both arms in s01, and the s02 pair differs, so not degenerate
	assert.equal(r.json[2].pairedT.degenerate, false);
});

test("sessionIntervals: when no session differs, the session intervals print n/a, not a zero-width interval", () => {
	const same = (arm: string, s: string) => unit(arm, s, [true], [true]);
	const byArm = new Map<string, UnitResult[]>([
		["candidate", [same("candidate", "s01"), same("candidate", "s02"), same("candidate", "s03")]],
		["stock", [same("stock", "s01"), same("stock", "s02"), same("stock", "s03")]],
	]);
	const r = sessionIntervals(byArm, { treatment: "candidate", baseline: "stock" }, 0.95);
	const tasks = r.json[2];
	assert.equal(tasks.pairedT.degenerate, true);
	assert.equal(tasks.bootstrap.degenerate, true);
	const line = r.markdown.find((l) => l.startsWith("| task success"));
	assert.ok(line?.includes("n/a (no session differs) | n/a (no session differs) |"), line);
	assert.ok(!line?.includes("[+0.0, +0.0]"));
});
