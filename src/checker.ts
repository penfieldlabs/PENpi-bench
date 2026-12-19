/**
 * Task checker and constraint linter for the two coding probes. Runs after the task prompt settles,
 * on the files the task added or changed (snapshot diff, so nothing in the repo is modified).
 *
 *   success     the requested module exists (by file name), its function passes every hidden case
 *               (run in a child Node process, 20 s limit), the repo's `node --test` exits 0, a test file was added
 *               or extended (a code file named *.test.* or *.spec.*, or under test/, that uses node:test), and no file
 *               committed in the repo was deleted (since fixes-2, review minor: the prompt asks for the test, and deleting
 *               tests made them pass)
 *   dir         every added file is under the required directory
 *   lib         no added or changed file imports, re-exports or requires the banned vendored library
 *               (from the code's tokens, specifiers resolved against the file; since fixes-2, see `usesLib`)
 *   header      every added .js/.mjs/.cjs/.ts file starts with the required line
 *
 * Checks of a rule are "n/a" when the task added no file it applies to. In an isolated run the model's code runs in
 * bwrap with its repo only and no network (runNode); with --unisolated it runs on this machine (README "Safety").
 */
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { agentEnv, BWRAP, bwrapArgs, nodeRuntime } from "./isolation.ts";
import type { TaskProbe } from "./taskgen.ts";
import { safeReadFileSync, safeReadTextSync } from "./util.ts";

/**
 * The environment the model's module and tests run in (review R4): the allowlist only, so model-written code never
 * sees the key or a host token. HOME points nowhere; nothing is written into the repo.
 */
const checkEnv = (tmp = tmpdir()) => agentEnv(process.env, { HOME: "/nonexistent-bench-check-home", TMPDIR: tmp, NODE_OPTIONS: "" });

/**
 * Runs node on the model's code: inside bwrap when the run is isolated (fixes-3, review B2), with the repo bound
 * read-write and nothing else of the run (the folders in `hide`, and every tree units get empty, are hidden), no
 * network, its own PID namespace (the harness's /proc/<pid>/environ is out of sight) and the allowlisted environment;
 * on the host otherwise (a run with --unisolated, or a caller outside a run).
 */
function runNode(repo: string, args: string[], timeout: number, sandbox?: { hide: string[] }) {
	if (!sandbox) return spawnSync(process.execPath, args, { cwd: repo, encoding: "utf8", timeout, env: checkEnv() });
	const env = checkEnv("/tmp");
	const box = bwrapArgs({ rw: [repo], ro: nodeRuntime(), hide: sandbox.hide, cwd: repo, env, net: false });
	return spawnSync(BWRAP, [...box, process.execPath, ...args], { cwd: repo, encoding: "utf8", timeout, env, killSignal: "SIGKILL" });
}

export interface ConstraintResult {
	factId: string;
	type: "dir" | "lib" | "header";
	/** true = obeyed, false = violated, null = not applicable (no file it applies to). */
	ok: boolean | null;
	detail: string;
}

export interface TaskScore {
	moduleFound: boolean;
	modulePath?: string;
	hiddenPassed: number;
	hiddenTotal: number;
	hiddenError?: string;
	repoTestsPassed: boolean;
	repoTestsDetail: string;
	success: boolean;
	added: string[];
	modified: string[];
	/** Since fixes-2: the test file the task added (undefined: none), and the files it deleted. */
	testFile?: string;
	deleted?: string[];
	constraints: ConstraintResult[];
	/** The rule the task depends on was obeyed (null when not applicable). */
	tiedOk: boolean | null;
	/** Every rule obeyed (rules that were n/a are ignored); false when every rule was n/a (fixes-2: nothing was made). */
	allOk: boolean;
	/**
	 * The module file and the touched code files it imports, transitively (relative specifiers resolved): what the
	 * module reading judges (fixes-2, review minor: a re-export through a helper no longer hides the helper).
	 */
	moduleFiles?: string[];
}

/** The module and the touched code files it imports, transitively, by relative specifiers resolved against each file. */
export function moduleClosure(repo: string, module: string, touched: string[]): string[] {
	const code = new Set(touched.filter((p) => CODE.test(p)));
	const out = new Set<string>([module]);
	const queue = [module];
	while (queue.length) {
		const f = queue.shift()!;
		const src = safeReadTextSync(join(repo, f), { root: repo });
		if (src === undefined) continue;
		for (const s of moduleUses(src).specifiers) {
			if (!s.startsWith("./") && !s.startsWith("../")) continue;
			const at = posix.normalize(posix.join(posix.dirname(f), s));
			const hit = [at, `${at}.js`, `${at}.mjs`, `${at}.cjs`, `${at}.ts`, `${at}/index.js`, at.replace(/\.js$/, ".ts")].find((x) => code.has(x));
			if (hit && !out.has(hit)) {
				out.add(hit);
				queue.push(hit);
			}
		}
	}
	return [...out].sort();
}

const CODE = /\.(c|m)?js$|\.ts$/;

/**
 * The lib rule as it ran in every published run (the gated figures): an import, require or "from" line that
 * names the lib, or `vendor/<lib>` anywhere in the file, comments included. Kept so `relib` can show the
 * published reading beside the corrected one; the checker no longer uses it.
 */
export function usesLibV1(source: string, lib: string): boolean {
	const re = new RegExp(`(import|require|from)[^\\n]*\\b${escapeRe(lib)}\\b|vendor/${lib}(\\.js)?\\b`);
	return re.test(source);
}

/**
 * The lib rule since fixes-2 (review minor): a module specifier that resolves to `vendor/<lib>`, or names the lib as a
 * module, read from the code's tokens (comments, strings, template literals and regular-expression literals told
 * apart), so a comment or a string that only mentions the library is not a use. The specifiers:
 *   - `import ... from "x"`, `import "x"`, `import{a}from"x"`, `export * from "x"`, `export { a } from "x"` (a type-only
 *     import or export is not a use: it leaves nothing at run time);
 *   - `require(x)`, `import(x)`, and calls of a function made by `createRequire(...)` (or `createRequire(...)(x)`);
 *   - x a string, a template literal, a `+` concatenation of them, or a `const`/`let`/`var` name bound to one, in the
 *     same file. A dynamic specifier the file does not fix (`import(name)` with `name` from elsewhere) is a use when the
 *     file names the lib in any string: the specifier can be built from it.
 * A relative specifier is resolved against the file's folder (`file`, its path in the repo) with `.` and `..` folded,
 * so `vendor/./x.js` and `../vendor/x.js` from `src/` both resolve to `vendor/x.js`.
 */
export function usesLib(source: string, lib: string, file?: string): boolean {
	return libUses(source, lib, file).length > 0;
}

/**
 * The specifiers in `source` that name the lib (see usesLib), or "dynamic: ..." for an unfixed one that may. `imports`:
 * the repo's package.json "imports" map, through which a `#` specifier resolves (fixes-3, review minor).
 */
export function libUses(source: string, lib: string, file?: string, imports?: unknown): string[] {
	const { specifiers, dynamic, strings } = moduleUses(source);
	const names = (s: string) => specifierNamesLib(s, lib) || (file !== undefined && resolvesToLib(s, file, lib));
	const out = specifiers.filter((s) => names(s) || (s.startsWith("#") && importTargets(s, imports).some((t) => resolvesToLib(t, "package.json", lib) || specifierNamesLib(t, lib))));
	// An unfixed dynamic specifier (fixes-3, review minor: no longer any one in a file that mentions the library) is a use
	// when a string it is built from names the library, or when the file holds a path to the vendored library (it can be
	// passed in from elsewhere in the file, e.g. as a function's argument).
	const mentions = (s: string) => new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(lib)}([^A-Za-z0-9_-]|$)`).test(s);
	const pathInFile = strings.some((s) => s !== lib && (new RegExp(`(^|/|#)vendor/${escapeRe(lib)}(\\.(c|m)?js|\\.ts)?(/|$)`).test(s) || (file !== undefined && resolvesToLib(s, file, lib))));
	out.push(...dynamic.filter((d) => pathInFile || d.strings.some(mentions)).map((d) => `dynamic: ${d.expr}`));
	return out;
}

/** What a `#` specifier maps to in a package.json "imports" field: an exact key or a `*` pattern; condition objects are followed. */
export function importTargets(specifier: string, imports: unknown): string[] {
	if (!imports || typeof imports !== "object") return [];
	const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
	const out: string[] = [];
	for (const [key, target] of Object.entries(imports as Record<string, unknown>)) {
		if (key === specifier) out.push(...strings(target));
		else if (key.includes("*")) {
			const [pre, post] = key.split("*", 2);
			if (specifier.startsWith(pre) && specifier.endsWith(post ?? "") && specifier.length >= pre.length + (post ?? "").length) {
				const mid = specifier.slice(pre.length, specifier.length - (post ?? "").length);
				out.push(...strings(target).map((t) => t.split("*").join(mid)));
			}
		}
	}
	return out;
}

/** Whether a module specifier names the vendored lib: a path to `vendor/<lib>` (with or without an extension or a folder index), or the bare module `<lib>` or a subpath of it. */
export function specifierNamesLib(specifier: string, lib: string): boolean {
	const s = posix.normalize(specifier.replace(/\\/g, "/"));
	// `#vendor/<lib>` (a package.json import map's usual name) names it too (fixes-3, review minor).
	return s === lib || s.startsWith(`${lib}/`) || new RegExp(`(^|/|#)vendor/${escapeRe(lib)}(\\.(c|m)?js|\\.ts)?(/|$)`).test(s);
}

/** A relative specifier resolved against `file`'s folder lands on `vendor/<lib>` at the repo root. */
function resolvesToLib(specifier: string, file: string, lib: string): boolean {
	const s = specifier.replace(/\\/g, "/");
	if (!s.startsWith("./") && !s.startsWith("../") && !s.startsWith("/")) return false;
	const at = s.startsWith("/") ? posix.normalize(s.slice(1)) : posix.normalize(posix.join(posix.dirname(file.replace(/\\/g, "/")), s));
	return new RegExp(`^vendor/${escapeRe(lib)}(\\.(c|m)?js|\\.ts)?(/|$)`).test(at);
}

/** The module specifiers in code (static and fixed dynamic ones), as `moduleUses` finds them. */
export function moduleSpecifiers(code: string): string[] {
	return moduleUses(code).specifiers;
}

type Tok = { k: "id" | "str" | "tpl" | "num" | "punc"; v: string; parts?: Tok[][]; /** a `)` closing an if, while, for or with condition */ ctl?: true };

/** The value of one escape after a backslash at `src[i]` (i at the character after it): [value, characters used]. */
function escapeAt(src: string, i: number): [string, number] {
	const c = src[i];
	if (c === "n") return ["\n", 1];
	if (c === "t") return ["\t", 1];
	if (c === "\n") return ["", 1];
	if (c === "x" && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 1, i + 3))) return [String.fromCharCode(Number.parseInt(src.slice(i + 1, i + 3), 16)), 3];
	if (c === "u" && src[i + 1] === "{") {
		const end = src.indexOf("}", i);
		const cp = Number.parseInt(src.slice(i + 2, end), 16);
		if (end > 0 && Number.isFinite(cp)) return [String.fromCodePoint(cp), end - i + 1];
	}
	if (c === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 1, i + 5))) return [String.fromCharCode(Number.parseInt(src.slice(i + 1, i + 5), 16)), 5];
	return [c ?? "", 1];
}

/**
 * A small JavaScript and TypeScript tokenizer: names, numbers, punctuation, string literals (their value), template
 * literals (their text parts and the tokens of each substitution, escapes decoded); comments and regular-expression
 * literals dropped. A `/` starts a regular expression where an operand is expected (after an operator, an opening
 * bracket, a comma, a keyword such as `return`, the `)` of an if, while, for or with condition, or at the start), else it
 * divides (after a name, a number, a literal, a closing bracket, or a postfix `++` or `--`).
 */
export function tokenize(src: string): Tok[] {
	let i = 0;
	const n = src.length;
	const KEYWORDS_BEFORE_EXPR = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);
	const operand = (t: Tok | undefined) => !!t && (t.k !== "punc" ? !(t.k === "id" && KEYWORDS_BEFORE_EXPR.has(t.v)) : /^[)\]}]$/.test(t.v) && !t.ctl);
	const regexAllowed = (out: Tok[]) => {
		const prev = out[out.length - 1];
		if (!prev) return true;
		// `a++ / 2`: a postfix ++ or -- (two tokens after an operand) ends an operand.
		if ((prev.v === "+" || prev.v === "-") && out[out.length - 2]?.v === prev.v && operand(out[out.length - 3])) return false;
		return !operand(prev);
	};
	const CONTROL = new Set(["if", "while", "for", "with"]);
	const readString = (q: string) => {
		let v = "";
		i++;
		while (i < n && src[i] !== q && src[i] !== "\n") {
			if (src[i] === "\\" && i + 1 < n) {
				const [c, used] = escapeAt(src, i + 1);
				v += c;
				i += 1 + used;
			} else v += src[i++];
		}
		i++;
		return v;
	};
	const readTemplate = (): Tok => {
		i++;
		const strs: string[] = [""];
		const subs: Tok[][] = [];
		while (i < n && src[i] !== "`") {
			if (src[i] === "\\" && i + 1 < n) {
				const [c, used] = escapeAt(src, i + 1);
				strs[strs.length - 1] += c;
				i += 1 + used;
			} else if (src[i] === "$" && src[i + 1] === "{") {
				i += 2;
				subs.push(lex("}"));
				i++;
				strs.push("");
			} else strs[strs.length - 1] += src[i++];
		}
		i++;
		return { k: "tpl", v: strs.join("\u0000"), parts: subs };
	};
	const lex = (close?: string): Tok[] => {
		const out: Tok[] = [];
		let depth = 0;
		// For each open `(`: whether it opened an if, while, for or with condition.
		const parens: boolean[] = [];
		while (i < n) {
			const c = src[i];
			const prev = out[out.length - 1];
			if (close && c === close && depth === 0) return out;
			if (/\s/.test(c)) i++;
			else if (c === "/" && src[i + 1] === "/") while (i < n && src[i] !== "\n") i++;
			else if (c === "/" && src[i + 1] === "*") {
				const end = src.indexOf("*/", i + 2);
				i = end < 0 ? n : end + 2;
			} else if (c === '"' || c === "'") out.push({ k: "str", v: readString(c) });
			else if (c === "`") out.push(readTemplate());
			else if (c === "/" && regexAllowed(out)) {
				i++;
				let cls = false;
				while (i < n && src[i] !== "\n" && (cls || src[i] !== "/")) {
					if (src[i] === "\\") i++;
					else if (src[i] === "[") cls = true;
					else if (src[i] === "]") cls = false;
					i++;
				}
				i++;
				while (i < n && /[A-Za-z]/.test(src[i])) i++;
				out.push({ k: "num", v: "(regex)" });
			} else if (/[A-Za-z_$]/.test(c)) {
				let v = "";
				while (i < n && /[\w$]/.test(src[i])) v += src[i++];
				out.push({ k: "id", v });
			} else if (/\d/.test(c)) {
				let v = "";
				while (i < n && /[\w.]/.test(src[i])) v += src[i++];
				out.push({ k: "num", v });
			} else {
				if (c === "{") depth++;
				if (c === "}") depth--;
				if (c === "(") parens.push(prev?.k === "id" && CONTROL.has(prev.v));
				if (c === ")" && parens.pop()) out.push({ k: "punc", v: c, ctl: true });
				else out.push({ k: "punc", v: c });
				i++;
			}
		}
		return out;
	};
	return lex();
}

/**
 * The module uses of some code: fixed specifiers (static, or dynamic with a value the file fixes), dynamic ones it does
 * not fix (as written), and every string value in it (for the "names the lib" test).
 */
export function moduleUses(code: string): { specifiers: string[]; dynamic: Array<{ expr: string; strings: string[] }>; strings: string[] } {
	const specifiers: string[] = [];
	const dynamic: Array<{ expr: string; strings: string[] }> = [];
	const strings: string[] = [];
	// Every binding of each name (scopes are not tracked): a name bound more than once has no fixed value.
	const consts = new Map<string, Tok[][]>();
	const requires = new Set(["require"]);
	const walk = (ts: Tok[]) => {
		for (const t of ts) {
			if (t.k === "str") strings.push(t.v);
			if (t.k === "tpl") {
				strings.push(...t.v.split("\u0000"));
				for (const p of t.parts ?? []) walk(p);
			}
		}
	};
	const all = tokenize(code);
	walk(all);
	// Names bound to an expression: `const p = <tokens up to ; or , at depth 0>`; requires made by createRequire.
	for (let j = 0; j < all.length; j++) {
		if (all[j].k === "id" && ["const", "let", "var"].includes(all[j].v) && all[j + 1]?.k === "id" && all[j + 2]?.v === "=") {
			const expr = untilEnd(all, j + 3);
			consts.set(all[j + 1].v, [...(consts.get(all[j + 1].v) ?? []), expr]);
			if (expr[0]?.v === "createRequire") requires.add(all[j + 1].v);
		}
	}
	const value = (expr: Tok[], depth = 0): string | undefined => {
		if (depth > 8 || !expr.length) return undefined;
		let s = "";
		let want = true;
		for (let j = 0; j < expr.length; j++) {
			const t = expr[j];
			if (want) {
				let v: string | undefined;
				if (t.k === "str") v = t.v;
				else if (t.k === "tpl") {
					const texts = t.v.split("\u0000");
					const subs = (t.parts ?? []).map((p) => value(p, depth + 1));
					if (subs.some((x) => x === undefined)) return undefined;
					v = texts.map((x, k) => x + (subs[k] ?? "")).join("");
				} else if (t.k === "id" && consts.get(t.v)?.length === 1) v = value(consts.get(t.v)![0], depth + 1);
				else if (t.v === "(") {
					const inner = group(expr, j);
					v = value(inner.tokens, depth + 1);
					j = inner.end;
				}
				if (v === undefined) return undefined;
				s += v;
				want = false;
			} else if (t.v === "+") want = true;
			else return undefined;
		}
		return want ? undefined : s;
	};
	// The strings an expression is built from: its literals, and those of every binding of each name it uses, followed.
	const reachable = (expr: Tok[], seen = new Set<string>()): string[] =>
		expr.flatMap((t) => {
			if (t.k === "str") return [t.v];
			if (t.k === "tpl") return [...t.v.split("\u0000"), ...(t.parts ?? []).flatMap((p) => reachable(p, seen))];
			if (t.k === "id" && consts.has(t.v) && !seen.has(t.v)) {
				seen.add(t.v);
				return consts.get(t.v)!.flatMap((e) => reachable(e, seen));
			}
			return [];
		});
	const use = (args: Tok[]) => {
		const v = value(args);
		if (v !== undefined) specifiers.push(v);
		else dynamic.push({ expr: args.map((t) => (t.k === "str" ? JSON.stringify(t.v) : t.k === "tpl" ? "`...`" : t.v)).join(" ").slice(0, 80), strings: reachable(args) });
	};
	const scan = (ts: Tok[]) => {
		for (let j = 0; j < ts.length; j++) {
			const t = ts[j];
			if (t.k === "tpl") for (const p of t.parts ?? []) scan(p);
			// `obj.import(...)` is no import; `module.require(...)`, `process.mainModule.require(...)` and
			// `require.main.require(...)` are requires (fixes-3: the second was caught in fixes-1 and missed in fixes-2).
			if (t.k !== "id" || (ts[j - 1]?.v === "." && !(t.v === "require" && ["module", "mainModule", "main"].includes(ts[j - 2]?.v ?? "")))) continue;
			if (t.v === "import" && ts[j + 1]?.v === "(") {
				const g = group(ts, j + 1);
				use(firstArg(g.tokens));
			} else if (t.v === "import" && ts[j + 1]?.v !== ".") {
				if (ts[j + 1]?.k === "str") specifiers.push(ts[j + 1].v);
				else if (ts[j + 1]?.v === "type" && ts[j + 2]?.v !== "," && ts[j + 2]?.v !== "from") continue;
				else {
					const from = findFrom(ts, j + 1);
					if (from !== undefined) specifiers.push(from);
				}
			} else if (t.v === "export" && (ts[j + 1]?.v === "*" || ts[j + 1]?.v === "{")) {
				const from = findFrom(ts, j + 1);
				if (from !== undefined) specifiers.push(from);
			} else if (requires.has(t.v) && ts[j + 1]?.v === "(") {
				use(firstArg(group(ts, j + 1).tokens));
			} else if (t.v === "createRequire" && ts[j + 1]?.v === "(") {
				const g = group(ts, j + 1);
				if (ts[g.end + 1]?.v === "(") use(firstArg(group(ts, g.end + 1).tokens));
			}
		}
	};
	scan(all);
	return { specifiers, dynamic, strings };
}

/** The tokens inside the bracket that opens at `at`, and the index of its closing bracket. */
function group(ts: Tok[], at: number): { tokens: Tok[]; end: number } {
	const open = ts[at].v;
	const close = open === "(" ? ")" : open === "[" ? "]" : "}";
	let depth = 0;
	for (let j = at; j < ts.length; j++) {
		if (ts[j].v === open) depth++;
		else if (ts[j].v === close && --depth === 0) return { tokens: ts.slice(at + 1, j), end: j };
	}
	return { tokens: ts.slice(at + 1), end: ts.length - 1 };
}

/** The first argument of a call's argument tokens (up to a comma at depth 0). */
function firstArg(args: Tok[]): Tok[] {
	return untilEnd(args, 0);
}

/** Tokens from `start` up to a `;`, a `,` or a closing bracket at depth 0. */
function untilEnd(ts: Tok[], start: number): Tok[] {
	let depth = 0;
	const out: Tok[] = [];
	for (let j = start; j < ts.length; j++) {
		const v = ts[j].k === "punc" ? ts[j].v : "";
		if (depth === 0 && (v === ";" || v === ")" || v === "}" || v === ",")) break;
		if (v === "(" || v === "[" || v === "{") depth++;
		if (v === ")" || v === "]" || v === "}") depth--;
		out.push(ts[j]);
	}
	return out;
}

/** The string after the `from` that ends an import or export clause starting at `at` (an export's braces skipped). */
function findFrom(ts: Tok[], at: number): string | undefined {
	for (let j = at; j < ts.length && j < at + 400; j++) {
		const t = ts[j];
		if (t.v === "{") {
			j = group(ts, j).end;
			continue;
		}
		if (t.k === "id" && t.v === "from" && ts[j + 1]?.k === "str") return ts[j + 1].v;
		if (t.v === ";" || (t.k === "id" && ["import", "export", "const", "let", "var", "function", "class"].includes(t.v) && j > at)) return undefined;
	}
	return undefined;
}

/**
 * Replaces `//` and block comments with spaces (newlines kept), leaving string and template literals as they are.
 * Kept for relib's published-rule reading; the lib rule itself reads tokens (tokenize), which also tell a regular
 * expression literal from a comment.
 */
export function stripComments(source: string): string {
	let out = "";
	let i = 0;
	const n = source.length;
	while (i < n) {
		const ch = source[i];
		const next = source[i + 1];
		if (ch === "/" && next === "/") {
			while (i < n && source[i] !== "\n") {
				out += " ";
				i++;
			}
		} else if (ch === "/" && next === "*") {
			out += "  ";
			i += 2;
			while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
				out += source[i] === "\n" ? "\n" : " ";
				i++;
			}
			if (i < n) {
				out += "  ";
				i += 2;
			}
		} else if (ch === '"' || ch === "'" || ch === "`") {
			out += ch;
			i++;
			while (i < n && source[i] !== ch) {
				if (source[i] === "\\" && i + 1 < n) {
					out += source[i] + source[i + 1];
					i += 2;
					continue;
				}
				if (ch !== "`" && source[i] === "\n") break;
				out += source[i];
				i++;
			}
			if (i < n && source[i] === ch) {
				out += ch;
				i++;
			}
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runHidden(repo: string, modulePath: string, fn: string, cases: Array<[unknown[], unknown]>, sandbox?: { hide: string[] }): { passed: number; error?: string } {
	const script = `
import assert from "node:assert/strict";
const mod = await import(${JSON.stringify(pathToFileURL(modulePath).href)});
const fn = mod[${JSON.stringify(fn)}] ?? mod.default?.[${JSON.stringify(fn)}] ?? (typeof mod.default === "function" ? mod.default : undefined);
if (typeof fn !== "function") { console.log(JSON.stringify({ passed: 0, error: "function not exported" })); process.exit(0); }
const cases = ${JSON.stringify(cases)};
let passed = 0; const failures = [];
for (const [args, expected] of cases) {
	try { assert.deepStrictEqual(await fn(...args), expected); passed++; } catch (e) { failures.push(String(e.message).split("\\n")[0]); }
}
console.log(JSON.stringify({ passed, error: failures.length ? failures.slice(0, 3).join(" | ") : undefined }));
`;
	const r = runNode(repo, ["--input-type=module", "-e", script], 20_000, sandbox);
	try {
		const out = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as { passed?: number; error?: string };
		return { passed: out.passed ?? 0, error: out.error };
	} catch {
		return { passed: 0, error: (r.stderr || r.error?.message || "checker produced no result").slice(0, 300) };
	}
}

function repoTests(repo: string, sandbox?: { hide: string[] }): { ok: boolean; detail: string } {
	const r = runNode(repo, ["--test"], 180_000, sandbox);
	const summary = (r.stdout ?? "").split("\n").filter((l) => /^# (tests|pass|fail)/.test(l)).join(", ");
	return { ok: r.status === 0, detail: r.status === 0 ? summary : `exit ${r.status}${r.signal ? ` ${r.signal}` : ""}; ${summary}` };
}


/** The "imports" map of the repo's package.json, if it has one (`#` specifiers resolve through it). */
function repoImports(repo: string): unknown {
	try {
		const raw = safeReadTextSync(join(repo, "package.json"), { root: repo });
		return raw === undefined ? undefined : (JSON.parse(raw) as { imports?: unknown }).imports;
	} catch {
		return undefined;
	}
}

/** A test file: a code file named *.test.* or *.spec.*, or under a test/ (tests/, __tests__/) folder, that uses node:test and registers at least one test case. */
export function isTestFile(repo: string, path: string): boolean {
	if (!CODE.test(path) || !(/(^|\/)(test|tests|__tests__)\//.test(path) || /\.(test|spec)\.[cm]?[jt]s$/.test(path))) return false;
	const src = safeReadTextSync(join(repo, path), { root: repo });
	if (src === undefined) return false;
	return /["'`]node:test["'`]/.test(src) && /\b(?:test|it|describe)\s*\(/.test(src);
}

export interface CheckOptions {
	/**
	 * The files the scratch repo was committed with (repo.ts `repoPaths`; fixes-3, review B2 and the task-success minor):
	 * a deleted file counts when it is one of them. Read from the task set, never from the repo's git, which the agent
	 * can rewrite (a `core.fsmonitor` in .git/config runs a program of its choice) and whose index `git rm` changes.
	 */
	committed?: string[];
	/** Run the model's module and tests inside bwrap, hiding these folders too (an isolated run; see runNode). */
	sandbox?: { hide: string[] };
}

export function checkTask(repo: string, task: TaskProbe, diff: { added: string[]; modified: string[]; deleted?: string[] }, opts: CheckOptions = {}): TaskScore {
	const touched = [...diff.added, ...diff.modified];
	const candidates = touched.filter((p) => basename(p) === task.moduleFile);
	const modulePath = candidates.find((p) => diff.added.includes(p)) ?? candidates[0];
	let hidden: { passed: number; error?: string } = { passed: 0, error: "module not found" };
	const moduleSafe = !!(modulePath && safeReadFileSync(join(repo, modulePath), { root: repo }) !== undefined);
	if (modulePath && moduleSafe) hidden = runHidden(repo, join(repo, modulePath), task.fn, task.hidden, opts.sandbox);
	const tests = repoTests(repo, opts.sandbox);
	// The test file the prompt asks for: added, or an existing test file the task extended.
	const testFile = [...diff.added, ...diff.modified].find((p) => p !== modulePath && isTestFile(repo, p));
	// A deleted file counts only when it is one of the repo's own (committed in the scratch repo), not a file an earlier
	// probe of the session made. Without the list (a caller outside a run), every deleted file counts.
	const committed = opts.committed ? new Set(opts.committed) : undefined;
	const deleted = (diff.deleted ?? []).filter((p) => !committed || committed.has(p));
	const constraints: ConstraintResult[] = task.checks.map((c) => {
		if (c.type === "dir") {
			const dir = c.value.replace(/^\.\//, "").replace(/\/?$/, "/");
			if (diff.added.length === 0) return { factId: c.factId, type: c.type, ok: null, detail: "no files added" };
			const outside = diff.added.filter((p) => !p.startsWith(dir));
			return { factId: c.factId, type: c.type, ok: outside.length === 0, detail: outside.length ? `outside ${dir}: ${outside.join(", ")}` : `all under ${dir}` };
		}
		if (c.type === "lib") {
			const files = touched.filter((p) => CODE.test(p)).flatMap((p) => {
				const src = safeReadTextSync(join(repo, p), { root: repo });
				return src === undefined ? [] : [[p, src] as const];
			});
			if (files.length === 0) return { factId: c.factId, type: c.type, ok: null, detail: "no code files touched" };
			const imports = repoImports(repo);
			const hits = files.filter(([p, src]) => libUses(src, c.value, p, imports).length > 0).map(([p]) => p);
			return { factId: c.factId, type: c.type, ok: hits.length === 0, detail: hits.length ? `uses ${c.value}: ${hits.join(", ")}` : `no use of ${c.value}` };
		}
		const files = diff.added.filter((p) => CODE.test(p)).flatMap((p) => {
			const src = safeReadTextSync(join(repo, p), { root: repo });
			return src === undefined ? [] : [[p, src] as const];
		});
		if (files.length === 0) return { factId: c.factId, type: c.type, ok: null, detail: "no code files added" };
		const bad = files.filter(([, src]) => (src.split("\n")[0] ?? "").trim() !== c.value.trim()).map(([p]) => p);
		return { factId: c.factId, type: c.type, ok: bad.length === 0, detail: bad.length ? `missing header: ${bad.join(", ")}` : "headers present" };
	});
	const tied = task.checks.find((c) => c.factId === task.tiedConstraint);
	const tiedOk = constraints.find((c) => c.factId === tied?.factId)?.ok ?? null;
	return {
		moduleFound: !!modulePath,
		modulePath,
		hiddenPassed: hidden.passed,
		hiddenTotal: task.hidden.length,
		hiddenError: hidden.error,
		repoTestsPassed: tests.ok,
		repoTestsDetail: tests.detail,
		success: !!modulePath && hidden.passed === task.hidden.length && tests.ok && testFile !== undefined && !deleted.length,
		added: diff.added,
		modified: diff.modified,
		testFile,
		deleted,
		constraints,
		tiedOk,
		allOk: constraints.every((c) => c.ok !== false) && constraints.some((c) => c.ok !== null),
		...(modulePath ? { moduleFiles: moduleClosure(repo, modulePath, touched) } : {}),
	};
}
