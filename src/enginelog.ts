/** Parsers for the engine's engine.log lines (cuts, pins, pin decisions, silent-truncation warnings, length stops). */

export interface LogLine {
	at: number;
	text: string;
}

/** "2026-10-15T00:28:49.845Z [a] cut #1 ..." -> { at, text: "cut #1 ..." } (the mode tag is dropped). */
export function parseLogLine(line: string): LogLine | undefined {
	const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (?:\[[^\]]*\] )?(.*)$/.exec(line);
	if (!m) return undefined;
	return { at: Date.parse(m[1]), text: m[2] };
}

export interface CutLine {
	seq: number;
	at: number;
	before: number;
	after: number;
	budget: number;
	ratio: number;
	/** Why the cut was forced, when the engine says (0.5.0 RC5 on: "header format 1 -> 2", "memory re-cap: …"). */
	reason?: string;
}

/**
 * The engine's request-time cut line (the only cut line that carries the calibration ratio):
 * "cut #N at …", or with the reasons for a forced cut, "cut #N (reason; reason) at …" (0.5.0 RC5 on).
 */
export function parseCut(l: LogLine): CutLine | undefined {
	const m = /^cut #(\d+)(?: \((.+)\))? at \d+ entry=\S+ (\d+) -> (\d+) \(budget (\d+), ratio ([\d.]+)\)$/.exec(l.text);
	if (!m) return undefined;
	const cut: CutLine = { seq: +m[1], at: l.at, before: +m[3], after: +m[4], budget: +m[5], ratio: +m[6] };
	if (m[2] !== undefined) cut.reason = m[2];
	return cut;
}

export interface PinLine {
	seq: number;
	at: number;
	messages: number;
	tokens: number;
	cap: number;
	decisions: number;
	/** Logged for a guard trim's request-only header, not a committed cut. */
	guardTrim: boolean;
}

/** "pin #3: 4 user message(s), 512 tokens (cap 20000); 2 pointering decision(s)" */
export function parsePin(l: LogLine, guardTrim = false): PinLine | undefined {
	const m = /^pin #(\d+): (\d+) user message\(s\), (\d+) tokens \(cap (\d+)\)(?:; (\d+) pointering decision\(s\))?$/.exec(l.text);
	if (!m) return undefined;
	return { seq: +m[1], at: l.at, messages: +m[2], tokens: +m[3], cap: +m[4], decisions: m[5] ? +m[5] : 0, guardTrim };
}

/** "pin #3: user message 1a2b3c4d verbatim -> pointer (middle, oldest first)" */
export function parsePinDecision(l: LogLine): { seq: number; id: string; from: string; to: string; why: string } | undefined {
	const m = /^pin #(\d+): user message (\S+) (\S+) -> (\S+) \((.*)\)$/.exec(l.text);
	if (!m) return undefined;
	return { seq: +m[1], id: m[2], from: m[3], to: m[4], why: m[5] };
}

export type WarningKind = "evidence" | "detection" | "named" | "cleared" | "probe";

export interface WarningLine {
	kind: WarningKind;
	at: number;
	text: string;
	/** detection: the learned window. */
	window?: number;
	/** named: the truncated answer the engine names. */
	turn?: number;
	entry?: string;
	answerAt?: number;
	expected?: number;
	processed?: number;
	probe?: boolean;
}

/** Silent-truncation lines: evidence (quarantined sample), detection, named truncated answers, cleared evidence, probes. */
export function parseWarning(l: LogLine): WarningLine | undefined {
	const t = l.text;
	let m = /^plateau: truncated (probe answer|answer) entry=(\S+) turn=(\S+) at=(\S+) expected~(\d+) processed=(\d+)$/.exec(t);
	if (m)
		return {
			kind: "named",
			at: l.at,
			text: t,
			probe: m[1] === "probe answer",
			entry: m[2] === "?" ? undefined : m[2],
			turn: m[3] === "?" ? undefined : +m[3],
			answerAt: Date.parse(m[4]),
			expected: +m[5],
			processed: +m[6],
		};
	if (t.startsWith("silent truncation evidence cleared")) return { kind: "cleared", at: l.at, text: t };
	if (t.startsWith("silent truncation evidence ")) return { kind: "evidence", at: l.at, text: t };
	m = /^silent truncation: .*window -> (\d+)/.exec(t);
	if (m) return { kind: "detection", at: l.at, text: t, window: +m[1] };
	if (t.startsWith("probe: ")) return { kind: "probe", at: l.at, text: t };
	return undefined;
}

export interface ParsedLog {
	cuts: CutLine[];
	otherCuts: string[];
	pins: PinLine[];
	pinDecisions: Array<{ seq: number; id: string; from: string; to: string; why: string; line: string }>;
	warnings: WarningLine[];
	lengthStops: number;
}

export function parseEngineLog(text: string): ParsedLog {
	const out: ParsedLog = { cuts: [], otherCuts: [], pins: [], pinDecisions: [], warnings: [], lengthStops: 0 };
	let afterGuardTrim = false;
	for (const raw of text.split("\n")) {
		const l = parseLogLine(raw);
		if (!l) continue;
		const cut = parseCut(l);
		if (cut) out.cuts.push(cut);
		else if (/^(boundary |manual )?cut #/.test(l.text) || / cut #\d+/.test(l.text)) out.otherCuts.push(raw);
		const pin = parsePin(l, afterGuardTrim);
		if (pin) out.pins.push(pin);
		const d = parsePinDecision(l);
		if (d) out.pinDecisions.push({ ...d, line: raw });
		const w = parseWarning(l);
		if (w) out.warnings.push(w);
		if (l.text.startsWith("length stop")) out.lengthStops++;
		// A guard trim logs the pin of its request-only header on the next pin line.
		if (l.text.startsWith("guard trim")) afterGuardTrim = true;
		else if (pin) afterGuardTrim = false;
	}
	return out;
}
