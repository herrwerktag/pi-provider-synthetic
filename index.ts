/**
 * Synthetic (https://synthetic.new) provider for pi.
 *
 * - Talks to Synthetic's OpenAI-compatible endpoint and reuses pi's built-in
 *   `openai-completions` implementation (streaming, tools, images, reasoning).
 * - Model catalog is loaded live from the public `/openai/v1/models` endpoint
 *   (context length, max output, pricing, image input, reasoning efforts);
 *   a bundled snapshot is used when the network is unavailable.
 * - Auth: `SYNTHETIC_API_KEY` env var, or `/login` → Synthetic to store a key.
 * - `/synthetic-quota` shows the subscription usage (`/v2/quotas`).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER = "synthetic";
const BASE_URL = "https://api.synthetic.new/openai/v1";
const MODELS_URL = `${BASE_URL}/models`;
const QUOTAS_URL = "https://api.synthetic.new/v2/quotas";
const FETCH_TIMEOUT_MS = 5000;

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface SyntheticModel {
	id: string;
	name?: string;
	display_name?: string;
	alias_of?: string;
	input_modalities?: string[];
	context_length?: number;
	max_output_length?: number;
	pricing?: Record<string, string | undefined>;
	supported_features?: string[];
	reasoning_parameters?: { efforts?: string[] } | null;
}

/** Verified behaviour of Synthetic's OpenAI-compatible endpoint (see API reference). */
const COMPAT = {
	thinkingFormat: "openai", // reasoning_effort
	supportsReasoningEffort: true,
	supportsDeveloperRole: false,
	supportsStore: false,
	maxTokensField: "max_completion_tokens",
} as const;

// Snapshot of GET /openai/v1/models (2026-12-16), used only as offline fallback.
const FALLBACK: SyntheticModel[] = [
	m("syn:large:text", "Synthetic Large Text", 524288, true, ["none", "low", "high", "xhigh", "max"], 0.6, 1.2, 0.03),
	m("syn:small:text", "Synthetic Small Text", 196608, false, ["none", "low", "medium", "high"], 0.1, 0.5, 0.02),
	m("syn:large:vision", "Synthetic Large Vision", 524288, true, ["low", "high", "max"], 2, 10, 0.2),
	m("syn:small:vision", "Synthetic Small Vision", 1024000, true, ["low", "medium", "xhigh"], 0.08, 0.4, 0.02),
	m("infinite:small:vision", "Synthetic Infinite Small Vision", 524288, true, ["none", "low", "high", "xhigh", "max"], 0, 0, 0),
	m("hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", "DeepSeek V4.1 Flash 10/17", 524288, true, ["none", "low", "high", "xhigh", "max"], 0.6, 1.2, 0.03),
	m("hf:deepseek-ai/DeepSeek-V4.1-Flash-1214", "DeepSeek V4.1 Flash 12/14", 524288, true, ["none", "low", "high", "xhigh", "max"], 0.6, 1.2, 0.03),
	m("hf:moonshotai/Kimi-K3.1-Pro", "Kimi K3.1 Pro", 524288, true, ["low", "high", "max"], 2, 10, 0.2),
	m("hf:zai-org/GLM-5.3", "GLM 5.3", 524288, false, ["low", "high", "max"], 1.4, 4.4, 0.26),
	m("hf:zai-org/GLM-5.3-Flash", "GLM 5.3 Flash", 524288, true, ["low", "high", "max"], 0.15, 0.5, 0.04),
	m("hf:zai-org/GLM-4.7-Flash", "GLM 4.7 Flash", 196608, false, ["none", "low", "medium", "high"], 0.1, 0.5, 0.02),
	m("hf:Amazon-FMR/Ergo", "Amazon Ergo", 524288, false, ["low", "medium", "high", "xhigh", "max"], 1, 3, 0.03),
	m("hf:Qwen/Qwen3.8-27B", "Qwen 3.8 27B", 262144, true, ["low", "medium", "xhigh"], 0.45, 2.2, 0.09),
	m("hf:thinkingmachines/Inkling-2-Mini", "Inkling 2 Mini", 1024000, true, ["low", "medium", "xhigh"], 0.08, 0.4, 0.02),
	m("hf:openai/gpt-oss-120b", "GPT-OSS-120B", 131072, false, ["none", "low", "medium", "high"], 0.1, 0.1, 0.02),
];

function m(
	id: string,
	name: string,
	ctx: number,
	vision: boolean,
	efforts: string[],
	inPerM: number,
	outPerM: number,
	cachePerM: number,
): SyntheticModel {
	const perToken = (v: number) => `$${v / 1e6}`;
	return {
		id,
		display_name: name,
		input_modalities: vision ? ["text", "image"] : ["text"],
		context_length: ctx,
		max_output_length: 65536,
		pricing: { prompt: perToken(inPerM), completion: perToken(outPerM), input_cache_reads: perToken(cachePerM) },
		supported_features: ["tools", "reasoning"],
		reasoning_parameters: { efforts },
	};
}

/** "$0.0000006" per token → 0.6 USD per million tokens. */
function perMillion(price: string | undefined): number {
	const n = Number.parseFloat((price ?? "0").replace(/[^0-9.eE+-]/g, ""));
	return Number.isFinite(n) ? Math.round(n * 1e6 * 1e6) / 1e6 : 0;
}

/** Offer exactly the pi thinking levels Synthetic accepts for this model. */
function thinkingLevelMap(efforts: string[]): Partial<Record<ThinkingLevel, string | null>> {
	const has = (e: string) => efforts.includes(e);
	return {
		off: has("none") ? "none" : null,
		minimal: has("minimal") ? "minimal" : null,
		low: has("low") ? "low" : null,
		medium: has("medium") ? "medium" : null,
		high: has("high") ? "high" : null,
		...(has("xhigh") ? { xhigh: "xhigh" } : {}),
		...(has("max") ? { max: "max" } : {}),
	};
}

function displayName(s: SyntheticModel): string {
	const base = s.display_name && s.display_name !== s.id ? s.display_name : s.id;
	if (s.id.startsWith("syn:") || s.id.startsWith("infinite:")) {
		const target = s.alias_of ?? "";
		return target ? `${s.id} → ${target.replace(/^hf:/, "")}` : base;
	}
	return base;
}

function toPiModel(s: SyntheticModel) {
	const efforts = s.reasoning_parameters?.efforts ?? [];
	const reasoning = efforts.length > 0 || (s.supported_features ?? []).includes("reasoning");
	const pricing = s.pricing ?? {};
	return {
		id: s.id,
		name: displayName(s),
		reasoning,
		...(reasoning && efforts.length > 0 ? { thinkingLevelMap: thinkingLevelMap(efforts) } : {}),
		input: (s.input_modalities ?? ["text"]).includes("image") ? (["text", "image"] as const) : (["text"] as const),
		cost: {
			input: perMillion(pricing.prompt),
			output: perMillion(pricing.completion),
			cacheRead: perMillion(pricing.input_cache_reads),
			cacheWrite: perMillion(pricing.input_cache_writes),
		},
		contextWindow: s.context_length ?? 131072,
		maxTokens: s.max_output_length ?? 32768,
		compat: { ...COMPAT },
	};
}

async function fetchCatalog(signal?: AbortSignal): Promise<SyntheticModel[]> {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const res = await fetch(MODELS_URL, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
	if (!res.ok) throw new Error(`GET ${MODELS_URL}: HTTP ${res.status}`);
	const body = (await res.json()) as { data?: SyntheticModel[] };
	const data = (body.data ?? []).filter((x) => typeof x?.id === "string");
	if (data.length === 0) throw new Error("empty model list");
	// Chat models only (embeddings etc. have no text output / no tools).
	return data.filter((x) => (x.supported_features ?? ["tools"]).includes("tools"));
}

async function loadModels(signal?: AbortSignal) {
	try {
		return (await fetchCatalog(signal)).map(toPiModel);
	} catch {
		return FALLBACK.map(toPiModel);
	}
}

async function resolveApiKey(ctx: any): Promise<string | undefined> {
	try {
		const auth = await ctx?.modelRegistry?.getProviderAuth?.(PROVIDER);
		const key = auth?.apiKey ?? auth?.auth?.apiKey;
		if (typeof key === "string" && key) return key;
	} catch {
		// fall through to env
	}
	return process.env.SYNTHETIC_API_KEY || undefined;
}

export default async function (pi: ExtensionAPI) {
	const models = await loadModels();

	pi.registerProvider(PROVIDER, {
		name: "Synthetic",
		baseUrl: BASE_URL,
		api: "openai-completions",
		// Without an env key, users store one via /login → Synthetic.
		...(process.env.SYNTHETIC_API_KEY ? { apiKey: "$SYNTHETIC_API_KEY" } : {}),
		models,
		async refreshModels(context: { signal?: AbortSignal }) {
			return loadModels(context?.signal);
		},
	} as any);

	pi.registerCommand("synthetic-quota", {
		description: "Show Synthetic subscription usage",
		handler: async (_args, ctx) => {
			const key = await resolveApiKey(ctx);
			if (!key) {
				ctx.ui.notify("Synthetic: no API key (set SYNTHETIC_API_KEY or /login)", "error");
				return;
			}
			try {
				const res = await fetch(QUOTAS_URL, {
					headers: { Authorization: `Bearer ${key}` },
					signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const q = (await res.json()) as {
					subscription?: { limit?: number; requests?: number; renewsAt?: string };
				};
				const s = q.subscription;
				if (!s) throw new Error("unexpected response");
				const renews = s.renewsAt ? new Date(s.renewsAt).toLocaleString() : "?";
				ctx.ui.notify(`Synthetic: ${s.requests ?? "?"} / ${s.limit ?? "?"} requests · renews ${renews}`, "info");
			} catch (err) {
				ctx.ui.notify(`Synthetic quota failed: ${(err as Error).message}`, "error");
			}
		},
	});
}
