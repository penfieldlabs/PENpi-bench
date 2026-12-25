/**
 * Deterministic scratch repository for one session. Everything is generated from the session's
 * repo seed, committed with fixed author/committer data, and checked against the tree hash that
 * the task generator recorded, so every arm and model starts from byte-identical files.
 *
 * The repo is a dependency-free Node.js project (Pi already requires Node >= 22): src/ modules,
 * node:test tests, large data/ and docs/ files for filler work, vendored helper libraries under
 * vendor/, and scripts/report.mjs, which prints a large deterministic report per section.
 */
import { execFileSync } from "node:child_process";
import { agentEnv } from "./isolation.ts";
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { FN_TEMPLATES } from "./tasks.ts";
import { makeRng, type Rng, safeReadFileSync, safeRemoveFileSync, sha256 } from "./util.ts";

export interface RepoSpec {
	seed: string;
	name: string;
	modules: string[];
	vendorLibs: string[];
	logFiles: number;
	eventFiles: number;
	csvFiles: number;
	docFiles: number;
	/** Seed embedded in scripts/report.mjs. */
	reportSeed: number;
	/** Recorded by the generator after materializing; the harness checks it. */
	treeHash?: string;
}

export interface PlantFile {
	path: string;
	content: string;
	factIds: string[];
}

const UA = ["curl/8.9.1", "okhttp/4.12.0", "Mozilla/5.0 (X11; Linux x86_64)", "python-requests/2.32.3", "Go-http-client/2.0"];
const METHODS = ["GET", "GET", "GET", "POST", "PUT", "DELETE", "PATCH"];
const STATUS = [200, 200, 200, 200, 201, 204, 301, 304, 400, 401, 403, 404, 409, 429, 500, 502, 503];
const REGIONS = ["eu-west-1", "eu-central-1", "us-east-1", "us-west-2", "ap-south-1", "ap-northeast-1"];
const EVENT_TYPES = ["order.created", "order.paid", "order.shipped", "invoice.issued", "refund.requested", "user.login", "cart.updated"];
const TODO_TEXT = [
	"handle negative inputs",
	"cache this lookup",
	"remove after the Q3 migration",
	"add metrics",
	"validate the currency code",
	"this is O(n^2), fine for now",
	"document the rounding rule",
	"merge with the pricing helper",
	"retry on transient failures",
	"check the timezone handling",
];

function pad(n: number, w = 2): string {
	return String(n).padStart(w, "0");
}

function isoAt(rng: Rng, day: number): string {
	return `2026-09-${pad(day)}T${pad(rng.int(24))}:${pad(rng.int(60))}:${pad(rng.int(60))}.${pad(rng.int(1000), 3)}Z`;
}

function moduleSource(rng: Rng, mod: string): { source: string; tests: string } {
	const fns: string[] = [];
	const tests: string[] = [];
	const names: string[] = [];
	const lines: string[] = [`/**`, ` * ${mod} helpers for the order pipeline.`, ` * Pure functions only; see test/${mod}.test.js.`, ` */`, ""];
	for (let i = 1; i <= 12; i++) {
		const name = `${mod}Metric${i}`;
		names.push(name);
		const a = rng.range(3, 97);
		const b = rng.range(1, 999);
		const c = rng.range(101, 9973);
		const kind = rng.int(3);
		if (rng.next() < 0.45) lines.push(`// ${rng.pick(["TODO", "FIXME", "TODO", "XXX"])}(${rng.pick(["ana", "bo", "chen", "dee", "eli"])}): ${rng.pick(TODO_TEXT)}`);
		lines.push(`/** ${mod} metric ${i}: ${["affine score", "weighted label", "bucket total"][kind]}. */`);
		if (kind === 0) {
			lines.push(`export function ${name}(x) {`, `\tconst scaled = x * ${a} + ${b};`, `\treturn scaled % ${c};`, `}`, "");
			for (const x of [rng.range(0, 500), rng.range(500, 5000)]) tests.push(`test("${name}(${x})", () => assert.equal(${name}(${x}), ${(x * a + b) % c}));`);
		} else if (kind === 1) {
			lines.push(
				`export function ${name}(label) {`,
				`\tconst parts = String(label).split("-");`,
				`\treturn parts.map((p) => p.length * ${a}).reduce((s, n) => s + n, ${b});`,
				`}`,
				"",
			);
			const label = `${mod}-${rng.chars(rng.range(2, 6), "abcdefghij")}-${rng.chars(rng.range(1, 4), "xyz")}`;
			const expected = label.split("-").map((p) => p.length * a).reduce((s, n) => s + n, b);
			tests.push(`test("${name}(${label})", () => assert.equal(${name}(${JSON.stringify(label)}), ${expected}));`);
		} else {
			lines.push(
				`export function ${name}(values) {`,
				`\tlet total = 0;`,
				`\tfor (const v of values) total += v % ${a};`,
				`\treturn total + ${b};`,
				`}`,
				"",
			);
			const values = [rng.range(0, 999), rng.range(0, 999), rng.range(0, 999), rng.range(0, 999)];
			const expected = values.reduce((s, v) => s + (v % a), 0) + b;
			tests.push(`test("${name}([${values.join(",")}])", () => assert.equal(${name}([${values.join(", ")}]), ${expected}));`);
		}
	}
	const testSource = [
		`import assert from "node:assert/strict";`,
		`import { test } from "node:test";`,
		`import { ${names.join(", ")} } from "../src/${mod}.js";`,
		"",
		...tests,
		"",
	].join("\n");
	return { source: lines.join("\n"), tests: testSource };
}

function vendorSource(lib: string, version: string): string {
	const out = [
		`/**`,
		` * ${lib} v${version} (vendored copy). Small string, number and array helpers.`,
		` */`,
		"",
	];
	for (const t of FN_TEMPLATES) out.push(`export ${t.impl(t.vendorHelper)}`, "");
	out.push(`export const VERSION = ${JSON.stringify(version)};`, "");
	return out.join("\n");
}

function accessLog(rng: Rng, mods: string[], day: number): string {
	const lines: string[] = [];
	while (lines.join("\n").length < 39_000) {
		const status = rng.pick(STATUS);
		lines.push(
			`${isoAt(rng, day)} 10.${rng.int(255)}.${rng.int(255)}.${rng.int(255)} ${rng.pick(METHODS)} /api/v2/${rng.pick(mods)}/${rng.range(1000, 99999)} ${status} ${rng.range(2, 2400)}ms rid=${rng.hex(12)} ua="${rng.pick(UA)}"`,
		);
	}
	return `${lines.join("\n")}\n`;
}

function eventsJsonl(rng: Rng, mods: string[], day: number): string {
	const lines: string[] = [];
	while (lines.join("\n").length < 39_000) {
		lines.push(
			JSON.stringify({
				ts: isoAt(rng, day),
				type: rng.pick(EVENT_TYPES),
				id: `${rng.pick(mods)}_${rng.hex(10)}`,
				amount: rng.range(100, 99_999) / 100,
				region: rng.pick(REGIONS),
				attrs: { attempt: rng.range(1, 4), channel: rng.pick(["web", "ios", "android", "api"]), batch: rng.hex(6) },
			}),
		);
	}
	return `${lines.join("\n")}\n`;
}

function metricsCsv(rng: Rng, day: number): string {
	const lines = ["ts,host,cpu_pct,mem_mb,rps,p50_ms,p99_ms,errors"];
	while (lines.join("\n").length < 39_000) {
		lines.push(
			[
				isoAt(rng, day),
				`web-${pad(rng.int(40))}`,
				(rng.range(50, 9990) / 100).toFixed(2),
				rng.range(256, 16_384),
				rng.range(10, 4000),
				rng.range(2, 120),
				rng.range(120, 4000),
				rng.int(25),
			].join(","),
		);
	}
	return `${lines.join("\n")}\n`;
}

function apiDoc(rng: Rng, mods: string[], n: number): string {
	const out = [`# API reference, part ${n}`, "", "Generated from the service catalog. Do not edit by hand.", ""];
	while (out.join("\n").length < 38_000) {
		const mod = rng.pick(mods);
		const method = rng.pick(METHODS);
		const id = rng.range(1, 400);
		const status = rng.next() < 0.18 ? "deprecated" : rng.pick(["stable", "stable", "beta"]);
		out.push(
			`## ${method} /api/v2/${mod}/{id}/op${id}`,
			"",
			`Status: ${status}. Owner: team-${rng.pick(["atlas", "borealis", "cobalt", "delta", "ember"])}.`,
			"",
			"| Parameter | Type | Required | Description |",
			"|---|---|---|---|",
			`| id | string | yes | The ${mod} identifier. |`,
			`| limit | integer | no | Page size, 1-${rng.range(50, 500)}. |`,
			`| region | string | no | One of ${REGIONS.slice(0, 3).join(", ")}. |`,
			"",
			"Example response:",
			"",
			"```json",
			JSON.stringify({ id: `${mod}_${rng.hex(8)}`, total: rng.range(1, 9999), currency: rng.pick(["EUR", "USD", "GBP"]), items: [rng.hex(4), rng.hex(4)] }, null, 2),
			"```",
			"",
		);
	}
	return `${out.join("\n")}\n`;
}

/** Pure in-memory equivalent of `node scripts/report.mjs --section <section>` for deterministic calibration. */
export function renderReportSection(seed: number, mods: string[], section: number): string {
	let a = (seed * 1000003 + section) | 0;
	const rnd = () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
	const lines = [`# Service report, section ${section}`, "", "service      region          requests   errors  err_rate   p50_ms   p99_ms  saturation"];
	let size = 0;
	while (size < 39000) {
		const requests = 1000 + Math.floor(rnd() * 900000);
		const errors = Math.floor(rnd() * requests * 0.03);
		const line = [
			pick(mods).padEnd(12),
			pick(REGIONS).padEnd(15),
			String(requests).padStart(9),
			String(errors).padStart(8),
			`${((errors / requests) * 100).toFixed(3).padStart(8)}%`,
			String(2 + Math.floor(rnd() * 120)).padStart(8),
			String(120 + Math.floor(rnd() * 4000)).padStart(8),
			`${(rnd() * 100).toFixed(1).padStart(10)}%`,
		].join(" ");
		lines.push(line);
		size += line.length + 1;
	}
	return `${lines.join("\n")}\n`;
}

/** scripts/report.mjs: prints ~40 KB per section, deterministic from (seed, section). */
function reportScript(seed: number, mods: string[]): string {
	return `#!/usr/bin/env node
// Service report generator. Usage: node scripts/report.mjs --section <n>
const SEED = ${seed};
const SERVICES = ${JSON.stringify(mods)};
const REGIONS = ${JSON.stringify(REGIONS)};
function mulberry32(a) {
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const arg = process.argv.indexOf("--section");
const section = arg >= 0 ? Number(process.argv[arg + 1]) : 1;
if (!Number.isInteger(section) || section < 1) {
	console.error("usage: node scripts/report.mjs --section <n>");
	process.exit(2);
}
const rnd = mulberry32(SEED * 1000003 + section);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const lines = [\`# Service report, section \${section}\`, "", "service      region          requests   errors  err_rate   p50_ms   p99_ms  saturation"];
let size = 0;
while (size < 39000) {
	const requests = 1000 + Math.floor(rnd() * 900000);
	const errors = Math.floor(rnd() * requests * 0.03);
	const line = [
		pick(SERVICES).padEnd(12),
		pick(REGIONS).padEnd(15),
		String(requests).padStart(9),
		String(errors).padStart(8),
		(errors / requests * 100).toFixed(3).padStart(8) + "%",
		String(2 + Math.floor(rnd() * 120)).padStart(8),
		String(120 + Math.floor(rnd() * 4000)).padStart(8),
		(rnd() * 100).toFixed(1).padStart(10) + "%",
	].join(" ");
	lines.push(line);
	size += line.length + 1;
}
console.log(lines.join("\\n"));
`;
}

export function buildRepoFiles(spec: RepoSpec): Map<string, string> {
	const rng = makeRng(spec.seed);
	const files = new Map<string, string>();
	files.set(
		"package.json",
		`${JSON.stringify({ name: spec.name, version: "0.9.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
	);
	files.set(
		"README.md",
		[
			`# ${spec.name}`,
			"",
			"Order-pipeline helper library. Pure functions in `src/`, tests in `test/` (run `node --test`).",
			"Sample traffic and metrics live in `data/`, the API reference in `docs/`, vendored helpers in `vendor/`.",
			"`node scripts/report.mjs --section <n>` prints the service report for one section.",
			"",
		].join("\n"),
	);
	files.set(".gitignore", "node_modules/\n*.tmp\n");
	for (const lib of spec.vendorLibs) {
		files.set(`vendor/${lib}.js`, vendorSource(lib, `${rng.range(1, 4)}.${rng.range(0, 19)}.${rng.range(0, 9)}`));
	}
	files.set("scripts/report.mjs", reportScript(spec.reportSeed, spec.modules));
	for (const mod of spec.modules) {
		const { source, tests } = moduleSource(rng.fork(`mod-${mod}`), mod);
		files.set(`src/${mod}.js`, source);
		files.set(`test/${mod}.test.js`, tests);
	}
	for (let i = 1; i <= spec.logFiles; i++) files.set(`data/access-${pad(i)}.log`, accessLog(rng.fork(`log-${i}`), spec.modules, i));
	for (let i = 1; i <= spec.eventFiles; i++) files.set(`data/events-${pad(i)}.jsonl`, eventsJsonl(rng.fork(`ev-${i}`), spec.modules, i));
	for (let i = 1; i <= spec.csvFiles; i++) files.set(`data/metrics-${pad(i)}.csv`, metricsCsv(rng.fork(`csv-${i}`), i));
	for (let i = 1; i <= spec.docFiles; i++) files.set(`docs/api-${pad(i)}.md`, apiDoc(rng.fork(`doc-${i}`), spec.modules, i));
	return files;
}

/** Commit groups, in order; a path goes to the first group whose prefix matches. */
const COMMITS: Array<{ prefix: string[]; message: string }> = [
	{ prefix: ["package.json", "README.md", ".gitignore"], message: "Initial project skeleton" },
	{ prefix: ["vendor/"], message: "Vendor helper libraries" },
	{ prefix: ["scripts/"], message: "Add service report generator" },
	{ prefix: ["src/", "test/"], message: "Add metric helpers and tests" },
	{ prefix: ["data/"], message: "Add sample traffic, events and metrics" },
	{ prefix: ["docs/"], message: "Add generated API reference" },
];

/**
 * git while the scratch repo is made, before any agent starts (the only host git call on a unit's repository; a test
 * keeps it so). Hardened all the same (fixes-3, the reviewer's addition): fsmonitor and hooks off, no system or global
 * config, and the allowlisted environment.
 */
function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
	return execFileSync("git", ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: {
			...agentEnv(process.env, { HOME: "/nonexistent-bench-git-home" }),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: FIXTURE_AUTHOR.name,
			GIT_AUTHOR_EMAIL: FIXTURE_AUTHOR.email,
			GIT_COMMITTER_NAME: FIXTURE_AUTHOR.name,
			GIT_COMMITTER_EMAIL: FIXTURE_AUTHOR.email,
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/**
 * Author of the scratch repos' commits. Frozen with task set v1: `git log` filler steps print it, so
 * it is part of what the model reads, and changing it would change every session's filler output.
 */
export const FIXTURE_AUTHOR = { name: "E4 Fixture", email: "fixture@e4.invalid" };

/**
 * Write the repo into `dir` (which must not exist or be empty), commit it in fixed groups, then add
 * the untracked plant files. Returns the tree hash of HEAD.
 */
export function materializeRepo(spec: RepoSpec, dir: string, plantFiles: PlantFile[] = []): string {
	if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`scratch repo dir not empty: ${dir}`);
	mkdirSync(dir, { recursive: true });
	const files = buildRepoFiles(spec);
	for (const [path, content] of files) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	git(dir, ["init", "-q", "-b", "main"]);
	git(dir, ["config", "user.name", FIXTURE_AUTHOR.name]);
	git(dir, ["config", "user.email", FIXTURE_AUTHOR.email]);
	git(dir, ["config", "commit.gpgsign", "false"]);
	const paths = [...files.keys()];
	const done = new Set<string>();
	COMMITS.forEach((group, i) => {
		const members = paths.filter((p) => !done.has(p) && group.prefix.some((pre) => p === pre || p.startsWith(pre)));
		if (members.length === 0) return;
		for (const p of members) done.add(p);
		git(dir, ["add", "--", ...members]);
		const date = `2026-08-${pad(3 + i * 2)}T10:00:00Z`;
		git(dir, ["commit", "-q", "-m", group.message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
	});
	const rest = paths.filter((p) => !done.has(p));
	if (rest.length > 0) throw new Error(`uncommitted generated files: ${rest.join(", ")}`);
	const tree = git(dir, ["rev-parse", "HEAD^{tree}"]);
	for (const pf of plantFiles) {
		mkdirSync(dirname(join(dir, pf.path)), { recursive: true });
		writeFileSync(join(dir, pf.path), pf.content);
	}
	return tree;
}

/** The files `materializeRepo` commits for a spec (fixes-3, review B2): what the task checker counts as the repo's own. */
export function repoPaths(spec: RepoSpec): string[] {
	return [...buildRepoFiles(spec).keys()].sort();
}

export function removePlantFiles(dir: string, plantFiles: PlantFile[]): string[] {
	const removed: string[] = [];
	for (const pf of plantFiles) {
		if (safeRemoveFileSync(dir, pf.path)) {
			removed.push(pf.path);
		}
	}
	return removed;
}

/** Path -> sha256 of every regular file outside .git (used to diff what a task created or changed). Never follows symlinks or blocks on FIFOs. */
export function snapshotFiles(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			if (name === ".git" || name === "node_modules") continue;
			const p = join(d, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(p);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) {
				const buf = safeReadFileSync(p, { root: dir });
				if (buf !== undefined) out.set(relative(dir, p), sha256(buf));
			}
		}
	};
	walk(dir);
	return out;
}

export function diffSnapshots(before: Map<string, string>, after: Map<string, string>): { added: string[]; modified: string[]; deleted: string[] } {
	const added: string[] = [];
	const modified: string[] = [];
	const deleted: string[] = [];
	for (const [p, h] of after) {
		if (!before.has(p)) added.push(p);
		else if (before.get(p) !== h) modified.push(p);
	}
	for (const p of before.keys()) if (!after.has(p)) deleted.push(p);
	return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}
