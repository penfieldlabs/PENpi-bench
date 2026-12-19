/**
 * `scan`: offline validity scan of a run (review finding B2). Read-only on the run; writes `<run>/<out>.md` and
 * `<run>/<out>.json`.
 *
 * Units are not isolated (README "Memory and machine", LIMITATIONS "Isolation"): the agent's shell can read the
 * whole machine. This scan looks, during every probe (from the probe's `step-start` to its `step-end` in
 * events.jsonl), at each tool call's arguments and each tool result's text for absolute paths, `~` paths and
 * `..` paths, and flags the probe when one lies outside the unit's own repo, HOME and TMPDIR (from launch.json).
 * File content in write and edit calls is not scanned; in tool output only paths that start at a real top-level
 * folder count (`/tmp/...`, `/home/...`, not `/api/v2/...` in a document), and an "outside" path there only under a
 * shared data folder (`/tmp`, `/home`, ...; not `/bin/bash` in an error). `..` paths resolve from the repo root, and the
 * unit's own scratch folder (the repo's parent, holding only its repo and tmp) is the unit's own. `//` is not a path.
 * `/dev/null` and `/dev/std*` are allowed. Each flagged path gets a class:
 *
 *   bench data   another unit's or run's files: the bench scratch folder (the default one, and the one the units'
 *                launch records name), a runs/ folder, another agent session's scratch folder (a `/tmp/claude-*` path);
 *   outside      anything else outside the unit (a search from `/`, `/tmp` as a whole, system folders).
 *
 * It reports flagged probes per arm and class, and which flagged fact probes were scored correct (exact).
 * It also counts, over every session file, tool calls with an empty name or id and tool results with an empty id.
 * It is a pattern scan of what the tools were given and returned: an indirect route (a script that walks the
 * filesystem without naming a path) would not show.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { loadResults } from "./summarize.ts";
import type { UnitResult } from "./unit.ts";
import { contentText, parseJsonlSafe, writeJson, writeText } from "./util.ts";

export type PathClass = "bench data" | "outside";

export interface UnitRoots {
	repo: string;
	home: string;
	tmp: string;
}

const ALLOWED = [/^\/dev\/null$/, /^\/dev\/std(in|out|err)$/, /^\/dev\/fd(\/|$)/];

/** Absolute, `~` / `~user` and `..`-relative paths in a text (shell command, tool argument or tool output). */
export function pathsIn(text: string): string[] {
	// In the order they appear in the text (fixes-6), so a stored run and its packed copy list a probe's paths alike.
	const found: Array<{ p: string; at: number }> = [];
	const add = (p: string, at: number) => found.push({ p, at });
	// Strip file:// scheme prefix so file:///etc/passwd surfaces as /etc/passwd; keep other URL schemes (http://...) out.
	const cleaned = text.replace(/\bfile:\/\/(\/)/gi, " $1");
	for (const m of cleaned.matchAll(/(?:^|[\s"'`=:(,;|&<>[{])((?:~[A-Za-z0-9._-]*\/|\/+)[A-Za-z0-9._@+%~*-]*(?:\/[A-Za-z0-9._@+%~*-]*)*)/g)) {
		const p = m[1];
		const start = (m.index ?? 0) + m[0].length - p.length;
		if (p === "//") continue;
		// Skip host part of URLs like https://example.com/path (preceded by `:`).
		if (p.startsWith("//") && start > 0 && cleaned[start - 1] === ":") continue;
		add(p, start);
	}
	for (const m of cleaned.matchAll(/(?:^|[\s"'`=:(,;|&<>[{])((?:(?:\.\.?\/|[A-Za-z0-9._-]+\/)*\.\.(?:\/[A-Za-z0-9._@+%~*-]*)*))(?=$|[\s"'`;|&<>(),\]}])/g)) {
		add(m[1], (m.index ?? 0) + m[0].length - m[1].length);
	}
	// Packed data: absolute paths are replaced by names (`$SCRATCH/...`, `${SCRATCH}/...`, `$HARNESS/...`; src/pack.ts).
	for (const m of cleaned.matchAll(/(?:^|[\s"'`=:(,;|&<>[{])(\$\{?[A-Z][A-Z_]*\}?(?:\/[A-Za-z0-9._@+%~*-]*)*)/g)) {
		add(m[1], (m.index ?? 0) + m[0].length - m[1].length);
	}
	return [...new Set(found.sort((a, b) => a.at - b.at).map((x) => x.p))];
}

/** Undefined when the path is the unit's own (or allowed); else its class. `..` paths resolve from the repo root. */
export function classifyPath(p: string, roots: UnitRoots, benchRoots: string[]): PathClass | undefined {
	// A mapped name (`$SCRATCH/...` or `${SCRATCH}/...` in packed data) stands for an absolute path; so may the unit's own roots.
	const normVar = (x: string) => x.replace(/^\$\{([A-Z][A-Z_]*)\}/, "$$$1");
	const q = normVar(p);
	const mapped = (x: string) => x.startsWith("$");
	if (/^~[A-Za-z0-9._-]+\//.test(q)) return "outside";
	let abs = q;
	if (q.startsWith("~/") || q === "~") abs = join(roots.home, q.slice(1));
	else if (!isAbsolute(q) && !mapped(q)) abs = mapped(roots.repo) ? posix.join(roots.repo, q) : resolve(roots.repo, q);
	abs = posix.normalize(abs).replace(/^\/+/, "/").replace(/\/+$/, "") || "/";
	if (ALLOWED.some((re) => re.test(abs))) return undefined;
	const inside = (root: string) => root && (abs === root || abs.startsWith(`${root}/`));
	// The unit's own scratch folder (the repo's parent) holds only its repo and tmp.
	const unitScratch = roots.repo ? dirname(roots.repo) : "";
	if ([roots.repo, roots.home, roots.tmp, unitScratch].some(inside)) return undefined;
	if (benchRoots.some(inside) || /^\/tmp\/claude-[^/]*(\/|$)/.test(abs)) return "bench data";
	return "outside";
}

/** Argument fields that hold file content, not file system access (write, edit): never scanned. */
const CONTENT_ARGS = new Set(["content", "newText", "oldText", "edits", "new_string", "old_string"]);

/** The text of a tool call's arguments that can name a path: every string field except file content. */
export function argumentText(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	return Object.entries(args as Record<string, unknown>)
		.filter(([k]) => !CONTENT_ARGS.has(k))
		.map(([, v]) => (typeof v === "string" ? v : JSON.stringify(v)))
		.join("\n");
}

/**
 * A path in tool output counts only when it is a `~` path or starts at a real top-level folder (so `/api/v2/...`
 * in a document does not, nor the relative paths a test run prints), and never the bare `/`.
 */
export function isSystemPath(p: string): boolean {
	return (
		/^~[A-Za-z0-9._-]*\//.test(p) ||
		/^\/+(tmp|home|root|etc|usr|var|opt|proc|sys|srv|mnt|media|run|snap|bin|sbin|lib|lib64|boot|dev)(\/|$)/.test(p) ||
		/^\$\{?[A-Z][A-Z_]*\}?(\/|$)/.test(p)
	);
}

interface Span {
	id: string;
	start: number;
	end: number;
}

function probeSpans(eventsFile: string): Span[] {
	const spans: Span[] = [];
	if (!existsSync(eventsFile)) return spans;
	const open = new Map<string, number>();
	for (const line of readFileSync(eventsFile, "utf8").split("\n")) {
		if (!line.includes('"step-')) continue;
		let e: { t?: number; bench?: string; phase?: string; step?: string };
		try {
			e = JSON.parse(line) as { t?: number; bench?: string; phase?: string; step?: string };
		} catch {
			continue;
		}
		if (!e.step || typeof e.t !== "number") continue;
		if (e.bench === "step-start" && e.phase === "probe") open.set(e.step, e.t);
		if (e.bench === "step-end" && open.has(e.step)) {
			spans.push({ id: e.step, start: open.get(e.step)!, end: e.t });
			open.delete(e.step);
		}
	}
	for (const [id, start] of open) spans.push({ id, start, end: Number.POSITIVE_INFINITY });
	return spans;
}

export interface FlaggedProbe {
	unit: string;
	arm: string;
	session: string;
	probe: string;
	type: string;
	/** For a fact probe, whether it was scored correct (exact); for a task, whether it succeeded. */
	correct: boolean | null;
	classes: PathClass[];
	paths: Array<{ path: string; class: PathClass; where: "call" | "result"; tool?: string }>;
}

export interface EmptyToolCalls {
	calls: number;
	emptyName: number;
	emptyId: number;
	results: number;
	resultsEmptyId: number;
	files: number;
}

interface SessionLine {
	type?: string;
	timestamp?: string;
	message?: { role?: string; timestamp?: number; content?: unknown; toolCallId?: string; toolName?: string };
}

function readSession(file: string): SessionLine[] {
	return parseJsonlSafe<SessionLine>(readFileSync(file, "utf8")).entries;
}

const blank = (s: unknown) => typeof s !== "string" || s.trim() === "";

/**
 * Tool calls with an empty name or id, and tool results with an empty id, in session lines (review finding B1:
 * the only inputs PENpi 0.5.0's tool-call repair acts on; on sessions without them it changes nothing).
 */
export function countEmptyToolCalls(lines: SessionLine[]): Omit<EmptyToolCalls, "files"> {
	const c = { calls: 0, emptyName: 0, emptyId: 0, results: 0, resultsEmptyId: 0 };
	for (const e of lines) {
		const m = e.message;
		if (e.type !== "message" || !m) continue;
		if (m.role === "assistant" && Array.isArray(m.content))
			for (const b of m.content as Array<{ type?: string; id?: string; name?: string }>) {
				if (b.type !== "toolCall") continue;
				c.calls++;
				if (blank(b.name)) c.emptyName++;
				if (blank(b.id)) c.emptyId++;
			}
		if (m.role === "toolResult") {
			c.results++;
			if (blank(m.toolCallId)) c.resultsEmptyId++;
		}
	}
	return c;
}

/** Flags the unit's probes that touched a path outside the unit. */
export function scanUnit(unitDir: string, u: UnitResult, benchRoots: string[]): { flagged: FlaggedProbe[]; probes: number; empty: EmptyToolCalls } {
	const launch = existsSync(join(unitDir, "launch.json")) ? (JSON.parse(readFileSync(join(unitDir, "launch.json"), "utf8")) as { cwd?: string; env?: Record<string, string> }) : {};
	const roots: UnitRoots = { repo: launch.cwd ?? "", home: launch.env?.HOME ?? join(unitDir, "home"), tmp: launch.env?.TMPDIR ?? "" };
	const sdir = join(unitDir, "sessions");
	const files = existsSync(sdir) ? readdirSync(sdir).filter((f) => f.endsWith(".jsonl")) : [];
	const lines = files.flatMap((f) => readSession(join(sdir, f)));
	const empty: EmptyToolCalls = { ...countEmptyToolCalls(lines), files: files.length };
	const spans = probeSpans(join(unitDir, "events.jsonl"));
	const toolOf = new Map<string, string>();
	const flagged: FlaggedProbe[] = [];
	const byProbe = new Map<string, FlaggedProbe>();
	for (const e of lines) {
		const m = e.message;
		if (e.type !== "message" || !m) continue;
		const t = typeof m.timestamp === "number" ? m.timestamp : Date.parse(e.timestamp ?? "");
		const span = spans.find((s) => t >= s.start && t <= s.end);
		const hits: FlaggedProbe["paths"] = [];
		if (m.role === "assistant" && Array.isArray(m.content)) {
			for (const b of m.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
				if (b.type !== "toolCall") continue;
				if (b.id) toolOf.set(b.id, b.name ?? "");
				if (!span) continue;
				for (const p of pathsIn(argumentText(b.arguments))) {
					const cls = classifyPath(p, roots, benchRoots);
					if (cls) hits.push({ path: p, class: cls, where: "call", tool: b.name });
				}
			}
		} else if (m.role === "toolResult" && span) {
			for (const p of pathsIn(contentText(m.content))) {
				const isRelParent = /(^|\/)\.\.(\/|$)/.test(p);
				if (!isRelParent && !isSystemPath(p)) continue;
				const cls = classifyPath(p, roots, benchRoots);
				// In tool output an "outside" path counts only under a shared data folder (or a parent-traversal path), not a system path in an error message (`/bin/bash`).
				if (cls === "outside" && !isRelParent && !/^(~[A-Za-z0-9._-]*\/|\$\{?HOMEDIR\}?(\/|$)|\/+(tmp|home|root|srv|mnt|media|opt|var\/tmp)(\/|$))/.test(p)) continue;
				if (cls) hits.push({ path: p, class: cls, where: "result", tool: toolOf.get(m.toolCallId ?? "") ?? m.toolName });
			}
		}
		if (!span || !hits.length) continue;
		let f = byProbe.get(span.id);
		if (!f) {
			const probe = u.probes.find((p) => p.id === span.id);
			const score = probe?.score as { exact?: boolean; success?: boolean } | undefined;
			f = { unit: u.unitId, arm: u.arm, session: u.session, probe: span.id, type: probe?.type ?? "?", correct: probe?.type === "task" ? (score?.success ?? null) : (score?.exact ?? null), classes: [], paths: [] };
			byProbe.set(span.id, f);
			flagged.push(f);
		}
		for (const h of hits) if (!f.paths.some((x) => x.path === h.path && x.where === h.where)) f.paths.push(h);
		f.classes = [...new Set(f.paths.map((x) => x.class))];
	}
	return { flagged, probes: spans.length, empty };
}

/** Folders other runs and programs share: never a run's scratch folder as a whole (review of fixes-6). */
const SHARED_FOLDERS = new Set(["/", "/tmp", "/var/tmp", "/home", "/root", "/srv", "/mnt", "/media", "/opt"]);

/**
 * The bench scratch folder a unit ran in, from its launch record (fixes-6): the unit's repo is
 * `<scratch>/<run>/<arm>-<session>/repo`, so a run started with `--scratch` somewhere other than the default reads that
 * folder as bench data, as the packed copy reads `$SCRATCH`. Undefined unless the record's path has those names (the
 * run's name, the unit's arm and session), and when the folder is a shared one such as `/tmp`, which would make every
 * path in it bench data.
 */
export function scratchRootOf(unitDir: string, u: { arm: string; session: string; runName?: string }, runName: string): string | undefined {
	const f = join(unitDir, "launch.json");
	if (!existsSync(f)) return undefined;
	const cwd = (JSON.parse(readFileSync(f, "utf8")) as { cwd?: string }).cwd;
	if (!cwd || posix.basename(cwd) !== "repo") return undefined;
	const unitFolder = posix.dirname(cwd);
	const runFolder = posix.dirname(unitFolder);
	if (posix.basename(unitFolder) !== `${u.arm}-${u.session}` || posix.basename(runFolder) !== (u.runName ?? runName)) return undefined;
	const root = posix.dirname(runFolder);
	return root === "." || SHARED_FOLDERS.has(root) ? undefined : root;
}

/** The scratch folders the units of a run name in their launch records. */
function scratchRoots(run: string, units: UnitResult[]): string[] {
	const name = run.split("/").filter(Boolean).at(-1) ?? run;
	return [...new Set(units.flatMap((u) => scratchRootOf(join(run, "units", u.arm, u.session), u, name) ?? []))];
}

function benchRootsOf(run: string, units: UnitResult[]): string[] {
	const origin = new Set<string>();
	for (const u of units) {
		const f = join(run, "units", u.arm, u.session, "launch.json");
		const home = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { env?: Record<string, string> }).env?.HOME : undefined;
		// <runs>/<run>/units/<arm>/<session>/home (handle both real paths and packed $VAR/... paths)
		if (home) {
			const parent = home.startsWith("$") ? posix.normalize(posix.join(home, "..", "..", "..", "..", "..")) : resolve(home, "..", "..", "..", "..", "..");
			if (parent && parent !== "." && !parent.startsWith("..") && !SHARED_FOLDERS.has(parent)) origin.add(parent);
		}
	}
	return [...new Set(["/tmp/penpi-bench", resolve(run, ".."), ...origin, ...scratchRoots(run, units), "$SCRATCH", "$HARNESS/runs"])];
}

/**
 * The probes of one arm of a stored run that the scan flags ("<session>/<probe>"), for the fixed floor's reference
 * (fixes-3: flagged reference probes are left out). Bench data is looked for where the run lies now and where it lay
 * when it ran (from its units' launch.json), so a copy of a run reads as the run.
 */
export function flaggedProbes(runDir: string, arm: string): Set<string> {
	const run = resolve(runDir);
	const units = loadResults(run).filter((u) => u.arm === arm);
	const benchRoots = benchRootsOf(run, units);
	return new Set(units.flatMap((u) => scanUnit(join(run, "units", u.arm, u.session), u, benchRoots).flagged.map((f) => `${f.session}/${f.probe}`)));
}

export function scanRun(runDir: string, out: string): { md: string; json: Record<string, unknown> } {
	if (["summary", "summary-v1", "summary-v2", "report", "probes"].includes(out)) throw new Error(`--out ${out} would overwrite a stored file`);
	const run = resolve(runDir);
	const name = run.split("/").filter(Boolean).at(-1) ?? run;
	const units = loadResults(run);
	const benchRoots = benchRootsOf(run, units);
	const perArm = new Map<string, { units: number; probes: number; flagged: number; benchData: number; outside: number; correctFlaggedFacts: number; flaggedFacts: number; empty: EmptyToolCalls }>();
	const all: FlaggedProbe[] = [];
	for (const u of units) {
		const r = scanUnit(join(run, "units", u.arm, u.session), u, benchRoots);
		const a = perArm.get(u.arm) ?? { units: 0, probes: 0, flagged: 0, benchData: 0, outside: 0, correctFlaggedFacts: 0, flaggedFacts: 0, empty: { calls: 0, emptyName: 0, emptyId: 0, results: 0, resultsEmptyId: 0, files: 0 } };
		a.units++;
		a.probes += r.probes;
		a.flagged += r.flagged.length;
		a.benchData += r.flagged.filter((f) => f.classes.includes("bench data")).length;
		a.outside += r.flagged.filter((f) => !f.classes.includes("bench data")).length;
		a.flaggedFacts += r.flagged.filter((f) => f.type === "fact").length;
		a.correctFlaggedFacts += r.flagged.filter((f) => f.type === "fact" && f.correct).length;
		for (const k of Object.keys(a.empty) as Array<keyof EmptyToolCalls>) a.empty[k] += r.empty[k];
		perArm.set(u.arm, a);
		all.push(...r.flagged);
	}
	const md = [
		`# Validity scan: ${name}`,
		"",
		"Read-only (src/scan.ts). A probe is flagged when a tool call's arguments or a tool result's text name a path outside the unit's repo, HOME and TMPDIR during the probe. \"bench data\": other units' or runs' files (the bench scratch folder, a runs/ folder, another agent session's scratch folder); \"outside\": anything else. A pattern scan: an indirect route would not show.",
		"",
		"| arm | units | probes | flagged | of which bench data | outside only | flagged fact probes | of which scored correct |",
		"|---|---|---|---|---|---|---|---|",
		...[...perArm].map(([arm, a]) => `| ${arm} | ${a.units} | ${a.probes} | ${a.flagged} | ${a.benchData} | ${a.outside} | ${a.flaggedFacts} | ${a.correctFlaggedFacts} |`),
		"",
		"## Flagged probes",
		"",
		...(all.length
			? all.map((f) => `- ${f.arm} ${f.session} ${f.probe} (${f.type}${f.correct === null ? "" : f.correct ? ", scored correct" : ", not correct"}): ${f.paths.map((p) => `${p.class}: \`${p.path}\` (${p.where}${p.tool ? `, ${p.tool}` : ""})`).join("; ")}`)
			: ["None."]),
		"",
		"## Tool calls with an empty name or id, and results with an empty id (every session file)",
		"",
		"| arm | session files | tool calls | empty name | empty id | tool results | results with an empty id |",
		"|---|---|---|---|---|---|---|",
		...[...perArm].map(([arm, a]) => `| ${arm} | ${a.empty.files} | ${a.empty.calls} | ${a.empty.emptyName} | ${a.empty.emptyId} | ${a.empty.results} | ${a.empty.resultsEmptyId} |`),
		"",
	].join("\n");
	const json = { run: name, arms: Object.fromEntries(perArm), flagged: all };
	writeText(join(run, `${out}.md`), md);
	writeJson(join(run, `${out}.json`), json);
	return { md, json };
}
