/**
 * One-line footer: provider icon, model and thinking level, subscription quota left, git branch,
 * context use, session cost, then other extensions' statuses. Adapted from pi-context-bar (MIT,
 * Thomas van Dongen). Edit ICONS to change a provider's symbol.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
// The router already probes quota with this machine's Pi logins (Anthropic and Codex OAuth).
import { fetchProviderQuotaPercent } from "./multipass-router.ts";

// Plain Unicode, so it renders in any font and on the Rex phone client.
export const ICONS: Record<string, string> = {
	anthropic: "✻", // Claude's starburst
	"openai-codex": "⬡",
	openai: "⬡",
	"gemini-app": "✦", // Gemini's sparkle
	google: "✦",
	"google-antigravity": "✦",
	"github-copilot": "◉",
	"github-copilot-auto": "◉",
	"cursor-acp": "⌖",
	xai: "𝕏",
	openrouter: "⇄",
	opencode: "⌬",
	"opencode-go": "⌬",
	multipass: "⇆",
};
// Multi-pass accounts are named like anthropic-2
export const iconFor = (provider = "") => ICONS[provider] ?? ICONS[provider.replace(/-\d+$/, "")] ?? "●";

const QUOTA_REFRESH_MS = 60_000;

const tokens = (n: number) => (n < 1000 ? `${n}` : n < 1e6 ? `${(n / 1e3).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`);

export default function (pi: ExtensionAPI, probe = fetchProviderQuotaPercent) {
	let redraw = () => {};
	pi.on("thinking_level_select", async () => redraw());
	pi.on("session_shutdown", async () => {
		redraw = () => {};
	});

	// Remaining percent of the tightest window, per provider; fetched in the background at most once a minute
	const quota = new Map<string, { left?: number; at: number }>();
	const quotaLeft = (provider: string) => {
		const seen = quota.get(provider);
		if (!seen || Date.now() - seen.at >= QUOTA_REFRESH_MS) {
			quota.set(provider, { left: seen?.left, at: Date.now() });
			probe(provider, 5000)
				.then((left) => quota.set(provider, { left, at: Date.now() }))
				.catch(() => {})
				.finally(() => redraw());
		}
		return seen?.left;
	};

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setFooter((tui, theme, footerData) => {
			redraw = () => tui.requestRender();
			const unsub = footerData.onBranchChange(() => tui.requestRender());
			return {
				dispose: unsub,
				invalidate() {},
				render(width: number): string[] {
					let cost = 0;
					let routed: { provider: string; model: string } | undefined;
					for (const e of ctx.sessionManager.getBranch()) {
						if (e.type !== "message" || e.message.role !== "assistant") continue;
						routed = e.message;
						// Codex is a subscription; its per-token prices would be misleading
						if (e.message.provider !== "openai-codex") cost += e.message.usage.cost.total;
					}

					const model = ctx.model;
					const thinking = model?.reasoning ? theme.fg("muted", ` · ${pi.getThinkingLevel()}`) : "";
					let modelSeg = theme.fg("accent", `${iconFor(model?.provider)} ${model?.provider ?? "?"}/${model?.id ?? "none"}`);
					// A virtual model such as multipass/auto: also show where the last reply went
					if (model && routed && routed.provider !== model.provider) {
						modelSeg += theme.fg("muted", ` → ${iconFor(routed.provider)} ${routed.model}`);
					}
					modelSeg += thinking;
					const left = quotaLeft(routed?.provider ?? model?.provider ?? "");
					if (left !== undefined) modelSeg += theme.fg("muted", ` · ${Math.round(left)}% left`);

					const branch = footerData.getGitBranch();
					const usage = ctx.getContextUsage();
					const used = usage?.tokens ?? 0;
					const window = usage?.contextWindow ?? model?.contextWindow ?? 0;
					const pct = usage?.percent ?? (window ? (used / window) * 100 : 0);
					const segments = [
						modelSeg,
						theme.fg("muted", branch ? `⎇ ${branch}` : "no git"),
						theme.fg("dim", `ctx ${tokens(used)}/${tokens(window)} ${Math.round(pct)}%`),
						cost > 0 ? theme.fg("muted", `$${cost.toFixed(3)}`) : undefined,
					];

					const sep = theme.fg("dim", " │ ");
					let out = segments.filter(Boolean).join(sep);
					// Other extensions' statuses, sorted by key, only when they fit whole
					for (const [, text] of [...footerData.getExtensionStatuses()].sort(([a], [b]) => a.localeCompare(b))) {
						const status = text.replace(/\s+/g, " ").trim();
						if (!status) continue;
						if (visibleWidth(out + sep + status) > width) break;
						out += sep + status;
					}
					return [truncateToWidth(out, width)];
				},
			};
		});
	});
}
