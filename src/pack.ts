/**
 * Packs raw run data for publication: a tarball with SHA256SUMS, outside git (results/README.md).
 *
 *   node src/cli.ts pack --out <dir> --name <name> [--map <from>=<to> ...] [--forbid <text> ...] [--redact <rules.json>] <run> [<run> ...]
 *
 * For each run: run.json (and any run.part*.json), units.jsonl, the run's stored summaries and readings
 * (summary.md and .json, summary-v1, summary-v2 and the other stored readings, as the record of each gate), and per
 * unit result.json, events.jsonl, engine.log, billing.json, launch.json, stderr.log, the session file, the agent's
 * settings.json and models.json, and the generated engine wrapper. Other derived files (probes.jsonl, reports, a fix
 * branch's re-readings) are left out: rebuild them with `cli.ts summarize --out <name>` and `cli.ts report`. Each text file goes through the path map (`--map /abs/prefix=$NAME`, longest first,
 * counted in SCRUB.json), then a scan: a key-shaped string, a non-empty auth.json, an email other than the
 * fixture author, any `--forbid` text, or anything defaultForbid() matches left after mapping (the packing user's name,
 * the host name, a home folder path, another agent session's scratch folder, an unrelated temporary file) stops the
 * pack before anything is written to `--out`. The scan always runs on the mapped text, so a mapped path (`/home/<user>/...` turned into `$RUNS/...`) does
 * not trip it.
 *
 * A file with a NUL byte (review R9) goes through the same map, redactions and scan, read byte for byte (latin1, so
 * every byte maps to one character and is written back unchanged), and SCRUB.json lists it. It is never copied raw.
 *
 * Hand redactions (`--redact <rules.json>`) run after the map and before the scan: each rule names the packed
 * file (its path inside the tarball), the text to replace (exact `find`, or a `pattern` regex) and the reason. The
 * match is replaced by `[redacted: <reason>]`, each redaction is recorded in SCRUB.json, a rule that matches
 * nothing stops the pack (a stale rule), and a JSON or JSONL file that no longer parses after a redaction stops it
 * too. The stored run files are never changed.
 *
 * Recorded lengths (fixes-6): result.json records each compaction summary's length as Pi reported it
 * (`summaryChars`), and decision version 4 accepts a session file's compaction entry only when its summary has that
 * length. The map and the redactions change summary lengths in the packed session file, so for each compaction whose
 * raw entry passes that check, the packed result.json gets the packed summary's length (keepSummaryCheck). The entries
 * are read as version 4 reads them: before the first probe of the task set the run pinned. An entry that fails the
 * check on the raw run, or that has no entry there, is left as it is; if it would pass the check on the packed copy,
 * the pack stops. For every unit the pack then reads version 4's whole summary reading (rulesv4 summaryReading: the
 * entries before the probes, whether they are confirmed and why not, which planted values the summary holds) on the
 * stored files and on the packed ones, and stops if the two differ in anything. Each change is listed in SCRUB.json under `recordedChanges` (file, field, compaction, old and new
 * value, reason); a run whose task set is not found as pinned gets no change, and `recordedChangesSkipped` says so. No
 * other recorded value is changed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURE_AUTHOR } from "./repo.ts";
import { type CompactionEntry, compactionsBeforeProbes, isRecordedCompaction, recordedCompactions, runTaskset, sessionFileOf, summaryReading } from "./rulesv4.ts";
import { sha256File } from "./util.ts";

const BENCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const UNIT_FILES = [/^result\.json$/, /^events\.jsonl$/, /^engine\.log$/, /^billing\.json$/, /^launch\.json$/, /^stderr\.log$/, /^.*wrapper.*\.ts$/];
const UNIT_DIRS: Record<string, RegExp> = { sessions: /\.jsonl$/, agent: /^(settings|models|auth)\.json$/ };
const RUN_FILES = [
	/^run(\.part\d+)?\.json$/,
	/^units\.jsonl$/,
	/^probes\.jsonl$/,
	/^attempt-ledger\.json$/,
	// The record of each gate: the summaries the run wrote and the readings stored beside them, published unchanged
	// (apart from the path map). Later re-readings (`--out` files of a fix branch) are derived and left out.
	/^summary(-v1|-v2|-v2-sensitivity|-v4|-v4\.\d+|-restated|-restated-2)?\.(md|json)$/,
	/^R5-note\.md$/,
];
const SUPPLEMENT_DOC_FILES = [
	/^run(\.part\d+)?\.json$/,
	/^units\.jsonl$/,
	/^probes\.jsonl$/,
	/^attempt-ledger\.json$/,
	/^summary(?:-[A-Za-z0-9._-]+)?\.(?:md|json|probes\.jsonl)$/,
	/^R5-note\.md$/,
];
const GATE_FILES = [/^start\.json$/, /^end\.json$/, /^status$/, /^early-stop\.json$/, /^reading(-[A-Za-z0-9._-]+)?\.(md|json)$/];

/** Whether `dir` is a multi-set gate folder (`start.json` beside `runs/`). */
export function isGateDir(dir: string): boolean {
	const runsDir = join(dir, "runs");
	return existsSync(join(dir, "start.json")) && existsSync(runsDir) && statSync(runsDir).isDirectory();
}

/** Top-level gate files that are published (mapped, redacted, and scanned). */
export function gateTopFiles(gateDir: string): string[] {
	return readdirSync(gateDir)
		.filter((n) => GATE_FILES.some((r) => r.test(n)) && !statSync(join(gateDir, n)).isDirectory())
		.map((n) => join(gateDir, n))
		.sort();
}

/** Sub-run folders inside a multi-set gate folder (`<gate>/runs/<subrun>`). */
export function gateSubRuns(gateDir: string): string[] {
	const runsDir = join(gateDir, "runs");
	if (!existsSync(runsDir)) return [];
	return readdirSync(runsDir)
		.map((n) => join(runsDir, n))
		.filter((p) => statSync(p).isDirectory() && (existsSync(join(p, "run.json")) || existsSync(join(p, "units"))))
		.sort();
}

/**
 * Always forbidden after mapping (Hygiene in the external review): the name of the user who packs and this machine's
 * host name, as whole words (paths, `ls -l` owners, a prompt, a header the model made up from them), any home folder
 * path the map left (`/home/<name>`, `/Users/<name>`, `/root/`; fixes-3, review minor: the list now holds what this
 * comment has said since fixes-1), another agent session's scratch folder (`claude-<uid>`), and a temporary file of
 * unrelated release notes one unit read. Matched case-insensitively. The names are read at pack time, so none is
 * written in this file.
 */
export function defaultForbid(user: string = userInfo().username, host: string = hostname()): Array<[string, RegExp]> {
	const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const word = (x: string) => new RegExp(`(?<![A-Za-z0-9_-])${esc(x)}(?![A-Za-z0-9_-])`, "i");
	// When the packing user's OS name is literally "dev", POSIX paths (/dev, /dev/null) and bwrap flags (--dev /dev)
	// are not username leaks; still forbid "dev" anywhere not immediately preceded by "/" or "--", plus home paths below.
	const userRe =
		user.toLowerCase() === "dev"
			? /(?<![A-Za-z0-9_/-])(?<!--)dev(?![A-Za-z0-9_-])/i
			: word(user);
	return [
		...(user ? ([["user name", userRe]] as Array<[string, RegExp]>) : []),
		...(host && host !== "localhost" ? ([["host name", word(host)]] as Array<[string, RegExp]>) : []),
		["a home folder path left after mapping", /\/home\/[A-Za-z0-9_.-]|\/Users\/[A-Za-z0-9_.-]|\/root\//],
		["another agent session's scratch folder", /claude-\d+/i],
		["an unrelated temporary file", /\/tmp\/rn-/i],
	];
}

export interface RedactRule {
	/** The packed file's path inside the tarball, e.g. "<run>/units/stock/s05/events.jsonl", or "*" with `filePattern`. */
	file: string;
	/** Optional regex matching packed relative file paths when a redaction applies cleanly across multiple files. */
	filePattern?: string;
	find?: string;
	pattern?: string;
	flags?: string;
	reason: string;
}

/** Applies the redaction rules for one packed file; returns the text and the replacements per rule. */
export function redactText(file: string, text: string, rules: RedactRule[]): { text: string; counts: number[] } {
	const counts = rules.map(() => 0);
	let out = text;
	rules.forEach((r, i) => {
		const matchesFile = r.filePattern ? new RegExp(r.filePattern).test(file) : r.file === file;
		if (!matchesFile) return;
		const label = `[redacted: ${r.reason}]`;
		if (r.find !== undefined) {
			const parts = out.split(r.find);
			counts[i] = parts.length - 1;
			out = parts.join(label);
		} else if (r.pattern !== undefined) {
			const re = new RegExp(r.pattern, (r.flags ?? "").includes("g") ? r.flags : `${r.flags ?? ""}g`);
			out = out.replace(re, () => {
				counts[i]++;
				return label;
			});
		}
	});
	return { text: out, counts };
}

/** Whether a packed JSON or JSONL text still parses (a redaction must not break the file). */
export function stillParses(file: string, text: string): boolean {
	try {
		if (file.endsWith(".jsonl")) {
			for (const line of text.split("\n")) if (line.trim()) JSON.parse(line);
		} else if (file.endsWith(".json")) {
			JSON.parse(text);
		}
		return true;
	} catch {
		return false;
	}
}

/** Strings that must never be published (after mapping). */
export const SECRET_PATTERNS: Array<[string, RegExp]> = [
	["OpenRouter key", /sk-or-v1-[0-9a-f]{20,}/],
	["OpenAI-style key", /\bsk-[A-Za-z0-9_-]{32,}/],
	["Anthropic key", /sk-ant-[A-Za-z0-9_-]{20,}/],
	["GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
	["AWS key id", /\bAKIA[0-9A-Z]{16}\b/],
	["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
	["bearer token", /\bBearer [A-Za-z0-9._~+/-]{20,}/],
	["key in a URL", /https?:\/\/[^\s/:@"]+:[^\s/@"]{12,}@/],
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** Systemd template units (e.g. "user" + "@" + "1000.service") are not email addresses. */
const SYSTEMD_UNIT_EMAIL_FP = /\.(?:service|socket|target|mount|timer|scope|slice|device|path|swap)$/i;

export interface ScanFinding {
	file: string;
	what: string;
	sample: string;
}

/** Scans one text for secrets, emails (other than the allowed ones) and forbidden strings. */
export function scanText(file: string, text: string, forbid: string[], allowEmails: string[] = [FIXTURE_AUTHOR.email], defaults: Array<[string, RegExp]> = defaultForbid()): ScanFinding[] {
	const out: ScanFinding[] = [];
	for (const [what, re] of SECRET_PATTERNS) {
		const m = re.exec(text);
		if (m) out.push({ file, what, sample: `${m[0].slice(0, 8)}...` });
	}
	for (const m of text.matchAll(EMAIL)) {
		if (!allowEmails.includes(m[0]) && !SYSTEMD_UNIT_EMAIL_FP.test(m[0])) out.push({ file, what: "email", sample: m[0] });
	}
	for (const f of forbid) if (f && text.includes(f)) out.push({ file, what: `forbidden text "${f}"`, sample: text.slice(Math.max(0, text.indexOf(f) - 30), text.indexOf(f) + f.length + 30) });
	for (const [what, re] of defaults) {
		const m = re.exec(text);
		if (m) out.push({ file, what: `forbidden: ${what}`, sample: text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30) });
	}
	if (basename(file) === "auth.json" && text.trim() !== "{}") out.push({ file, what: "auth.json is not empty", sample: "(not shown)" });
	return out;
}

/** Applies the path map (longest prefix first); returns the text and the number of replacements per entry. */
export function mapText(text: string, map: Array<[string, string]>): { text: string; counts: number[] } {
	const order = map.map((m, i) => ({ m, i })).sort((a, b) => b.m[0].length - a.m[0].length);
	const counts = map.map(() => 0);
	let out = text;
	for (const { m, i } of order) {
		const parts = out.split(m[0]);
		counts[i] += parts.length - 1;
		out = parts.join(m[1]);
	}
	return { text: out, counts };
}

function walk(dir: string): string[] {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		return statSync(p).isDirectory() ? walk(p) : [p];
	});
}

function collectUnitDirFiles(u: string, out: string[]): void {
	for (const n of readdirSync(u)) {
		const p = join(u, n);
		if (statSync(p).isDirectory()) {
			const keep = UNIT_DIRS[n];
			if (keep) for (const f of readdirSync(p)) if (keep.test(f)) out.push(join(p, f));
		} else if (UNIT_FILES.some((r) => r.test(n))) out.push(p);
	}
}

/** The raw files of one run that are published. */
export function runFiles(runDir: string): string[] {
	const out: string[] = [];
	for (const n of readdirSync(runDir)) if (RUN_FILES.some((r) => r.test(n))) out.push(join(runDir, n));
	const units = join(runDir, "units");
	if (existsSync(units))
		for (const arm of readdirSync(units))
			for (const s of readdirSync(join(units, arm))) {
				collectUnitDirFiles(join(units, arm, s), out);
			}
	return out.sort();
}

/**
 * The allowlisted files of a recovery supplement directory (such as a run's `history/` directory or a sibling
 * invalid-attempt archive containing `<arm>/<session>/result.json` directories). Applies the exact same unit-file
 * allowlist (`UNIT_FILES` + `UNIT_DIRS`) and history/summary allowlist (`SUPPLEMENT_DOC_FILES`), never packing
 * host-generated helper scripts (`tool-shell.sh`, `tool-guard.generated.ts`) or `home/` scratch files.
 */
export function supplementFiles(dir: string): string[] {
	const out: string[] = [];
	const visit = (cur: string) => {
		const names = readdirSync(cur).sort();
		// Unit directory: contains result.json / events.jsonl / sessions / agent.
		if (names.includes("result.json") || names.includes("events.jsonl")) {
			collectUnitDirFiles(cur, out);
			return;
		}
		for (const n of names) {
			const p = join(cur, n);
			const st = statSync(p);
			if (st.isDirectory()) {
				visit(p);
			} else if (st.isFile() && SUPPLEMENT_DOC_FILES.some((r) => r.test(n))) {
				out.push(p);
			}
		}
	};
	visit(dir);
	return out.sort();
}

/** One packed file's text: read (byte for byte when it holds a NUL), path-mapped, then redacted. */
export function packText(file: string, rel: string, map: Array<[string, string]>, rules: RedactRule[]) {
	const raw = readFileSync(file);
	// Review R9: a file with a NUL byte is mapped, redacted and scanned as bytes, never copied raw.
	const encoding: BufferEncoding = raw.includes(0) ? "latin1" : "utf8";
	const m = mapText(raw.toString(encoding), map);
	const r = redactText(rel, m.text, rules);
	return { text: r.text, encoding, mapCounts: m.counts, redactCounts: r.counts };
}

/** A recorded value the pack changed in a packed copy, listed in SCRUB.json. */
export interface RecordedChange {
	file: string;
	field: string;
	compaction: number;
	old: number;
	new: number;
	reason: string;
}

export const SUMMARY_LENGTH_REASON = "the path map and redactions changed this summary's length";

/**
 * fixes-6: decision version 4 accepts a session file's n-th compaction entry only as the n-th compaction Pi reported,
 * by its first kept entry and the summary's length (rulesv4.ts isRecordedCompaction, against `summaryChars` in
 * result.json). The path map and the redactions change summary lengths in the packed session file but not the number
 * in result.json, so a packed run would fail that check where the stored run passes it.
 *
 * The session file's compaction entries are read as version 4 reads them (compactionsBeforeProbes: before the first
 * of `probePrompts`), on the raw text and on the packed text. For each compaction the harness recorded, the raw entry
 * is matched with rulesv4's own test. Only where it matches is the packed result.json's `summaryChars` set to the
 * packed entry's summary length. A recorded compaction with no raw entry, or whose raw entry does not match, is left as
 * it is; if its packed entry would pass the test, the pack stops (a packed run must fail the check exactly where the
 * stored run fails it). A session file that does not parse before its probes stops the pack too, and so does a packed
 * session file with another number of entries before its probes (a map or redaction that changed a probe prompt).
 * Last, the general guard: version 4's whole summary reading of the packed copy, with the packed result.json, must
 * equal the stored run's (summaryReading), or the pack stops. Every change is
 * returned for SCRUB.json. `packed` gives a session file's packed text. The packed result.json must be in the form
 * writeJson gives (2-space JSON and a newline) so that only the changed numbers differ; otherwise the pack stops.
 */
export function keepSummaryCheck(unitDir: string, rel: string, text: string, packed: (sessionFile: string) => string, session: { prompts: Set<string>; values: string[] }): { text: string; changes: RecordedChange[]; findings: ScanFinding[] } {
	const none = { text, changes: [] as RecordedChange[], findings: [] as ScanFinding[] };
	const sessionFile = sessionFileOf(unitDir);
	if (!sessionFile) return none;
	let unit: unknown;
	let rawUnit: unknown;
	try {
		unit = JSON.parse(text);
		rawUnit = JSON.parse(readFileSync(join(unitDir, "result.json"), "utf8"));
	} catch {
		return none;
	}
	const recorded = recordedCompactions(unit);
	// The entries version 4 reads: before the first probe, parsed as summaryValues parses them (review of fixes-6,
	// finding 2: a line it never reads, such as a truncated last line, does not stop the pack).
	const rawText = readFileSync(sessionFile, "utf8");
	const packedText = packed(sessionFile);
	let raw: CompactionEntry[];
	let out: CompactionEntry[];
	let before: ReturnType<typeof summaryReading>;
	try {
		raw = compactionsBeforeProbes(rawText, session.prompts);
		out = compactionsBeforeProbes(packedText, session.prompts);
		before = summaryReading(rawText, session.values, session.prompts, recordedCompactions(rawUnit));
	} catch {
		return { text, changes: [], findings: [{ file: rel, what: "the unit's session file does not parse before its probes (version 4 cannot read it either)", sample: "(not shown)" }] };
	}
	const steps = (unit as { steps?: Array<{ compactions?: unknown[] }> }).steps ?? [];
	const changes: RecordedChange[] = [];
	const findings: ScanFinding[] = [];
	// The review's C1: a map or redaction that changes a probe prompt in the session file moves where version 4 stops.
	if (raw.length !== out.length)
		findings.push({ file: rel, what: `the packed session file holds ${out.length} compaction entries before its probes, the stored one ${raw.length} (a map or redaction changed a probe prompt or an entry)`, sample: "(not shown)" });
	recorded.forEach((r, n) => {
		const e = raw[n];
		// Finding 1: a recorded compaction with no entry before the probes is no match, and is left as it is.
		if (e === undefined || !isRecordedCompaction(r, e)) {
			// Finding 3: an entry that fails the check on the stored run must fail it on the packed copy too.
			if (out[n] !== undefined && isRecordedCompaction(r, out[n]))
				findings.push({ file: rel, what: `compaction entry ${n + 1} fails version 4's check on the stored run but would pass it on the packed copy`, sample: "(not shown)" });
			return;
		}
		const p = out[n];
		if (!p || p.firstKeptEntryId !== e.firstKeptEntryId) {
			findings.push({ file: rel, what: `the packed session file's compaction entry ${n + 1} is not the raw one`, sample: "(not shown)" });
			return;
		}
		const len = (p.summary ?? "").length;
		if (len === r.summaryChars) return;
		const i = steps.findIndex((s) => s.compactions?.includes(r));
		const j = steps[i].compactions!.indexOf(r);
		changes.push({ file: rel, field: `steps[${i}].compactions[${j}].summaryChars`, compaction: n + 1, old: r.summaryChars!, new: len, reason: SUMMARY_LENGTH_REASON });
		r.summaryChars = len;
	});
	// The general guard (fixes-6, after the review's C1): version 4's whole summary reading of the packed copy, with the
	// packed result.json, must be the stored run's: the entries read, whether they are confirmed and why not, and which
	// planted values the summary holds. Anything else stops the pack.
	if (!findings.length) {
		const after = summaryReading(packedText, session.values, session.prompts, recordedCompactions(unit));
		if (JSON.stringify(after) !== JSON.stringify(before)) {
			const show = (x: typeof before) => `${x.compactions} entries, ${x.unconfirmed ?? "confirmed"}, ${x.held === undefined ? "no summary" : `holds ${x.held.length} of ${session.values.length}`}`;
			const lost = (before.held ?? []).filter((v) => !(after.held ?? []).includes(v)).length;
			const gained = (after.held ?? []).filter((v) => !(before.held ?? []).includes(v)).length;
			findings.push({ file: rel, what: `version 4's summary reading differs on the packed copy: stored ${show(before)}; packed ${show(after)}${lost || gained ? ` (${lost} value(s) no longer held, ${gained} newly held)` : ""}`, sample: "(not shown)" });
		}
	}
	if (findings.length) return { text, changes: [], findings };
	if (!changes.length) return none;
	if (`${JSON.stringify(JSON.parse(text), null, 2)}\n` !== text) return { text, changes: [], findings: [{ file: rel, what: "result.json is not in writeJson's form, so its recorded summary lengths cannot be changed alone", sample: "(not shown)" }] };
	return { text: `${JSON.stringify(unit, null, 2)}\n`, changes, findings };
}

export interface SupplementSpec {
	/** Host path to the supplement directory (e.g. a run's `history/` dir or a sibling archive dir). */
	path: string;
	/** Optional relative destination prefix inside the tarball (default: `basename(path)`). */
	dest?: string;
}

export function packRuns(a: { runs: string[]; supplements?: SupplementSpec[]; out: string; name: string; map: Array<[string, string]>; forbid: string[]; redact?: RedactRule[]; user?: string; benchRoot?: string }) {
	const defaults = defaultForbid(a.user);
	const stage = mkdtempSync(join(tmpdir(), "bench-pack-"));
	const root = join(stage, a.name);
	const counts = a.map.map(() => 0);
	const rules = a.redact ?? [];
	const redactions = rules.map(() => 0);
	const findings: ScanFinding[] = [];
	const recorded: RecordedChange[] = [];
	const skipped: Array<{ run: string; why: string }> = [];
	const binary: string[] = [];
	let files = 0;
	try {
		const packSingleFile = (f: string, rel: string) => {
			const dest = join(root, rel);
			mkdirSync(dirname(dest), { recursive: true });
			const p = packText(f, rel, a.map, rules);
			if (p.encoding === "latin1") binary.push(rel);
			p.mapCounts.forEach((c, i) => (counts[i] += c));
			p.redactCounts.forEach((c, i) => (redactions[i] += c));
			const text = p.text;
			const utf8Text = p.encoding === "utf8" ? text : Buffer.from(text, p.encoding).toString("utf8");
			if (p.redactCounts.some((c) => c > 0) && !stillParses(rel, utf8Text)) findings.push({ file: rel, what: "a redaction broke the file's JSON", sample: "(not shown)" });
			findings.push(...scanText(rel, text, a.forbid, undefined, defaults));
			writeFileSync(dest, Buffer.from(text, p.encoding));
			files++;
		};

		const packOneRun = (run: string, prefix: string) => {
			// The probe prompts version 4 stops at come from the task set the run pinned, found as summarize finds it. Without
			// it version 4 cannot read the summaries either, so no recorded length is changed, and SCRUB.json says so.
			const info = existsSync(join(run, "run.json")) ? (JSON.parse(readFileSync(join(run, "run.json"), "utf8")) as Record<string, unknown>) : {};
			const taskset = runTaskset(info, a.benchRoot ?? BENCH_ROOT);
			if (!taskset) skipped.push({ run: prefix, why: "the task set the run names was not found as pinned, so version 4 cannot read its summaries; no recorded length was changed" });
			for (const f of runFiles(run)) {
				const rel = join(prefix, relative(run, f));
				const dest = join(root, rel);
				mkdirSync(dirname(dest), { recursive: true });
				const p = packText(f, rel, a.map, rules);
				if (p.encoding === "latin1") binary.push(rel);
				p.mapCounts.forEach((c, i) => (counts[i] += c));
				p.redactCounts.forEach((c, i) => (redactions[i] += c));
				let text = p.text;
				const utf8Text = p.encoding === "utf8" ? text : Buffer.from(text, p.encoding).toString("utf8");
				if (p.redactCounts.some((c) => c > 0) && !stillParses(rel, utf8Text)) findings.push({ file: rel, what: "a redaction broke the file's JSON", sample: "(not shown)" });
				// fixes-6: a unit's recorded summary lengths follow its packed session file (keepSummaryCheck).
				if (taskset && /^units\/[^/]+\/[^/]+\/result\.json$/.test(relative(run, f))) {
					const session = basename(dirname(f));
					const ts = taskset.sessions.find((x) => x.id === session);
					const prompts = new Set((ts?.probes ?? []).map((x) => x.prompt));
					const values = (ts?.facts ?? []).map((x) => x.value);
					const k = keepSummaryCheck(
						dirname(f),
						rel,
						text,
						(sf) => {
							const sp = packText(sf, join(prefix, relative(run, sf)), a.map, rules);
							return sp.encoding === "utf8" ? sp.text : Buffer.from(sp.text, sp.encoding).toString("utf8");
						},
						{ prompts, values },
					);
					text = k.text;
					recorded.push(...k.changes);
					findings.push(...k.findings);
				}
				findings.push(...scanText(rel, text, a.forbid, undefined, defaults));
				writeFileSync(dest, Buffer.from(text, p.encoding));
				files++;
			}
		};

		for (const run of a.runs) {
			if (isGateDir(run)) {
				const gatePrefix = basename(run);
				for (const f of gateTopFiles(run)) packSingleFile(f, join(gatePrefix, relative(run, f)));
				for (const sub of gateSubRuns(run)) packOneRun(sub, join(gatePrefix, "runs", basename(sub)));
			} else {
				packOneRun(run, basename(run));
			}
		}
		const packedSupplements: Array<{ dest: string; files: number }> = [];
		for (const sup of a.supplements ?? []) {
			const destPrefix = (sup.dest ?? basename(sup.path)).replace(/^\/+|\/+$/g, "");
			if (!destPrefix || destPrefix.split("/").includes("..")) throw new Error(`invalid supplement dest prefix: ${destPrefix}`);
			const supList = supplementFiles(sup.path);
			for (const f of supList) packSingleFile(f, join(destPrefix, relative(sup.path, f)));
			packedSupplements.push({ dest: destPrefix, files: supList.length });
		}
		rules.forEach((r, i) => {
			if (redactions[i] === 0) findings.push({ file: r.filePattern ?? r.file, what: `redaction rule matched nothing (${r.reason})`, sample: "(stale rule)" });
		});
		if (findings.length) return { ok: false as const, findings, files };
		const scrub = {
			map: a.map.map(([from, to], i) => ({ from: "(not published)", to, replacements: counts[i] })),
			forbidChecked: a.forbid.length + defaults.length,
			forbidDefault: defaults.map(([what]) => what),
			redactions: rules.map((r, i) => ({ file: r.filePattern ? `pattern:${r.filePattern}` : r.file, reason: r.reason, replacements: redactions[i] })),
			recordedChanges: recorded,
			...(skipped.length ? { recordedChangesSkipped: skipped } : {}),
			...(packedSupplements.length ? { supplements: packedSupplements } : {}),
			binaryFiles: binary,
			files,
		};
		writeFileSync(join(root, "SCRUB.json"), `${JSON.stringify(scrub, null, 2)}\n`);
		const sums = walk(root)
			.map((p) => relative(root, p))
			.sort()
			.map((p) => `${sha256File(join(root, p))}  ${p}`);
		writeFileSync(join(root, "SHA256SUMS"), `${sums.join("\n")}\n`);
		mkdirSync(a.out, { recursive: true });
		const tarball = join(a.out, `${a.name}.tar.gz`);
		if (existsSync(tarball)) throw new Error(`${tarball} exists; not overwriting`);
		execFileSync("tar", ["--sort=name", "--owner=0", "--group=0", "--numeric-owner", "--mtime=2026-01-01", "-C", stage, "-czf", tarball, a.name]);
		return { ok: true as const, tarball, sha256: sha256File(tarball), bytes: statSync(tarball).size, files, replacements: counts, findings };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
