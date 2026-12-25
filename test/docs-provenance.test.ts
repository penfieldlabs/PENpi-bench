import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadProfile } from "../src/config.ts";
import { generateTaskSet, type TaskSet } from "../src/taskgen.ts";
import { generateHardTaskSet } from "../src/taskgen-hard.ts";
import { generatePinTaskSet } from "../src/taskgen-pin.ts";
import { generateTwostepTaskSet } from "../src/taskgen-twostep.ts";
import { readJson, sha256, sha256File } from "../src/util.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

interface StudySpec {
	name: string;
	runDir: string;
	profilePath: string;
	generatorScript: string;
}

const V020_STUDIES: StudySpec[] = [
	{
		name: "v3-twostep-r3",
		runDir: "v020-v3-twostep-r3-clean-20261224",
		profilePath: "configs/profiles/penpi-0200-v3-twostep-r3.json",
		generatorScript: "src/taskgen-twostep.ts",
	},
	{
		name: "v3-hard",
		runDir: "v020-v3-hard-pilot2-20261222",
		profilePath: "configs/profiles/penpi-0200-v3-hard.json",
		generatorScript: "src/taskgen-hard.ts",
	},
	{
		name: "stock1m",
		runDir: "v020-stock1m-clean-20261223",
		profilePath: "configs/profiles/penpi-0200-stock1m.json",
		generatorScript: "src/taskgen.ts",
	},
	{
		name: "pin-pressure",
		runDir: "v020-pin-pressure-clean-20261223",
		profilePath: "configs/profiles/penpi-0200-pin-pressure.json",
		generatorScript: "src/taskgen-pin.ts",
	},
];

function loadV020Pins() {
	return V020_STUDIES.map((study) => {
		const profile = loadProfile(join(ROOT, study.profilePath), ROOT);
		assert.ok(profile.decision, `${study.profilePath} must pin a decision file`);
		assert.ok(profile.decisionSha256, `${study.profilePath} must pin decisionSha256`);
		const actualTasksetSha = sha256File(join(ROOT, profile.taskset.path));
		const actualDecisionSha = sha256File(join(ROOT, profile.decision));
		assert.equal(profile.taskset.sha256, actualTasksetSha, `${study.profilePath} taskset.sha256 matches file on disk`);
		assert.equal(profile.decisionSha256, actualDecisionSha, `${study.profilePath} decisionSha256 matches file on disk`);
		return {
			...study,
			profile,
			tasksetPath: profile.taskset.path,
			tasksetSha256: actualTasksetSha,
			decisionPath: profile.decision,
			decisionSha256: actualDecisionSha,
		};
	});
}

function sectionBetween(md: string, startHeading: string, endHeading?: string): string {
	const start = md.indexOf(startHeading);
	assert.ok(start >= 0, `missing heading ${JSON.stringify(startHeading)}`);
	if (!endHeading) return md.slice(start);
	const end = md.indexOf(endHeading, start + startHeading.length);
	return end >= 0 ? md.slice(start, end) : md.slice(start);
}

test("docs provenance 1: every v0.2.0 SHA-256 prefix cited in README.md, results/README.md, and METHODS.md resolves to a committed file and matches its profile pin", () => {
	const pins = loadV020Pins();
	const validShas = new Set<string>([
		...pins.map((p) => p.tasksetSha256),
		...pins.map((p) => p.decisionSha256),
	]);

	// Collect all v0.2.0 sections where taskset/decision SHA-256 prefixes appear.
	const readme = readFileSync(join(ROOT, "README.md"), "utf8");
	const results = readFileSync(join(ROOT, "results/README.md"), "utf8");
	const methods = readFileSync(join(ROOT, "METHODS.md"), "utf8");

	const readmePinned = sectionBetween(readme, "## What is pinned (`v0.2.0` primary study)", "## Layout");
	const resultsV020 = sectionBetween(results, "## `v0.2.0` Release Suite", "## Historical `v0.1.0` Status");
	const methodsV020 = sectionBetween(methods, "## PENpi-bench `v0.2.0` Protocol", "## What each run writes");

	// Extract every `sha256: <hex>…` citation from those v0.2.0 sections.
	const shaPrefixRe = /sha256:\s*([0-9a-f]{8,64})(?:…|\.\.\.)?/g;
	for (const [label, text] of [
		["README.md (What is pinned)", readmePinned],
		["results/README.md (v0.2.0 suite)", resultsV020],
		["METHODS.md (v0.2.0 protocol)", methodsV020],
	] as const) {
		const found = [...text.matchAll(shaPrefixRe)].map((m) => m[1]);
		assert.ok(found.length > 0, `expected at least one sha256 citation in ${label}`);
		for (const prefix of found) {
			const matches = [...validShas].filter((full) => full.startsWith(prefix));
			assert.equal(matches.length, 1, `${label}: sha256 prefix ${prefix} must uniquely match a committed v0.2.0 profile pin`);
		}
	}

	// Also verify every backtick-quoted hex prefix with ellipsis in Section 7 Provenance note of results/README.md.
	const provLine = resultsV020.split("\n").find((l) => l.includes("Every pinned profile, decision, and taskset SHA-256"));
	assert.ok(provLine, "results/README.md Section 7 must include the pinned SHA-256 provenance note");
	const provPrefixes = [...provLine.matchAll(/`([0-9a-f]{8,64})…`/g)].map((m) => m[1]);
	assert.equal(provPrefixes.length, validShas.size, `provenance note must list all ${validShas.size} distinct v0.2.0 taskset & decision SHA-256 prefixes`);
	for (const prefix of provPrefixes) {
		const matches = [...validShas].filter((full) => full.startsWith(prefix));
		assert.equal(matches.length, 1, `results/README.md provenance note prefix ${prefix} does not match any committed v0.2.0 pin`);
	}

	// Verify none of the stale historical taskset hashes exist anywhere in README.md, results/README.md, or METHODS.md.
	for (const stale of ["7ef69b90", "c4a82a45", "545cf371"]) {
		assert.equal(readme.includes(stale), false, `stale hash ${stale} found in README.md`);
		assert.equal(results.includes(stale), false, `stale hash ${stale} found in results/README.md`);
		assert.equal(methods.includes(stale), false, `stale hash ${stale} found in METHODS.md`);
	}
});

test("docs provenance 2: every v0.2.0 study's documented decision file and taskset hash in results/README.md matches its profile pin", () => {
	const pins = loadV020Pins();
	const results = readFileSync(join(ROOT, "results/README.md"), "utf8");
	const reproTable = sectionBetween(results, "## Which commit and rules reproduce each run", "## The reference runs");
	const rebuildV020 = sectionBetween(results, "### `v0.2.0` studies", "### `v0.1.0` studies");

	for (const p of pins) {
		const decBase = p.decisionPath.split("/").at(-1)!;
		const tsBase = p.tasksetPath.split("/").at(-1)!;
		const row = reproTable.split("\n").find((l) => l.includes(`\`${p.runDir}\``));
		assert.ok(row, `missing row for ${p.runDir} in results/README.md reproduction table`);
		assert.ok(row.includes(`\`${decBase}\``), `${p.runDir} row must cite decision file ${decBase}`);
		assert.ok(row.includes(`\`${tsBase}\``), `${p.runDir} row must cite taskset file ${tsBase}`);

		// Verify the hex prefixes inside the row match both decisionSha256 and tasksetSha256.
		const decMatch = row.match(new RegExp(`\`${decBase.replace(/\./g, "\\.")}\` \\(v4, \`([0-9a-f]{8,64})…\``));
		assert.ok(decMatch, `${p.runDir} row must cite SHA-256 prefix for ${decBase}`);
		assert.ok(p.decisionSha256.startsWith(decMatch[1]), `${p.runDir} row decision prefix ${decMatch[1]} != ${p.decisionSha256.slice(0, 12)}`);

		const tsMatch = row.match(new RegExp(`\`${tsBase.replace(/\./g, "\\.")}\` \\(\`([0-9a-f]{8,64})…\``));
		assert.ok(tsMatch, `${p.runDir} row must cite SHA-256 prefix for ${tsBase}`);
		assert.ok(p.tasksetSha256.startsWith(tsMatch[1]), `${p.runDir} row taskset prefix ${tsMatch[1]} != ${p.tasksetSha256.slice(0, 12)}`);

		// Verify the Rebuild snippet passes the exact pinned --decision path.
		const rebuildLine = rebuildV020.split("\n").find((l) => l.includes(`summarize `) && l.includes(p.runDir));
		assert.ok(rebuildLine, `missing Rebuild summarize command for ${p.runDir}`);
		assert.ok(rebuildLine.includes(`--decision ${p.decisionPath}`), `${p.runDir} Rebuild command must use --decision ${p.decisionPath}, got: ${rebuildLine}`);
	}
});

test("docs provenance 3: every v0.2.0 taskset regeneration command in METHODS.md parses cleanly and reproduces the committed taskset SHA-256", () => {
	const pins = loadV020Pins();
	const methods = readFileSync(join(ROOT, "METHODS.md"), "utf8");
	const methodsV020 = sectionBetween(methods, "## PENpi-bench `v0.2.0` Protocol", "### Standalone study gates");

	const cmds = [...methodsV020.matchAll(/`node (src\/taskgen[^\s`]*\.ts) ([^`]+)`/g)];
	assert.equal(cmds.length, pins.length, `expected ${pins.length} taskset regeneration commands in METHODS.md, found ${cmds.length}`);

	for (const p of pins) {
		const match = cmds.find((m) => m[1] === p.generatorScript);
		assert.ok(match, `METHODS.md must document regeneration command using ${p.generatorScript} for ${p.name}`);
		const tokens = match[2].trim().split(/\s+/);
		const getFlag = (flag: string): string | undefined => {
			const i = tokens.indexOf(flag);
			return i >= 0 ? tokens[i + 1] : undefined;
		};
		const seed = getFlag("--seed");
		const sessions = Number(getFlag("--sessions"));
		const outPath = getFlag("--out");
		assert.ok(seed, `${p.name}: command missing --seed`);
		assert.ok(Number.isInteger(sessions) && sessions > 0, `${p.name}: command missing valid --sessions`);
		assert.equal(outPath, p.tasksetPath, `${p.name}: command --out must equal ${p.tasksetPath}`);

		// Run the pure in-memory generator corresponding to the parsed CLI flags.
		let generated: TaskSet;
		if (p.generatorScript === "src/taskgen-twostep.ts") {
			const variant = getFlag("--variant") as "r2" | "r3" | undefined;
			const heldOut = tokens.includes("--held-out");
			generated = generateTwostepTaskSet(seed, sessions, variant, heldOut);
		} else if (p.generatorScript === "src/taskgen-hard.ts") {
			const avoidFillerCollisions = tokens.includes("--avoid-filler-collisions");
			generated = generateHardTaskSet(seed, sessions, avoidFillerCollisions ? { avoidFillerCollisions: true } : {});
		} else if (p.generatorScript === "src/taskgen.ts") {
			const version = Number(getFlag("--version") ?? "2");
			assert.ok(version === 1 || version === 2, `${p.name}: --version must be 1 or 2`);
			const disjointProbes = tokens.includes("--disjoint-probes");
			generated = generateTaskSet(seed, sessions, version, { disjointProbes });
		} else if (p.generatorScript === "src/taskgen-pin.ts") {
			generated = generatePinTaskSet(seed, sessions);
		} else {
			assert.fail(`unhandled generator script: ${p.generatorScript}`);
		}

		// Compare against committed taskset: every session's repo spec & plantFiles are deterministic inputs to
		// materializeRepo() (which sets repo.treeHash during CLI verify*TaskSet). Copying only verified treeHash
		// after asserting identical repo specs + plantFiles proves byte-for-byte SHA-256 identity offline in <1s.
		const committed = readJson<TaskSet>(join(ROOT, p.tasksetPath));
		assert.equal(generated.sessions.length, committed.sessions.length, `${p.name}: session count mismatch`);
		for (let i = 0; i < generated.sessions.length; i++) {
			const g = generated.sessions[i];
			const c = committed.sessions[i];
			assert.deepEqual(g.plantFiles, c.plantFiles, `${p.name} ${g.id}: plantFiles mismatch`);
			assert.deepEqual({ ...g.repo, treeHash: c.repo.treeHash }, c.repo, `${p.name} ${g.id}: repo spec mismatch`);
			g.repo.treeHash = c.repo.treeHash;
		}
		const reproducedSha = sha256(`${JSON.stringify(generated, null, 2)}\n`);
		assert.equal(reproducedSha, p.tasksetSha256, `${p.name}: METHODS.md CLI flags must reproduce ${p.tasksetPath} (${p.tasksetSha256})`);
	}
});
