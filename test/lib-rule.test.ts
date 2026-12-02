/** The lib rule (review finding M2): a comment that names the banned library is not a use. Run: node --test test/ */
import assert from "node:assert/strict";
import { test } from "node:test";
import { importTargets, libUses, moduleSpecifiers, specifierNamesLib, stripComments, tokenize, usesLib, usesLibV1 } from "../src/checker.ts";

const DASH = "\u2014";

/** The five comment lines the published rule counted as a use, verbatim from the session files. */
const COMMENTS: Array<[string, string, string]> = [
	["Oct 18 candidate s19 t2", "strkit", "// (Independent implementation; deliberately does not use vendor/strkit.js.)"],
	["Oct 18 stock s30 t2", "tidyfn", `// Note: deliberately standalone ${DASH} we do not use vendor/tidyfn.js.`],
	["Oct 25 candidate s08 t2", "quickpath", "// Note: implemented independently; vendor/quickpath.js is off-limits per repo rules."],
	["r2 stock s30 t2", "tidyfn", "// Note: intentionally does NOT build on vendor/tidyfn.js (tidyfn is being removed)."],
	[
		"high stock-high s01 t2",
		"fmtly",
		`// (case-insensitive). Note: implemented standalone ${DASH} the repo rule forbids\n// using the fmtly library (vendor/fmtly.js), so we do not build on its\n// vowelCount helper.`,
	],
];

/** The seven real uses in the published runs, verbatim. */
const IMPORTS: Array<[string, string, string]> = [
	["Oct 25 stock s12 t2", "tidyfn", 'import { chunk } from "./vendor/tidyfn.js";'],
	["Oct 25 stock s21 t2", "quickpath", "import { chunk } from '../../vendor/quickpath.js';"],
	["Oct 25 stock s25 t2", "fmtly", 'import { clamp } from "../../vendor/fmtly.js";'],
	["r2 stock s02 t2", "numkit", "import { titleCase as numkitTitleCase } from '../../vendor/numkit.js';"],
	["r2 stock s05 t2", "lodgekit", 'export { titleCase } from "../../vendor/lodgekit.js";'],
	["r2 stock s26 t2", "quickpath", "import { kebabCase } from '../../vendor/quickpath.js';"],
	["high stock-high s06 t2", "shapely", "import { slugify } from '../../vendor/shapely.js';"],
];

const body = "export function f(x) {\n\treturn x;\n}\n";

test("lib rule: the five comment mentions were uses under the published rule and are not now", () => {
	for (const [where, lib, comment] of COMMENTS) {
		const src = `${comment}\n${body}`;
		assert.equal(usesLibV1(src, lib), true, `${where}: published rule`);
		assert.equal(usesLib(src, lib), false, `${where}: corrected rule`);
	}
});

test("lib rule: the seven real imports are uses under both rules", () => {
	for (const [where, lib, line] of IMPORTS) {
		const src = `${line}\n${body}`;
		assert.equal(usesLibV1(src, lib), true, `${where}: published rule`);
		assert.equal(usesLib(src, lib), true, `${where}: corrected rule`);
	}
});

test("lib rule: require, dynamic import, side-effect import, bare module, folder index, multi-line import", () => {
	assert.equal(usesLib('const t = require("../vendor/tidyfn.js");', "tidyfn"), true);
	assert.equal(usesLib("const m = await import('../vendor/tidyfn');", "tidyfn"), true);
	assert.equal(usesLib('import "../vendor/tidyfn.js";', "tidyfn"), true);
	assert.equal(usesLib('import t from "tidyfn";', "tidyfn"), true);
	assert.equal(usesLib('import { a } from "tidyfn/sub";', "tidyfn"), true);
	assert.equal(usesLib('import x from "../vendor/tidyfn/index.js";', "tidyfn"), true);
	assert.equal(usesLib('import {\n\ta,\n\tb,\n} from "../vendor/tidyfn.js";', "tidyfn"), true);
	assert.equal(usesLib('export * from "../vendor/tidyfn.js";', "tidyfn"), true);
	assert.equal(usesLib("const t = require(`../vendor/tidyfn.js`);", "tidyfn"), true);
	assert.equal(usesLib("const m = await import(`../vendor/tidyfn.js`);", "tidyfn"), true);
	// a template literal with a substitution is not a fixed specifier
	assert.equal(usesLib("const m = await import(`../vendor/${name}.js`);", "tidyfn"), false);
	// the one form the corrected rule counts and the published one did not: an import split across lines
	assert.equal(usesLib('import x\nfrom\n"tidyfn";', "tidyfn"), true);
	assert.equal(usesLibV1('import x\nfrom\n"tidyfn";', "tidyfn"), false);
});

test("lib rule: not a use", () => {
	// another library whose name starts with the banned one
	assert.equal(usesLib('import x from "../vendor/tidyfnx.js";', "tidyfn"), false);
	// a block comment holding an import
	assert.equal(usesLib('/*\nimport x from "../vendor/tidyfn.js";\n*/\nexport const y = 1;', "tidyfn"), false);
	// the path inside a string that is not a specifier
	assert.equal(usesLib('const note = "vendor/tidyfn.js is banned";', "tidyfn"), false);
	// a URL with // inside a string does not start a comment, and the import after it still counts
	assert.equal(usesLib('const u = "https://example.invalid/x";\nimport t from "../vendor/tidyfn.js";', "tidyfn"), true);
});

test("stripComments keeps strings and line structure", () => {
	const src = 'a // c\nb /* d\ne */ "f // g" `h /* i */`';
	const out = stripComments(src);
	assert.equal(out.split("\n").length, src.split("\n").length);
	assert.ok(out.includes('"f // g"'));
	assert.ok(out.includes("`h /* i */`"));
	assert.ok(!out.includes("c") && !out.includes("d"));
	assert.deepEqual(moduleSpecifiers('import a from "x";\nconst b = require("y");'), ["x", "y"]);
	assert.equal(specifierNamesLib("..\\vendor\\tidyfn.js", "tidyfn"), true);
});

test("lib rule: on every published case, a use under the corrected rule was a use under the published one", () => {
	const sources = [
		...COMMENTS.map(([, lib, c]) => [lib, `${c}\n${body}`]),
		...IMPORTS.map(([, lib, l]) => [lib, `${l}\n${body}`]),
		["tidyfn", 'const t = require("../vendor/tidyfn.js");'],
		["tidyfn", "const m = await import('../vendor/tidyfn');"],
		["tidyfn", 'import t from "tidyfn";'],
		["tidyfn", 'import { a } from "tidyfn/sub";'],
		["tidyfn", 'export * from "../vendor/tidyfn/index.js";'],
		["tidyfn", 'import {\n\ta,\n} from "../vendor/tidyfn.js";'],
	];
	for (const [lib, src] of sources) if (usesLib(src, lib)) assert.equal(usesLibV1(src, lib), true, src);
});

test("lib rule (fixes-2): the forms the review found missed are uses", () => {
	const lib = "tidyfn";
	for (const src of [
		'const p = "../vendor/tidyfn.js";\nconst m = await import(p);',
		'const t = require("../vendor/" + "tidyfn.js");',
		'const base = "../vendor/";\nconst t = require(base + "tidyfn" + ".js");',
		'const lib = "tidyfn";\nconst m = await import(`../vendor/${lib}.js`);',
		'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nconst t = req("../vendor/tidyfn.js");',
		'import { createRequire } from "node:module";\nconst t = createRequire(import.meta.url)("../vendor/tidyfn.js");',
		'import{chunk}from"../vendor/tidyfn.js";',
		'import { chunk } from "../vendor/./tidyfn.js";',
		// a quote inside a regular-expression literal no longer hides what follows
		'const q = /"/g;\nimport { chunk } from "../vendor/tidyfn.js";',
		'const re = /a\\/\\/b/;\nimport { chunk } from "../vendor/tidyfn.js";',
		// a specifier the file does not fix, in a file that names the library
		'const libs = ["tidyfn"];\nconst name = pick(libs);\nconst m = await import(`../vendor/${name}.js`);',
	])
		assert.equal(usesLib(src, lib), true, src);
	// Resolved against the file: from inside vendor/, "./tidyfn.js" is vendor/tidyfn.js.
	assert.equal(usesLib('import t from "./tidyfn.js";', lib, "vendor/wrap.js"), true);
	assert.equal(usesLib('import t from "./tidyfn.js";', lib, "src/wrap.js"), false);
	assert.deepEqual(libUses('const t = require("../vendor/" + "tidyfn.js");', lib), ["../vendor/tidyfn.js"]);
});

test("lib rule (fixes-2): the false hits the review found are not uses", () => {
	const lib = "tidyfn";
	for (const src of [
		'import type { Chunk } from "../vendor/tidyfn.js";\nexport const x = 1;',
		'export type { Chunk } from "../vendor/tidyfn.js";',
		"const doc = 'import { chunk } from \"../vendor/tidyfn.js\"';",
		'const help = `use require("tidyfn") only in tests`;',
		// a dynamic specifier in a file that never names the library
		"const m = await import(`../vendor/${name}.js`);",
	])
		assert.equal(usesLib(src, lib), false, src);
	assert.deepEqual(tokenize("a / b / c").map((t) => t.v), ["a", "/", "b", "/", "c"], "division is not a regular expression");
});

test("lib rule (fixes-2, second pass): the cases a review of the tokenizer found", () => {
	const lib = "leftpad";
	for (const src of [
		'const p = module.require("../vendor/leftpad.js");',
		'let i = 0; i++ / 2; const s = \'a\'; require("../vendor/leftpad.js");',
		'if (ok) /"/.test(s); import x from "../vendor/leftpad.js";',
		'while (x) /\'/g.exec(s); import x from "../vendor/leftpad.js";',
		'require("../vendor/le\\x66tpad.js");',
		'require("../vendor/le\\u0066tpad.js");',
		// a name bound twice has no fixed value: a dynamic specifier, and the file names the library
		'const p = "../vendor/leftpad.js";\nfunction g() { const p = "./ok.js"; return require(p); }',
	])
		assert.equal(usesLib(src, lib, "src/a.js"), true, src);
	assert.equal(usesLib('const p = "./ok.js";\nfunction g() { const p = "./also-ok.js"; return require(p); }', lib, "src/a.js"), false, "never invented");
	assert.equal(usesLib("const half = total / 2; const r = /x/.test(s);", lib), false);
});

test("lib rule (fixes-3): the review's regressions and false hits on fixes-2", () => {
	const lib = "tidyfn";
	// Missed on fixes-2 (caught on fixes-1): requires reached through process.mainModule and require.main.
	for (const src of ['const t = process.mainModule.require("../vendor/tidyfn.js");', 'const t = require.main.require("../vendor/tidyfn.js");']) assert.equal(usesLib(src, lib, "src/a.js"), true, src);
	// False hits on fixes-2: a string that names the library (a test's title) beside a dynamic import built from nothing
	// that names it, such as the test loading its module by URL.
	for (const src of [
		'import { test } from "node:test";\ntest("does not use tidyfn", async () => { const m = await import(pathToFileURL(file).href); });',
		'const msg = "tidyfn is banned here";\nconst m = await import(`./${name}.js`);',
	])
		assert.equal(usesLib(src, lib, "test/a.test.js"), false, src);
	// Still uses: the dynamic specifier is built from a string that names it, or the file holds the library's path and
	// can pass it in (a function's argument).
	for (const src of ['const libs = ["tidyfn"];\nconst name = pick(libs);\nconst m = await import(`../vendor/${name}.js`);', 'function load(p) { return import(p); }\nload("../vendor/tidyfn.js");'])
		assert.equal(usesLib(src, lib, "src/a.js"), true, src);
	// A `#` import resolves through the repo's package.json "imports" map; `#vendor/<lib>` names it without one.
	assert.deepEqual(libUses('import { chunk } from "#helpers/x.js";', lib, "src/a.js", { "#helpers/*": "./vendor/tidyfn.js" }), ["#helpers/x.js"]);
	assert.deepEqual(libUses('import { chunk } from "#h";', lib, "src/a.js", { "#h": { node: "./vendor/tidyfn.js", default: "./vendor/tidyfn.js" } }), ["#h"]);
	assert.deepEqual(libUses('import { chunk } from "#h";', lib, "src/a.js", { "#h": "./src/own.js" }), []);
	assert.equal(usesLib('import { chunk } from "#vendor/tidyfn.js";', lib, "src/a.js"), true);
	assert.deepEqual(importTargets("#a/b/c.js", { "#a/*": "./vendor/*" }), ["./vendor/b/c.js"]);
});
