/**
 * Global interactive TUI reload tool for Pi 1.6.1.
 * Tool reloads are dispatched after the turn settles; a nonce-bound command
 * performs the reload. Only an explicitly requested tool reload resumes work.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";

const TOOL_NAME = "reload_runtime";
const COMMAND = "reload-runtime";
const HANDOFF_KEY = Symbol.for("swarm-66.reload-runtime.handoffs");

interface PendingReload {
	sessionId: string;
	sessionFile: string;
	originLeaf?: string;
	resume: boolean;
}

interface Handoff {
	sessionId: string;
	sessionFile: string;
	checkpointLeaf: string;
}

function isSubagentProcess(): boolean {
	return Boolean(
		process.env.PI_SUBAGENT_CHILD ||
			process.env.PI_SUBAGENT_PARENT_SESSION ||
			process.env.PI_SUBAGENT_RUNNER_PID,
	);
}

function isEligibleTui(ctx: ExtensionContext | undefined): boolean {
	return Boolean(ctx && ctx.mode === "tui" && !isSubagentProcess());
}

function sessionId(ctx: ExtensionContext): string | undefined {
	const id = ctx.sessionManager.getSessionId();
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function sessionFile(ctx: ExtensionContext): string | undefined {
	const file = ctx.sessionManager.getSessionFile();
	return typeof file === "string" && file.length > 0 ? file : undefined;
}

function leafId(ctx: ExtensionContext): string | undefined {
	const id = ctx.sessionManager.getLeafId();
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function handoffs(): Map<string, Handoff> {
	const root = globalThis as any;
	return (root[HANDOFF_KEY] ??= new Map<string, Handoff>());
}

export default function (pi: ExtensionAPI) {
	let pending: PendingReload | null = null;
	let armed: { nonce: string; reload: PendingReload; settledLeaf: string } | null = null;
	let registered = false;

	pi.on("session_start", (event, ctx) => {
		pending = null;
		armed = null;
		if (!isEligibleTui(ctx)) return;

		if (event.reason === "reload") {
			const id = sessionId(ctx);
			const file = sessionFile(ctx);
			const leaf = leafId(ctx);
			if (id && file && leaf) {
				for (const [nonce, handoff] of handoffs()) {
					if (
						handoff.sessionId === id &&
						handoff.sessionFile === file &&
						handoff.checkpointLeaf === leaf
					) {
						handoffs().delete(nonce);
						setImmediate(() => {
							if (
								isEligibleTui(ctx) &&
								ctx.isIdle() &&
								!ctx.hasPendingMessages() &&
								sessionId(ctx) === id &&
								sessionFile(ctx) === file &&
								leafId(ctx) === leaf
							) {
								pi.sendUserMessage(
									"Continue the already-authorized pending task from the existing checkpoint; do not replay completed actions.",
								);
							}
						});
						break;
					}
				}
			}
		}

		if (registered) return;
		registered = true;

		pi.registerCommand(COMMAND, {
			description: "Reload extensions, skills, prompts, themes, and context files",
			handler: async (args, cmdCtx) => {
				if (!isEligibleTui(cmdCtx)) return;

				const nonce = args.trim();
				if (!nonce) {
					pending = null;
					armed = null;
					await cmdCtx.reload();
					return;
				}

				const request = armed;
				if (!request || nonce !== request.nonce) return;

				if (
					!cmdCtx.isIdle() ||
					cmdCtx.hasPendingMessages() ||
					sessionId(cmdCtx) !== request.reload.sessionId ||
					sessionFile(cmdCtx) !== request.reload.sessionFile ||
					leafId(cmdCtx) !== request.settledLeaf
				) {
					armed = null;
					return;
				}

				armed = null;
				let handoffKey: string | undefined;
				if (request.reload.resume) {
					const checkpointLeaf = leafId(cmdCtx);
					if (!checkpointLeaf) return;
					handoffKey = nonce;
					handoffs().set(handoffKey, {
						sessionId: request.reload.sessionId,
						sessionFile: request.reload.sessionFile,
						checkpointLeaf,
					});
				}

				try {
					await cmdCtx.reload();
				} finally {
					if (handoffKey) handoffs().delete(handoffKey);
				}
			},
		});

		pi.registerTool({
			name: TOOL_NAME,
			label: "Reload Runtime",
			description:
				"Reload extensions, skills, prompts, themes, and context files after this turn settles. Call only when the user explicitly asks to reload.",
			parameters: Type.Object({ resume: Type.Optional(Type.Boolean()) }),
			async execute(_toolCallId, params, _signal, _onUpdate, toolCtx) {
				if (!isEligibleTui(toolCtx)) {
					return {
						content: [{ type: "text", text: "Reload runtime is only available in interactive TUI sessions." }],
						details: {},
						isError: true,
					};
				}

				const id = sessionId(toolCtx);
				const file = sessionFile(toolCtx);
				if (!id || !file || pending || armed) {
					return {
						content: [{ type: "text", text: "Reload cannot be scheduled for this session." }],
						details: {},
						isError: true,
					};
				}

				pending = {
					sessionId: id,
					sessionFile: file,
					originLeaf: leafId(toolCtx),
					resume: params.resume !== false,
				};
				return {
					content: [{ type: "text", text: "Reload requested. Pi reloads after this response." }],
					details: {},
					terminate: true,
				};
			},
		});
	});

	pi.on("agent_settled", (_event, ctx) => {
		const request = pending;
		pending = null;
		if (
			!request ||
			!isEligibleTui(ctx) ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages() ||
			sessionId(ctx) !== request.sessionId ||
			sessionFile(ctx) !== request.sessionFile ||
			!request.originLeaf
		) return;

		const branch = ctx.sessionManager.getBranch();
		const originIndex = branch.findIndex((entry) => entry.id === request.originLeaf);
		if (originIndex < 0) return;
		if (
			branch.slice(originIndex + 1).some(
				(entry) => entry.type === "message" && entry.message.role === "user",
			)
		) return;

		const settledLeaf = leafId(ctx);
		if (!settledLeaf) return;

		const nonce = randomUUID();
		armed = { nonce, reload: request, settledLeaf };
		pi.sendUserMessage(`/${COMMAND} ${nonce}`, { expandPromptTemplates: true });
	});
}
