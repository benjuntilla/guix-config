/**
 * Multipass Router — registers `multipass/auto`, a virtual model that routes
 * every request to the best available physical model from a configurable
 * fallback chain, avoiding excluded orchestrator models, preferring higher
 * remaining quota where probes exist, preserving sticky continuations, and
 * cooling down rate-limited models.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRoute,
	ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";

function resolveAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

export interface ChainEntry {
	provider: string;
	model?: string;
	modelPattern?: string;
}

export interface QuotaProviderOverride {
	enabled?: boolean;
	cacheSeconds?: number;
	timeoutMs?: number;
}

export interface QuotaSettings {
	enabled: boolean;
	cacheSeconds: number;
	timeoutMs: number;
	overrides?: Record<string, QuotaProviderOverride>;
}

export interface MultipassRouterConfig {
	chain: ChainEntry[];
	exclude: string[];
	cooldownSeconds: number;
	quota: QuotaSettings;
	log: string | false;
}

export interface QuotaSnapshotEntry {
	remainingPercent: number;
	checkedAt: number;
}

export interface MultipassRouteState {
	cooldowns?: Record<string, number>;
	quota?: Record<string, QuotaSnapshotEntry>;
}

export const DEFAULT_CONFIG: MultipassRouterConfig = {
	chain: [
		{ provider: "anthropic", modelPattern: "claude-*" },
		{ provider: "openai-codex", modelPattern: "gpt-*" },
		{ provider: "antigravity-acp", modelPattern: "gemini-*" },
		{ provider: "antigravity-acp", modelPattern: "*claude*" },
		{ provider: "opencode", modelPattern: "*" },
		{ provider: "cursor-acp", model: "grok-4.7" },
		{ provider: "github-copilot", modelPattern: "*" },
	],
	exclude: [],
	cooldownSeconds: 300,
	quota: {
		enabled: true,
		cacheSeconds: 60,
		timeoutMs: 2500,
		overrides: {},
	},
	log: "~/.pi/agent/multipass-router.log",
};

/** Reused from pi-multi-pass (`multi-sub.ts`) to recognize 429 / rate limit / overload / quota errors. */
export const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
	/usage.?limit/i,
	/rate.?limit/i,
	/limit.*reached/i,
	/too many requests/i,
	/overloaded/i,
	/capacity/i,
	/429/,
	/quota/i,
];

const VIRTUAL_PROVIDER = "multipass";
const VIRTUAL_ID = "auto";
const VIRTUAL_API = "pi-virtual";
const EXTENDED_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

// Quota probe endpoints & headers adapted from pi-multi-pass (`multi-sub.ts`).
const ANTHROPIC_USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";
const DEFAULT_CODEX_USAGE_BASE_URL = "https://chatgpt.com/backend-api";
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const GOOGLE_GEMINI_QUOTA_ENDPOINT =
	"https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";
const GOOGLE_ANTIGRAVITY_QUOTA_ENDPOINTS = [
	"https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:fetchAvailableModels",
	"https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
] as const;
const GOOGLE_GEMINI_HEADERS = {
	"User-Agent": "google-api-nodejs-client/9.15.1",
	"X-Goog-Api-Client": "gl-node/22.17.0",
};
const GOOGLE_ANTIGRAVITY_HEADERS = {
	"User-Agent": "antigravity/1.11.9 windows/amd64",
	"X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
	"Client-Metadata": JSON.stringify({
		ideType: "IDE_UNSPECIFIED",
		platform: "PLATFORM_UNSPECIFIED",
		pluginType: "GEMINI",
	}),
};
const GOOGLE_ANTIGRAVITY_HIDDEN_MODELS = new Set(["tab_flash_lite_preview"]);

interface StoredAuthEntry {
	type?: string;
	access?: string;
	refresh?: string;
	expires?: number;
	accountId?: string;
	projectId?: string;
	key?: string;
	[key: string]: unknown;
}

const memoryQuotaCache = new Map<string, { remainingPercent?: number; checkedAt: number }>();

export function clearQuotaCache(): void {
	memoryQuotaCache.clear();
}

export function modelKey(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export function isVirtualCatalogModel(model: Pick<Model<Api>, "api" | "provider">): boolean {
	return model.api === VIRTUAL_API || model.provider === VIRTUAL_PROVIDER;
}

export function isChatCatalogModel(model: Model<Api>): boolean {
	if (isVirtualCatalogModel(model)) return false;
	const typed = model as Model<Api> & { type?: string };
	if (typed.type && typed.type !== "chat") return false;
	// Guard against classifier models if any leak into catalog snapshots.
	if (model.id === "microsoft-decision-1" || /-decisions$/i.test(model.id)) return false;
	return true;
}

export function isRateLimitError(errorMessage: string | undefined): boolean {
	if (!errorMessage) return false;
	return RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

export function matchesPattern(value: string, pattern: string): boolean {
	const escaped = pattern
		.trim()
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "i").test(value);
}

export function parseExcludeList(
	configExclude: readonly string[] = [],
	envValue: string | undefined = process.env.MULTIPASS_ROUTER_EXCLUDE,
): string[] {
	// Note: Inside a Pi subagent child, `PI_MODEL` and `PI_PROVIDER` name the
	// child's *selected* model (here `multipass/auto`), NOT the orchestrator's
	// physical model. Never rely on `PI_MODEL` / `PI_PROVIDER` alone to detect
	// the orchestrator; rely on explicit `config.exclude` and `MULTIPASS_ROUTER_EXCLUDE`.
	const fromEnv = (envValue ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const merged = [...configExclude.map((s) => s.trim()).filter(Boolean), ...fromEnv];
	return [...new Set(merged)];
}

export function isModelExcluded(
	model: Pick<Model<Api>, "provider" | "id">,
	excludes: readonly string[],
): boolean {
	if (model.provider === VIRTUAL_PROVIDER) return true;
	const full = modelKey(model);
	for (const rawRule of excludes) {
		const rule = rawRule.trim();
		if (!rule) continue;
		if (rule.includes("/")) {
			if (matchesPattern(full, rule)) return true;
		} else {
			if (matchesPattern(model.provider, rule) || matchesPattern(model.id, rule)) return true;
		}
	}
	return false;
}

export function getSupportedModelThinkingLevels(model: Model<Api>): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];
	return EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function clampModelThinkingLevel(
	model: Model<Api>,
	requested: ModelThinkingLevel | undefined,
): ModelThinkingLevel {
	const available = getSupportedModelThinkingLevels(model);
	const level = requested ?? "off";
	if (available.includes(level)) return level;
	const idx = EXTENDED_THINKING_LEVELS.indexOf(level);
	if (idx === -1) return available[0] ?? "off";
	// Match pi-ai clampThinkingLevel: search upward first so e.g. `minimal`
	// moves up to `low` instead of dropping to `off`, then search downward
	// so `xhigh`/`max` step down to `high`.
	for (let i = idx; i < EXTENDED_THINKING_LEVELS.length; i++) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (available.includes(candidate)) return candidate;
	}
	for (let i = idx - 1; i >= 0; i--) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (available.includes(candidate)) return candidate;
	}
	return available[0] ?? "off";
}

function expandHome(filePath: string): string {
	if (filePath === "~") return homedir();
	if (filePath.startsWith("~/")) return join(homedir(), filePath.slice(2));
	return filePath;
}

export function resolveConfig(raw?: Partial<MultipassRouterConfig> | null): MultipassRouterConfig {
	const chain =
		Array.isArray(raw?.chain) && raw.chain.length > 0
			? raw.chain.filter(
					(entry): entry is ChainEntry =>
						Boolean(entry && typeof entry.provider === "string" && entry.provider.trim().length > 0),
				)
			: DEFAULT_CONFIG.chain;
	const exclude = Array.isArray(raw?.exclude)
		? raw.exclude.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		: DEFAULT_CONFIG.exclude;
	const cooldownSeconds =
		typeof raw?.cooldownSeconds === "number" && Number.isFinite(raw.cooldownSeconds) && raw.cooldownSeconds >= 0
			? raw.cooldownSeconds
			: DEFAULT_CONFIG.cooldownSeconds;
	const rawQuota = raw?.quota;
	const quota: QuotaSettings = {
		enabled: typeof rawQuota?.enabled === "boolean" ? rawQuota.enabled : DEFAULT_CONFIG.quota.enabled,
		cacheSeconds:
			typeof rawQuota?.cacheSeconds === "number" &&
			Number.isFinite(rawQuota.cacheSeconds) &&
			rawQuota.cacheSeconds >= 0
				? rawQuota.cacheSeconds
				: DEFAULT_CONFIG.quota.cacheSeconds,
		timeoutMs:
			typeof rawQuota?.timeoutMs === "number" &&
			Number.isFinite(rawQuota.timeoutMs) &&
			rawQuota.timeoutMs > 0
				? rawQuota.timeoutMs
				: DEFAULT_CONFIG.quota.timeoutMs,
		overrides:
			rawQuota?.overrides && typeof rawQuota.overrides === "object" && !Array.isArray(rawQuota.overrides)
				? rawQuota.overrides
				: {},
	};
	const log =
		raw?.log === false
			? false
			: typeof raw?.log === "string" && raw.log.trim().length > 0
				? raw.log.trim()
				: DEFAULT_CONFIG.log;

	return {
		chain: chain.length > 0 ? chain : DEFAULT_CONFIG.chain,
		exclude,
		cooldownSeconds,
		quota,
		log,
	};
}

export function loadConfigFile(): MultipassRouterConfig {
	const configPath = process.env.MULTIPASS_ROUTER_CONFIG
		? expandHome(process.env.MULTIPASS_ROUTER_CONFIG)
		: join(resolveAgentDir(), "multipass-router.json");
	try {
		if (!existsSync(configPath)) return resolveConfig(null);
		const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<MultipassRouterConfig>;
		return resolveConfig(parsed);
	} catch {
		return resolveConfig(null);
	}
}

/** Deterministic ranking within a single pattern-matched chain entry. */
function scorePatternMatch(model: Model<Api>): number {
	const id = model.id.toLowerCase();
	let score = 0;

	// Prefer flagship/primary models over free/mini/nano/lite tiers.
	if (/-free$|free$|\bmini\b|\bnano\b|flash-lite/i.test(id)) score -= 50;
	if (/flash/i.test(id)) score -= 10;

	// Provider-aware flagship ordering.
	if (id.includes("claude-opus-5")) score += 45;
	else if (id.includes("claude-sonnet-5")) score += 44;
	else if (id.includes("claude-sonnet-4-6") || id.includes("claude-sonnet-4.6")) score += 42;
	else if (id.includes("claude-opus-4")) score += 40;
	else if (id.includes("claude-sonnet-4")) score += 39;
	else if (id.includes("claude-")) score += 30;

	if (id.startsWith("gpt-6.2-sol")) score += 48;
	else if (id.startsWith("gpt-6.2")) score += 46;
	else if (id.startsWith("gpt-6.1-sol")) score += 44;
	else if (id.startsWith("gpt-6.1")) score += 42;
	else if (id.startsWith("gpt-6-sol")) score += 40;
	else if (id.startsWith("gpt-6-luna")) score += 38;
	else if (id.startsWith("gpt-6")) score += 36;
	else if (id.startsWith("gpt-5.6-sol")) score += 34;
	else if (id.startsWith("gpt-5.6-luna")) score += 32;
	else if (id.startsWith("gpt-5.6")) score += 30;

	if (id === "gemini-4-hydrogen") score += 48;
	else if (id.startsWith("gemini-4")) score += 44;
	else if (id.startsWith("gemini-3.1-pro")) score += 40;
	else if (id.startsWith("gemini-3.8-flash")) score += 35;

	if (id === "grok-4.7") score += 45;
	else if (id === "deepseek-v4-pro" || id === "glm-5.3" || id === "kimi-k3.1-pro") score += 34;
	else if (id === "big-pickle" || id === "beam-free") score += 10;

	if (model.reasoning) score += 5;
	return score;
}

export function resolveChainCandidates(
	chain: readonly ChainEntry[],
	availableModels: readonly Model<Api>[],
	excludes: readonly string[],
	options?: { includeExcluded?: boolean },
): Model<Api>[] {
	const result: Model<Api>[] = [];
	const seen = new Set<string>();
	const includeExcluded = options?.includeExcluded ?? false;

	for (const entry of chain) {
		const providerModels = availableModels.filter(
			(m) =>
				m.provider === entry.provider &&
				isChatCatalogModel(m) &&
				(includeExcluded || !isModelExcluded(m, excludes)),
		);
		if (providerModels.length === 0) continue;

		let matched: Model<Api>[];
		if (entry.model) {
			matched = providerModels.filter((m) => m.id === entry.model);
		} else {
			const pattern = entry.modelPattern?.trim() || "*";
			matched = providerModels.filter((m) => matchesPattern(m.id, pattern));
			matched.sort((a, b) => scorePatternMatch(b) - scorePatternMatch(a) || a.id.localeCompare(b.id));
		}

		for (const candidate of matched) {
			const key = modelKey(candidate);
			if (seen.has(key)) continue;
			seen.add(key);
			result.push(candidate);
			// One representative physical model per chain slot prevents retrying
			// ten models of the same rate-limited provider before failing over.
			break;
		}
	}

	return result;
}

export function rankModelsByQuota(
	candidates: readonly Model<Api>[],
	quotaByProvider: ReadonlyMap<string, number | undefined>,
): Model<Api>[] {
	if (candidates.length <= 1) return [...candidates];

	const probed: Array<{ model: Model<Api>; chainIdx: number; quota: number }> = [];

	candidates.forEach((model, chainIdx) => {
		const remaining = quotaByProvider.get(model.provider);
		if (typeof remaining === "number" && Number.isFinite(remaining)) {
			probed.push({ model, chainIdx, quota: remaining });
		}
	});

	if (probed.length <= 1) {
		return [...candidates];
	}

	probed.sort((a, b) => b.quota - a.quota || a.chainIdx - b.chainIdx);

	let probedCursor = 0;
	return candidates.map((candidate) => {
		const remaining = quotaByProvider.get(candidate.provider);
		if (typeof remaining === "number" && Number.isFinite(remaining)) {
			return probed[probedCursor++]!.model;
		}
		return candidate;
	});
}

// ============================================================================
// Best-effort quota probes (adapted from pi-multi-pass/extensions/multi-sub.ts)
// ============================================================================

function getRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function parseAnthropicUsageSnapshot(data: unknown): number | undefined {
	const raw = getRecord(data);
	if (!raw) return undefined;
	const values: number[] = [];
	for (const key of ["five_hour", "seven_day"]) {
		const win = getRecord(raw[key]);
		if (win && typeof win.utilization === "number" && Number.isFinite(win.utilization)) {
			values.push(Math.max(0, Math.min(100, 100 - win.utilization)));
		}
	}
	if (Array.isArray(raw.limits)) {
		for (const item of raw.limits) {
			const limit = getRecord(item);
			if (limit?.kind === "weekly_scoped" && typeof limit.percent === "number" && Number.isFinite(limit.percent)) {
				values.push(Math.max(0, Math.min(100, 100 - limit.percent)));
			}
		}
	}
	return values.length > 0 ? Math.min(...values) : undefined;
}

function getCodexAccountId(accessToken: string, storedAccountId?: string): string | undefined {
	if (typeof storedAccountId === "string" && storedAccountId.length > 0) return storedAccountId;
	try {
		const parts = accessToken.split(".");
		if (parts.length < 2) return undefined;
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
		const authClaim = getRecord(payload[OPENAI_AUTH_CLAIM]);
		return typeof authClaim?.chatgpt_account_id === "string" ? authClaim.chatgpt_account_id : undefined;
	} catch {
		return undefined;
	}
}

export function parseCodexUsageSnapshot(data: unknown): number | undefined {
	const raw = getRecord(data);
	const rateLimit = getRecord(raw?.rate_limit);
	if (!rateLimit) return undefined;
	const values: number[] = [];
	for (const key of ["primary_window", "secondary_window"]) {
		const win = getRecord(rateLimit[key]);
		if (win && typeof win.used_percent === "number" && Number.isFinite(win.used_percent)) {
			values.push(Math.max(0, Math.min(100, 100 - win.used_percent)));
		}
	}
	return values.length > 0 ? Math.min(...values) : undefined;
}

export function parseGoogleGeminiQuotaSnapshot(data: unknown): number | undefined {
	const raw = getRecord(data);
	const buckets = Array.isArray(raw?.buckets) ? raw.buckets : [];
	const values: number[] = [];
	for (const bucketValue of buckets) {
		const bucket = getRecord(bucketValue);
		if (typeof bucket?.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)) {
			values.push(Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100))));
		}
	}
	return values.length > 0 ? Math.min(...values) : undefined;
}

export function parseGoogleAntigravityQuotaSnapshot(data: unknown): number | undefined {
	const raw = getRecord(data);
	const rawModels = getRecord(raw?.models);
	if (!rawModels) return undefined;
	const values: number[] = [];
	for (const [modelKeyName, modelValue] of Object.entries(rawModels)) {
		const model = getRecord(modelValue);
		if (!model || model.isInternal === true) continue;
		if (GOOGLE_ANTIGRAVITY_HIDDEN_MODELS.has(modelKeyName.toLowerCase())) continue;
		const quotaInfo = getRecord(model.quotaInfo);
		if (typeof quotaInfo?.remainingFraction === "number" && Number.isFinite(quotaInfo.remainingFraction)) {
			values.push(Math.max(0, Math.min(100, Math.round(quotaInfo.remainingFraction * 100))));
		}
	}
	return values.length > 0 ? Math.min(...values) : undefined;
}

function readAuthEntry(provider: string): StoredAuthEntry | undefined {
	try {
		const authPath = join(resolveAgentDir(), "auth.json");
		if (!existsSync(authPath)) return undefined;
		const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, StoredAuthEntry>;
		return parsed?.[provider];
	} catch {
		return undefined;
	}
}

function probeFamilyForProvider(
	provider: string,
): "anthropic" | "codex" | "google-antigravity" | "google-gemini-cli" | undefined {
	if (provider === "anthropic" || /^anthropic-\d+$/.test(provider)) return "anthropic";
	if (
		provider === "openai-codex" ||
		/^openai-codex-\d+$/.test(provider) ||
		provider === "openai" ||
		/^openai-\d+$/.test(provider)
	) {
		return "codex";
	}
	if (provider === "google-antigravity" || /^google-antigravity-\d+$/.test(provider) || provider === "antigravity-acp") {
		return "google-antigravity";
	}
	if (provider === "google-gemini-cli" || /^google-gemini-cli-\d+$/.test(provider)) {
		return "google-gemini-cli";
	}
	return undefined;
}

function combinedAbortSignal(timeoutMs: number, requestSignal?: AbortSignal): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	if (!requestSignal) return timeoutSignal;
	if (typeof AbortSignal.any === "function") {
		return AbortSignal.any([requestSignal, timeoutSignal]);
	}
	return timeoutSignal;
}

async function fetchProviderQuotaPercent(
	provider: string,
	timeoutMs: number,
	requestSignal?: AbortSignal,
): Promise<number | undefined> {
	const family = probeFamilyForProvider(provider);
	if (!family) return undefined;

	// `antigravity-acp` stores a marker (`antigravity-acp-...`) in auth.json rather than a
	// Google OAuth access token; fall back to `google-antigravity` in auth.json if present.
	let auth = readAuthEntry(provider);
	if (
		provider === "antigravity-acp" &&
		(!auth || typeof auth.access !== "string" || auth.access.startsWith("antigravity-acp-"))
	) {
		auth = readAuthEntry("google-antigravity");
	}
	if (!auth || auth.type !== "oauth" || typeof auth.access !== "string" || auth.access.length === 0) {
		return undefined;
	}
	if (typeof auth.expires === "number" && auth.expires <= Date.now() + 30_000) {
		return undefined;
	}

	const signal = combinedAbortSignal(timeoutMs, requestSignal);

	if (family === "anthropic") {
		const res = await fetch(ANTHROPIC_USAGE_ENDPOINT, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${auth.access}`,
				"anthropic-beta": ANTHROPIC_OAUTH_BETA,
				Accept: "application/json",
			},
			signal,
		});
		if (!res.ok) return undefined;
		return parseAnthropicUsageSnapshot(await res.json());
	}

	if (family === "codex") {
		const accountId = getCodexAccountId(auth.access, auth.accountId);
		if (provider.startsWith("openai") && !provider.startsWith("openai-codex") && !accountId) {
			return undefined;
		}
		const baseUrl = (process.env.CHATGPT_BASE_URL || DEFAULT_CODEX_USAGE_BASE_URL).replace(/\/+$/, "");
		const headers: Record<string, string> = {
			Authorization: `Bearer ${auth.access}`,
			Accept: "application/json",
			"User-Agent": "multipass-router",
		};
		if (accountId) headers["chatgpt-account-id"] = accountId;
		const res = await fetch(`${baseUrl}/wham/usage`, { method: "GET", headers, signal });
		if (!res.ok) return undefined;
		return parseCodexUsageSnapshot(await res.json());
	}

	if (family === "google-gemini-cli") {
		const res = await fetch(GOOGLE_GEMINI_QUOTA_ENDPOINT, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${auth.access}`,
				Accept: "application/json",
				"Content-Type": "application/json",
				...GOOGLE_GEMINI_HEADERS,
			},
			body: "{}",
			signal,
		});
		if (!res.ok) return undefined;
		return parseGoogleGeminiQuotaSnapshot(await res.json());
	}

	if (family === "google-antigravity") {
		if (auth.access.startsWith("antigravity-acp-")) return undefined;
		const projectId =
			typeof auth.projectId === "string" && auth.projectId.length > 0
				? auth.projectId
				: process.env.GOOGLE_ANTIGRAVITY_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;
		for (const endpoint of GOOGLE_ANTIGRAVITY_QUOTA_ENDPOINTS) {
			try {
				const res = await fetch(endpoint, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${auth.access}`,
						Accept: "application/json",
						"Content-Type": "application/json",
						...GOOGLE_ANTIGRAVITY_HEADERS,
					},
					body: JSON.stringify(projectId ? { project: projectId } : {}),
					signal,
				});
				if (res.ok) {
					return parseGoogleAntigravityQuotaSnapshot(await res.json());
				}
			} catch {
				// Try next endpoint.
			}
		}
	}

	return undefined;
}

async function probeQuotasForProviders(
	providers: readonly string[],
	quotaConfig: QuotaSettings,
	branchQuota: Record<string, QuotaSnapshotEntry> | undefined,
	nowMs: number,
	requestSignal?: AbortSignal,
): Promise<{
	quotaByProvider: Map<string, number | undefined>;
	nextBranchQuota: Record<string, QuotaSnapshotEntry> | undefined;
	branchQuotaChanged: boolean;
}> {
	const quotaByProvider = new Map<string, number | undefined>();
	if (!quotaConfig.enabled) {
		return { quotaByProvider, nextBranchQuota: branchQuota, branchQuotaChanged: false };
	}

	const uniqueProviders = [...new Set(providers)].filter((p) => probeFamilyForProvider(p) !== undefined);
	if (uniqueProviders.length === 0) {
		return { quotaByProvider, nextBranchQuota: branchQuota, branchQuotaChanged: false };
	}

	const updatedSnapshot: Record<string, QuotaSnapshotEntry> = { ...(branchQuota ?? {}) };
	let changed = false;

	await Promise.all(
		uniqueProviders.map(async (provider) => {
			const override = quotaConfig.overrides?.[provider];
			const enabled = override?.enabled ?? quotaConfig.enabled;
			if (!enabled) return;

			const cacheSeconds = override?.cacheSeconds ?? quotaConfig.cacheSeconds;
			const timeoutMs = override?.timeoutMs ?? quotaConfig.timeoutMs;
			const cacheMs = cacheSeconds * 1000;

			const memCached = memoryQuotaCache.get(provider);
			if (memCached && nowMs - memCached.checkedAt < cacheMs) {
				quotaByProvider.set(provider, memCached.remainingPercent);
				return;
			}

			const branchCached = branchQuota?.[provider];
			if (branchCached && nowMs - branchCached.checkedAt < cacheMs) {
				quotaByProvider.set(provider, branchCached.remainingPercent);
				memoryQuotaCache.set(provider, branchCached);
				return;
			}

			try {
				const remaining = await fetchProviderQuotaPercent(provider, timeoutMs, requestSignal);
				memoryQuotaCache.set(provider, { remainingPercent: remaining, checkedAt: nowMs });
				if (typeof remaining === "number" && Number.isFinite(remaining)) {
					quotaByProvider.set(provider, remaining);
					updatedSnapshot[provider] = { remainingPercent: remaining, checkedAt: nowMs };
					changed = true;
				}
			} catch {
				// Best-effort: never fail routing when a probe errors or times out.
				memoryQuotaCache.set(provider, { remainingPercent: undefined, checkedAt: nowMs });
			}
		}),
	);

	return {
		quotaByProvider,
		nextBranchQuota: changed ? updatedSnapshot : branchQuota,
		branchQuotaChanged: changed,
	};
}

// ============================================================================
// Pure routing decision function (unit-tested directly)
// ============================================================================

export interface RouteDecisionInput {
	reason: ModelRouteRequest["reason"];
	requestedThinkingLevel: ModelThinkingLevel;
	previous?: ModelRouteRequest["previous"];
	failed?: ModelRouteRequest["failed"];
	state?: MultipassRouteState;
	availableModels: readonly Model<Api>[];
	hasAuth?: (model: Model<Api>) => boolean;
	config: MultipassRouterConfig;
	envExclude?: string;
	quotaByProvider?: ReadonlyMap<string, number | undefined>;
	nextBranchQuota?: Record<string, QuotaSnapshotEntry>;
	branchQuotaChanged?: boolean;
	nowMs?: number;
}

function pruneCooldowns(
	cooldowns: Record<string, number> | undefined,
	nowMs: number,
): { active: Record<string, number>; pruned: boolean } {
	if (!cooldowns) return { active: {}, pruned: false };
	const active: Record<string, number> = {};
	let pruned = false;
	for (const [key, expiresAt] of Object.entries(cooldowns)) {
		if (typeof expiresAt === "number" && expiresAt > nowMs) {
			active[key] = expiresAt;
		} else {
			pruned = true;
		}
	}
	return { active, pruned };
}

function isUsablePhysicalModel(
	model: Model<Api> | undefined,
	hasAuth: (model: Model<Api>) => boolean,
): model is Model<Api> {
	return Boolean(model && isChatCatalogModel(model) && hasAuth(model));
}

export function selectMultipassRoute(input: RouteDecisionInput): ModelRoute<MultipassRouteState> {
	const nowMs = input.nowMs ?? Date.now();
	const hasAuth = input.hasAuth ?? (() => true);
	const excludes = parseExcludeList(input.config.exclude, input.envExclude);
	const { active: activeCooldowns, pruned: cooldownsPruned } = pruneCooldowns(input.state?.cooldowns, nowMs);

	const usableAvailable = input.availableModels.filter((m) => isUsablePhysicalModel(m, hasAuth));

	// Rule 4: Sticky continuation — preserve previous physical model & thinking level.
	if (
		input.reason === "continuation" &&
		isUsablePhysicalModel(input.previous?.model, hasAuth) &&
		!isModelExcluded(input.previous.model, excludes)
	) {
		return {
			model: input.previous.model,
			thinkingLevel: clampModelThinkingLevel(
				input.previous.model,
				input.previous.thinkingLevel ?? input.requestedThinkingLevel,
			),
			state: input.state,
		};
	}

	// Rule 4: Sticky retry unless failed message indicates 429 / rate limit / overload / quota.
	let cooldownsUpdated = cooldownsPruned;
	let failedKeyToSkip: string | undefined;
	if (input.reason === "retry" && input.failed) {
		const failedModel = input.failed.model;
		const errorMessage = input.failed.message?.errorMessage;
		if (!isRateLimitError(errorMessage)) {
			if (isUsablePhysicalModel(failedModel, hasAuth) && !isModelExcluded(failedModel, excludes)) {
				return {
					model: failedModel,
					thinkingLevel: clampModelThinkingLevel(
						failedModel,
						input.failed.thinkingLevel ?? input.requestedThinkingLevel,
					),
					state: input.state,
				};
			}
		} else if (failedModel) {
			failedKeyToSkip = modelKey(failedModel);
			const cooldownMs = Math.max(0, input.config.cooldownSeconds) * 1000;
			if (cooldownMs > 0) {
				activeCooldowns[failedKeyToSkip] = nowMs + cooldownMs;
				cooldownsUpdated = true;
			}
		}
	}

	// Resolve chain candidates against credentialed, non-excluded catalog models.
	const chainCandidates = resolveChainCandidates(input.config.chain, usableAvailable, excludes);
	const nonCooledCandidates = chainCandidates.filter((m) => {
		const key = modelKey(m);
		if (failedKeyToSkip && key === failedKeyToSkip) return false;
		const expiresAt = activeCooldowns[key];
		return typeof expiresAt !== "number" || expiresAt <= nowMs;
	});

	const quotaMap = input.quotaByProvider ?? new Map<string, number | undefined>();
	const rankedCandidates = rankModelsByQuota(nonCooledCandidates, quotaMap);

	// Rule 5: Preserve `request.state` reference when nothing changed, unless `direct`.
	const buildNextState = (): MultipassRouteState | undefined => {
		if (input.reason === "direct") return undefined;
		const quotaChanged = Boolean(input.branchQuotaChanged);
		if (!cooldownsUpdated && !quotaChanged) return input.state;
		const next: MultipassRouteState = {};
		if (Object.keys(activeCooldowns).length > 0) {
			next.cooldowns = activeCooldowns;
		}
		const quotaToKeep = input.nextBranchQuota ?? input.state?.quota;
		if (quotaToKeep && Object.keys(quotaToKeep).length > 0) {
			next.quota = quotaToKeep;
		}
		return next;
	};

	const chosen = rankedCandidates[0];
	if (chosen) {
		return {
			model: chosen,
			thinkingLevel: clampModelThinkingLevel(chosen, input.requestedThinkingLevel),
			state: buildNextState(),
		};
	}

	// Rule 6: No candidate qualifies — fall back to `request.previous` (physical, credentialed, non-excluded),
	// then to the first credentialed non-excluded chain entry, and only then throw a single-line error.
	if (
		isUsablePhysicalModel(input.previous?.model, hasAuth) &&
		!isModelExcluded(input.previous.model, excludes)
	) {
		return {
			model: input.previous.model,
			thinkingLevel: clampModelThinkingLevel(
				input.previous.model,
				input.previous.thinkingLevel ?? input.requestedThinkingLevel,
			),
			state: buildNextState(),
		};
	}

	if (chainCandidates.length > 0) {
		const fallback = chainCandidates[0];
		return {
			model: fallback,
			thinkingLevel: clampModelThinkingLevel(fallback, input.requestedThinkingLevel),
			state: buildNextState(),
		};
	}

	throw new Error("multipass/auto: no credentialed non-excluded physical model available in chain");
}

function writeRouteLog(
	logSetting: string | false,
	payload: Record<string, unknown>,
): void {
	if (!logSetting) return;
	try {
		const targetPath = expandHome(logSetting);
		mkdirSync(dirname(targetPath), { recursive: true });
		appendFileSync(targetPath, `${JSON.stringify(payload)}\n`, "utf8");
	} catch {
		// Never fail routing because of logging.
	}
}

export default function (pi: ExtensionAPI): void {
	pi.registerVirtualModel<MultipassRouteState>({
		provider: VIRTUAL_PROVIDER,
		id: VIRTUAL_ID,
		name: "Multipass Auto",
		// Chain providers (openai-codex, github-copilot, anthropic, antigravity-acp, cursor-acp)
		// collectively span off..max; route() clamps to what the chosen physical model supports.
		thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		// Conservative pre-response baseline across chain models; Pi switches to the
		// routed physical model's actual limits after the first response.
		contextWindow: 200_000,
		maxTokens: 64_000,
		input: ["text", "image"],
		async route(
			request: ModelRouteRequest<MultipassRouteState>,
			ctx: ExtensionContext,
		): Promise<ModelRoute<MultipassRouteState>> {
			const config = loadConfigFile();
			const registry = ctx.modelRegistry;
			const availableModels = registry.getAvailable();
			const hasAuth = (model: Model<Api>): boolean => {
				if (isVirtualCatalogModel(model)) return false;
				try {
					return registry.hasConfiguredAuth(model);
				} catch {
					return false;
				}
			};
			const nowMs = Date.now();

			try {
				const excludes = parseExcludeList(config.exclude);
				const usableAvailable = availableModels.filter((m) => isUsablePhysicalModel(m, hasAuth));
				const chainCandidates = resolveChainCandidates(config.chain, usableAvailable, excludes);

				// Probe quotas only when routing needs to rank candidates (skip on sticky continuation).
				const needsQuotaProbe =
					request.reason !== "continuation" &&
					!(request.reason === "retry" && request.failed && !isRateLimitError(request.failed.message?.errorMessage));

				const probeResult = needsQuotaProbe
					? await probeQuotasForProviders(
							chainCandidates.map((m) => m.provider),
							config.quota,
							request.state?.quota,
							nowMs,
							request.signal,
						)
					: {
							quotaByProvider: new Map<string, number | undefined>(),
							nextBranchQuota: request.state?.quota,
							branchQuotaChanged: false,
						};

				const route = selectMultipassRoute({
					reason: request.reason,
					requestedThinkingLevel: request.thinkingLevel,
					previous: request.previous,
					failed: request.failed,
					state: request.state,
					availableModels: usableAvailable,
					hasAuth,
					config,
					quotaByProvider: probeResult.quotaByProvider,
					nextBranchQuota: probeResult.nextBranchQuota,
					branchQuotaChanged: probeResult.branchQuotaChanged,
					nowMs,
				});

				writeRouteLog(config.log, {
					ts: new Date(nowMs).toISOString(),
					reason: request.reason,
					requestedThinkingLevel: request.thinkingLevel,
					routed: modelKey(route.model),
					thinkingLevel: route.thinkingLevel,
					cooldownCount: Object.keys(route.state?.cooldowns ?? {}).length,
					quota: Object.fromEntries(probeResult.quotaByProvider.entries()),
				});

				return route;
			} catch (err) {
				// Rule 6 safety net: try previous, then first credentialed chain entry,
				// before surfacing a single-line error.
				const excludes = parseExcludeList(config.exclude);
				const usableAvailable = availableModels.filter((m) => isUsablePhysicalModel(m, hasAuth));
				if (
					isUsablePhysicalModel(request.previous?.model, hasAuth) &&
					!isModelExcluded(request.previous.model, excludes)
				) {
					return {
						model: request.previous.model,
						thinkingLevel: clampModelThinkingLevel(
							request.previous.model,
							request.previous.thinkingLevel ?? request.thinkingLevel,
						),
						state: request.state,
					};
				}
				const fallback = resolveChainCandidates(config.chain, usableAvailable, excludes)[0];
				if (fallback) {
					return {
						model: fallback,
						thinkingLevel: clampModelThinkingLevel(fallback, request.thinkingLevel),
						state: request.state,
					};
				}
				const message = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]+/g, " ").trim();
				throw new Error(message || "multipass/auto: routing failed");
			}
		},
	});
}
