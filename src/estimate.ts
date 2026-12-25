/**
 * Cost and runtime estimate for a real run, by simulating each session's context size request by
 * request under each arm's rules, with the measured filler output sizes (taskset/measurements.json,
 * tokens from mock/tokens.ts, fitted to the GLM-5.3-Flash tokenizer).
 *
 * Model of one session (all sizes in tokens; assumptions are printed with the table):
 *   - fixed prompt: system prompt + tool declarations, measured with the GLM-5.3-Flash tokenizer on
 *     Pi v1.1.0's real request (system 597 + read/bash/edit/write 714 + framing, O = 1,400); engine
 *     arms add their three tools (context_notes 105, context_recall 101, context_search 167, about
 *     450 with framing) to every request;
 *   - plant: 6 prompts, 10 requests, ~6,000 tokens added (file reads and script output);
 *   - filler step i: two requests (tool call, answer); adds 120 (prompt + call) + out_i + 250 (answer);
 *   - stock Pi (arm A): compaction when the context passes W - 16,384 (compaction.md); the summary
 *     request reads the summarized span with tool results cut to 2,000 chars (~700 tokens each) and
 *     writes ~1,500 tokens; the context restarts at O + 1,500 + the last ~20,000 tokens;
 *   - engine arms: planning window P = min(W, ceiling), reserve min(16,384, 0.2 P), budget B; a cut at
 *     0.75 B drops whole oldest steps until the context is at most 0.45 B; tool results above 0.25 B
 *     are capped (context-engine.ts defaults); notice arms add one context_notes request per cycle;
 *   - stop after the cycle that reaches 3 events (cuts or compactions); then 2 tasks (5 requests,
 *     +1,500 tokens each) and 10 fact probes (arm A: 1 request, +150; engine arms: 3 requests,
 *     context_search (+300 with its result), context_recall (+1,500), answer; conservative: in the
 *     mock 60% of notice-arm probes needed no retrieval);
 *   - prompt caching: a request re-reads the previous request's prompt from cache unless a cut or a
 *     compaction changed the prefix in between; `cacheHit` scales how much of that the provider
 *     actually serves from cache.
 *
 * Next to the simulation the table shows the measured mean cost per valid unit of the reference run with
 * the same configuration (REFERENCE_COST; GLM-5.3-Flash via OpenRouter pinned to streamlake/fp8, thinking
 * minimal, task set 1238d6b1; results/README.md). Those costs are Pi's own computation; OpenRouter billed
 * about BILLED_FACTOR times as much on the reference runs, so the budget line scales them by that factor.
 * Arms at another thinking level have no reference measurement: their figure is the minimal-thinking one,
 * marked as a floor.
 */
import { existsSync, readFileSync } from "node:fs";
import { estimateTokens } from "../mock/tokens.ts";
import { type ArmConfig, type ArmsFile, declaredWindow, engineOptions, type ModelsFile, noticeExpected } from "./config.ts";
import { buildRepoFiles, renderReportSection } from "./repo.ts";
import type { Session, TaskSet } from "./taskgen.ts";
import { mean, readJson } from "./util.ts";

export interface EstimateArgs {
	arms: ArmsFile;
	models: ModelsFile;
	armIds: string[];
	tasksetPath: string;
	measurementsPath: string;
	sessions: string;
	secondsPerRequest: number;
	cacheHit: number;
	fixedFillerSteps?: number;
	fixedPreReplantSteps?: number;
	fixedPostReplantSteps?: number;
	minFillerEvents?: number;
}

interface Sim {
	fillerSteps: number;
	requests: number;
	prompt: number;
	cached: number;
	output: number;
	events: number;
	reached: boolean;
}

/**
 * Measured mean cost per valid unit (USD, Pi's computation) of the reference runs, by configuration
 * (results/README.md names the runs; engines by sha256 prefix).
 */
export const REFERENCE_COST: Record<string, { arm: string; run: string; units: number; cost: number }> = {
	stock: { arm: "A", run: "glm-full, stock Pi", units: 30, cost: 0.1235 },
	"200k": { arm: "B", run: "glm-full-p1, engine 33d4ac0c", units: 30, cost: 0.0874 },
	"200k+notice": { arm: "C", run: "glm-full-p1, engine 33d4ac0c", units: 30, cost: 0.087 },
	"100k+notice": { arm: "D", run: "glm-full-p1, engine 33d4ac0c", units: 30, cost: 0.0322 },
	"200k+pin": { arm: "S", run: "glm-ship-p4, engine 6e7a4116", units: 30, cost: 0.0741 },
	"200k+pin+notice": { arm: "Cp", run: "glm-pin, engine 5b6a3188", units: 10, cost: 0.0787 },
	"100k+pin+notice": { arm: "Dp", run: "glm-pin, engine 5b6a3188", units: 10, cost: 0.0308 },
};

/**
 * Billed / Pi-computed cost on the reference runs: 1.56 at thinking minimal (arm S: $3.475 billed vs
 * $2.224 computed), 2.02 at thinking high (arm S-high). The budget uses the minimal figure, rounded up.
 */
export const BILLED_FACTOR = 1.6;

/** The reference configuration an arm matches: stock, or ceiling + pin + notice. */
export function measuredKey(arm: ArmConfig, arms: ArmsFile, window: number): string {
	if (!arm.engine) return "stock";
	const o = engineOptions(arm);
	const ceiling = (o.windowCeiling as number | null | undefined) ?? 200_000;
	const P = ceiling && ceiling > 0 ? Math.min(window, ceiling) : window;
	const assume = arms.estimatorAssumes ?? {};
	const pin = o.pinUserMessages === undefined ? assume.pin === true : o.pinUserMessages !== null;
	const notice = o.notice === undefined ? assume.notice === true : o.notice !== false;
	return `${P <= 100_000 ? "100k" : "200k"}${pin ? "+pin" : ""}${notice ? "+notice" : ""}`;
}

const O = 1_400;
const ENGINE_TOOLS = 450;
const STEP_OVERHEAD = 120;
const ANSWER = 250;
const SUMMARY_OUT = 1_500;
const KEEP_RECENT = 20_000;

/**
 * Simulates stock Pi compactions across a fixed pre-replant + post-replant filler schedule using the same
 * context-growth and KEEP_RECENT model as `simulate()`. Used to verify matched replant step calibration.
 */
export function simulateStockReplant(
	outs: number[],
	window: number,
	preSteps: number,
	postSteps: number,
	replantTokens = 3_000,
): { preEvents: number; postEvents: number; totalEvents: number } {
	let steps: number[] = [6_000];
	let ctx = O + 6_000;
	let events = 0;
	const runOne = (out: number) => {
		steps.push(STEP_OVERHEAD + out);
		ctx += STEP_OVERHEAD + out;
		steps.push(ANSWER);
		ctx += ANSWER;
		if (ctx > window - 16_384) {
			let kept = 0;
			const keep: number[] = [];
			for (let i = steps.length - 1; i >= 0 && kept < KEEP_RECENT; i--) {
				keep.unshift(steps[i]);
				kept += steps[i];
			}
			steps = keep;
			ctx = O + SUMMARY_OUT + kept;
			events++;
		}
	};
	for (let i = 0; i < preSteps && i < outs.length; i++) runOne(outs[i]);
	const preEvents = events;
	steps.push(replantTokens);
	ctx += replantTokens;
	for (let i = preSteps; i < preSteps + postSteps && i < outs.length; i++) runOne(outs[i]);
	return { preEvents, postEvents: events - preEvents, totalEvents: events };
}

interface SimOpts {
	fixedFillerSteps?: number;
	fixedPreReplantSteps?: number;
	fixedPostReplantSteps?: number;
	minFillerEvents?: number;
	plantSteps?: number;
	plantTokens?: number;
	taskCount?: number;
	factCount?: number;
	replantSteps?: number;
}

/**
 * Deterministically models per-step filler output tokens for a session from its generated repo files
 * and deterministic report sections without spawning subprocesses. Used whenever `measurements.json`
 * does not match the session's `repo.treeHash`.
 */
export function modelSessionFillerTokens(session: Session, maxSteps?: number): number[] {
	const files = buildRepoFiles(session.repo);
	const cache = new Map<string, number>();
	let grepTokens: number | undefined;
	let testsTokens: number | undefined;
	let gitLogTokens: number | undefined;
	const out: number[] = [];
	const steps = maxSteps !== undefined ? session.filler.steps.slice(0, maxSteps) : session.filler.steps;
	for (const step of steps) {
		const cached = cache.get(step.command);
		if (cached !== undefined) {
			out.push(cached);
			continue;
		}
		let tokens = 0;
		const cat = /^cat\s+(.+)$/.exec(step.command.trim());
		const rep = /^node\s+scripts\/report\.mjs\s+--section\s+(\d+)$/.exec(step.command.trim());
		if (cat) {
			const content = files.get(cat[1].trim()) ?? "";
			tokens = estimateTokens(content);
		} else if (rep) {
			tokens = estimateTokens(renderReportSection(session.repo.reportSeed, session.repo.modules, Number(rep[1])));
		} else if (step.kind === "grep") {
			if (grepTokens === undefined) {
				const hits: string[] = [];
				for (const [path, content] of files) {
					if (!path.startsWith("src/") && !path.startsWith("test/")) continue;
					const ls = content.split("\n");
					for (let i = 0; i < ls.length; i++) {
						if (/\b(?:TODO|FIXME|XXX)\b/.test(ls[i])) hits.push(`${path}:${i + 1}:${ls[i]}`);
					}
				}
				grepTokens = estimateTokens(hits.join("\n"));
			}
			tokens = grepTokens;
		} else if (step.kind === "tests") {
			if (testsTokens === undefined) {
				// Each module generates 24 node:test spec lines (~9,140 chars / ~2,600 tokens for 14 modules).
				const testCount = [...files.entries()]
					.filter(([p]) => p.startsWith("test/"))
					.reduce((acc, [, c]) => acc + (c.match(/^test\(/gm)?.length ?? 0), 0);
				testsTokens = Math.max(500, Math.round(testCount * 7.8));
			}
			tokens = testsTokens;
		} else if (step.kind === "gitlog") {
			if (gitLogTokens === undefined) {
				// 6 deterministic commits listing all committed repo paths (~2,330 chars / ~660 tokens for ~54 files).
				gitLogTokens = Math.max(250, Math.round(files.size * 12.2));
			}
			tokens = gitLogTokens;
		} else {
			tokens = 1_000;
		}
		cache.set(step.command, tokens);
		out.push(tokens);
	}
	return out;
}

/** Estimate total plant tokens and request count from the session's actual plant steps and plant files. */
function sessionPlantModel(session: Session | undefined): { plantRequests: number; plantTokens: number } {
	if (!session) return { plantRequests: 10, plantTokens: 6_000 };
	const promptTokens = session.plant.reduce((acc, p) => acc + estimateTokens(p.prompt) + 80, 0);
	const fileTokens = session.plantFiles.reduce((acc, pf) => acc + Math.min(estimateTokens(pf.content), 4_000), 0);
	// Each tool-bearing plant step takes ~2 requests (call + answer); pure confirmation turns take 1 request.
	const plantRequests = session.plant.reduce((acc, p) => acc + (/\b(?:Read|Run)\b/.test(p.prompt) ? 2 : 1), 0);
	return {
		plantRequests: Math.max(1, plantRequests),
		plantTokens: Math.max(1_000, promptTokens + fileTokens),
	};
}

function simulate(arm: ArmConfig, window: number, outs: number[], opts: SimOpts = {}): Sim {
	const engine = !!arm.engine;
	const ceiling = engine ? ((engineOptions(arm).windowCeiling as number | undefined) ?? 200_000) : 0;
	const P = engine && ceiling > 0 ? Math.min(window, ceiling) : window;
	const budget = P - Math.min(16_384, Math.floor(0.2 * P));
	const high = 0.75 * budget;
	const low = 0.45 * budget;
	const cap = 0.25 * budget;
	const notice = noticeExpected(arm) ?? engineOptions(arm).notice === true;
	const fixed = O + (engine ? ENGINE_TOOLS : 0);
	const sim: Sim = { fillerSteps: 0, requests: 0, prompt: 0, cached: 0, output: 0, events: 0, reached: false };
	let steps: number[] = []; // sizes of the steps currently in context (oldest first)
	let ctx = fixed;
	let prev = 0; // prompt of the previous request, re-readable from cache
	let boundary = false;
	let noticeGiven = false;
	let summarizedSince: number[] = [];
	const request = (prompt: number, output: number) => {
		sim.requests++;
		sim.prompt += prompt;
		sim.cached += boundary ? 0 : Math.min(prev, prompt);
		sim.output += output;
		prev = prompt;
		boundary = false;
	};
	const add = (n: number) => {
		steps.push(n);
		summarizedSince.push(n);
		ctx += n;
	};
	// plant: model the session's actual planting requests & tokens
	const plantReqs = Math.max(1, opts.plantSteps ?? 10);
	const plantToks = Math.max(1_000, opts.plantTokens ?? 6_000);
	const perPlant = Math.round(plantToks / plantReqs);
	for (let i = 0; i < plantReqs; i++) request(ctx + perPlant * i, 80);
	add(plantToks);
	const target = opts.minFillerEvents ?? arm.eventTarget ?? 3;
	const runFillerStep = (raw: number, stopAtTarget: boolean): boolean => {
		sim.fillerSteps++;
		const out = engine ? Math.min(raw, cap) : raw;
		// engine: cut before a request when over high water
		if (engine && ctx > high) {
			while (ctx > low && steps.length > 1) ctx -= steps.shift()!;
			ctx += 300; // header
			sim.events++;
			boundary = true;
			noticeGiven = false;
			if (stopAtTarget && sim.events >= target) return true;
		}
		if (notice && !noticeGiven && ctx > high - Math.max(0.1 * high, 1.5 * (out + STEP_OVERHEAD + ANSWER))) {
			request(ctx + STEP_OVERHEAD, 400);
			ctx += 500;
			noticeGiven = true;
		}
		request(ctx + STEP_OVERHEAD, 50);
		add(STEP_OVERHEAD + out);
		request(ctx, ANSWER);
		add(ANSWER);
		if (!engine && ctx > window - 16_384) {
			// summary request: summarized span with tool results cut to ~700 tokens
			const span = summarizedSince.reduce((s, n) => s + Math.min(n, 700 + STEP_OVERHEAD + ANSWER), 0);
			sim.requests++;
			sim.prompt += 600 + span;
			sim.output += SUMMARY_OUT;
			let kept = 0;
			const keep: number[] = [];
			for (let i = steps.length - 1; i >= 0 && kept < KEEP_RECENT; i--) {
				keep.unshift(steps[i]);
				kept += steps[i];
			}
			steps = keep;
			summarizedSince = [];
			ctx = fixed + SUMMARY_OUT + kept;
			sim.events++;
			boundary = true;
		}
		return false;
	};
	const hasFixedReplant = opts.fixedPreReplantSteps !== undefined && opts.fixedPostReplantSteps !== undefined;
	if (hasFixedReplant) {
		const pre = opts.fixedPreReplantSteps!;
		const post = opts.fixedPostReplantSteps!;
		for (let i = 0; i < pre && i < outs.length; i++) runFillerStep(outs[i], false);
		const replantReqs = Math.max(1, opts.replantSteps ?? 4);
		for (let i = 0; i < replantReqs; i++) request(ctx + Math.round((3_000 * i) / replantReqs), 80);
		add(3_000);
		for (let i = pre; i < pre + post && i < outs.length; i++) runFillerStep(outs[i], false);
	} else if (opts.fixedFillerSteps !== undefined) {
		for (let i = 0; i < opts.fixedFillerSteps && i < outs.length; i++) runFillerStep(outs[i], false);
	} else {
		for (const raw of outs) {
			if (sim.events >= target) break;
			if (runFillerStep(raw, true)) break;
		}
	}
	sim.reached = arm.allowNoEviction ? true : sim.events >= target;
	// probes: tasks then fact probes
	const taskCount = opts.taskCount ?? 2;
	const factCount = opts.factCount ?? 10;
	for (let t = 0; t < taskCount; t++) {
		for (let r = 0; r < 5; r++) request(ctx + 300 * r, 300);
		ctx += 1_500;
	}
	for (let q = 0; q < factCount; q++) {
		if (engine) {
			request(ctx, 60);
			request(ctx + 300, 60);
			request(ctx + 1_800, 60);
			ctx += 1_800;
			if (ctx > high) {
				while (ctx > low && steps.length > 1) ctx -= steps.shift()!;
				boundary = true;
			}
		} else {
			request(ctx, 60);
			ctx += 150;
		}
	}
	return sim;
}

function priceOf(models: ModelsFile, arm: ArmConfig): { input: number; output: number; cacheRead: number } {
	const role = models.roles[arm.modelRole];
	const provider = models.piModelsJson.providers[role.provider] as { models?: Array<{ id: string; cost?: { input: number; output: number; cacheRead: number } }> };
	const cost = provider?.models?.find((m) => m.id === role.model)?.cost;
	return cost ?? { input: 0, output: 0, cacheRead: 0 };
}

/**
 * Conservative per-unit USD upper bound for SpendBudget reservations: computes the simulated no-cache
 * ceiling (and billed-scaled cached cost) for the given arm and session using its own modeled filler sizes.
 */
export function estimateUnitUpperBound(
	arm: ArmConfig,
	models: ModelsFile,
	session: Session,
	opts: {
		fixedFillerSteps?: number;
		fixedPreReplantSteps?: number;
		fixedPostReplantSteps?: number;
		minFillerEvents?: number;
		cacheHit?: number;
	} = {},
): number {
	const role = models.roles[arm.modelRole];
	if (!role) return 0.25;
	const window = role.window ?? declaredWindow(models, role) ?? 200_000;
	const price = priceOf(models, arm);
	if (price.input === 0 && price.output === 0 && price.cacheRead === 0) return 0;
	const neededSteps =
		opts.fixedPreReplantSteps !== undefined && opts.fixedPostReplantSteps !== undefined
			? opts.fixedPreReplantSteps + opts.fixedPostReplantSteps
			: opts.fixedFillerSteps;
	const outs = modelSessionFillerTokens(session, neededSteps);
	const plant = sessionPlantModel(session);
	const sim = simulate(arm, window, outs, {
		fixedFillerSteps: opts.fixedFillerSteps,
		fixedPreReplantSteps: opts.fixedPreReplantSteps,
		fixedPostReplantSteps: opts.fixedPostReplantSteps,
		minFillerEvents: opts.minFillerEvents,
		plantSteps: plant.plantRequests,
		plantTokens: plant.plantTokens,
		taskCount: session.probes.filter((p) => p.type === "task").length,
		factCount: session.probes.filter((p) => p.type === "fact").length,
		replantSteps: session.replant?.steps.length,
	});
	const cacheHit = opts.cacheHit ?? 0.85;
	const cached = sim.cached * cacheHit;
	const costCachedBilled = (((sim.prompt - cached) * price.input + cached * price.cacheRead + sim.output * price.output) / 1e6) * BILLED_FACTOR;
	const costNoCache = (sim.prompt * price.input + sim.output * price.output) / 1e6;
	return Math.max(0.25, costNoCache, costCachedBilled);
}

export function estimate(a: EstimateArgs): string {
	const taskset = JSON.parse(readFileSync(a.tasksetPath, "utf8")) as TaskSet;
	const ids = taskset.subsets[a.sessions] ?? a.sessions.split(",");
	const measFile = existsSync(a.measurementsPath)
		? readJson<{ seed?: string; measurements: Record<string, { treeHash?: string; fillerOutputTokens: number[] }> }>(a.measurementsPath)
		: undefined;
	const meas = measFile?.measurements ?? {};
	const sessionById = new Map(taskset.sessions.map((s) => [s.id, s]));
	let matchedMeasured = 0;
	let modeledCount = 0;
	const sessionTokens = new Map<string, number[]>();
	const neededSteps =
		a.fixedPreReplantSteps !== undefined && a.fixedPostReplantSteps !== undefined
			? a.fixedPreReplantSteps + a.fixedPostReplantSteps
			: a.fixedFillerSteps;
	for (const sid of ids) {
		const session = sessionById.get(sid);
		const m = meas[sid];
		const treeMatches =
			!!m &&
			Array.isArray(m.fillerOutputTokens) &&
			m.fillerOutputTokens.length > 0 &&
			(session?.repo.treeHash ? m.treeHash === session.repo.treeHash : measFile?.seed === taskset.seed);
		if (treeMatches) {
			sessionTokens.set(sid, m.fillerOutputTokens);
			matchedMeasured++;
		} else if (session) {
			sessionTokens.set(sid, modelSessionFillerTokens(session, neededSteps));
			modeledCount++;
		} else {
			sessionTokens.set(sid, []);
		}
	}
	const basisNote =
		matchedMeasured === ids.length
			? `Filler token basis: measured (${a.measurementsPath}, tree-hash matched ${matchedMeasured}/${ids.length}).`
			: `Filler token basis: modeled from taskset repo/filler specs (${matchedMeasured}/${ids.length} matched measurements.json tree hashes; ${modeledCount}/${ids.length} modeled in-memory, git-log/test outputs approximated).`;
	const hasFixedSchedule =
		a.fixedFillerSteps !== undefined || (a.fixedPreReplantSteps !== undefined && a.fixedPostReplantSteps !== undefined);
	const scheduleNote =
		a.fixedPreReplantSteps !== undefined && a.fixedPostReplantSteps !== undefined
			? ` Matched fixed replant schedule: ${a.fixedPreReplantSteps} pre + ${a.fixedPostReplantSteps} post filler steps.`
			: a.fixedFillerSteps !== undefined
				? ` Matched fixed schedule: ${a.fixedFillerSteps} filler steps.`
				: "";
	const lines: string[] = [];
	lines.push(`# Cost and runtime estimate (${a.models.name}, ${ids.length} sessions)`, "");
	lines.push(`Assumptions: see src/estimate.ts header. Prompt-cache hit factor ${a.cacheHit}; ${a.secondsPerRequest} s per model request on average (prefill + generation; adjust with --seconds-per-request).${scheduleNote} ${basisNote}`, "");
	lines.push(`| arm | planning window | filler steps / session | requests / session | prompt tokens / session | cached / session | output / session | cost / session (cached) | cost / session (no cache) | cost, all sessions (cached) | hours, all sessions (serial) | sessions reaching target events | reference / unit, Pi-computed (arm) | simulated / reference | budget, all sessions (billed: reference x ${BILLED_FACTOR}) |`);
	lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	let grandMeasured = 0;
	let grand = 0;
	let grandNoCache = 0;
	let grandHours = 0;
	for (const id of a.armIds) {
		const arm = a.arms.arms.find((x) => x.id === id);
		if (!arm) continue;
		const role = a.models.roles[arm.modelRole];
		if (!role) {
			lines.push(`| ${id} | role ${arm.modelRole} not defined in ${a.models.name} | | | | | | | | | | |`);
			continue;
		}
		const window = role.window ?? declaredWindow(a.models, role) ?? 200_000;
		const price = priceOf(a.models, arm);
		const sims = ids.map((sid) => {
			const session = sessionById.get(sid);
			const plant = sessionPlantModel(session);
			const taskCount = session ? session.probes.filter((p) => p.type === "task").length : 2;
			const factCount = session ? session.probes.filter((p) => p.type === "fact").length : 10;
			const replantSteps = session?.replant?.steps.length;
			return simulate(arm, window, sessionTokens.get(sid) ?? [], {
				fixedFillerSteps: a.fixedFillerSteps,
				fixedPreReplantSteps: a.fixedPreReplantSteps,
				fixedPostReplantSteps: a.fixedPostReplantSteps,
				minFillerEvents: a.minFillerEvents,
				plantSteps: plant.plantRequests,
				plantTokens: plant.plantTokens,
				taskCount,
				factCount,
				replantSteps,
			});
		});
		const costCached = sims.map((s) => {
			const cached = s.cached * a.cacheHit;
			return ((s.prompt - cached) * price.input + cached * price.cacheRead + s.output * price.output) / 1e6;
		});
		const costNo = sims.map((s) => (s.prompt * price.input + s.output * price.output) / 1e6);
		const hours = (sims.reduce((t, s) => t + s.requests, 0) * a.secondsPerRequest) / 3600;
		grand += costCached.reduce((x, y) => x + y, 0);
		grandNoCache += costNo.reduce((x, y) => x + y, 0);
		grandHours += hours;
		const P = arm.engine ? Math.min(window, ((engineOptions(arm).windowCeiling as number | undefined) ?? 200_000) || window) : window;
		const m = hasFixedSchedule || arm.allowNoEviction ? undefined : REFERENCE_COST[measuredKey(arm, a.arms, window)];
		const otherThinking = (role.thinking ?? "minimal") !== "minimal";
		const measuredCell = m ? `$${m.cost.toFixed(3)} (${m.arm}, ${m.run}, n=${m.units})${otherThinking ? `; the reference ran thinking minimal, this arm ${role.thinking}: a floor` : ""}` : "none";
		const budget = (m ? m.cost : mean(costCached)) * sims.length * BILLED_FACTOR;
		grandMeasured += budget;
		lines.push(
			`| ${id} | ${P.toLocaleString("en-US")} | ${mean(sims.map((s) => s.fillerSteps)).toFixed(1)} | ${mean(sims.map((s) => s.requests)).toFixed(0)} | ${Math.round(mean(sims.map((s) => s.prompt))).toLocaleString("en-US")} | ${Math.round(mean(sims.map((s) => s.cached * a.cacheHit))).toLocaleString("en-US")} | ${Math.round(mean(sims.map((s) => s.output))).toLocaleString("en-US")} | $${mean(costCached).toFixed(3)} | $${mean(costNo).toFixed(3)} | $${costCached.reduce((x, y) => x + y, 0).toFixed(2)} | ${hours.toFixed(1)} | ${sims.filter((s) => s.reached).length}/${sims.length} | ${measuredCell} | ${m ? (mean(costCached) / m.cost).toFixed(2) : "n/a"} | $${budget.toFixed(2)}${m ? "" : " (simulated)"}${m && otherThinking ? " (floor)" : ""} |`,
		);
	}
	lines.push("", `Total for these arms: $${grand.toFixed(2)} with prompt caching, $${grandNoCache.toFixed(2)} without; about ${grandHours.toFixed(1)} hours if run one unit at a time (divide by --concurrency).`);
	lines.push("", `Budget, billed (reference cost per unit x ${BILLED_FACTOR}; the simulation where no reference matches): $${grandMeasured.toFixed(2)}. Leave headroom: the most expensive reference units cost about twice the mean, and thinking high billed 2.0x Pi's computation.`);
	lines.push("", `Prices from ${a.models.name} (USD per million tokens, as declared in its models.json): ${[...new Set(a.armIds.map((id) => a.arms.arms.find((x) => x.id === id)).filter(Boolean).map((arm) => JSON.stringify(priceOf(a.models, arm!))))].join(", ")}.`);
	return lines.join("\n");
}
