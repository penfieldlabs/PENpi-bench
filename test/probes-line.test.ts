/** 0.9.0: probes.jsonl carries each v3 fact's hard-fact state (src/summarize.ts probeLine), so void and countable facts can be re-derived from the published records. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { probeLine } from "../src/summarize.ts";
import { unit } from "./fixtures/units.ts";

const line = (u: ReturnType<typeof unit>, i: number) => JSON.parse(JSON.stringify(probeLine(u, u.probes[i])));

test("probes.jsonl: a v3 fact's line carries its design, void and countable, as scored", () => {
	const u = unit("candidate", "s01", ["ok"]);
	(u.probes[0] as unknown as { hard: unknown }).hard = { design: "twostep", values: [], void: true, countable: false, missClass: "unknown" };
	const l = line(u, 0);
	assert.equal(l.hardDesign, "twostep");
	assert.equal(l.void, true);
	assert.equal(l.countable, false);
	// The rest of the line is unchanged.
	assert.equal(l.probe, "q1");
	assert.equal(l.exact, true);
});

test("probes.jsonl: a v2 fact and a task carry no hard-fact fields, so v2's lines read as before", () => {
	const u = unit("candidate", "s01", ["ok"]);
	for (const i of [0, 1]) {
		const l = line(u, i);
		for (const k of ["hardDesign", "void", "countable"]) assert.ok(!(k in l), `${u.probes[i].id}: ${k}`);
	}
	// A control fact has no countable at scoring time: the line leaves it out rather than inventing one.
	const c = unit("candidate", "s02", []);
	(c.probes[0] as unknown as { hard: unknown }).hard = { design: "control", values: [], void: false, missClass: "exact" };
	const l = line(c, 0);
	assert.equal(l.void, false);
	assert.ok(!("countable" in l));
});
