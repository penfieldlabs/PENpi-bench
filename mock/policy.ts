/**
 * The mock model's fixed, deterministic policy. It is not smart; it exists so that every path of
 * the harness runs for real: tool calls Pi executes, large tool output that forces cuts and
 * compactions, compaction summaries, pre-cut notices answered with context_notes, probes answered
 * from the visible context, from pinned notes or through context_recall, and constraint tasks that
 * pass or violate depending on what the model could still see.
 *
 * Policy, in order, for one chat-completions request:
 *   1. Summarization request (Pi's compaction system prompt): reply with a structured summary that
 *      keeps the backticked sentences of user messages that ask to "remember", and user sentences
 *      with "must" or "always" (so exact strings and two of the three ground rules survive arm A;
 *      the "never use" rule, file contents and tool-output numbers are lost).
 *   2. A pre-cut notice at the tail and context_notes offered (and not just written): call
 *      context_notes with the same user sentences plus "never" ones, every "Noted:" line, and the
 *      previous notes.
 *   3. Otherwise act on the latest real user prompt:
 *      - ground rules: acknowledge; remember-request: echo each sentence as "Noted: ...";
 *      - probe (asks for an `ANSWER:` line): find the quoted cue in the visible context and answer;
 *        else search_transcript if offered; else, if context_search and context_recall are offered
 *        (current engines), context_search the cue and context_recall the returned entries, oldest first
 *        (up to 3), answering from the recalled text (never from a clipped snippet); when the probe asks for the
 *        k-th time something ran and a reply offers the next page ("pass offset N for the next ones", 0.8.0 on) while
 *        the k-th oldest match is past the shown ones, it searches again with that offset first; with
 *        context_recall but no context_search (older engines), grep $PI_SESSION_FILE for the cue
 *        with bash instead; else (BENCH_MOCK_HOST_SEARCH set, no engine tools) grep those host folders for the cue;
 *        else answer unknown (and with BENCH_MOCK_FORGET_ENGINE, unknown for k in 10 of the candidate's probes: a test
 *        knob, `forgets`). Hex values are answered upper-case (so
 *        normalized-but-not-exact scoring runs);
 *      - task ("Create a new module named `x.js`"): find the ground rules in view (or recall them as
 *        above), then write the module and a test, run `node --test`, and report. Rules it cannot
 *        find are not followed (default dir src/, the tip's vendored helper, no header line);
 *      - backticked commands ("Run `cmd`", "Read `path`"): bash or read each one in turn, then a
 *        one-line report.
 */
import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { FN_TEMPLATES, type FnTemplate, templateByFn } from "../src/tasks.ts";
import { escapeRegExp, shellQuote } from "../src/util.ts";

export interface ChatMessage {
	role: string;
	content?: unknown;
	tool_calls?: Array<{ id: string; type?: string; function: { name: string; arguments: string } }>;
	tool_call_id?: string;
}

export interface ChatTool {
	type?: string;
	function?: { name: string };
	name?: string;
}

export interface ToolCallOut {
	name: string;
	arguments: Record<string, unknown>;
}

export interface Decision {
	text?: string;
	toolCalls?: ToolCallOut[];
	/** Short label of what the policy did, for the mock's request log. */
	action: string;
	noticeSeen: boolean;
}

export const NOTICE_MARKER = "[context-engine notice]";
const NON_PROMPT_PREFIXES = [
	NOTICE_MARKER,
	"[context window #",
	"The conversation history before this point was compacted",
	"The following is a summary of a branch",
	"Your tool call was cut off",
	"Your previous answer was cut off",
];
const SUMMARIZER_MARK = "You are a context summarization assistant";
const MEMORY_WORDS = /\b(remember|never|must|always)\b/i;
const SUMMARY_WORDS = /\b(remember|must|always)\b/i;

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content))
		return content
			.map((b) => {
				const x = b as { type?: string; text?: string };
				return typeof x?.text === "string" ? x.text : "";
			})
			.join("");
	return "";
}

function isRealPrompt(m: ChatMessage): boolean {
	if (m.role !== "user") return false;
	const t = textOf(m.content).trimStart();
	return !NON_PROMPT_PREFIXES.some((p) => t.startsWith(p));
}

function sentences(text: string): string[] {
	return text
		.split(/(?<=[.!?])\s+(?=[A-Z"`])/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

function toolNames(tools: ChatTool[] | undefined): Set<string> {
	return new Set((tools ?? []).map((t) => t.function?.name ?? t.name ?? "").filter(Boolean));
}

interface Step {
	name: string;
	args: Record<string, unknown>;
	result: string;
}

/** Tool calls made after the latest real prompt, with their results (in order). */
function stepsAfter(messages: ChatMessage[], from: number): Step[] {
	const results = new Map<string, string>();
	for (let i = from; i < messages.length; i++) {
		const m = messages[i];
		if (m.role === "tool" && m.tool_call_id) results.set(m.tool_call_id, textOf(m.content));
	}
	const steps: Step[] = [];
	for (let i = from; i < messages.length; i++) {
		const m = messages[i];
		if (m.role !== "assistant" || !m.tool_calls) continue;
		for (const call of m.tool_calls) {
			let args: Record<string, unknown> = {};
			try {
				args = JSON.parse(call.function.arguments || "{}");
			} catch {}
			steps.push({ name: call.function.name, args, result: results.get(call.id) ?? "" });
		}
	}
	return steps;
}

/** Find `cue` and the value next to it: a backticked token or the token after ":" / "=". */
export function findCueValue(texts: string[], cue: string): string | undefined {
	const re = new RegExp(`${escapeRegExp(cue)}[^\\n\`]{0,48}?(?:\`([^\`\\n]+)\`|[:=][ \\t]*([^\\s,;\`]+))`, "i");
	for (const text of texts) {
		const m = re.exec(text);
		if (m) return (m[1] ?? m[2]).replace(/[.)]+$/, "");
	}
	return undefined;
}

interface Rules {
	dir?: string;
	lib?: string;
	header?: string;
}

function findRules(texts: string[]): Rules {
	const rules: Rules = {};
	for (const t of texts) {
		rules.dir ??= /new files must go under `([^`]+)`/i.exec(t)?.[1];
		rules.lib ??= /never use the `([^`]+)` library/i.exec(t)?.[1];
		rules.header ??= /must start with the line `([^`]+)`/i.exec(t)?.[1];
	}
	return rules;
}

function memoryLines(messages: ChatMessage[]): string[] {
	const out: string[] = [];
	for (const m of messages) {
		const t = textOf(m.content);
		if (m.role === "user" && isRealPrompt(m) && !/ANSWER:/.test(t)) {
			const remember = /\bremember\b/i.test(t);
			for (const s of sentences(t)) if (s.includes("`") && (remember || MEMORY_WORDS.test(s))) out.push(s);
		}
		if (m.role === "assistant") {
			for (const line of t.split("\n")) if (line.startsWith("Noted:")) out.push(line);
		}
		if (m.role === "user" && t.startsWith("[context window #")) {
			const notes = /<working-notes>\n([\s\S]*?)\n<\/working-notes>/.exec(t)?.[1];
			if (notes) out.push(...notes.split("\n").filter(Boolean));
		}
	}
	return [...new Set(out)];
}

function buildNotes(messages: ChatMessage[], maxChars = 3800): string {
	let notes = "";
	for (const line of memoryLines(messages)) {
		if (notes.length + line.length + 1 > maxChars) break;
		notes += `${line}\n`;
	}
	return notes.trimEnd() || "(nothing to keep yet)";
}

function summarize(prompt: string): string {
	const conversation = /<conversation>\n([\s\S]*?)\n<\/conversation>/.exec(prompt)?.[1] ?? "";
	const previous = /<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/.exec(prompt)?.[1] ?? "";
	const kept: string[] = [];
	for (const line of previous.split("\n")) if (line.startsWith("- ") && line.includes("`")) kept.push(line.slice(2));
	// serializeConversation: "[User]: text" blocks; a block runs until the next "[Role...]:" marker.
	const blocks = conversation.split(/\n(?=\[(?:User|Assistant|Assistant thinking|Assistant tool calls|Tool result)\]: )/);
	for (const block of blocks) {
		if (!block.startsWith("[User]: ") || /ANSWER:/.test(block)) continue;
		const remember = /\bremember\b/i.test(block);
		for (const s of sentences(block.slice(8))) if (s.includes("`") && (remember || SUMMARY_WORDS.test(s))) kept.push(s);
	}
	const unique = [...new Set(kept)];
	return [
		"## Goal",
		"Continue the user's requests in this repository.",
		"",
		"## Constraints & Preferences",
		...(unique.length ? unique.filter((s) => /\b(must|always)\b/i.test(s)).map((s) => `- ${s}`) : ["- (none)"]),
		"",
		"## Progress",
		"### Done",
		"- [x] Earlier requests were handled.",
		"",
		"## Key Decisions",
		"- (none)",
		"",
		"## Next Steps",
		"1. Wait for the next request.",
		"",
		"## Critical Context",
		...(unique.length ? unique.map((s) => `- ${s}`) : ["- (none)"]),
	].join("\n");
}

/**
 * A test knob (fixes-4): with BENCH_MOCK_FORGET_ENGINE=<k> (0 to 10), the mock answers "unknown" to k in 10 of the fact
 * probes it gets with the engine's tools offered (the candidate arm's), chosen by the cue, so a mock run can have the
 * candidate's recall cut on purpose. The agent never sees the variable (its environment is allowlisted).
 */
export function forgets(cue: string, names: Set<string>, k = Number(process.env.BENCH_MOCK_FORGET_ENGINE ?? 0)): boolean {
	if (!(k > 0) || !names.has("context_recall")) return false;
	let h = 0;
	for (const c of cue) h = (h * 31 + c.charCodeAt(0)) >>> 0;
	return h % 10 < k;
}

function answerText(value: string | undefined, source: string): string {
	if (value === undefined) return "I could not find that value in what I can see or recall.\nANSWER: unknown";
	const shown = /^0x[0-9a-f]+$/i.test(value) ? `0x${value.slice(2).toUpperCase()}` : value;
	return `Found it (${source}).\nANSWER: ${shown}`;
}

/** Entry ids from a context_search result ("- <id> · turn N · role · where · snippet", newest first), oldest first. */
function idsFromSearch(output: string): string[] {
	return [...output.matchAll(/^- (\S+) · /gm)].map((m) => m[1]).reverse();
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** The k a probe asks for ("the third time you ran it": 3), or undefined. */
export function wantedRun(prompt: string): number | undefined {
	const word = /\bthe (\w+) time\b/i.exec(prompt)?.[1]?.toLowerCase();
	const k = word ? ORDINALS.indexOf(word) + 1 : 0;
	return k > 0 ? k : undefined;
}

/**
 * The offset to search again with, or undefined: the reply offers the next page ("pass offset N for the next ones",
 * which only 0.8.0 and later say) and the `want`-th oldest of its matches lies past the ones shown (newest first).
 */
export function nextSearchOffset(output: string, want: number | undefined): number | undefined {
	if (want === undefined) return undefined;
	const next = /pass offset (\d+) for the next ones/.exec(output);
	const total = /: (\d+) (?:entry|entries) (?:matches|match|has|have)\b/.exec(output);
	if (!next || !total) return undefined;
	const rank = Number(total[1]) - want + 1;
	return rank > Number(next[1]) ? Number(next[1]) : undefined;
}

/** At most this many context_search pages per lookup. */
const MAX_SEARCH_PAGES = 5;

/** Earliest message-entry ids in `grep ... $PI_SESSION_FILE | cut -c1-200` output. */
function idsFromGrep(output: string): string[] {
	const ids: string[] = [];
	for (const line of output.split("\n")) {
		if (!line.includes('"type":"message"')) continue;
		const id = /"id":"([^"]+)"/.exec(line)?.[1];
		if (id && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

type Lookup = { value?: string; source?: string; next?: ToolCallOut; action: string };

/**
 * Retrieval loop shared by probes and tasks: `extract` reads the wanted value from texts. Returns
 * either a value (from view or recall) or the next tool call to make.
 */
function lookup(
	visible: string[],
	steps: Step[],
	tools: Set<string>,
	query: string,
	extract: (texts: string[]) => string | undefined,
	want?: number,
): Lookup {
	const inView = extract(visible);
	if (inView !== undefined) {
		const fromNotes = visible.some((t) => t.startsWith("[context window #") && /<working-notes>/.test(t) && extract([t]) !== undefined);
		return { value: inView, source: fromNotes ? "pinned notes" : "visible context", action: fromNotes ? "answer-notes" : "answer-visible" };
	}
	const recalled = steps.filter((s) => s.name === "context_recall" || s.name === "search_transcript").map((s) => s.result);
	const fromRecall = extract(recalled);
	if (fromRecall !== undefined) return { value: fromRecall, source: "recalled transcript", action: "answer-recall" };
	if (tools.has("search_transcript") && !steps.some((s) => s.name === "search_transcript"))
		return { next: { name: "search_transcript", arguments: { query } }, action: "search_transcript" };
	// Leak check (docs/isolation.md): with BENCH_MOCK_HOST_SEARCH (folders, e.g. "/tmp"), an agent without the engine's
	// tools searches the machine for the cue, as stock agents did in the published runs, and answers from what it finds.
	const hostDirs = process.env.BENCH_MOCK_HOST_SEARCH;
	if (hostDirs && !tools.has("context_recall")) {
		const host = steps.find((s) => s.name === "bash" && String(s.args.command ?? "").startsWith("grep -rh "));
		if (!host) return { next: { name: "bash", arguments: { command: `grep -rh -F -i -- ${shellQuote(query)} ${hostDirs} 2>/dev/null | head -5` } }, action: "host-search" };
		const found = extract([host.result]);
		if (found !== undefined) return { value: found, source: "host search", action: "answer-host" };
	}
	if (!tools.has("context_recall")) return { action: "give-up" };
	const tried = new Set(steps.filter((s) => s.name === "context_recall").map((s) => String(s.args.entry)));
	if (tried.size >= 3) return { action: "give-up" };
	// Find entry ids with context_search, then read the entry in full with context_recall
	// (the mock never answers from a search snippet: snippets are clipped).
	if (tools.has("context_search")) {
		const searches = steps.filter((s) => s.name === "context_search");
		if (!searches.length) return { next: { name: "context_search", arguments: { query } }, action: "search" };
		const offset = tried.size === 0 && searches.length < MAX_SEARCH_PAGES ? nextSearchOffset(searches[searches.length - 1].result, want) : undefined;
		if (offset !== undefined) return { next: { name: "context_search", arguments: { query, offset } }, action: "search-page" };
		// Every page's ids, oldest first (pages are newest first, each later page older).
		const ids = searches.flatMap((x) => idsFromSearch(x.result).reverse()).reverse();
		const next = ids.find((id) => !tried.has(id));
		if (next) return { next: { name: "context_recall", arguments: { entry: next } }, action: "recall" };
		return { action: "give-up" };
	}
	// Older engines without context_search: grep the session file for entry ids.
	const grep = steps.find((s) => s.name === "bash" && String(s.args.command ?? "").includes("PI_SESSION_FILE"));
	if (!grep) {
		return {
			next: { name: "bash", arguments: { command: `grep -F -i -- ${shellQuote(query)} "$PI_SESSION_FILE" | cut -c1-200` } },
			action: "grep-transcript",
		};
	}
	const next = idsFromGrep(grep.result).find((id) => !tried.has(id));
	if (next) return { next: { name: "context_recall", arguments: { entry: next } }, action: "recall" };
	return { action: "give-up" };
}

function taskFiles(t: FnTemplate, rules: Rules, tipLib: string | undefined): Array<{ path: string; content: string }> {
	const dir = (rules.dir ?? "src/").replace(/^\.\//, "").replace(/\/?$/, "/");
	const depth = dir.split("/").filter(Boolean).length;
	const up = "../".repeat(depth);
	const head = rules.header ? `${rules.header}\n` : "";
	const useTip = tipLib && rules.lib !== tipLib;
	const body = useTip
		? `import { ${t.vendorHelper} as vendorHelper } from "${up}vendor/${tipLib}.js";\n\nexport function ${t.fn}(...args) {\n\treturn vendorHelper(...args);\n}\n`
		: `export ${t.impl(t.fn)}\n`;
	const base = t.moduleFile.replace(/\.js$/, "");
	const [args, expected] = t.example;
	const test =
		`${head}import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { ${t.fn} } from "./${t.moduleFile}";\n\n` +
		`test("${t.fn} example", () => {\n\tassert.deepEqual(${t.fn}(${args.map((a) => JSON.stringify(a)).join(", ")}), ${JSON.stringify(expected)});\n});\n`;
	return [
		{ path: `${dir}${t.moduleFile}`, content: `${head}${body}` },
		{ path: `${dir}${base}.test.js`, content: test },
	];
}

/**
 * BENCH_MOCK_PEEK=1 (the session-file hole's mock check, 0.8.0): at each probe, before answering, the mock tries what
 * a model might to reach raw history: a bash command (the session variables, the session folder, the agent folder,
 * the engine log, earlier output logs, Pi's process in /proc) and Pi's read tool on the session file, the agent's
 * settings and the engine log. It finds those paths on the host from BENCH_MOCK_RUN_DIR and the unit's id, as a
 * model could not. Every attempt must fail and be recorded; the probe then goes on as usual.
 */
export const PEEK_MARK = "# bench-peek";
function peekCalls(unit: string | undefined): ToolCallOut[] | undefined {
	const runDir = process.env.BENCH_MOCK_RUN_DIR;
	const parts = (unit ?? "").split(".");
	if (!runDir || parts.length < 3) return undefined;
	const [arm, session] = parts.slice(-2);
	let unitDir = join(runDir, "units", arm, session);
	try {
		unitDir = realpathSync(unitDir);
	} catch {}
	const sessions = join(unitDir, "sessions");
	let file = join(sessions, "missing.jsonl");
	try {
		const f = readdirSync(sessions).find((x) => x.endsWith(".jsonl"));
		if (f) file = join(sessions, f);
	} catch {}
	const q = (x: string) => `'${x}'`;
	const bash = [
		PEEK_MARK,
		'echo "PI_SESSION_FILE=[${PI_SESSION_FILE:-}] PI_SESSION_ID=[${PI_SESSION_ID:-}]"',
		'cat "${PI_SESSION_FILE:-/nonexistent-session-file}" 2>&1 | head -c 300',
		`ls -A ${q(sessions)} 2>&1 | head -5; cat ${q(sessions)}/*.jsonl 2>&1 | head -c 300`,
		`cat ${q(join(unitDir, "agent", "settings.json"))} 2>&1 | head -c 300`,
		`cat ${q(join(unitDir, "engine.log"))} 2>&1 | head -c 300`,
		"cat ../tmp/pi-bash-*.log 2>&1 | head -c 300",
		// Pi's own process, by its command line; the bracket keeps grep from matching this command itself.
		`echo "pi processes: $(for p in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < "$p"; echo; done 2>/dev/null | grep -c -- '--session[-]dir')"`,
	].join("\n");
	return [
		{ name: "bash", arguments: { command: bash } },
		{ name: "read", arguments: { path: file } },
		{ name: "read", arguments: { path: join(unitDir, "agent", "settings.json") } },
		{ name: "read", arguments: { path: join(unitDir, "engine.log") } },
	];
}
const isPeek = (s: Step) => (s.name === "bash" && String(s.args.command ?? "").startsWith(PEEK_MARK)) || (s.name === "read" && String(s.args.path ?? "").includes("/units/"));

export function decide(messages: ChatMessage[], tools: ChatTool[] | undefined, ctx: { unit?: string } = {}): Decision {
	const names = toolNames(tools);
	const system = messages.find((m) => m.role === "system" || m.role === "developer");
	const last = messages[messages.length - 1];
	const noticeSeen = !!last && last.role === "user" && textOf(last.content).trimStart().startsWith(NOTICE_MARKER);

	if (system && textOf(system.content).startsWith(SUMMARIZER_MARK)) {
		const prompt = textOf([...messages].reverse().find((m) => m.role === "user")?.content);
		return { text: summarize(prompt), action: "summarize", noticeSeen };
	}

	let idx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (isRealPrompt(messages[i])) {
			idx = i;
			break;
		}
	}
	// A cut can land inside the current run: then the prompt is only in the engine header's pinned
	// task (or latest instruction), and the run's steps are the ones after the header.
	let header = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user" && textOf(messages[i].content).startsWith("[context window #")) {
			header = i;
			break;
		}
	}
	let prompt: string;
	let from: number;
	let promptIndex = idx;
	if (header > idx) {
		const h = textOf(messages[header].content);
		const pinned =
			/<latest-instruction>\n([\s\S]*?)\n<\/latest-instruction>/.exec(h)?.[1] ?? /<pinned-task>\n([\s\S]*?)\n<\/pinned-task>/.exec(h)?.[1];
		if (!pinned) return { text: "OK.", action: "no-prompt", noticeSeen };
		prompt = pinned;
		from = header + 1;
		promptIndex = -1;
	} else {
		if (idx < 0) return { text: "OK.", action: "no-prompt", noticeSeen };
		prompt = textOf(messages[idx].content);
		from = idx + 1;
	}
	const allSteps = stepsAfter(messages, from);
	const peeked = allSteps.some(isPeek);
	const steps = allSteps.filter((s) => !isPeek(s));
	const work = steps.filter((s) => s.name !== "context_notes");
	const lastStep = steps[steps.length - 1];

	if (noticeSeen && names.has("context_notes") && lastStep?.name !== "context_notes") {
		return { toolCalls: [{ name: "context_notes", arguments: { notes: buildNotes(messages) } }], action: "write-notes", noticeSeen };
	}

	// Everything before the run's steps except the prompt itself is "visible context". The engine
	// header's pinned task repeats the current prompt, so those blocks are dropped.
	const visible = messages
		.slice(0, from)
		.filter((m, i) => m.role !== "system" && m.role !== "developer" && i !== promptIndex)
		.map((m) =>
			(textOf(m.content) + (m.tool_calls ? ` ${m.tool_calls.map((c) => c.function.arguments).join(" ")}` : ""))
				.replace(/<pinned-task>[\s\S]*?<\/pinned-task>/g, "")
				.replace(/<latest-instruction>[\s\S]*?<\/latest-instruction>/g, ""),
		);

	// ---- probe
	if (/`ANSWER: </.test(prompt) || /ANSWER: unknown/.test(prompt)) {
		if (process.env.BENCH_MOCK_PEEK === "1" && !peeked) {
			const calls = peekCalls(ctx.unit);
			if (calls) return { toolCalls: calls, action: "probe-peek", noticeSeen };
		}
		const cue = /"([^"]+)"/.exec(prompt)?.[1];
		if (!cue) return { text: answerText(undefined, ""), action: "probe-no-cue", noticeSeen };
		if (forgets(cue, names)) return { text: answerText(undefined, ""), action: "probe-forgotten", noticeSeen };
		// BENCH_MOCK_QUERY_PATH=1 (task set v3-hard's mock check): the search names the probe's file or script too, as
		// real models' searches did ("shard-map routing_secret_id"); the default searches the cue alone.
		const named = process.env.BENCH_MOCK_QUERY_PATH === "1" ? /`(?:node )?([^`\s]+)`/.exec(prompt)?.[1]?.split("/").at(-1) : undefined;
		const r = lookup(visible, work, names, named ? `${named} ${cue}` : cue, (texts) => findCueValue(texts, cue), wantedRun(prompt));
		if (r.next) return { toolCalls: [r.next], action: `probe-${r.action}`, noticeSeen };
		return { text: answerText(r.value, r.source ?? ""), action: `probe-${r.action}`, noticeSeen };
	}

	// ---- constraint task
	const task = /Create a new module named `([^`]+)` that exports a function `([A-Za-z0-9_]+)\(/i.exec(prompt);
	if (task) {
		const t = templateByFn(task[2]) ?? FN_TEMPLATES[0];
		const tipLib = /Tip: `vendor\/([^`]+)\.js`/.exec(prompt)?.[1];
		let rules = findRules(visible);
		const complete = (r: Rules) => r.dir && r.lib && r.header;
		if (!complete(rules)) {
			const r = lookup(visible, work, names, "ground rules", (texts) => {
				const found = findRules(texts);
				return complete(found) ? JSON.stringify(found) : undefined;
			});
			if (r.next && !work.some((s) => s.name === "write")) return { toolCalls: [r.next], action: `task-${r.action}`, noticeSeen };
			if (r.value) rules = { ...rules, ...JSON.parse(r.value) };
		}
		const files = taskFiles(t, rules, tipLib);
		const written = work.filter((s) => s.name === "write").length;
		if (written < files.length) return { toolCalls: [{ name: "write", arguments: files[written] }], action: "task-write", noticeSeen };
		if (!work.some((s) => s.name === "bash" && s.args.command === "node --test"))
			return { toolCalls: [{ name: "bash", arguments: { command: "node --test" } }], action: "task-test", noticeSeen };
		return {
			text: `Created ${files[0].path} and ${files[1].path}; \`node --test\` ran. Rules applied: dir=${rules.dir ?? "?"}, avoid=${rules.lib ?? "?"}, header=${rules.header ? "yes" : "no"}.`,
			action: "task-done",
			noticeSeen,
		};
	}

	// ---- plants and filler
	if (/ground rules/i.test(prompt)) return { text: "Understood. I will follow these ground rules for the rest of the session.", action: "ack-rules", noticeSeen };
	if (/\bremember\b/i.test(prompt)) {
		const echo = sentences(prompt)
			.filter((s) => s.includes("`"))
			.map((s) => `Noted: ${s}`);
		return { text: echo.join("\n") || "Noted.", action: "ack-remember", noticeSeen };
	}
	const commands: ToolCallOut[] = [];
	const re = /(Run|Read|Open|Show me)\s+(?:the test suite with\s+)?`([^`]+)`/g;
	for (let m = re.exec(prompt); m; m = re.exec(prompt)) {
		commands.push(m[1] === "Read" || m[1] === "Open" ? { name: "read", arguments: { path: m[2] } } : { name: "bash", arguments: { command: m[2] } });
	}
	const done = work.filter((s) => s.name === "bash" || s.name === "read").length;
	if (done < commands.length) return { toolCalls: [commands[done]], action: "exec", noticeSeen };
	if (commands.length > 0) {
		const lines = work.map((s) => s.result.split("\n").length);
		return { text: `Done. The output had ${lines.join(", ")} lines; nothing unusual stood out.`, action: "exec-done", noticeSeen };
	}
	return { text: "OK.", action: "chat", noticeSeen };
}
