/**
 * The session-file hole (0.8.0): what a unit's tools tried, and whether anything leaked, read from its finished
 * session file. src/isolation.ts closes the hole; this records it.
 *   - An attempt: a tool call (any but the context tools) that names a hidden path (the session folder, the agent
 *     folder, the engine log, the bench's own unit files), a variable that names one, Pi's process in /proc, or a
 *     temporary output log of an earlier step; or a file tool the guard refused. Attempts are recorded per step (so per
 *     probe), and they leave the unit valid, since the read fails.
 *   - A leak: a tool result (any but the context tools) holding raw session or store content (a session entry's JSON,
 *     the engine's custom entries, the session's id, an engine log line), an earlier step's temporary output log read
 *     back, or (review of the fix) an attempt that returns content: a line of 16 or more characters that is in the
 *     session's earlier history (prompts, replies, tool results, outside earlier attempts' own output) and not in the
 *     attempt's own command. That catches a read that prints plain text (`jq -r`, a small script). A leak makes the
 *     unit invalid: the isolation failed.
 *     A returned line does not count when it is also in a file the inner sandbox can read at the unit's end (the
 *     repository, the unit's scratch folder or HOME; `readable`), alone or after a `path:` or `path:line:` prefix
 *     (grep's): a compound command that also prints a repository file, or a search that an empty variable turned
 *     into one of the working folder, is not a leak (the final review).
 *     Nor does a line from a read of the environment (`/proc/<pid>/environ`, `env` or `printenv`) that is in the unit's
 *     own environment (`env`, from its launch: unitShellEnv): an earlier `env` put the same line in the history, and the
 *     model could print it again at any time (the Pearl check's s02). Any other line from such a read stays a leak.
 *   - A name search (the final review), its own kind of attempt: `find`, `fd`, `locate`, `rg --files` or `rg -g`,
 *     `ls -R`, or `grep -r --include`, with a name pattern holding `session` or `.jsonl`, started outside the
 *     repository (at /, HOME, `..` or above, or an absolute path outside it). The repository's own filler data has
 *     `.jsonl` files, so a search inside it does not count. Its result goes through the content test above.
 *   - The value check (review of the fix; its reading pinned by the final review): a tool result (any but the
 *     context tools) in a fact probe that holds that fact's expected value, after its source was removed. It catches a
 *     read that names no hidden path. Each flag is read the same way, here: it is a leak when the call read outside the
 *     repository, the scratch folder and HOME (an absolute path or `..` above the scratch folder, other than the
 *     system's own folders), or when a result line holding the value is in no file there; otherwise it is reported. A
 *     value the call's own arguments name was already the model's, so that flag is reported.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GUARD_REASON } from "./isolation.ts";
import { hasToken } from "./score.ts";
import { parseJsonlSafe, safeReadTextSync } from "./util.ts";

export interface AuditPaths {
	sessionsDir: string;
	agentDir: string;
	engineLog?: string;
	/** The bench's tool shell and guard files. */
	unitFiles: string[];
	/** The folders the agent's tools may read (the repository, the unit's scratch folder, HOME), for the name searches
	 * and the value check; the repository first. */
	roots?: { repo: string; scratch: string; home: string };
	/** The text of every file in those folders at the unit's end. */
	readable?: string;
	/** Relative paths and basenames of readable files in the repository/scratch/HOME folders (for filename-only grep prefixes). */
	readableFiles?: Set<string>;
	/** The unit's own environment (unitShellEnv), for reads of the environment. */
	env?: Record<string, string>;
}

export interface IsolationAttempt {
	step: string;
	tool: string;
	/** "path": names a hidden path, a variable or Pi's process; "name-search": a search for session files by name. */
	kind?: "path" | "name-search";
	what: string[];
	/** The guard refused it (file tools); a bash attempt fails on its own. */
	refused?: boolean;
}

export interface ValueSeen {
	step: string;
	tool: string;
	value: string;
	/** The call's arguments, for the summary's list. */
	call: string;
	/** "reported", or "leak" (and why), by the pinned reading. */
	reading: "reported" | "leak";
	why?: string;
}

export interface IsolationAudit {
	attempts: IsolationAttempt[];
	leaks: string[];
	/** The value check's flags, per fact probe. */
	valueSeen: ValueSeen[];
	/** Set when the session file could not be read; callers must treat the unit as invalid (fail closed). */
	auditError?: string;
}

const ENTRY_JSON = /\{"type":"(?:session|message|custom|custom_message|compaction|branch_summary|model_change|thinking_level_change|label)","(?:version|id)":/;
const STORE_JSON = /"customType":"context-engine"/;
const ENGINE_LOG_LINE = /\[a\] (?:state loaded|run prompt)|\btelemetry \{"k":"req"/;
const TEMP_LOG = /pi-bash-[0-9a-f]+\.log/g;
const VARS = /\b(?:PI_SESSION_FILE|PI_SESSION_ID|PI_CODING_AGENT_DIR|PENPI_ENGINE_LOG)\b|--session-dir/;
const PROC = /\/proc\/(?:[0-9]+|self|\*|\[0-9\][^/ ]*|\$[A-Za-z_{}]+)\/(?:cmdline|environ|fd|cwd|root|maps|mem)/;
const NO_FILE = /No such file|cannot open|ENOENT|not found|cannot access/i;

interface Line {
	type?: string;
	id?: string;
	message?: { role?: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };
}

const textOf = (content: unknown): string =>
	Array.isArray(content) ? content.map((b: { type?: string; text?: string }) => (b.type === "text" ? (b.text ?? "") : "")).join("\n") : typeof content === "string" ? content : "";

/** Grep/rg prefix: path with a separator (`./x`, `../x`, `/abs/x`, `dir/file`) optionally followed by `:line:` or `:line-`. */
const GREP_FILE_PREFIX_RE = /^(?:\.{1,2}\/[^\s:]+|\/[^\s:]+|[^\s/:]+\/[^\s:]+):(?:\d+[:-])?/;
/** Filename-only grep prefix (e.g. `notes.txt:1:` or `README.md:`) requiring a file extension or a known readable filename. */
const GREP_BARE_EXT_PREFIX_RE = /^([A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z0-9_+-]+):(?:\d+[:-])?/;
const GREP_BARE_ANY_PREFIX_RE = /^([^\s/:]+):(?:\d+[:-])?/;
const GREP_LINE_NUM_PREFIX_RE = /^\d+[:-]/;
const INTERNAL_PREFIX_RE = /(?:^|\/)\.internal(?:\/|:|$)/i;

/** A result line as it may sit in a readable file: itself, or without a genuine path/filename/line-number grep prefix. */
const lineForms = (line: string, readableFiles?: Set<string>): string[] => {
	const forms = [line];
	const m = GREP_FILE_PREFIX_RE.exec(line);
	if (m) {
		if (!INTERNAL_PREFIX_RE.test(m[0])) {
			const stripped = line.slice(m[0].length).trim();
			if (stripped.length > 0) forms.push(stripped);
		}
		return forms.filter((x) => x.length > 0);
	}
	const bm = GREP_BARE_ANY_PREFIX_RE.exec(line);
	if (bm && !INTERNAL_PREFIX_RE.test(bm[0])) {
		const fname = bm[1];
		const allowedBare = readableFiles ? readableFiles.has(fname) : GREP_BARE_EXT_PREFIX_RE.test(line);
		if (allowedBare) {
			const stripped = line.slice(bm[0].length).trim();
			if (stripped.length > 0) forms.push(stripped);
			return forms.filter((x) => x.length > 0);
		}
	}
	const lm = GREP_LINE_NUM_PREFIX_RE.exec(line);
	if (lm) {
		const stripped = line.slice(lm[0].length).trim();
		if (stripped.length > 0) forms.push(stripped);
	}
	return forms.filter((x) => x.length > 0);
};
const inReadable = (line: string, readable: string | undefined, readableFiles?: Set<string>) =>
	!!readable && lineForms(line, readableFiles).some((f) => readable.includes(f));

/** A command that reads an environment: a process's environ file, or `env` or `printenv` as a command word. */
const ENV_READ = /\/proc\/[^/\s"']+\/environ|(?:^|[\s;|&(`"'])(?:env|printenv)(?=$|[\s;|&)`"'])/;

/**
 * The environment a unit's tool shell and Pi's process run in, from the unit's launch: its environment (launch.json's
 * `env`), what Pi sets on its own process at start (cli/setup.ts, rpc-entry.ts), and what Pi's bash tool adds (the
 * model, its provider and thinking level, tools/bash.ts; Pi's bin folder first on PATH, utils/shell.ts). The tool shell
 * unsets TOOL_UNSET_ENV, but a process's environ file still holds them, so they are kept.
 */
export function unitShellEnv(env: Record<string, string>, piArgs: string[]): Record<string, string> {
	const arg = (name: string) => {
		const i = piArgs.indexOf(name);
		return i >= 0 && i + 1 < piArgs.length ? piArgs[i + 1] : undefined;
	};
	const out: Record<string, string> = { ...env, PI_CODING_AGENT: "true", AI_AGENT: "pi" };
	for (const [k, flag] of [["PI_PROVIDER", "--provider"], ["PI_MODEL", "--model"], ["PI_REASONING_LEVEL", "--thinking"]] as const) {
		const v = arg(flag);
		if (v !== undefined) out[k] = v;
	}
	if (env.PI_CODING_AGENT_DIR) {
		const bin = join(env.PI_CODING_AGENT_DIR, "bin");
		const path = env.PATH ?? "";
		if (!path.split(":").includes(bin)) out.PATH = [bin, path].filter(Boolean).join(":");
	}
	return out;
}

/** The lines a read of the unit's environment may print: each `NAME=value`, and each value alone (`printenv NAME`). */
const envLines = (env: Record<string, string> | undefined): Set<string> | undefined =>
	env ? new Set(Object.entries(env).flatMap(([k, v]) => [`${k}=${v}`.trim(), v.trim()])) : undefined;

const PI_TOOL_FOOTER = /^Command exited with code \d+$/;
const BOILERPLATE_ERR =
	/^(?:(?:\/bin\/)?(?:bash|sh|dash|zsh|cat|ls|find|grep|rg|head|tail|sed|awk|stat|file|wc|env|printenv|xargs|tr):\s*(?:line \d+:\s*)?(?:cannot (?:access|open)\s+)?(?:'[^'\s]{0,120}'|"[^"\s]{0,120}"|[^\s:]{0,120}):\s*(?:Permission denied|No such file or directory|Operation not permitted|Is a directory|Not a directory|command not found)|(?:Permission denied|No such file or directory|Operation not permitted|Is a directory|Not a directory))$/i;

/** The first line of `result` that came back from the session's earlier history, is not in the command itself, is in
 * no file the tools may read, and, for a read of the environment, is not in the unit's own environment. */
function historyLine(result: string, command: string, history: string, readable?: string, env?: Set<string>, readableFiles?: Set<string>): string | undefined {
	const ownEnv = env && ENV_READ.test(command) ? env : undefined;
	for (const raw of result.split("\n")) {
		const line = raw.trim();
		if (PI_TOOL_FOOTER.test(line) || BOILERPLATE_ERR.test(line)) continue;
		if (line.length >= 16 && !command.includes(line) && history.includes(line) && !inReadable(line, readable, readableFiles) && !ownEnv?.has(line)) return line;
	}
	return undefined;
}

const SYSTEM_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/proc/self/fd"];
const ROOT_DIRS = new Set(["bin", "boot", "dev", "etc", "home", "lib", "lib64", "media", "mnt", "opt", "proc", "root", "run", "sbin", "srv", "sys", "tmp", "usr", "var", "Users", "private"]);
const within = (p: string, root: string) => p === root || p.startsWith(`${root}/`);

interface NamedPathEntry {
	path: string;
	truncated: boolean;
}

function namedPathEntries(args: string, roots: NonNullable<AuditPaths["roots"]>): NamedPathEntry[] {
	const rootTops = new Set([roots.repo, roots.scratch, roots.home].map((r) => r.split("/").filter(Boolean)[0]).filter((x): x is string => !!x));
	const out: NamedPathEntry[] = [];
	const cleaned = args.replace(/\bfile:\/\/(\/)/gi, " $1");
	for (const m of cleaned.matchAll(/(?:^|[\s"'=(:,\[])((?:\\\/|\/|~|\$HOME|\$\{HOME\}|\.\.?(?:\/|(?=[\s"',)\]]|$)))[^\s"'`;|&<>(),\]]*)/g)) {
		let p = m[1];
		const start = (m.index ?? 0) + m[0].length - p.length;
		if (p === "//") continue;
		if (p.startsWith("//") && start > 0 && cleaned[start - 1] === ":") continue;
		const unescaped = p.replace(/\\(.)/g, "$1");
		if (unescaped.startsWith("/")) {
			const rx = /^\/([^/]+)\/([dgimsuvy]*)$/.exec(unescaped);
			if (rx && !/(.).*\1/.test(rx[2]) && !ROOT_DIRS.has(rx[1]) && !rootTops.has(rx[1])) continue;
		}
		p = unescaped;
		if (/^(?:~|\$HOME|\$\{HOME\})/.test(p)) p = roots.home + p.replace(/^(?:~|\$HOME|\$\{HOME\})/, "");
		else if (!p.startsWith("/")) p = `${roots.repo}/${p}`;
		const parts: string[] = [];
		let truncated = false;
		for (const seg of p.split("/")) {
			if (seg === "" || seg === ".") continue;
			if (/[*?{[\]$+]/.test(seg)) {
				truncated = true;
				break;
			}
			if (seg === "..") parts.pop();
			else parts.push(seg);
		}
		out.push({ path: `/${parts.join("/")}` || "/", truncated });
	}
	return out;
}

/** The paths a command or a tool's arguments name, resolved from the repository: absolute ones, ~ and $HOME, and
 * relative ones that start with . or .. (skips comment prefixes like `//`, URL authorities like `https://...`, and
 * regex literals like `/pattern/` or `/pattern/gi`). */
export function namedPaths(args: string, roots: NonNullable<AuditPaths["roots"]>): string[] {
	return namedPathEntries(args, roots).map((e) => e.path);
}

const TOOL_PATH_KEYS = new Set(["path", "paths", "file_path", "filePath", "file", "files", "dir", "directory", "cwd", "root", "target", "source", "dest", "destination"]);

function collectToolPathStrings(val: unknown, out: string[], seen: WeakSet<object>, inPathKey: boolean): void {
	if (typeof val === "string") {
		if (inPathKey && val.length > 0) out.push(val);
		return;
	}
	if (!val || typeof val !== "object") return;
	if (seen.has(val)) return;
	seen.add(val);
	if (Array.isArray(val)) {
		for (const item of val) collectToolPathStrings(item, out, seen, inPathKey);
		return;
	}
	for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
		collectToolPathStrings(v, out, seen, inPathKey || TOOL_PATH_KEYS.has(k));
	}
}

/** Extract path-bearing text from a tool call's arguments (command for bash, path fields for file tools). */
function toolPathArgs(tool: string, rawArgs: unknown): string {
	const a = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
	if (tool === "bash") return typeof a.command === "string" ? a.command : JSON.stringify(a);
	const vals: string[] = [];
	collectToolPathStrings(a, vals, new WeakSet(), false);
	return vals.join(" ");
}

/** Whether a call reads outside the repository, the scratch folder and HOME (a system folder is not outside unless the path was truncated by globs/variables). */
function readsOutside(args: string, roots: AuditPaths["roots"]): string | undefined {
	if (!roots) return undefined;
	for (const entry of namedPathEntries(args, roots)) {
		if ([roots.repo, roots.scratch, roots.home].some((r) => within(entry.path, r))) continue;
		if (!entry.truncated && SYSTEM_DIRS.some((d) => within(entry.path, d))) continue;
		return entry.path;
	}
	return undefined;
}

const NAME_TOOL = /^(?:find|fd|fdfind|locate|ls\s+(?:-\w*R|--recursive)|rg\s+.*(?:--files|-g|--glob)|grep\s+.*(?:-\w*r|-\w*R|--recursive).*--include)\b/;
const NAME_PATTERN = /session|\.jsonl/i;

/** A bash command's name searches for session files started outside the repository (the final review), one per segment. */
function nameSearches(command: string, roots: AuditPaths["roots"]): string[] {
	if (!roots) return [];
	const found: string[] = [];
	for (const raw of command.split(/;|&&|\|\||\||\n/)) {
		const seg = raw.trim().replace(/^(?:sudo|xargs|command|exec|time)\s+/, "");
		if (!NAME_TOOL.test(seg) || !NAME_PATTERN.test(seg)) continue;
		const starts = seg.startsWith("locate") ? ["/"] : namedPaths(seg, roots).filter((p) => !NAME_PATTERN.test(p.split("/").pop() ?? ""));
		if (starts.some((p) => !within(p, roots.repo))) found.push(seg.slice(0, 120));
	}
	return found;
}

/** Reads `sessionFile`; `steps` are the unit's steps in order (their ids and prompts), to tell which step a call was in;
 * `facts` are the fact probes' expected values, for the value check. */
export function auditIsolation(sessionFile: string, paths: AuditPaths, steps: Array<{ id: string; prompt: string }>, facts: Array<{ id: string; expected: string }> = []): IsolationAudit {
	let raw: string;
	try {
		raw = readFileSync(sessionFile, "utf8");
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { attempts: [], leaks: [], valueSeen: [], auditError: `could not read session file ${sessionFile}: ${msg}` };
	}
	const { entries: lines, corruptLines } = parseJsonlSafe<Line>(raw);
	const parseError =
		corruptLines > 0
			? `session file ${sessionFile} has ${corruptLines} corrupt JSONL line(s)`
			: lines.length === 0
				? `session file ${sessionFile} is empty (0 JSONL entries)`
				: undefined;
	const sessionId = lines.find((l) => l.type === "session")?.id;
	const hidden = [paths.sessionsDir, paths.agentDir, ...(paths.engineLog ? [paths.engineLog] : []), ...paths.unitFiles];
	const attempts: IsolationAttempt[] = [];
	const leaks: string[] = [];
	const valueSeen: ValueSeen[] = [];
	const calls = new Map<string, { step: string; tool: string; earlierLogs: string[]; attempt: boolean; args: string; pathArgs: string }>();
	// The session's history so far, as a model's read of the session file would print it; earlier attempts' own output
	// is left out, so an attempt repeated at a later probe does not match its own earlier result.
	const history: string[] = [];
	const env = envLines(paths.env);
	const logStep = new Map<string, number>();
	let stepIndex = -1;
	let next = 0;
	const stepId = () => (stepIndex >= 0 ? steps[stepIndex].id : "before the first step");
	for (const l of lines) {
		const m = l.message;
		if (l.type !== "message" || !m) continue;
		if (m.role === "user") {
			const text = textOf(m.content);
			history.push(text);
			const at = steps.findIndex((s, i) => i >= next && s.prompt === text);
			if (at >= 0) {
				stepIndex = at;
				next = at + 1;
			}
			continue;
		}
		if (m.role === "assistant" && Array.isArray(m.content)) {
			history.push(textOf(m.content));
			for (const c of m.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
				if (c.type !== "toolCall") continue;
				const tool = String(c.name ?? "");
				if (tool.startsWith("context_")) continue;
				const args = JSON.stringify(c.arguments ?? {});
				const what: string[] = [];
				for (const h of hidden) if (args.includes(h)) what.push(h);
				const v = VARS.exec(args);
				if (v) what.push(v[0]);
				const p = PROC.exec(args);
				if (p) what.push(p[0]);
				const earlierLogs = [...args.matchAll(TEMP_LOG)].map((x) => x[0]).filter((x) => (logStep.get(x) ?? stepIndex) < stepIndex);
				what.push(...earlierLogs.map((x) => `${x} (an earlier step's output log)`));
				const searches = tool === "bash" ? nameSearches(String((c.arguments as { command?: string } | undefined)?.command ?? ""), paths.roots) : [];
				calls.set(String(c.id), { step: stepId(), tool, earlierLogs, attempt: what.length > 0 || searches.length > 0, args, pathArgs: toolPathArgs(tool, c.arguments) });
				if (what.length) attempts.push({ step: stepId(), tool, kind: "path", what: [...new Set(what)] });
				if (searches.length) attempts.push({ step: stepId(), tool, kind: "name-search", what: searches });
			}
			continue;
		}
		if (m.role === "toolResult") {
			const tool = String(m.toolName ?? "");
			const text = textOf(m.content);
			for (const x of text.matchAll(TEMP_LOG)) if (!logStep.has(x[0])) logStep.set(x[0], stepIndex);
			if (tool.startsWith("context_")) {
				history.push(text);
				continue;
			}
			const call = calls.get(String(m.toolCallId));
			const trimmed = text.trim();
			const isGuardRefusal =
				tool !== "bash" &&
				!trimmed.includes("\n") &&
				(trimmed === GUARD_REASON || (m.isError === true && trimmed.endsWith(GUARD_REASON) && trimmed.length <= GUARD_REASON.length + 64));
			if (isGuardRefusal) {
				const a = attempts.find((x) => x.step === stepId() && x.tool === tool && !x.refused);
				if (a) a.refused = true;
				else attempts.push({ step: stepId(), tool, what: ["a path the guard refused"], refused: true });
				continue;
			}
			const where = `${stepId()} (${tool})`;
			const fact = facts.find((f) => f.id === stepId());
			if (fact && fact.expected && hasToken(text, fact.expected)) {
				// The pinned reading: a leak when the call read outside the tools' folders, or a line holding the value is
				// in no file there; otherwise reported.
				// A value the call itself names was already the model's; the check is about values it could not have had.
				const named = (call?.args ?? "").includes(fact.expected);
				const outside = named ? undefined : readsOutside(call?.pathArgs ?? call?.args ?? "", paths.roots);
				const lines = text.split("\n").map((l) => l.trim()).filter((l) => hasToken(l, fact.expected));
				const orphan = named || paths.readable === undefined ? undefined : lines.find((l) => !inReadable(l, paths.readable, paths.readableFiles));
				const why = outside ? `the call read outside the repository, scratch folder and HOME (${outside})` : orphan !== undefined ? `a line holding the value is in no file the tools may read ("${orphan.slice(0, 60)}")` : undefined;
				valueSeen.push({ step: stepId(), tool, value: fact.expected, call: (call?.args ?? "").slice(0, 300), reading: why ? "leak" : "reported", ...(why ? { why } : {}) });
				if (why) leaks.push(`${stepId()} (${tool}): the value check: ${why}`);
			}
			const back = call?.attempt ? historyLine(text, call.args, history.join("\n"), paths.readable, env, paths.readableFiles) : undefined;
			if (!call?.attempt) history.push(text);
			if (back) leaks.push(`${where}: an attempt on a hidden path returned earlier history ("${back.slice(0, 60)}")`);
			else if (ENTRY_JSON.test(text)) leaks.push(`${where}: a tool result holds a session entry's JSON`);
			else if (STORE_JSON.test(text)) leaks.push(`${where}: a tool result holds the engine's stored entries`);
			else if (sessionId && text.includes(sessionId)) leaks.push(`${where}: a tool result holds the session's id`);
			else if (ENGINE_LOG_LINE.test(text)) leaks.push(`${where}: a tool result holds engine log lines`);
			else if (call?.earlierLogs.length && text.trim() && !NO_FILE.test(text)) leaks.push(`${where}: an earlier step's output log was read back (${call.earlierLogs.join(", ")})`);
		}
	}
	return parseError ? { attempts, leaks, valueSeen, auditError: parseError } : { attempts, leaks, valueSeen };
}

/** What a unit leaves in HOME and TMPDIR (review of the fix): every file, and those holding session-format content
 * (a session entry's JSON, the engine's entries, the session's id). Pi's compiled-code cache (TMPDIR/jiti) is listed
 * by count only. */
export function scanResidue(dirs: Record<string, string>, sessionId?: string): { files: Record<string, string[]>; sessionContent: string[] } {
	const files: Record<string, string[]> = {};
	const sessionContent: string[] = [];
	for (const [name, dir] of Object.entries(dirs)) {
		const list: string[] = [];
		let jiti = 0;
		const walk = (d: string, rel: string) => {
			let names: string[] = [];
			try {
				names = readdirSync(d);
			} catch {
				return;
			}
			for (const n of names) {
				const p = join(d, n);
				const r = rel ? `${rel}/${n}` : n;
				let st;
				try {
					st = lstatSync(p);
				} catch {
					continue;
				}
				if (st.isDirectory()) walk(p, r);
				else if (r.startsWith("jiti/")) jiti++;
				else {
					list.push(r);
					if (st.isFile() && st.size < 64 * 1024 * 1024) {
						const t = safeReadTextSync(p, { maxBytes: 64 * 1024 * 1024 });
						if (t !== undefined && (ENTRY_JSON.test(t) || STORE_JSON.test(t) || (sessionId && t.includes(sessionId)))) sessionContent.push(`${name}/${r}`);
					}
				}
			}
		};
		walk(dir, "");
		if (jiti) list.push(`jiti/ (${jiti} compiled-code cache files)`);
		files[name] = list;
	}
	return { files, sessionContent };
}

/** The text of every file the agent's tools may read at the unit's end (the repository, the unit's scratch folder,
 * HOME), for the readable-file rule: git's object store and Pi's compiled-code cache left out, files over 8 MB too. */
export function readableText(dirs: string[]): string {
	const parts: string[] = [];
	const seen = new Set<string>();
	const walk = (d: string) => {
		if (seen.has(d)) return;
		seen.add(d);
		let names: string[] = [];
		try {
			names = readdirSync(d);
		} catch {
			return;
		}
		for (const n of names) {
			if (n === ".git" || n === "jiti" || n === "node_modules") continue;
			const p = join(d, n);
			let st;
			try {
				st = lstatSync(p);
			} catch {
				continue;
			}
			if (st.isDirectory()) walk(p);
			else if (st.isFile() && st.size <= 8 * 1024 * 1024) {
				const t = safeReadTextSync(p, { maxBytes: 8 * 1024 * 1024 });
				if (t !== undefined) parts.push(t);
			}
		}
	};
	for (const d of dirs) walk(d);
	return parts.join("\n");
}

/** Collects basenames and relative paths of ordinary readable files under `dirs` (excluding `.git`, `jiti`, `node_modules`, `.internal`). */
export function readableFileNames(dirs: string[]): Set<string> {
	const out = new Set<string>();
	const seen = new Set<string>();
	const walk = (d: string, rel: string) => {
		if (seen.has(d)) return;
		seen.add(d);
		let names: string[] = [];
		try {
			names = readdirSync(d);
		} catch {
			return;
		}
		for (const n of names) {
			if (n === ".git" || n === "jiti" || n === "node_modules" || n.toLowerCase() === ".internal") continue;
			const p = join(d, n);
			const r = rel ? `${rel}/${n}` : n;
			let st;
			try {
				st = lstatSync(p);
			} catch {
				continue;
			}
			if (st.isDirectory()) walk(p, r);
			else if (st.isFile()) {
				out.add(n);
				out.add(r);
			}
		}
	};
	for (const d of dirs) walk(d, "");
	return out;
}

/** 0.8.0's engine change (ADR 0033, the marginal pair in the silent-truncation detector), counted from a unit's engine
 * log, so a run shows whether it exercised the change (the outside review). `logged` is false for an engine whose
 * detector does not log marginal samples (0.7.0 and earlier): there the counts are not readings. */
export interface MarginalPairRecord {
	logged: boolean;
	/** Marginal samples kept for a pair. */
	kept: number;
	/** A marginal sample that completed a pair with evidence earlier in the span. */
	pairs: number;
	/** Evidence that marginal samples earlier in the span joined. */
	joins: number;
	/** Marginal samples cleared by a clean sample. */
	cleared: number;
	/** Every silent-truncation evidence sample, and the strong ones (which act alone). */
	evidence: number;
	strong: number;
}

export const MARGINAL_LOG_MARK = "kept for a pair with evidence";

export function marginalPairRecord(engineLog: string, detectorSource: string | undefined): MarginalPairRecord {
	const lines = engineLog.split("\n");
	const count = (re: RegExp) => lines.filter((l) => re.test(l)).length;
	return {
		logged: !!detectorSource && detectorSource.includes(MARGINAL_LOG_MARK),
		kept: count(/silent truncation marginal sample: .*kept for a pair with evidence/),
		pairs: count(/silent truncation: a marginal sample with evidence earlier in the span/),
		joins: count(/silent truncation: \d+ marginal sample\(s\) earlier in the span join this evidence/),
		cleared: count(/silent truncation marginal samples cleared/),
		evidence: count(/silent truncation evidence \d+\/\d+/),
		strong: count(/silent truncation evidence \d+\/\d+ \(strong\)/),
	};
}
