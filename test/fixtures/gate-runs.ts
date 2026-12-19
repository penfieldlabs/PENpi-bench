/**
 * Synthetic run folders for the 0.8.0 gate's reading (src/gate080.ts readGate), for the tests of the paths the 0.8.0
 * run took none of: no Pi, no model. A bench root of its own holds a small task set (one retrieval fact a session);
 * each run folder has run.json, units.jsonl and per unit result.json, an empty billing.json and an empty session file
 * (so the request check reads it as recorded and scanned).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionFile } from "../../src/config.ts";
import type { UnitResult } from "../../src/unit.ts";
import { sha256 } from "../../src/util.ts";
import { unit } from "./units.ts";

export const SESSIONS = ["s01", "s02"];
const TASKSET = "taskset/gate-fixture.json";
export const DECISION_SHA256 = "d".repeat(64);
const TASKSET_BODY = JSON.stringify({
	version: 2,
	sessions: SESSIONS.map((id) => ({ id, probes: [{ type: "fact", id: "q1", factId: "f1", kind: "file", expected: "x" }] })),
});
export const TASKSET_SHA256 = sha256(TASKSET_BODY);

/** A bench root with the fixture's task set: SESSIONS, each with one retrieval fact q1 (kind "file"). */
export function gateBench(): string {
	const root = mkdtempSync(join(tmpdir(), "gate-fixture-"));
	mkdirSync(join(root, "taskset"));
	writeFileSync(join(root, TASKSET), TASKSET_BODY);
	return root;
}

export const removeBench = (root: string) => rmSync(root, { recursive: true, force: true });

/** The decision file's fields the reading needs: none of the rescoring rules, so units read as written. */
export const DECISION = {} as DecisionFile;

export interface FixtureUnit {
	arm: "candidate" | "reference";
	session: string;
	/** Default true. */
	valid?: boolean;
	/** The fact answered right (default) or "unknown". */
	miss?: boolean;
	/** Completed compactions recorded in the unit's one step (the summarization line). */
	compactions?: number;
	/** The engine log's counting line (src/counting-path.ts): a path, or "none" for a log with no such line. Unset: no engine.log. */
	counting?: "exact" | "fallback" | "none";
}

function result(u: FixtureUnit): UnitResult {
	const r = unit(u.arm, u.session, [], u.valid ?? true) as unknown as Record<string, unknown> & { probes: Record<string, unknown>[] };
	const fact = r.probes[0];
	fact.toolCalls = ["context_search"];
	if (u.miss) {
		fact.reply = "unknown";
		fact.score = { answer: "unknown", exact: false, normalized: false, unknown: true, formatOk: true };
	}
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
	r.steps = [{ id: "w001", compactions: Array.from({ length: u.compactions ?? 0 }, () => ({ ok: true, usage })) }];
	return r as unknown as UnitResult;
}

/**
 * Writes a run folder `dir` with the given units. `sessions` is what run.json registers (default SESSIONS); with
 * `runJson: false` the folder has no run.json, as a run stopped before it began.
 */
export function writeRun(
	dir: string,
	units: FixtureUnit[],
	opts: { sessions?: string[]; runJson?: boolean; runInfo?: Record<string, unknown> } = {},
): string {
	mkdirSync(dir, { recursive: true });
	if (opts.runJson !== false) {
		const commitA = "a".repeat(40);
		const commitB = "b".repeat(40);
		const treeA = "1".repeat(64);
		const treeB = "2".repeat(64);
		writeFileSync(
			join(dir, "run.json"),
			JSON.stringify({
				runName: dir.split("/").at(-1),
				mock: false,
				billing: { kind: "openrouter", upstream: "https://openrouter.ai/api/v1", provider: "StreamLake" },
				benchUncommittedChanges: 0,
				decisionSha256: DECISION_SHA256,
				taskset: TASKSET,
				tasksetSha256: TASKSET_SHA256,
				sessions: opts.sessions ?? SESSIONS,
				finishedAt: "2026-12-01T00:00:00.000Z",
				recordVersion: 2,
				agents: {
					reference: { commit: commitA, pinned: commitA, build: { ok: true, treeSha256AtStart: treeA } },
					candidate: { commit: commitB, pinned: commitB, build: { ok: true, treeSha256AtStart: treeB } },
				},
				agentTreeSha256AtEnd: { reference: treeA, candidate: treeB },
				isolation: { mode: "bwrap", toolShell: ["bwrap"] },
				...opts.runInfo,
			}),
		);
	}
	const rows: string[] = [];
	for (const u of units) {
		const ud = join(dir, "units", u.arm, u.session);
		mkdirSync(join(ud, "sessions"), { recursive: true });
		writeFileSync(join(ud, "result.json"), JSON.stringify(result(u)));
		writeFileSync(join(ud, "billing.json"), JSON.stringify({ rows: [] }));
		writeFileSync(join(ud, "sessions", "session.jsonl"), "");
		if (u.counting) {
			const line = u.counting === "none" ? "" : `2026-11-26T00:00:00.000Z telemetry ${JSON.stringify(u.counting === "exact" ? { k: "counting", path: "exact", entry: "ds-v41flash" } : { k: "counting", path: "fallback", reason: "offline" })}\n`;
			writeFileSync(join(ud, "engine.log"), `2026-11-26T00:00:00.000Z [a] state loaded models=[] caps=0 seq=0\n${line}`);
		}
		rows.push(JSON.stringify({ arm: u.arm, session: u.session, valid: u.valid ?? true }));
	}
	writeFileSync(join(dir, "units.jsonl"), rows.length ? `${rows.join("\n")}\n` : "");
	return dir;
}

/** Every session of SESSIONS in both arms, all valid and right, but for the overrides (matched by arm and session). */
export function clean(over: FixtureUnit[] = []): FixtureUnit[] {
	return SESSIONS.flatMap((s) => (["candidate", "reference"] as const).map((arm) => over.find((o) => o.arm === arm && o.session === s) ?? { arm, session: s }));
}
