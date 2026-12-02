// Gives ask_user_question (@juicesharp/rpiv-ask-user-question) a deadline. That dialog waits for the user forever and
// blocks the whole turn, so an unattended session stops working until someone answers (the Sentry lead stopped for a
// night that way). After ASK_USER_TIMEOUT_MIN minutes (default 15; 0 turns this off) an unanswered questionnaire is
// answered through the package's own inbound answer event, with a custom answer telling the model the user is away.
//
// Timed-out questions stay reviewable: they are kept in the session (custom entries, so they survive /reload and
// restarts), a line above the editor counts the ones not yet reviewed, and /questions shows them again in
// ask_user_question's own dialog. Picking an option or typing an answer there sends it to the agent as a correction of
// the decision it made alone; "Keep the agent's choice" (or Esc) just marks it reviewed.
import { homedir } from "node:os";
import { join } from "node:path";
import { DynamicBorder, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";

const PROMPT = "rpiv:ask-user:prompt";
const BLOCKED = "rpiv:ask-user:blocked";
const ANSWER = "rpiv:ask-user:answer";
const ENTRY = "ask-timeout";
const WIDGET = "ask-timeout";

type Option = { label: string; description?: string };
type Question = { question: string; header?: string; multiSelect?: boolean; options?: Option[] };
type Prompt = { questions?: Question[]; toolCallId?: string };
type TimedOut = { toolCallId: string; at: string; questions: Question[]; reviewed?: string };

export function timeoutAnswer(prompt: Prompt, minutes: number) {
	const text =
		`No answer after ${minutes} minutes: the user is away. Decide yourself: take the recommended option (or the ` +
		"safest one), say which you took and why, and continue. Do not ask this question again until the user is back " +
		"(they can review it with /questions); if the decision cannot be undone, leave it open and work on something else.";
	return {
		toolCallId: prompt.toolCallId!,
		requestId: `ask-timeout-${prompt.toolCallId}`,
		answers: (prompt.questions ?? []).map((_, questionIndex) => ({ questionIndex, text })),
	};
}

/** The timed-out questionnaires recorded in a session's entries, oldest first, with their review state. */
export function restore(entries: { type: string; customType?: string; data?: any }[]): TimedOut[] {
	const byId = new Map<string, TimedOut>();
	for (const e of entries) {
		if (e.type !== "custom" || e.customType !== ENTRY || !e.data?.toolCallId) continue;
		if (e.data.kind === "timedout") byId.set(e.data.toolCallId, { toolCallId: e.data.toolCallId, at: e.data.at, questions: e.data.questions ?? [] });
		else if (e.data.kind === "reviewed" && byId.has(e.data.toolCallId)) byId.get(e.data.toolCallId)!.reviewed = e.data.at;
	}
	return [...byId.values()];
}

const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);
const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const MAX_OPTIONS = 4;
const KEEP = "Keep the agent's choice";

type Answer = { question: string; kind: "option" | "custom" | "multi"; answer: string | null; selected?: string[]; notes?: string };
let askTool: { execute: (...args: unknown[]) => Promise<{ details?: { answers?: Answer[]; cancelled?: boolean; globalNote?: string } }> } | undefined;

/**
 * Shows questions in ask_user_question's own dialog. The package's tool is registered once more on a private event bus
 * (its prompt events must not reach this extension's timer, or the review itself would time out) and run directly.
 */
async function askLikeTheTool(ctx: ExtensionContext, questions: Question[]) {
	if (!askTool) {
		const { EventEmitter } = await import("node:events");
		const bus = new EventEmitter();
		const pkg = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "npm", "node_modules", "@juicesharp", "rpiv-ask-user-question", "ask-user-question.ts");
		const mod = (await import(pkg)) as { registerAskUserQuestionTool(pi: unknown): void };
		mod.registerAskUserQuestionTool({
			registerTool: (t: typeof askTool) => (askTool = t),
			events: { on: (n: string, f: (d: unknown) => void) => bus.on(n, f), emit: (n: string, d: unknown) => bus.emit(n, d) },
		});
	}
	const r = await askTool!.execute(`ask-timeout-review-${Date.now()}`, { questions }, undefined, undefined, ctx);
	const d = r.details;
	if (!d || d.cancelled) return undefined;
	return { answers: d.answers ?? [], globalNote: d.globalNote, labels: questions[0]?.options?.map((o) => o.label) ?? [] };
}

export default function (pi: ExtensionAPI) {
	const minutes = Number(process.env.ASK_USER_TIMEOUT_MIN ?? 15);
	if (!(minutes > 0)) return;
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let timedOut: TimedOut[] = [];
	let ui: ExtensionContext | undefined;

	const clear = (id: string) => {
		clearTimeout(timers.get(id));
		timers.delete(id);
	};
	// The banner above the editor, framed like ask_user_question's dialog: accent rules, a header badge, the question
	// in bold, a dim hint line.
	const showWidget = () => {
		const open = timedOut.filter((t) => !t.reviewed);
		try {
			if (!open.length) return ui?.ui?.setWidget?.(WIDGET, undefined);
			const title = `${open.length} question${open.length === 1 ? " was" : "s were"} answered for you while you were away`;
			ui?.ui?.setWidget?.(WIDGET, (_tui: unknown, theme: Theme) => {
				const c = new Container();
				const border = () => new DynamicBorder((x: string) => theme.fg("accent", x));
				c.addChild(border());
				c.addChild(new Spacer(1));
				c.addChild(new Text(theme.bg("selectedBg", " Away "), 1, 0));
				c.addChild(new Text(theme.bold(title), 1, 0));
				for (const t of [...open].reverse().slice(0, 3))
					c.addChild(new Text(`${theme.fg("muted", hhmm(t.at))}  ${t.questions.map((q) => q.question).join(" · ")}`, 1, 0));
				if (open.length > 3) c.addChild(new Text(theme.fg("muted", `and ${open.length - 3} more`), 1, 0));
				c.addChild(new Spacer(1));
				c.addChild(border());
				c.addChild(new Text(theme.fg("dim", "/questions to review them · the agent's choices stand until you do"), 1, 0));
				return c;
			});
		} catch {
			/* the UI may be gone */
		}
	};

	pi.on("session_start", (_e, ctx) => {
		ui = ctx;
		timedOut = restore(ctx.sessionManager.getEntries() as never);
		showWidget();
	});

	pi.events.on(PROMPT, (data: unknown) => {
		const prompt = (data ?? {}) as Prompt;
		const id = prompt.toolCallId;
		if (!id || !prompt.questions?.length) return;
		clear(id);
		const t = setTimeout(() => {
			timers.delete(id);
			pi.events.emit(ANSWER, timeoutAnswer(prompt, minutes));
			const rec: TimedOut = { toolCallId: id, at: new Date().toISOString(), questions: prompt.questions! };
			timedOut.push(rec);
			try {
				pi.appendEntry(ENTRY, { kind: "timedout", ...rec });
			} catch {
				/* kept in memory for this run */
			}
			showWidget();
		}, minutes * 60_000);
		t.unref?.();
		timers.set(id, t);
	});
	// Answered, cancelled or failed: the wait is over.
	pi.events.on(BLOCKED, (data: unknown) => {
		const p = (data ?? {}) as { active?: boolean; toolCallId?: string };
		if (p.active === false && p.toolCallId) clear(p.toolCallId);
	});

	pi.registerCommand("questions", {
		description: "Review questions that were answered for you while you were away",
		handler: async (_args, ctx) => {
			ui = ctx;
			if (!timedOut.length) {
				ctx.ui.notify("No question has timed out in this session.", "info");
				return;
			}
			// Newest first, the ones not yet reviewed before the reviewed ones; the dialog takes at most four options.
			const list = [...timedOut].reverse().sort((x, y) => Number(!!x.reviewed) - Number(!!y.reviewed));
			let chosen = list[0]!;
			if (list.length > 1) {
				const shown = list.slice(0, MAX_OPTIONS);
				const pick = await askLikeTheTool(ctx, [
					{
						question: `Which question do you want to review?${list.length > shown.length ? ` (the ${shown.length} newest of ${list.length})` : ""}`,
						header: "Away",
						options: shown.map((t) => ({
							label: clip(`${t.reviewed ? "✓ " : ""}${hhmm(t.at)} ${t.questions.map((q) => q.header || q.question).join(" / ")}`, 60),
							description: t.questions.map((q) => q.question).join(" · "),
						})),
					},
				]);
				const i = pick?.answers?.[0]?.kind === "option" ? shown.findIndex((t, k) => pick.labels[k] === pick.answers[0].answer) : -1;
				if (i < 0) return;
				chosen = shown[i]!;
			}
			// The same dialog again, with each question's options as the agent offered them. Esc (or the extra option,
			// when a question has room for it) keeps the agent's choice.
			const res = await askLikeTheTool(
				ctx,
				chosen.questions.map((q) => {
					const options = (q.options ?? []).map((o) => ({ label: o.label, description: o.description ?? "" }));
					if (options.length < MAX_OPTIONS && !q.multiSelect) options.push({ label: KEEP, description: "It already went ahead; just mark this reviewed" });
					return { question: q.question, header: clip(q.header || "Question", 16), multiSelect: !!q.multiSelect, options };
				}),
			);
			const answers = (res?.answers ?? [])
				.filter((a) => a.answer && a.answer !== KEEP)
				.map((a) => `- ${a.question}\n  My answer: ${a.kind === "multi" ? (a.selected ?? []).join(", ") : a.answer}${a.notes ? ` (note: ${a.notes})` : ""}`);
			chosen.reviewed = new Date().toISOString();
			pi.appendEntry(ENTRY, { kind: "reviewed", toolCallId: chosen.toolCallId, at: chosen.reviewed });
			showWidget();
			if (!answers.length) {
				ctx.ui.notify("Marked reviewed; the agent's choice stands.", "info");
				return;
			}
			pi.sendUserMessage(
				`At ${hhmm(chosen.at)} UTC you asked me a question that timed out, so you decided alone. My answer now:\n${answers.join("\n")}` +
					`${res?.globalNote ? `\nNote: ${res.globalNote}` : ""}\n` +
					"If your decision differs, change course where that is still possible, and tell me what you changed or what can no longer be changed.",
				{ deliverAs: ctx.isIdle() ? "followUp" : "steer" },
			);
		},
	});

	pi.on("session_shutdown", () => {
		for (const id of [...timers.keys()]) clear(id);
	});
}
