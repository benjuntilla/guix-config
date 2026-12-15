/**
 * Suggested replies: after each reply, a few likely next messages appear above the input.
 * In the empty input, a digit sends that option, Shift+digit puts it in the input to edit, Esc dismisses. Adapted from pi-next-prompt (MIT,
 * Thomas van Dongen): the request replays the conversation exactly as Pi last sent it, on the
 * model that answered and at the session's thinking level, so it reuses the prompt cache.
 * It wraps the current editor instead of replacing it. The options always sit right above the input: when another
 * extension sets a widget there, which Pi adds at the bottom, they are set again below it.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeContext } from "@earendil-works/pi-ai";
import { convertToLlm, CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, parseKey, truncateToWidth } from "@earendil-works/pi-tui";

const MAX = 3;
const KEY = "suggested-replies";
// Kept on Pi's ui object, which every extension shares: the current instance's re-pin, so /reload replaces it
const PIN = Symbol.for("suggested-replies.pin");
const MAX_LENGTH = 100;
const PROMPT = `[Suggestion mode] Predict what the user will type next in this conversation. Give up to ${MAX} different options, most likely first, each written the way they would: a short instruction, question or reply in their language and tone, under 12 words. Good options are the obvious next steps, such as approving something you proposed, answering your question, or asking for the likely follow-up. Reply with only a JSON array of strings. If there is no obvious next step, reply with [].`;

export function parseSuggestions(text: string): string[] {
	let items: unknown;
	try {
		items = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
	} catch {
		return [];
	}
	if (!Array.isArray(items)) return [];
	const seen = new Set<string>();
	return items
		.filter((s): s is string => typeof s === "string")
		.map((s) => s.trim().replace(/^["'`]|["'`]$/g, ""))
		.filter((s) => s && !s.includes("\n") && s.length <= MAX_LENGTH && !/^none\.?$/i.test(s))
		.filter((s) => !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()))
		.slice(0, MAX);
}

// Shift+digit arrives as the shifted symbol on a US layout, or as shift+N with the kitty protocol
const SHIFTED = ")!@#$%^&*(";
export function pickKey(data: string): { index: number; send: boolean } | undefined {
	if (/^[1-9]$/.test(data)) return { index: Number(data) - 1, send: true };
	const key = parseKey(data) ?? data;
	const shifted = SHIFTED.indexOf(key);
	if (shifted >= 1) return { index: shifted - 1, send: false };
	const match = /^shift\+([1-9])$/.exec(key);
	return match ? { index: Number(match[1]) - 1, send: false } : undefined;
}

export default function (pi: ExtensionAPI) {
	let suggestions: string[] = [];
	let lastRequest: AgentMessage[] = [];
	let pending: AbortController | undefined;
	let ui: { setWidget(key: string, content: any, options?: any): void } | undefined;

	// A blank line above, accent numbers, the options at full strength and the keys dimmed below them
	const widget = (items: string[]) => (_tui: unknown, theme: any) => ({
		invalidate() {},
		render: (width: number) =>
			[
				"",
				...items.map((s, i) => ` ${theme.fg("accent", theme.bold(String(i + 1)))}  ${s}`),
				theme.fg("dim", "    1-9 send   ⇧1-9 edit   esc dismiss"),
			].map((line) => truncateToWidth(line, width, "…")),
	});
	const show = (items: string[]) => {
		suggestions = items;
		ui?.setWidget(KEY, items.length ? widget(items) : undefined, { placement: "aboveEditor" });
	};
	const clear = () => {
		pending?.abort();
		pending = undefined;
		if (suggestions.length) show([]);
	};

	// The messages Pi last sent, so the request starts with the same prefix and hits the prompt cache
	pi.on("context_with_system", async (event) => {
		lastRequest = event.messages;
	});
	pi.on("agent_start", async () => clear());
	pi.on("session_tree", async () => clear());
	pi.on("session_shutdown", async () => {
		clear();
		ui = undefined;
	});

	pi.on("agent_end", async (event, ctx) => {
		const reply = event.messages.at(-1);
		if (ctx.mode !== "tui" || reply?.role !== "assistant" || reply.stopReason !== "stop") return;
		if (ctx.hasPendingMessages() || ctx.ui.getEditorText().trim()) return;
		// The model that actually answered: a virtual model such as multipass/auto could route elsewhere and miss the cache
		const model = ctx.modelRegistry.find(reply.provider, reply.model) ?? ctx.model;
		if (!model) return;
		const controller = new AbortController();
		pending = controller;
		const level = pi.getThinkingLevel();
		const ask: AgentMessage = { role: "user", content: [{ type: "text", text: PROMPT }], timestamp: Date.now() };
		// Not awaited: Pi keeps its working line up until every agent_end handler returns
		void (async () => {
			try {
				const answer = await ctx.modelRegistry
					.streamSimple(model, normalizeContext({ messages: convertToLlm([...lastRequest, reply, ask]) }), {
						// The session's thinking level, because changing it would miss the prompt cache
						reasoning: model.reasoning && level !== "off" ? level : undefined,
						maxTokens: 2000,
						sessionId: ctx.sessionManager.getSessionId(),
						signal: controller.signal,
					})
					.result();
				if (controller.signal.aborted || answer.stopReason !== "stop" || ctx.ui.getEditorText().trim()) return;
				show(parseSuggestions(answer.content.map((p) => (p.type === "text" ? p.text : "")).join("")));
			} catch {
				// Suggestions are optional, so failures stay quiet
			}
		})();
	});

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ui = ctx.ui;
		const shared = ctx.ui as any;
		if (!shared[PIN]) {
			const set = ctx.ui.setWidget.bind(ctx.ui);
			shared.setWidget = (key: string, content: any, options?: any) => {
				set(key, content, options);
				if (key !== KEY && content !== undefined && (options?.placement ?? "aboveEditor") === "aboveEditor") shared[PIN]?.(set);
			};
		}
		shared[PIN] = (set: (key: string, content: any, options?: any) => void) => {
			if (suggestions.length) set(KEY, widget(suggestions), { placement: "aboveEditor" });
		};
		const previous = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
			const handleInput = editor.handleInput.bind(editor);
			editor.handleInput = (data: string) => {
				if (suggestions.length && editor.getText() === "") {
					const key = pickKey(data);
					const pick = key && suggestions[key.index];
					if (pick) {
						show([]);
						editor.setText(pick);
						// Submit through the editor's own Enter, so Pi handles it exactly like a typed message
						if (key.send) handleInput("\r");
						return;
					}
					if (matchesKey(data, Key.escape)) return show([]);
				}
				handleInput(data);
				// Typing a message of your own replaces the options
				if (suggestions.length && editor.getText() !== "") show([]);
			};
			return editor;
		});
	});
}
