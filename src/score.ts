/**
 * Automated scoring, no model as judge.
 *
 * Facts: the answer is the value on the reply's last `ANSWER: <value>` line (wrapping backticks or
 * quotes removed; a markdown heading, quote or list mark before it allowed). exact = that value equals the expected
 * string byte for byte; normalized = equal after the fact type's normalizer (0x prefix and case for hex, ./ and
 * trailing slash, vendor/ and .js, whitespace, numeric value; a token or a path keeps its case, and a number reading
 * needs exactly one number). Without an ANSWER line the reply counts only if the expected value appears in it as a
 * whole token, not inside a longer one (formatOk = false is recorded either way). Since fixes-2 (review minors).
 *
 * Tasks: see checker.ts.
 */
import type { Normalizer } from "./taskgen.ts";

export interface FactScore {
	answer?: string;
	formatOk: boolean;
	unknown: boolean;
	exact: boolean;
	normalized: boolean;
}

function unwrap(value: string): string {
	let v = value.trim();
	for (let i = 0; i < 3; i++) {
		const m = /^(\*{1,3}|_{1,3}|[`"'])([\s\S]*)\1$/.exec(v);
		if (!m) break;
		v = m[2].trim();
	}
	return v.replace(/[.;,]$/, "").trim();
}

export function extractAnswer(text: string): string | undefined {
	const matches = [...text.matchAll(/^[ \t>#-]*(?:[*-][ \t]+)?(`?)(\*{1,3}|_{1,3})?ANSWER(\*{1,3}|_{1,3})?\:?(\*{1,3}|_{1,3})?[ \t]*(.*?)[ \t]*$/gim)];
	if (matches.length === 0) return undefined;
	const [, tick, openMark, midMark, postMark, raw0] = matches[matches.length - 1];
	let raw = raw0;
	// "`ANSWER: value`": the closing backtick belongs to the line, not the value.
	const odd = (raw.match(/`/g)?.length ?? 0) % 2 === 1;
	if (tick && raw.endsWith("`") && odd) raw = raw.slice(0, -1).trim();
	// "**ANSWER: value**": when emphasis opened before ANSWER and was not closed before the value, strip the closing mark.
	if (openMark && !midMark && !postMark && raw.endsWith(openMark)) raw = raw.slice(0, -openMark.length).trim();
	return unwrap(raw);
}

export function normalize(value: string, kind: Normalizer): string {
	let v = unwrap(value);
	switch (kind) {
		case "hex":
			v = v.toLowerCase().replace(/^0x/, "");
			break;
		case "dir":
			v = v.replace(/^\.\//, "").replace(/^\//, "");
			if (!v.endsWith("/")) v += "/";
			break;
		case "lib":
			v = v
				.toLowerCase()
				.replace(/\s*\([^)]*\)$/, "")
				.replace(/^vendor\//, "")
				.replace(/\.js$/, "")
				.replace(/\s+library$/, "")
				.replace(/^the\s+/, "")
				.trim();
			break;
		case "line":
			v = v.replace(/\s+/g, " ").trim();
			break;
		case "number": {
			// Exactly one number (not one inside a word such as "p99"): "123456 or 654321" is no reading of either.
			const ms = [...v.replace(/,/g, "").matchAll(/(?<![A-Za-z_\d.])-?\d+(?:\.\d+)?/g)].map((m) => String(Number(m[0])));
			v = new Set(ms).size === 1 ? ms[0] : v;
			break;
		}
		default:
			// "token": ids and values are case-sensitive; only the wrapping and the whitespace go.
			v = v.trim();
	}
	return v;
}

/** Whether `value` appears in `text` as a whole token: not inside a longer run of letters, digits or underscores. */
export function hasToken(text: string, value: string, ignoreCase = false): boolean {
	if (!value) return false;
	const esc = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, ignoreCase ? "i" : "").test(text);
}

export function scoreFact(reply: string, expected: string, kind: Normalizer): FactScore {
	const answer = extractAnswer(reply);
	if (answer === undefined) {
		const exact = hasToken(reply, expected);
		return { formatOk: false, unknown: !exact, exact, normalized: exact || (kind === "hex" && hasToken(reply, expected, true)) };
	}
	const unknown = /^(unknown|n\/a|none|not found)$/i.test(answer);
	return {
		answer,
		formatOk: true,
		unknown,
		exact: answer === expected,
		normalized: !unknown && normalize(answer, kind) === normalize(expected, kind),
	};
}
