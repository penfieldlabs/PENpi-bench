/**
 * Billed cost from OpenRouter, per request.
 *
 * Every request the agent made went through the unit's recording proxy (proxy.ts), which kept the
 * response's generation id. After the unit, each id is looked up on OpenRouter's generation endpoint
 * (GET /api/v1/generation?id=..., no model call, no charge), which reports what was billed
 * (`total_cost`) and which upstream provider served it (`provider_name`). The unit's costUsd is the
 * sum of what was billed; Pi's own computation (token counts x the prices in models.json) is kept
 * beside it as piCostUsd. They differ: Pi's price table is a snapshot, OpenRouter bills the
 * provider's live price (on the reference runs about 1.7x Pi's figure, see results/README.md).
 *
 * A request that served a provider other than the pinned one makes the unit invalid: the provider
 * pin (allow_fallbacks false) is checked, not assumed.
 */
import type { ProxyRecord } from "./proxy.ts";
import { sleep } from "./util.ts";

/** The fields kept from OpenRouter's generation record (nothing that identifies the account or host). */
export interface GenerationRecord {
	id: string;
	model?: string;
	provider_name?: string;
	total_cost?: number;
	finish_reason?: string | null;
	cancelled?: boolean;
	native_tokens_prompt?: number;
	native_tokens_completion?: number;
	native_tokens_reasoning?: number;
	native_tokens_cached?: number;
	created_at?: string;
	/**
	 * The upstream endpoint that served it (fixes-2): from provider_responses, the last attempt with status 200. An
	 * endpoint is one provider at one quantization (OpenRouter's endpoints list), so one endpoint id across a run shows the
	 * quantization did not change.
	 */
	endpoint_id?: string;
}

const KEEP: Array<keyof GenerationRecord> = [
	"id",
	"model",
	"provider_name",
	"total_cost",
	"finish_reason",
	"cancelled",
	"native_tokens_prompt",
	"native_tokens_completion",
	"native_tokens_reasoning",
	"native_tokens_cached",
	"created_at",
];

export function keepFields(data: Record<string, unknown>): GenerationRecord {
	const out: Record<string, unknown> = {};
	for (const k of KEEP) if (data[k] !== undefined) out[k] = data[k];
	const tries = Array.isArray(data.provider_responses) ? (data.provider_responses as Array<{ endpoint_id?: string; status?: number }>) : [];
	const served = tries.filter((t) => t.status === 200).at(-1) ?? tries.at(-1);
	if (typeof served?.endpoint_id === "string") out.endpoint_id = served.endpoint_id;
	return out as unknown as GenerationRecord;
}

/** Looks one generation up; undefined while OpenRouter has no record yet (they appear a few seconds late). */
export type FetchGeneration = (id: string) => Promise<GenerationRecord | undefined>;

/** Reads cumulative key spend (USD) from OpenRouter's /key endpoint; returns undefined on failure or non-numeric response. */
export async function fetchKeyUsage(base: string, apiKey: string): Promise<number | undefined> {
	try {
		const res = await fetch(`${base.replace(/\/$/, "")}/key`, {
			headers: { authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) return undefined;
		const body = (await res.json()) as { data?: { usage?: unknown } };
		return typeof body.data?.usage === "number" && Number.isFinite(body.data.usage) ? body.data.usage : undefined;
	} catch {
		return undefined;
	}
}

/** Generation lookup against `base` (the models file's billing upstream: OpenRouter, or the mock in mock mode). */
export function openRouterGenerations(apiKey: string, base: string): FetchGeneration {
	return async (id) => {
		const res = await fetch(`${base.replace(/\/$/, "")}/generation?id=${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${apiKey}` } });
		if (res.status === 404) return undefined;
		if (!res.ok) throw new Error(`generation ${id}: HTTP ${res.status}`);
		const body = (await res.json()) as { data?: Record<string, unknown> };
		return body.data ? keepFields(body.data) : undefined;
	};
}

/**
 * The quantization check (fixes-2, review minor; BASELINE.md): OpenRouter's endpoints for a model, and the one the
 * routing pin names. A pin "streamlake/fp8" names the endpoint with that tag; its quantization must be the tag's own
 * (fp8). A generation record names the endpoint that served it (endpoint_id), so the run records the endpoints seen.
 */
export async function endpointCheck(
	base: string,
	apiKey: string,
	model: string,
	pin: string,
): Promise<{ model: string; pin: string; found?: { provider?: string; tag?: string; quantization?: string; pricing?: Record<string, unknown> }; providerEndpoints: number; problem?: string }> {
	const res = await fetch(`${base.replace(/\/$/, "")}/models/${model}/endpoints`, { headers: { authorization: `Bearer ${apiKey}` } });
	if (!res.ok) return { model, pin, providerEndpoints: 0, problem: `endpoints list: HTTP ${res.status}` };
	const list = ((await res.json()) as { data?: { endpoints?: Array<{ provider_name?: string; tag?: string; quantization?: string; pricing?: Record<string, unknown> }> } }).data?.endpoints ?? [];
	const hit = list.find((e) => e.tag === pin);
	// Kept: who serves it, at which quantization, and its list price on the day (prices move; the cost estimate uses it).
	const found = hit ? { provider: hit.provider_name, tag: hit.tag, quantization: hit.quantization, pricing: hit.pricing } : undefined;
	const providerEndpoints = list.filter((e) => e.provider_name === found?.provider).length;
	const want = pin.includes("/") ? pin.split("/").slice(1).join("/") : undefined;
	const problem = !found
		? `no endpoint of ${model} has the pinned tag ${pin}`
		: want && /^(fp|bf|int|nvfp)\d/.test(want) && found.quantization !== want
			? `the pinned endpoint ${pin} serves quantization ${found.quantization}, not ${want}`
			: undefined;
	return { model, pin, found, providerEndpoints, ...(problem ? { problem } : {}) };
}

/** Looks every id up, retrying the ones not found yet (attempts x delay, doubling). */
export async function lookupGenerations(
	ids: string[],
	fetchGeneration: FetchGeneration,
	opts: { attempts?: number; delayMs?: number; wait?: (ms: number) => Promise<void> } = {},
): Promise<{ found: Map<string, GenerationRecord>; missing: string[]; errors: string[] }> {
	const attempts = opts.attempts ?? 6;
	const wait = opts.wait ?? sleep;
	let delay = opts.delayMs ?? 2000;
	const found = new Map<string, GenerationRecord>();
	const errors: string[] = [];
	let pending = [...new Set(ids)];
	for (let i = 0; i < attempts && pending.length; i++) {
		if (i > 0) {
			await wait(delay);
			delay *= 2;
		}
		const next: string[] = [];
		for (const id of pending) {
			try {
				const g = await fetchGeneration(id);
				if (g) found.set(id, g);
				else next.push(id);
			} catch (error) {
				next.push(id);
				if (i === attempts - 1) errors.push(error instanceof Error ? error.message : String(error));
			}
		}
		pending = next;
	}
	return { found, missing: pending, errors };
}

export interface BilledRequest {
	startedAt: number;
	endedAt?: number;
	path: string;
	status?: number;
	generationId?: string;
	/** The proxy scanned the body (runs from R4 on); `markers` = the request-body marker kinds found (src/markers.ts). */
	scanned?: boolean;
	markers?: string[];
	provider?: string;
	billedUsd?: number;
	nativePrompt?: number;
	nativeCompletion?: number;
	nativeReasoning?: number;
	nativeCached?: number;
	finishReason?: string | null;
	/** The endpoint that served it (provider and quantization), when OpenRouter named one. */
	endpoint?: string;
	/** Step the request was made in (by time). */
	step?: string;
	/** The agent closed the connection before the response ended, and the proxy aborted the upstream request. */
	clientAborted?: boolean;
}

export interface Billing {
	source: "openrouter-generation";
	/** Requests seen by the proxy, and those that carried a generation id. */
	requests: number;
	withGenerationId: number;
	found: number;
	missing: string[];
	lookupErrors: string[];
	/** Sum of total_cost over the generations found (USD). */
	billedUsd: number;
	/** True when every request with a generation id was found. */
	complete: boolean;
	providers: Record<string, number>;
	expectedProvider?: string;
	/** Generations served by another provider than the pinned one. */
	offPin: string[];
	/** Generations found with an empty or missing provider_name: the pin was not checked on them (review minor). */
	noProvider: string[];
	/** Generations per serving endpoint (one endpoint = one provider at one quantization). */
	endpoints: Record<string, number>;
	byStep: Record<string, number>;
	/**
	 * Token mix of the billed generations (OpenRouter's native counts): prompt tokens not read from cache,
	 * cache reads, visible output, reasoning. Reported beside the dollars.
	 */
	tokens: { input: number; cacheRead: number; output: number; reasoning: number };
	rows: BilledRequest[];
	/** Requests the proxy refused (review B1): never sent upstream, never billed, not counted as requests. */
	refused: Array<{ startedAt: number; path: string; why: string }>;
}

export interface StepWindow {
	id: string;
	startedAt: number;
	endedAt?: number;
}

/** Joins the proxy's records with the generation records and attributes each request to a step by its start time. */
export function buildBilling(
	records: ProxyRecord[],
	lookup: { found: Map<string, GenerationRecord>; missing: string[]; errors: string[] },
	steps: StepWindow[],
	expectedProvider?: string,
): Billing {
	const stepAt = (t: number) => steps.find((s) => t >= s.startedAt && (s.endedAt === undefined || t <= s.endedAt))?.id;
	const refused = records.flatMap((r) => (r.refused ? [{ startedAt: r.startedAt, path: r.path, why: r.refused }] : []));
	const rows: BilledRequest[] = records.filter((r) => !r.refused).map((r) => {
		const g = r.generationId ? lookup.found.get(r.generationId) : undefined;
		const validCost = typeof g?.total_cost === "number" && Number.isFinite(g.total_cost) && g.total_cost >= 0 ? g.total_cost : undefined;
		return {
			startedAt: r.startedAt,
			endedAt: r.endedAt,
			path: r.path,
			status: r.status,
			generationId: r.generationId,
			...(r.scanned ? { scanned: true, markers: r.markers ?? [] } : {}),
			...(r.clientAborted ? { clientAborted: true } : {}),
			provider: g?.provider_name,
			billedUsd: validCost,
			nativePrompt: g?.native_tokens_prompt,
			nativeCompletion: g?.native_tokens_completion,
			nativeReasoning: g?.native_tokens_reasoning,
			nativeCached: g?.native_tokens_cached,
			finishReason: g?.finish_reason,
			...(g?.endpoint_id ? { endpoint: g.endpoint_id } : {}),
			step: stepAt(r.startedAt),
		};
	});
	const providers: Record<string, number> = {};
	const byStep: Record<string, number> = {};
	let billed = 0;
	for (const row of rows) {
		if (row.provider) providers[row.provider] = (providers[row.provider] ?? 0) + 1;
		if (row.billedUsd !== undefined) {
			billed += row.billedUsd;
			const key = row.step ?? "(outside any step)";
			byStep[key] = (byStep[key] ?? 0) + row.billedUsd;
		}
	}
	const withId = rows.filter((r) => r.generationId).length;
	const n = (x?: number) => x ?? 0;
	const tokens = { input: 0, cacheRead: 0, output: 0, reasoning: 0 };
	for (const r of rows) {
		if (r.billedUsd === undefined) continue;
		tokens.input += n(r.nativePrompt) - n(r.nativeCached);
		tokens.cacheRead += n(r.nativeCached);
		tokens.output += n(r.nativeCompletion) - n(r.nativeReasoning);
		tokens.reasoning += n(r.nativeReasoning);
	}
	const missingCostIds = rows
		.filter((r) => r.generationId && r.billedUsd === undefined)
		.map((r) => r.generationId!);
	const missing = [...new Set([...lookup.missing, ...missingCostIds])];
	const foundCount = rows.filter((r) => r.billedUsd !== undefined).length;
	// Any non-aborted 2xx (or status-less) upstream request without a generation ID leaves billing unresolved.
	const unattributedOkCount = rows.filter(
		(r) => !r.generationId && !r.clientAborted && (r.status === undefined || (r.status >= 200 && r.status < 300)),
	).length;
	return {
		source: "openrouter-generation",
		requests: rows.length,
		withGenerationId: withId,
		found: foundCount,
		missing,
		lookupErrors: lookup.errors,
		billedUsd: billed,
		complete: missing.length === 0 && foundCount === withId && unattributedOkCount === 0,
		providers,
		expectedProvider,
		offPin: expectedProvider ? rows.filter((r) => r.provider && r.provider !== expectedProvider).map((r) => r.generationId!) : [],
		noProvider: rows.filter((r) => r.billedUsd !== undefined && !r.provider).map((r) => r.generationId!),
		endpoints: rows.reduce((m, r) => (r.endpoint ? { ...m, [r.endpoint]: (m[r.endpoint] ?? 0) + 1 } : m), {} as Record<string, number>),
		byStep,
		tokens,
		rows,
		refused,
	};
}
