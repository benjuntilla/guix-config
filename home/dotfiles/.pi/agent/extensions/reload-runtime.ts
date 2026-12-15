/**
 * /ben-reload and the reload_runtime tool. A tool cannot reload mid-turn, so it
 * ends the turn and agent_settled dispatches the command, as in Pi's
 * reload-runtime example. Both refuse while in-process Tintinweb work would be
 * aborted by the reload. Typing Pi's own /reload runs /ben-reload instead.
 */

import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";

// Tintinweb aborts its in-process workers on session_shutdown, including reload.
// Check both lists: a workflow can be running between agents, and a finished
// agent may still have a tool unwinding or a completion waiting in the outbox.
type Activity = "busy" | "idle" | "unknown";
function checkActivity(pi: ExtensionAPI, kind: "agents" | "workflows"): Promise<Activity> {
	const channel = kind === "agents" ? "subagents:rpc:list" : "subagents:rpc:workflow_list";
	const requestId = randomUUID();
	return new Promise((resolve) => {
		const unsubscribe = pi.events.on(`${channel}:reply:${requestId}`, (raw) => {
			const reply = raw as { success?: boolean; data?: Record<string, unknown> } | undefined;
			const records = reply?.data?.[kind];
			if (reply?.success !== true || !Array.isArray(records)) return finish("unknown");
			for (const record of records) {
				// Separate worker processes survive reload; only in-process work blocks it.
				if (kind === "agents" && record?.isolatedProcess === true) continue;
				if (record?.settling || record?.notificationPending) return finish("busy");
				if (["queued", "running", "paused"].includes(record?.status)) return finish("busy");
				if (!["completed", "steered", "aborted", "stopped", "error", "failed", "killed"].includes(record?.status)) {
					return finish("unknown");
				}
			}
			finish("idle");
		});
		const timer = setTimeout(() => finish("unknown"), 500);
		function finish(result: Activity) {
			clearTimeout(timer);
			unsubscribe();
			resolve(result);
		}
		pi.events.emit(channel, { requestId });
	});
}

export default function (pi: ExtensionAPI) {
	let tintinwebReady = false;
	pi.events.on("subagents:ready", () => { tintinwebReady = true; });
	pi.on("session_shutdown", () => { tintinwebReady = false; });

	async function reloadBlocker(): Promise<string | undefined> {
		if (!tintinwebReady) return;
		const states = await Promise.all([checkActivity(pi, "agents"), checkActivity(pi, "workflows")]);
		if (states.includes("busy")) {
			return "Reload skipped: wait for subagents, workflows and their notifications to finish, then retry.";
		}
		if (states.includes("unknown")) return "Reload skipped: could not verify subagent and workflow status.";
	}

	pi.registerCommand("ben-reload", {
		description: "Reload extensions, skills, prompts, themes, and context files",
		handler: async (_args, ctx) => {
			// Recheck at dispatch: new work may have started since the tool call.
			const blocker = await reloadBlocker();
			if (blocker) return ctx.ui.notify(blocker, "warning");
			await ctx.reload();
		},
	});

	let reloadRequested = false;
	// Interactive sessions only: never offer the tool to subagent sessions.
	pi.on("session_start", (_event, ctx) => {
		reloadRequested = false;
		if (ctx.mode !== "tui") return;
		// Pi runs its built-in /reload before any extension command, so redirect it in the
		// editor: wrap whatever editor is loaded and rewrite the line before Enter submits it.
		const previous = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
			const handleInput = editor.handleInput.bind(editor);
			editor.handleInput = (data: string) => {
				if (matchesKey(data, Key.enter) && editor.getText().trim() === "/reload") editor.setText("/ben-reload");
				handleInput(data);
			};
			return editor;
		});
		// /ben-reload stays registered for the redirect and the tool, but /reload is the one to type
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: current.triggerCharacters,
			shouldTriggerFileCompletion: (lines, line, col) => current.shouldTriggerFileCompletion?.(lines, line, col) ?? true,
			async getSuggestions(lines, line, col, options) {
				const found = await current.getSuggestions(lines, line, col, options);
				return found && { ...found, items: found.items.filter((item) => item.value !== "ben-reload") };
			},
			applyCompletion: (lines, line, col, item, prefix) => current.applyCompletion(lines, line, col, item, prefix),
		}));
		if (pi.getAllTools().some((t) => t.name === "reload_runtime")) return;
		pi.registerTool({
			name: "reload_runtime",
			label: "Reload Runtime",
			description:
				"Reload extensions, skills, prompts, themes, and context files after this turn settles. Call only when the user explicitly asks to reload.",
			parameters: Type.Object({}),
			async execute() {
				const blocker = await reloadBlocker();
				if (blocker) return { content: [{ type: "text", text: blocker }], details: {}, isError: true };
				reloadRequested = true;
				return {
					content: [{ type: "text", text: "Reload requested. Pi reloads after this response." }],
					details: {},
					terminate: true,
				};
			},
		});
	});

	pi.on("agent_settled", () => {
		if (!reloadRequested) return;
		reloadRequested = false;
		pi.sendUserMessage("/ben-reload", { expandPromptTemplates: true });
	});
}
