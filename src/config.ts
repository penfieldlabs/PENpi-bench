/**
 * Configuration files.
 *
 * - Arms (configs/arms.json): what each arm changes. Arms are data: add one by adding an entry.
 * - Models (configs/models.*.json): the Pi models.json content installed in each unit's private agent
 *   directory, and the roles arms refer to. The key is held by the unit's billing proxy, which adds it to
 *   every request (billing.keyEnv, review R4); the agent's `$KEY` reference resolves to a placeholder. Only
 *   `${BENCH_*}` placeholders are filled in by the harness (the mock URL, the unit id, the unit's billing proxy).
 * - Decision (configs/decision.json): the pre-registered decision rules.
 * - Profile (configs/profiles/*.json): one run, with every input pinned (agent commit, engine sha256,
 *   model and provider, task set sha256, tokenizer revision). `cli.ts run --profile` checks each pin.
 */
import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AgentBuildSpec } from "./build.ts";
import { requestMarkers } from "./markers.ts";
import { readJson } from "./util.ts";

/**
 * The engine of an arm.
 * - file (default): an engine file given with --engine, loaded through the generated wrapper; `options` go to its
 *   createContextEngine() unchanged ({} = the engine's own defaults). For prototype work.
 * - builtin: the agent build's own engine, as the build ships it: `entry` (a path in the build's checkout) is loaded
 *   with -e and the harness sets no engine option. For the PENpi release candidate the entry is
 *   .pi/extensions/penpi/engine-only.ts: the engine without Penfield memory or MCP.
 */
export interface EngineArm {
	builtin?: boolean;
	/** builtin only: the engine's extension entry, relative to the agent build's checkout. */
	entry?: string;
	options?: Record<string, unknown>;
}

/** Engine options of a file-mode arm ({} for a builtin engine). */
export const engineOptions = (arm: ArmConfig): Record<string, unknown> => arm.engine?.options ?? {};
export const isBuiltinEngine = (arm: ArmConfig): boolean => arm.engine?.builtin === true;

export interface ArmConfig {
	id: string;
	label: string;
	/** Key into the models config `roles`. */
	modelRole: string;
	/** Which agent build runs this arm: a key of the profile's `agents` (default "stock"). */
	agent?: string;
	/** null = stock Pi (no engine loaded). */
	engine: EngineArm | null;
	/** Merged over `common.settings` into the unit's agent settings.json. */
	settings: Record<string, unknown>;
	/** Cuts (engine) or compactions (stock) the filler must cause; default: the session's target. */
	eventTarget?: number;
	/**
	 * Explicit opt-in for native large-window baselines (e.g., `stock-1m` on a 1M context window) where 0
	 * compactions/evictions is expected and valid rather than an eviction failure.
	 */
	allowNoEviction?: boolean;
	/**
	 * Whether the engine's pre-cut notice is expected: false makes a unit invalid if a notice reaches
	 * the model; true warns if none was sent. Unset: no check (the engine's default decides). An
	 * explicit `engine.options.notice` boolean sets it.
	 */
	expectNotice?: boolean;
	/** Why the arm sets what it sets; copied into run.json and the docs. */
	why?: string;
}

export interface ArmsFile {
	description?: string;
	common: { settings: Record<string, unknown>; piArgs?: string[]; why?: Record<string, string> };
	arms: ArmConfig[];
	/** Only for `cli.ts estimate`: what the engine does when an arm leaves pin or notice to its defaults. */
	estimatorAssumes?: { pin?: boolean; notice?: boolean };
}

/** The notice expectation of an arm (see ArmConfig.expectNotice). */
export function noticeExpected(arm: ArmConfig): boolean | undefined {
	if (!arm.engine) return undefined;
	const n = engineOptions(arm).notice;
	return typeof n === "boolean" ? n : arm.expectNotice;
}

export interface ModelRole {
	provider: string;
	model: string;
	thinking?: string;
	/** Planning window used for the thrash bound and reports (defaults to the declared window). */
	window?: number;
}

export interface ModelsFile {
	name: string;
	description?: string;
	/** Environment variables that must be set before a run (checked, never read into files). */
	requiredEnv: string[];
	/** Content of Pi's models.json for each unit (Pi docs/models.md). */
	piModelsJson: { providers: Record<string, unknown> };
	roles: Record<string, ModelRole>;
	promptTimeoutMs?: number;
	/**
	 * Billed cost through OpenRouter: each unit gets a recording proxy to `upstream`; providers whose
	 * baseUrl is "${BENCH_OPENROUTER_URL}" are sent through it. `provider` is the upstream provider
	 * name every generation must report (the routing pin is checked on every request).
	 */
	billing?: {
		kind: "openrouter";
		upstream: string;
		provider: string;
		/**
		 * Review R4: the environment variable holding the upstream's key. The unit's proxy sends it upstream
		 * (Authorization: Bearer); the agent's environment holds a placeholder under this name instead, so every
		 * provider's apiKey is "$<keyEnv>".
		 */
		keyEnv: string;
	};
	notes?: string[];
}

export interface DecisionFile {
	notes?: string[];
	confidence: number;
	/** Legacy (reference runs): at least this share of units valid in each arm. Replaced by `pairs`. */
	minValidFraction?: number;
	/**
	 * Exclusions decided in advance: a pair (one session, both arms) is dropped when either unit is invalid or
	 * missing. When more than `maxDroppedFraction` of the pairs are dropped, the run must be repeated: the gate is
	 * not evaluated (verdict REPEAT RUN), and the run is never patched by re-running single units.
	 */
	pairs?: { maxDroppedFraction: number };
	/**
	 * Reported only, never a gate (the optional high-thinking pair): the rules are applied to describe the run, and
	 * the verdict says REPORTED ONLY; nothing ships or fails on it.
	 */
	reportOnly?: boolean;
	shipGate: {
		treatment: string;
		baseline: string;
		/** Fact metric compared: "exact" or "normalized". */
		factMetric: "exact" | "normalized";
		/**
		 * Task success may be at most this much lower than the baseline (point estimate), and the CI of the difference
		 * not entirely below 0 (the reference runs, and decision version 2 at 0.05). Absent: task success not worse, i.e.
		 * the treatment's paired point estimate at least the baseline's (the frozen release gate).
		 */
		taskMargin?: number;
		/** Mean tokens retrieved (context_recall + context_search results) per fact probe, as a fraction of the treatment's planning window. */
		maxRetrievedTokensFraction: number;
		/** Mean cuts that followed a retrieval result, per probe. */
		maxRetrievalCutsPerProbe: number;
		/**
		 * Rule compliance: the treatment's tasks following all rules, in `reading`, may be at most
		 * `margin` below the baseline's (point estimate), and the CI of the difference (treatment -
		 * baseline) must not lie entirely below 0. The other reading is reported beside it, not gated.
		 */
		compliance?: { reading: "checker" | "module"; margin: number };
		/**
		 * The treatment must never summarize: 0 compaction events and 0 summarization requests in every treatment
		 * unit (dropped pairs included). See summarizationEvidence() for how both are detected.
		 */
		noSummarization?: boolean;
		/**
		 * R4 (decision version 2): how summarization requests are found beyond Pi's own records. Unmatched proxy requests
		 * stay the method of record. contentCheck: any treatment request whose body carried one of Pi's summarization
		 * prompts (src/markers.ts) fails the gate, however it was matched; a unit whose proxy did not scan bodies fails it
		 * too (the check cannot be shown). auxiliary: request kinds allowed outside the session, written before the run,
		 * each with a body marker the proxy flags; an unmatched request carrying one is not counted.
		 */
		summarization?: { contentCheck: boolean; auxiliary?: Array<{ kind: string; marker: string; why: string }> };
	};
	/**
	 * R4 (decision version 2): timeouts by cause. A probe that timed out while the model was still generating (its last
	 * request had received a response) scores a miss or a failure for that arm and leaves the unit valid; one with no
	 * response (no tokens received), a provider error or an abort keeps the unit invalid and drops the pair. Filler
	 * timeouts are a D15 outcome unless the unit misses its filler target, which keeps it invalid.
	 */
	timeouts?: "by-cause";
	/**
	 * Decision version 3 (src/armfail.ts): rule A, a unit that missed its filler target or that the guard ended, when the
	 * arm's own context management failed at least once for a reason other than a provider refusal, stays valid and its
	 * probes score misses or failures; rule B, a unit whose every failure is a refusal stays invalid (infrastructure).
	 */
	armFailures?: true;
	/**
	 * Decision version 4 (src/rulesv4.ts). (3) "symmetric": the candidate's own failures also include a request the
	 * provider refused as too long and any planner error.
	 */
	armFailureKinds?: "symmetric";
	/** Version 4 (6): "strict", an exact match needs an `ANSWER:` line; a reply without one scores "no answer". */
	scorer?: "strict";
	/** Version 4 (5): a task whose module was not found counts as not compliant in both readings. */
	moduleNotFound?: "not compliant";
	/** Version 4 (4): a probe whose final error is a 4xx other than 401 to 404, 408 and 429 is an arm failure in either arm. */
	clientErrors?: "arm failure";
	/**
	 * Version 4 (1): a gate beside the same-day ones. On the sessions kept in both runs, the treatment's exact fact recall
	 * and its compliance (`reading`) at most `factPoints` and `compliancePoints` below the reference run's same arm. Not
	 * evaluated (and says why) when the task set, model or provider pin differ, or the run is not found as named.
	 */
	fixedFloor?:
		| {
				/** No reference yet: the floor is not evaluated and the gate says why. */
				reference: null;
				/** Why the reference is null (shown in the gate). */
				noReferenceBecause?: string;
				factPoints?: number;
				compliancePoints?: number;
				reading?: "checker" | "module";
		  }
		| {
				reference:
					| { run: string; summarySha256: string; arm: string; why: string }
					| {
							/**
							 * A partial floor (fixes-3, decision v4 choice 3, the reviewer's four changes): a reference on an earlier
							 * version of the task set, read under this decision, pinned by the digest of its run.json and units/
							 * (rulesv4 readingInputsSha256) and by the figures that reading gives, on the items the versions share.
							 * It is a gate on every run under this decision, whether or not NOISY BASELINE is raised.
							 */
							run: string;
							arm: string;
							why: string;
							inputsSha256: string;
							/** What the reference reads under this decision, on its own kept pairs: checked at every reading. */
							expected: { pairs: number; facts: { k: number; n: number }; compliance: { k: number; n: number } };
							/** Facts left out of both runs' recall (the task set changed what gives them away). */
							leaveOutFacts: string[];
							/** The task probes (ids) compliance is read on. */
							tasks: string[];
							/** The reference may be on another task set version of the same seed (run.json tasksetSeed). */
							sameSeed: true;
							/** The reference's probes the validity scan flags (src/scan.ts) are left out. */
							leaveOutFlagged: true;
					  }
					| {
							/**
							 * Amendment 1 of version 4 (the reviewer's answers for the 0.7.0 gate, point 1): the reference is an arm of
							 * this run (the previous release, configured as the candidate), read on the sessions valid in every arm
							 * the gate names (treatment, baseline and this one), at most pairs.maxDroppedFraction of them left out.
							 */
							sameRun: true;
							arm: string;
							why: string;
							/** Facts left out of both arms' recall (none when both run the same task set). */
							leaveOutFacts: string[];
							/** The task probes (ids) compliance is read on. */
							tasks: string[];
					  };
				noReferenceBecause?: string;
				factPoints: number;
				compliancePoints: number;
				reading: "checker" | "module";
		  };
	/**
	 * Version 4 (2): the NOISY BASELINE flag, carried by the gate's verdict; it never fails the treatment. (a) The
	 * baseline's exact fact recall more than `maxFactDrop` below the mean of its earlier gate runs on the same sessions;
	 * (b) the baseline's compaction summary in force at the probes holds fewer than `summaryValues.k` of the session's
	 * planted values in more than `summaryValues.m` units.
	 */
	noisyBaseline?: {
		earlierRuns: Array<{ run: string; summarySha256: string }>;
		maxFactDrop: number;
		summaryValues: { k: number; m: number };
		/**
		 * (a) across task set versions of one seed: an earlier run on another version of the same seed's task set is
		 * compared on the facts other than these (task set v2 changed only t2's tip, which gave f05 away).
		 */
		sameSeedExceptFacts?: string[];
		/**
		 * Pre-registered (the review's note on proposal 2): "floor or repeat", when the flag is raised the verdict also
		 * needs the fixed floor; with no floor reference, the verdict is REPEAT RUN.
		 */
		whenFlagged: "floor or repeat";
		/**
		 * Fail closed (fixes-3, review M3): a test of the flag that cannot be evaluated makes the run REPEAT RUN, unless the
		 * decision file names here why it does not apply (e.g. (a) on a new stock build, which has no earlier runs).
		 */
		notApplicable?: { a?: string; b?: string };
	};
	/**
	 * Amendment 1 of version 4 (the reviewer's answers for the 0.7.0 gate, point 1): REFERENCE DRIFT, a gate on the run.
	 * The same-run reference arm (`arm`) against a stored run's arm (`against`, pinned as a partial floor reference is:
	 * inputs digest and the figures it reads under this decision), on the sessions kept in both runs, at most `factPoints`
	 * and `compliancePoints` below it. A fail, or a check that cannot be evaluated, makes any verdict but FAIL REPEAT RUN.
	 * It applies when every arm the gate reads ran exactly one of `appliesTo.models`, and does not apply (the summary says
	 * why) when every one ran another model, a `:variant` suffix stripped; anything else cannot be evaluated.
	 */
	referenceDrift?: {
		arm: string;
		against: {
			run: string;
			arm: string;
			why: string;
			inputsSha256: string;
			expected: { pairs: number; facts: { k: number; n: number }; compliance: { k: number; n: number } };
			leaveOutFacts: string[];
			tasks: string[];
			sameSeed: true;
			leaveOutFlagged: true;
		};
		factPoints: number;
		compliancePoints: number;
		reading: "checker" | "module";
		appliesTo: { models: string[]; otherwise: string };
		whenFailed: "repeat run";
	};
	/**
	 * Amendment of the rule version (amendment 1 of version 4: the same-run floor and REFERENCE DRIFT; amendment 2:
	 * amendment 1's rules, written after both 0.7.0 results, withdrawn as a gate and kept frozen as the record).
	 */
	amendment?: number;
	/**
	 * Amendment 2 of version 4: the stored run the file was written to read (the DeepSeek report run). Loaded so the
	 * frozen file still loads, and read by nothing: a run is gated only by the file it pinned (summarize.ts
	 * gateStanding), so a reading under amendment 2 is reported as not gated, like any other later file.
	 */
	readsRun?: { run: string; pinnedSha256: string; why: string };
	/**
	 * Amendment 1 of version 4, a report-only run that opens a series (the DeepSeek run of the 0.7.0 series): what the run
	 * sets for the series, printed in its summary. Only in a report-only file.
	 */
	seriesStart?: string;
	/**
	 * Version 4 (7): flag a unit with more than `maxNotReturned` of its generations not returned by OpenRouter, any
	 * generation returned with no provider name, or more than one serving endpoint (quantization) (never checked).
	 */
	providerPinFlag?: { maxNotReturned: number; noProviderName: "flag"; endpoints: "flag" };
	/** Version 4 (7): the gate's headline line: the normalized figure and the session-level interval beside the gated ones. */
	headline?: true;
	/** The rule version (absent = 1, the frozen release gate). */
	version?: number;
	/** Optional: pre-cut notice keep/drop between two engine arms. */
	notice?: { on: string; off: string; minGain: number; tie: number };
	/** Optional: the smallest window ceiling within `within` of the best fact recall. */
	ceiling?: { arms: Array<{ arm: string; ceiling: number }>; within: number };
	/** Extra pairs to report as paired differences (the gate's pair is always reported). */
	comparisons?: Array<[string, string]>;
	/** Optional maximum void hard facts allowed across valid kept units (e.g., 0 for v3-twostep-r3). */
	maxVoidFacts?: number;
	/**
	 * Optional scaled limits for multi-set v3 gate evaluations (e.g., n=20 held-out v3-hard / v3-twostep-r2 runs).
	 * When absent, src/gate.ts falls back to its historical 4-session defaults (MAX_RERUNS=6, TESTABILITY_MAX=8,
	 * MAX_LEFT_OUT={v2:3, v3-hard:1, v3-twostep-r2:1}).
	 */
	gateLimits?: {
		maxReruns?: number;
		maxLeftOut?: Record<string, number>;
		testabilityMax?: number;
		countLine?: number;
		ceilingMisses?: number;
		t1CeilingNotCompliant?: number;
	};
}

export interface Profile {
	name: string;
	description?: string;
	/** A paid run: needs every pin set and a clean, committed checkout (pre-registration). */
	paid: boolean;
	models: string;
	arms: string;
	armIds: string[];
	sessions: string;
	decision: string;
	/** The decision file's sha256: the frozen rules. null or absent: not pinned (refused for a paid run). */
	decisionSha256?: string | null;
	taskset: { path: string; sha256: string };
	/**
	 * Criteria written before a screen's first paid unit (a screen's own reading, not the decision rules): the file and
	 * its sha256, checked as the decision file is. Absent: the run has none.
	 */
	criteria?: { path: string; sha256: string };
	/**
	 * "subset" (the 0.8.0 gate's reruns): a paid run of this profile may take --sessions and --arms, each a subset of
	 * what the profile registers, so a rerun or a retry of registered units runs under the same pins. Absent: a paid
	 * run takes neither.
	 */
	reruns?: "subset";
	/**
	 * The agent builds the arms run, by name (an arm's `agent`; default "stock"): each checkout's commit. null: not
	 * pinned yet (refused for a paid run). Each build's checkout is given with `--agent <name>=<dir>`. `build`: how
	 * `cli.ts build` makes it from a fresh clone of the pin (review R5; src/build.ts); a paid run starts only from such
	 * builds.
	 */
	agents: Record<string, { commit: string | null; note?: string; build?: AgentBuildSpec }>;
	/** The engine file's sha256 (file-mode engine arms). null: not pinned yet (refused for a paid run that loads one). */
	engine: { sha256: string | null; note?: string };
	/** The tokenizer the token estimates were fitted to (recorded; the harness itself does not tokenize). */
	tokenizer?: { repo: string; revision: string; tokenizerJsonSha256: string };
	/**
	 * The 0.9.0 gate: tokenizer files the named arms' engines count with. A unit runs offline, so each pinned file
	 * is placed in the unit's agent folder before the agent starts (src/tokenizer-check.ts), from the folder given with
	 * --tokenizer-dir, and those arms run with PENPI_TOKENIZER=local. Absent: nothing placed.
	 */
	tokenizerFiles?: { arms: string[]; pins: Array<{ sha256: string; size: number }> };
	concurrency: number;
	/** Seed of the unit order (sessions in random order, arms in random order within each session). */
	orderSeed: string;
	/** Per-prompt timeout (ms); default from the models file. */
	promptTimeoutMs?: number;
	/** Optional fixed filler step count run identically by every arm (matched-length comparison). */
	fixedFillerSteps?: number;
	/** Optional fixed pre-replant filler step count for replant task sets (v3-hard, v3-twostep-r2). */
	fixedPreReplantSteps?: number;
	/** Optional fixed post-replant filler step count for replant task sets (v3-hard, v3-twostep-r2). */
	fixedPostReplantSteps?: number;
	/** Optional minimum context events (cuts/compactions) required in every arm; defaults to arm.eventTarget or session.filler.target. */
	minFillerEvents?: number;
	/** Optional active plant/replant exposure enforcement with 1-shot verbatim retry and fail-fast on unexposed facts. */
	enforcePlantExposure?: boolean;
}

export function loadArms(path: string): ArmsFile {
	const arms = readJson<ArmsFile & Record<string, unknown>>(path);
	for (const gone of ["enginePath", "engineSha256"])
		if (gone in arms) throw new Error(`${path}: "${gone}" is not an arms setting; pass the engine with --engine and pin its sha256 in the profile`);
	const ids = new Set<string>();
	for (const a of arms.arms) {
		if (ids.has(a.id)) throw new Error(`${path}: duplicate arm ${a.id}`);
		ids.add(a.id);
		const compaction = (a.settings.compaction as { enabled?: boolean } | undefined)?.enabled;
		if (a.engine?.builtin && a.engine.options) throw new Error(`arm ${a.id}: a builtin engine runs as the build ships it; it takes no options`);
		if (a.engine?.builtin && !a.engine.entry) throw new Error(`arm ${a.id}: a builtin engine needs "entry", the engine's extension file in the build's checkout`);
		if (a.engine && !a.engine.builtin && a.engine.entry) throw new Error(`arm ${a.id}: "entry" is only for a builtin engine; an engine file is given with --engine`);
		if (a.engine && !a.engine.builtin && compaction !== false) throw new Error(`arm ${a.id}: the engine refuses to run unless compaction.enabled is false`);
		if (!a.engine && compaction === false) throw new Error(`arm ${a.id}: a stock arm needs compaction enabled`);
	}
	return arms;
}

export function loadModels(path: string): ModelsFile {
	const models = readJson<ModelsFile>(path);
	// Review R4: the proxy holds the key. A provider's key is a reference to billing.keyEnv, which the agent only ever
	// sees as a placeholder.
	if (!models.billing) throw new Error(`${path}: "billing" is required: every request goes through the unit's proxy, which holds the key`);
	const keyEnv = models.billing.keyEnv;
	if (!keyEnv || !/^[A-Z][A-Z0-9_]*$/.test(keyEnv) || !models.requiredEnv.includes(keyEnv)) throw new Error(`${path}: billing.keyEnv must name the key's environment variable, listed in requiredEnv`);
	if (models.billing) {
		// The provider pin must be explicit on every model: an order and no fallbacks.
		for (const [name, p] of Object.entries(models.piModelsJson.providers)) {
			const provider = p as { baseUrl?: string; apiKey?: string; models?: Array<{ id: string; compat?: { openRouterRouting?: { order?: string[]; allow_fallbacks?: boolean } } }> };
			if (provider.apiKey !== `$${keyEnv}`) throw new Error(`${path}: provider ${name} must take its key as "$${keyEnv}" (the agent gets a placeholder; the proxy adds the key)`);
			if (provider.baseUrl !== "${BENCH_OPENROUTER_URL}") throw new Error(`${path}: provider ${name} must use baseUrl "\${BENCH_OPENROUTER_URL}" so every request goes through the billing proxy`);
			for (const m of provider.models ?? []) {
				const r = m.compat?.openRouterRouting;
				if (!r?.order?.length || r.allow_fallbacks !== false) throw new Error(`${path}: ${name}/${m.id} must pin its upstream (compat.openRouterRouting.order, allow_fallbacks: false)`);
			}
		}
	}
	return models;
}

export function loadDecision(path: string): DecisionFile {
	const d = readJson<DecisionFile & { shipGate: { baselineRun?: string } }>(path);
	if ((d.pairs === undefined) === (d.minValidFraction === undefined)) throw new Error(`${path}: set exactly one of "pairs" (pair exclusions) and the legacy "minValidFraction"`);
	if ((d.timeouts !== undefined || d.shipGate.summarization !== undefined) && d.version !== 2 && d.version !== 3 && d.version !== 4) throw new Error(`${path}: timeouts and shipGate.summarization are decision version 2 rules: set "version": 2 (or 3, 4)`);
	if (d.armFailures !== undefined && d.version !== 3 && d.version !== 4) throw new Error(`${path}: armFailures is a decision version 3 rule: set "version": 3 (or 4)`);
	if ((d.version === 3 || d.version === 4) && (d.armFailures !== true || d.timeouts !== "by-cause")) throw new Error(`${path}: version ${d.version} includes version 2 and rules A to C: set "armFailures": true and "timeouts": "by-cause"`);
	// Version 4's keys (src/rulesv4.ts) only in a version 4 file, and a version 4 file has all seven.
	const v4Keys = ["armFailureKinds", "scorer", "moduleNotFound", "clientErrors", "fixedFloor", "noisyBaseline", "providerPinFlag", "headline"] as const;
	const present = v4Keys.filter((k) => d[k] !== undefined);
	if (present.length && d.version !== 4) throw new Error(`${path}: ${present.join(", ")}: decision version 4 rules: set "version": 4`);
	if (d.version === 4 && present.length !== v4Keys.length) throw new Error(`${path}: version 4 adopts all seven proposals: missing ${v4Keys.filter((k) => d[k] === undefined).join(", ")}`);
	if (d.armFailureKinds !== undefined && d.armFailureKinds !== "symmetric") throw new Error(`${path}: armFailureKinds must be "symmetric"`);
	if (d.scorer !== undefined && d.scorer !== "strict") throw new Error(`${path}: scorer must be "strict"`);
	if (d.moduleNotFound !== undefined && d.moduleNotFound !== "not compliant") throw new Error(`${path}: moduleNotFound must be "not compliant"`);
	if (d.clientErrors !== undefined && d.clientErrors !== "arm failure") throw new Error(`${path}: clientErrors must be "arm failure"`);
	// Amendment 1 of version 4: the same-run floor and REFERENCE DRIFT, both only in an amendment 1 file, which has both.
	const sameRun = !!d.fixedFloor?.reference && "sameRun" in d.fixedFloor.reference;
	if ((sameRun || d.referenceDrift !== undefined || d.amendment !== undefined) && (d.version !== 4 || (d.amendment !== 1 && d.amendment !== 2)))
		throw new Error(`${path}: a same-run floor reference, referenceDrift and amendment are amendment 1 of decision version 4 (or its amendment 2): set "version": 4 and "amendment": 1`);
	if (d.seriesStart !== undefined && (d.amendment !== 1 || d.reportOnly !== true)) throw new Error(`${path}: seriesStart is for a report-only amendment 1 file (a run that opens a series is never a gate)`);
	if ((d.amendment === 1 || d.amendment === 2) && (!sameRun || !d.referenceDrift)) throw new Error(`${path}: amendment ${d.amendment} has a same-run floor reference (fixedFloor.reference.sameRun) and referenceDrift`);
	// Amendment 2 (frozen, withdrawn as a gate): readsRun is its key alone, recorded and read by nothing.
	if ((d.amendment === 2) !== (d.readsRun !== undefined)) throw new Error(`${path}: readsRun is amendment 2's, and amendment 2 names the run it reads (readsRun)`);
	const ref = d.fixedFloor?.reference;
	if (ref && "sameRun" in ref) {
		if (ref.sameRun !== true || !ref.arm || !ref.leaveOutFacts || !ref.tasks?.length) throw new Error(`${path}: a same-run floor reference names arm, leaveOutFacts and tasks`);
		if (ref.arm === d.shipGate.treatment || ref.arm === d.shipGate.baseline) throw new Error(`${path}: the same-run floor reference must be a third arm, not the gate's ${ref.arm}`);
		if (!d.pairs) throw new Error(`${path}: a same-run floor leaves sessions out as pairs.maxDroppedFraction says: set "pairs"`);
	}
	const drift = d.referenceDrift;
	if (drift) {
		const a = drift.against;
		if (!a || !/^[0-9a-f]{64}$/.test(a.inputsSha256 ?? "")) throw new Error(`${path}: referenceDrift.against.inputsSha256 must be a full sha256`);
		if (!a.expected || !a.leaveOutFacts || !a.tasks?.length || a.sameSeed !== true || a.leaveOutFlagged !== true) throw new Error(`${path}: referenceDrift.against names expected, leaveOutFacts, tasks, sameSeed and leaveOutFlagged`);
		if (!drift.appliesTo?.models?.length || !drift.appliesTo.otherwise) throw new Error(`${path}: referenceDrift.appliesTo names the models it applies to and why it does not apply otherwise`);
		if (drift.whenFailed !== "repeat run") throw new Error(`${path}: referenceDrift.whenFailed must be "repeat run" (pre-registered)`);
		if (!sameRun || (d.fixedFloor!.reference as { arm: string }).arm !== drift.arm) throw new Error(`${path}: referenceDrift.arm must be the same-run floor reference's arm`);
	}
	if (ref && "sameRun" in ref) {
		// checked above
	} else if (ref && "inputsSha256" in ref) {
		if (!/^[0-9a-f]{64}$/.test(ref.inputsSha256)) throw new Error(`${path}: fixedFloor.reference.inputsSha256 must be a full sha256`);
		if (!ref.expected || !ref.leaveOutFacts || !ref.tasks?.length || ref.sameSeed !== true || ref.leaveOutFlagged !== true) throw new Error(`${path}: a partial floor reference names expected, leaveOutFacts, tasks, sameSeed and leaveOutFlagged`);
	} else if (ref && !/^[0-9a-f]{64}$/.test(ref.summarySha256)) throw new Error(`${path}: fixedFloor.reference.summarySha256 must be a full sha256`);
	if (d.fixedFloor && d.fixedFloor.reference === null && !d.fixedFloor.noReferenceBecause) throw new Error(`${path}: fixedFloor.reference null needs noReferenceBecause`);
	if (d.fixedFloor && d.fixedFloor.reference !== null) {
		if (typeof d.fixedFloor.factPoints !== "number" || !Number.isFinite(d.fixedFloor.factPoints))
			throw new Error(`${path}: fixedFloor with non-null reference requires numeric factPoints`);
		if (typeof d.fixedFloor.compliancePoints !== "number" || !Number.isFinite(d.fixedFloor.compliancePoints))
			throw new Error(`${path}: fixedFloor with non-null reference requires numeric compliancePoints`);
		if (d.fixedFloor.reading !== "checker" && d.fixedFloor.reading !== "module")
			throw new Error(`${path}: fixedFloor with non-null reference requires reading "checker" or "module"`);
	}
	if (d.noisyBaseline && d.noisyBaseline.whenFlagged !== "floor or repeat") throw new Error(`${path}: noisyBaseline.whenFlagged must be "floor or repeat" (pre-registered)`);
	if (d.providerPinFlag && (d.providerPinFlag.noProviderName !== "flag" || d.providerPinFlag.endpoints !== "flag")) throw new Error(`${path}: providerPinFlag needs noProviderName and endpoints "flag"`);
	for (const r of d.noisyBaseline?.earlierRuns ?? []) if (!/^[0-9a-f]{64}$/.test(r.summarySha256)) throw new Error(`${path}: noisyBaseline.earlierRuns: ${r.run}'s summarySha256 must be a full sha256`);
	if (d.maxVoidFacts !== undefined && (!Number.isInteger(d.maxVoidFacts) || d.maxVoidFacts < 0))
		throw new Error(`${path}: maxVoidFacts must be a non-negative integer`);
	if (d.gateLimits !== undefined) {
		const gl = d.gateLimits;
		if (gl.maxReruns !== undefined && (!Number.isInteger(gl.maxReruns) || gl.maxReruns < 0))
			throw new Error(`${path}: gateLimits.maxReruns must be a non-negative integer`);
		if (gl.testabilityMax !== undefined && (!Number.isInteger(gl.testabilityMax) || gl.testabilityMax < 0))
			throw new Error(`${path}: gateLimits.testabilityMax must be a non-negative integer`);
		if (gl.countLine !== undefined && (!Number.isInteger(gl.countLine) || gl.countLine < 1))
			throw new Error(`${path}: gateLimits.countLine must be a positive integer`);
		if (gl.ceilingMisses !== undefined && (!Number.isInteger(gl.ceilingMisses) || gl.ceilingMisses < 0))
			throw new Error(`${path}: gateLimits.ceilingMisses must be a non-negative integer`);
		if (gl.t1CeilingNotCompliant !== undefined && (!Number.isInteger(gl.t1CeilingNotCompliant) || gl.t1CeilingNotCompliant < 0))
			throw new Error(`${path}: gateLimits.t1CeilingNotCompliant must be a non-negative integer`);
		if (gl.maxLeftOut !== undefined) {
			for (const [k, v] of Object.entries(gl.maxLeftOut)) {
				if (!Number.isInteger(v) || v < 0) throw new Error(`${path}: gateLimits.maxLeftOut.${k} must be a non-negative integer`);
			}
		}
	}
	if (d.timeouts !== undefined && d.timeouts !== "by-cause") throw new Error(`${path}: timeouts must be "by-cause"`);
	if (d.shipGate.summarization) requestMarkers(d);
	if (d.shipGate.baselineRun) throw new Error(`${path}: shipGate.baselineRun is not allowed; both arms run in the same run (pass --baseline-run to summarize only to re-read old data)`);
	return d;
}

/** Loads a profile; its paths are relative to the profile's repository root (the parent of configs/). */
export function loadProfile(path: string, root: string): Profile & { paths: { models: string; arms: string; decision: string; taskset: string; criteria?: string } } {
	const p = readJson<Profile>(path);
	const at = (x: string) => (isAbsolute(x) ? x : resolve(root, x));
	if (!p.agents || !Object.keys(p.agents).length) throw new Error(`${path}: "agents" must name at least one agent build (e.g. "stock")`);
	const hashes: Array<[string, string | null]> = [...Object.entries(p.agents).map(([k, v]): [string, string | null] => [`agents.${k}.commit`, v.commit]), ["engine.sha256", p.engine.sha256], ["decisionSha256", p.decisionSha256 ?? null]];
	if (p.criteria && (typeof p.criteria.path !== "string" || !/^[0-9a-f]{64}$/.test(p.criteria.sha256 ?? ""))) throw new Error(`${path}: criteria needs a path and its full sha256`);
	if (p.fixedFillerSteps !== undefined && (!Number.isInteger(p.fixedFillerSteps) || p.fixedFillerSteps <= 0))
		throw new Error(`${path}: fixedFillerSteps must be a positive integer`);
	if (p.fixedPreReplantSteps !== undefined && (!Number.isInteger(p.fixedPreReplantSteps) || p.fixedPreReplantSteps <= 0))
		throw new Error(`${path}: fixedPreReplantSteps must be a positive integer`);
	if (p.fixedPostReplantSteps !== undefined && (!Number.isInteger(p.fixedPostReplantSteps) || p.fixedPostReplantSteps <= 0))
		throw new Error(`${path}: fixedPostReplantSteps must be a positive integer`);
	if (p.minFillerEvents !== undefined && (!Number.isInteger(p.minFillerEvents) || p.minFillerEvents <= 0))
		throw new Error(`${path}: minFillerEvents must be a positive integer`);
	if (p.enforcePlantExposure !== undefined && typeof p.enforcePlantExposure !== "boolean")
		throw new Error(`${path}: enforcePlantExposure must be a boolean`);
	for (const [k, v] of hashes) if (v !== null && !/^[0-9a-f]{40,64}$/.test(v)) throw new Error(`${path}: ${k} must be a full hex hash or null`);
	return { ...p, paths: { models: at(p.models), arms: at(p.arms), decision: at(p.decision), taskset: at(p.taskset.path), ...(p.criteria ? { criteria: at(p.criteria.path) } : {}) } };
}

/** Replace `${BENCH_*}` placeholders in every string of `value`. Other `$VARS` are left for Pi. */
export function fillPlaceholders<T>(value: T, vars: Record<string, string>): T {
	const visit = (v: unknown): unknown => {
		if (typeof v === "string")
			return v.replace(/\$\{(BENCH_[A-Z0-9_]+)\}/g, (m, name: string) => {
				if (!(name in vars)) throw new Error(`placeholder ${m} has no value (set ${name})`);
				return vars[name];
			});
		if (Array.isArray(v)) return v.map(visit);
		if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x)]));
		return v;
	};
	return visit(value) as T;
}

/** Declared context window of a role's model, from the Pi models.json content. */
export function declaredWindow(models: ModelsFile, role: ModelRole): number | undefined {
	const provider = models.piModelsJson.providers[role.provider] as { models?: Array<{ id: string; contextWindow?: number }> } | undefined;
	return provider?.models?.find((m) => m.id === role.model)?.contextWindow;
}

/** Planning window of an arm: the engine ceiling when it applies (engine default 200,000), else the declared window. */
export function planningWindow(arm: ArmConfig, models: ModelsFile): number | undefined {
	const role = models.roles[arm.modelRole];
	if (!role) return undefined;
	const declared = role.window ?? declaredWindow(models, role);
	if (!arm.engine) return declared;
	const o = engineOptions(arm);
	const ceiling = (o.windowCeiling as number | null | undefined) === undefined ? 200_000 : (o.windowCeiling as number | null);
	return declared && ceiling && ceiling > 0 ? Math.min(declared, ceiling) : declared;
}

/**
 * Whether a URL leaves this machine: any host but `localhost` and the literal loopback addresses (127.0.0.0/8, ::1). A
 * name that only starts like one (127.0.0.1.nip.io resolves wherever its owner says) is remote (review nit).
 */
export function isRemoteUrl(url: string): boolean {
	try {
		const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
		return !(h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h));
	} catch {
		return false;
	}
}

/**
 * Review R6: whether a run is paid, from its models file rather than the profile's own flag. A run whose billing
 * upstream (placeholders filled from the environment) leaves this machine is paid, whatever the profile says; the mock
 * (a loopback upstream) is not. A paid run is pre-registered: a clean, committed checkout, every pin set, no subsets.
 */
export function paidRun(profile: { paid: boolean }, models: ModelsFile, env: NodeJS.ProcessEnv = process.env): { paid: boolean; why: string } {
	const vars = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[0].startsWith("BENCH_") && e[1] !== undefined));
	let upstream: string | undefined;
	try {
		upstream = models.billing ? fillPlaceholders(models.billing.upstream, { BENCH_UNIT_ID: "x", BENCH_OPENROUTER_URL: "x", ...vars }) : undefined;
	} catch {
		upstream = undefined;
	}
	const remote = upstream !== undefined && isRemoteUrl(upstream);
	if (remote) return { paid: true, why: `${models.name} bills through ${new URL(upstream!).host}${profile.paid ? "" : ` (the profile says "paid": false; the models file decides, review R6)`}` };
	return { paid: profile.paid, why: profile.paid ? "the profile is paid" : `${models.name} bills through ${upstream ? new URL(upstream).host : "no upstream known yet"}, on this machine` };
}

/** The required variables missing from the environment; the key's own variable is not one (src/key.ts, review B2). */
export function checkEnv(models: ModelsFile): string[] {
	return models.requiredEnv.filter((name) => name !== models.billing?.keyEnv && !process.env[name]);
}

export function piCli(piRoot: string): string {
	const cli = resolve(piRoot, "packages/coding-agent/dist/cli.js");
	if (!existsSync(cli)) throw new Error(`Pi is not built: ${cli} is missing (run npm ci && npm run build in ${piRoot})`);
	return cli;
}

