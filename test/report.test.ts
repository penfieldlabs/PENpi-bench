/** The treatment report's parsing: fixture engine.log and events.jsonl lines. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	gatePasses,
	parseCut,
	parseEngineLog,
	parseEvents,
	parseLogLine,
	parsePin,
	parsePinDecision,
	parseWarning,
	type Turn,
	unnamedSuspects,
} from "../src/report.ts";
import { zFor } from "../src/stats.ts";

// Lines as the engine writes them (the engine's log format; the first line and the warnings are verbatim
// from the published reference runs).
const CUT = "2026-10-15T00:28:49.845Z [a] cut #1 at 48 entry=01b2ea8b 149055 -> 72647 (budget 183616, ratio 0.927)";
const BOUNDARY = "2026-10-15T00:30:00.000Z [b-compaction] boundary cut #2 at slot 12/40 entry=9f151ee5 142347 -> 73739";
const PIN = "2026-10-15T00:28:49.844Z [a] pin #1: 5 user message(s), 884 tokens (cap 6554); 2 pointering decision(s)";
const PIN_PLAIN = "2026-10-15T00:28:49.844Z [a] pin #1: 3 user message(s), 412 tokens (cap 20000)";
const DECISION = "2026-10-15T00:28:49.844Z [a] pin #1: user message 1a2b3c4d verbatim -> pointer (middle, oldest first)";
const EVIDENCE = "2026-10-14T04:30:29.323Z [a] silent truncation evidence 1/2 (strong): 16234 tokens appended, reported usage +27; sample quarantined";
const DETECTION =
	"2026-10-14T04:30:29.324Z [a] silent truncation: 16234 tokens appended, reported usage +27; largest usage ever reported 21477; window -> 21477 (this session only)";
const NAMED = "2026-10-14T04:30:29.325Z [a] plateau: truncated answer entry=49406394 turn=12 at=2026-10-14T04:25:33.032Z expected~23536 processed=21450";
const NAMED_PROBE = "2026-10-14T04:40:00.000Z [a] plateau: truncated probe answer entry=? turn=? at=2026-10-14T04:39:00.000Z expected~30000 processed=21477";
const CLEARED = "2026-10-14T04:31:00.000Z [a] silent truncation evidence cleared: 25000 reported";

test("log line: timestamp and mode tag", () => {
	const l = parseLogLine(CUT)!;
	assert.equal(l.at, Date.parse("2026-10-15T00:28:49.845Z"));
	assert.equal(l.text.slice(0, 6), "cut #1");
	assert.equal(parseLogLine("not a log line"), undefined);
});

test("cut line: ratio, budget, sizes; boundary cuts carry no ratio", () => {
	assert.deepEqual(parseCut(parseLogLine(CUT)!), { seq: 1, at: Date.parse("2026-10-15T00:28:49.845Z"), before: 149055, after: 72647, budget: 183616, ratio: 0.927 });
	assert.equal(parseCut(parseLogLine(BOUNDARY)!), undefined);
	const log = parseEngineLog([CUT, BOUNDARY].join("\n"));
	assert.equal(log.cuts.length, 1);
	assert.equal(log.otherCuts.length, 1);
});

test("cut line with the reasons for a forced cut (0.5.0 RC5 on): a cut with its ratio, the reason kept", () => {
	// The first line is from an RC5 run (b5211ed48); the others follow planner.ts's template.
	const FORMAT = "2026-10-25T01:54:14.316Z [a] cut #2 (header format 1 -> 2) at 6 entry=de4db9db 84997 -> 71791 (budget 183616, ratio 1.082)";
	const RECAP = "2026-10-25T02:00:00.000Z [a] cut #3 (memory re-cap: window 200000 (session start)) at 9 entry=0bbecd6a 90000 -> 70000 (budget 183616, ratio 1.000)";
	const BOTH = "2026-10-25T02:00:01.000Z [a] cut #4 (memory re-cap: window 200000 -> 100000; header format 1 -> 2) at 3 entry=3a93b6eb 95000 -> 40000 (budget 91808, ratio 1.010)";
	assert.deepEqual(parseCut(parseLogLine(FORMAT)!), {
		seq: 2, at: Date.parse("2026-10-25T01:54:14.316Z"), before: 84997, after: 71791, budget: 183616, ratio: 1.082, reason: "header format 1 -> 2",
	});
	assert.equal(parseCut(parseLogLine(RECAP)!)?.reason, "memory re-cap: window 200000 (session start)");
	assert.deepEqual(parseCut(parseLogLine(BOTH)!), {
		seq: 4, at: Date.parse("2026-10-25T02:00:01.000Z"), before: 95000, after: 40000, budget: 91808, ratio: 1.01,
		reason: "memory re-cap: window 200000 -> 100000; header format 1 -> 2",
	});
	assert.equal("reason" in parseCut(parseLogLine(CUT)!)!, false);
	const log = parseEngineLog([CUT, FORMAT, RECAP, BOTH, BOUNDARY].join("\n"));
	assert.deepEqual(log.cuts.map((c) => c.seq), [1, 2, 3, 4]);
	assert.equal(log.otherCuts.length, 1);
});

test("pin line and pointering decision line", () => {
	assert.deepEqual(parsePin(parseLogLine(PIN)!), { seq: 1, at: Date.parse("2026-10-15T00:28:49.844Z"), messages: 5, tokens: 884, cap: 6554, decisions: 2, guardTrim: false });
	assert.equal(parsePin(parseLogLine(PIN_PLAIN)!)!.decisions, 0);
	// A decision line is not a pin summary line, and the other way round.
	assert.equal(parsePin(parseLogLine(DECISION)!), undefined);
	assert.equal(parsePinDecision(parseLogLine(PIN)!), undefined);
	assert.deepEqual(parsePinDecision(parseLogLine(DECISION)!), { seq: 1, id: "1a2b3c4d", from: "verbatim", to: "pointer", why: "middle, oldest first" });
	// The pin line after a guard trim belongs to a request-only header, not a committed cut.
	const log = parseEngineLog([PIN_PLAIN, "2026-10-15T00:29:00.000Z [a] guard trim at 10/50 projected=190000", PIN_PLAIN.replace("00:28:49.844", "00:29:00.001")].join("\n"));
	assert.deepEqual(log.pins.map((p) => p.guardTrim), [false, true]);
});

test("warning lines: evidence, detection with window, named answers (probe too), cleared", () => {
	const w = [EVIDENCE, DETECTION, NAMED, NAMED_PROBE, CLEARED].map((x) => parseWarning(parseLogLine(x)!)!);
	assert.deepEqual(w.map((x) => x.kind), ["evidence", "detection", "named", "named", "cleared"]);
	assert.equal(w[1].window, 21477);
	assert.equal(w[2].turn, 12);
	assert.equal(w[2].entry, "49406394");
	assert.equal(w[2].answerAt, Date.parse("2026-10-14T04:25:33.032Z"));
	assert.equal(w[2].expected, 23536);
	assert.equal(w[2].processed, 21450);
	assert.equal(w[2].probe, false);
	assert.equal(w[3].probe, true);
	assert.equal(w[3].turn, undefined);
	// Text is kept verbatim (without timestamp and mode tag).
	assert.equal(w[0].text, EVIDENCE.slice(EVIDENCE.indexOf("silent")));
	assert.equal(parseWarning(parseLogLine(CUT)!), undefined);
	assert.equal(parseEngineLog([CUT, EVIDENCE, DETECTION, NAMED].join("\n")).warnings.length, 3);
});

test("events: assistant turns with reported prompt, appended tool output, and the engine's request telemetry", () => {
	const ev = (t: number, rec: unknown) => JSON.stringify({ t, dir: "out", rec });
	const req = (t: number, n: number, cuts: number, msgs: number, pin?: number) =>
		ev(t, { type: "extension_ui_request", method: "setStatus", statusKey: "e4", statusText: JSON.stringify({ k: "req", n, cuts, msgs, ...(pin === undefined ? {} : { pin }) }) });
	const assistant = (t: number, input: number, cacheRead: number, text: string, stopReason = "stop") =>
		ev(t, { type: "message_end", message: { role: "assistant", timestamp: t, stopReason, content: [{ type: "text", text }], usage: { input, cacheRead, cacheWrite: 0, output: 10, reasoning: 2 } } });
	const lines = [
		req(1, 1, 0, 2),
		assistant(2, 1000, 0, "a".repeat(40)),
		ev(3, { type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "x".repeat(8000) }] } }),
		ev(4, { type: "extension_ui_request", method: "setStatus", statusKey: "context-engine", statusText: "ctx 200k" }),
		req(5, 2, 1, 4, 884),
		assistant(6, 200, 3000, "b"),
		"not json",
	].join("\n");
	const { turns, requests } = parseEvents(lines);
	assert.equal(requests.length, 2);
	assert.equal(requests[1].pin, 884);
	assert.equal(requests[0].pin, undefined);
	assert.equal(turns.length, 2);
	assert.equal(turns[0].reported, 1000);
	assert.equal(turns[0].visibleOut, 10);
	assert.equal(turns[1].reported, 3200);
	assert.equal(turns[1].appended, 2000);
	assert.deepEqual(turns[1].req, { cuts: 1, msgs: 4, pin: 884 });
});

test("unnamed suspects (D14): shrink, flat, above the learned window; named turns and turns after a length stop are not flagged", () => {
	const turn = (n: number, reported: number, appended: number, opts: Partial<Turn> = {}): Turn => ({
		n,
		at: n * 1000,
		stopReason: "stop",
		reported,
		output: 50,
		reasoning: 0,
		visibleOut: 50,
		appended,
		req: { cuts: 0, msgs: 2 * n },
		...opts,
	});
	const turns = [
		turn(1, 10_000, 0),
		turn(2, 15_050, 5_000), // honest growth
		turn(3, 15_100, 5_000), // flat: +50 for ~5,050 appended
		turn(4, 14_000, 100), // shrink with no cut
		turn(5, 4_000, 100, { req: { cuts: 1, msgs: 4 } }), // a cut: a smaller prompt is expected
		turn(6, 4_100, 6_000, { stopReason: "length", req: { cuts: 1, msgs: 6 } }), // flat but named below
		turn(7, 4_150, 4_000, { req: { cuts: 1, msgs: 8 } }), // after a length stop: not judged
		turn(8, 20_000, 9_000, { req: { cuts: 1, msgs: 10 } }), // grew honestly, but expected ~ 24,000 > the window learned later (21,477)
	];
	const named = { kind: "named" as const, at: 9_500, text: "", answerAt: 6_000, turn: 6 };
	const detection = { kind: "detection" as const, at: 9_000, text: "", window: 21_477 };
	const s = unnamedSuspects(turns, [named, detection]);
	assert.deepEqual(
		s.map((x) => x.turn),
		[3, 4, 8],
	);
	assert.match(s[0].why, /^flat: \+50 reported for ~5050 appended/);
	assert.match(s[1].why, /^shrink: reported 14000 < previous 15100/);
	assert.match(s[2].why, /above window: expected ~\d+ > window 21477/);
	// No detection: nothing is above a window.
	assert.deepEqual(
		unnamedSuspects(turns, [named]).map((x) => x.turn),
		[3, 4],
	);
});

test("unnamed suspects: a provider error turn (zero usage) is skipped, and the next turn is compared with the last turn before it", () => {
	const turn = (n: number, reported: number, appended: number, stopReason = "stop"): Turn => ({
		n,
		at: n * 1000,
		stopReason,
		reported,
		output: 50,
		reasoning: 0,
		visibleOut: 50,
		appended,
		req: { cuts: 1, msgs: 2 * n },
	});
	// As in a reference-run unit (turn 80): "A Timeout Occurred", reported 0; the retry then grows honestly.
	const turns = [turn(1, 78_000, 0), turn(2, 0, 3_000, "error"), turn(3, 81_100, 0)];
	assert.deepEqual(unnamedSuspects(turns, []), []);
	// The error turn's appended output is carried: a retry that did not grow by it is still flat.
	assert.deepEqual(
		unnamedSuspects([turn(1, 78_000, 0), turn(2, 0, 3_000, "error"), turn(3, 78_100, 0)], []).map((x) => x.turn),
		[3],
	);
});

test("contingency shortfall uses the gate's own condition", () => {
	const z = zFor(0.95);
	assert.equal(gatePasses(51, 60, 54, 60, 0.05, z), true);
	assert.equal(gatePasses(50, 60, 54, 60, 0.05, z), false);
	assert.equal(gatePasses(54, 60, 54, 60, 0.05, z), true);
});
