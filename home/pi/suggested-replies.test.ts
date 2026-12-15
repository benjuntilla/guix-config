// NODE_PATH=<pi global node_modules> bun run home/pi/suggested-replies.test.ts
import assert from "node:assert/strict";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import extension, { parseSuggestions, pickKey } from "../dotfiles/.pi/agent/extensions/suggested-replies";

assert.deepEqual(parseSuggestions('Sure: ["Run the tests", "run the tests", "Commit it", "Ship", "Extra"]'),
	["Run the tests", "Commit it", "Ship"], "dedupe, cap at three");
assert.deepEqual(parseSuggestions("[]"), []);
assert.deepEqual(parseSuggestions("no json"), []);
assert.deepEqual(parseSuggestions(`["${"x".repeat(101)}", "two\\nlines", "NONE", "ok"]`), ["ok"]);

assert.deepEqual(pickKey("2"), { index: 1, send: true });
assert.deepEqual(pickKey("@"), { index: 1, send: false }, "shift+2 on a US layout");
assert.deepEqual(pickKey("\x1b[50;2u"), { index: 1, send: false }, "shift+2 with the kitty protocol");
assert.deepEqual(pickKey("\x1b[50:64;2u"), { index: 1, send: false }, "kitty shift+2 reporting the shifted key");
assert.equal(pickKey("0"), undefined);
assert.equal(pickKey("a"), undefined);

const handlers = new Map<string, Function>();
const widgets: { key: string; content: any; options: any }[] = [];
let editorText = "";
let calls: any[] = [];
let answer = '["Run the tests", "Commit it", "Explain the change"]';
const physical = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true };
const pi: any = { on: (n: string, f: Function) => handlers.set(n, f), getThinkingLevel: () => "high" };
const ui: any = {
	setWidget: (key: string, content: any, options: any) => widgets.push({ key, content, options }),
	getEditorText: () => editorText,
	getEditorComponent: () => previousFactory,
	setEditorComponent: (f: Function) => { editorFactory = f; },
};
let editorFactory: Function | undefined;
// Stands in for another extension's editor, which must be wrapped, not replaced
const inner: any = {
	wrapped: true, keys: [] as string[],
	getText: () => editorText, setText: (t: string) => { editorText = t; },
	sent: [] as string[],
	handleInput(d: string) { this.keys.push(d); if (d === "\r") { this.sent.push(editorText); editorText = ""; } else if (d.length === 1 && d >= " ") editorText += d; },
};
const previousFactory = () => inner;
const ctx: any = {
	mode: "tui", ui, model: { provider: "multipass", id: "auto" }, hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => "s1" },
	modelRegistry: {
		find: (p: string, id: string) => (p === physical.provider && id === physical.id ? physical : undefined),
		streamSimple: (model: any, context: any, options: any) => {
			calls.push({ model, context, options });
			return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: answer }] }) };
		},
	},
};
const tick = () => new Promise((r) => setTimeout(r, 0));

extension(pi);
await handlers.get("session_start")!({}, ctx);
const editor = editorFactory!({}, {}, {});
assert.equal(editor, inner, "the existing editor is wrapped, not replaced");

const prior = [{ role: "user", content: [{ type: "text", text: "fix the bug" }], timestamp: 1 }];
await handlers.get("context_with_system")!({ messages: prior });
const reply = { role: "assistant", provider: physical.provider, model: physical.id, stopReason: "stop",
	content: [{ type: "text", text: "Fixed. Want me to run the tests?" }], timestamp: 2 };
await handlers.get("agent_end")!({ messages: [reply] }, ctx);
await tick();

const [call] = calls;
assert.equal(call.model, physical, "asks the model that answered, not the virtual one");
assert.equal(call.options.reasoning, "high", "same thinking level as the session");
assert.equal(call.options.sessionId, "s1");
const sent = call.context.messages;
assert.deepEqual(sent.slice(0, 2), convertToLlm([...prior, reply] as any), "same prefix as the last request: cache hit");
assert.match(JSON.stringify(sent.at(-1)), /Suggestion mode/);

const shown = widgets.at(-1)!;
assert.equal(shown.options.placement, "aboveEditor");
const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => `*${s}*` };
const lines = shown.content({}, theme).render(80);
assert.deepEqual(lines, ["", " <accent>*1*</accent>  Run the tests", " <accent>*2*</accent>  Commit it",
	" <accent>*3*</accent>  Explain the change", "<dim>    1-9 send   ⇧1-9 edit   esc dismiss</dim>"]);

// Another extension's widget above the input lands at the bottom, so the options are set again below it
const count = widgets.length;
ctx.ui.setWidget("recap", ["recap"]);
assert.deepEqual(widgets.slice(count).map((w) => w.key), ["recap", "suggested-replies"], "options stay right above the input");
ctx.ui.setWidget("recap", undefined);
ctx.ui.setWidget("footer-ish", ["x"], { placement: "belowEditor" });
assert.deepEqual(widgets.slice(count + 2).map((w) => w.key), ["recap", "footer-ish"], "not for clearing or below the editor");

editor.handleInput("2");
assert.deepEqual(inner.sent, ["Commit it"], "a digit sends that option");
assert.deepEqual(inner.keys, ["\r"], "through the editor's own Enter; the digit itself never reaches it");
assert.equal(widgets.at(-1)!.content, undefined, "and the options go away");

const quiet = widgets.length;
ctx.ui.setWidget("recap", ["recap"]);
assert.deepEqual(widgets.slice(quiet).map((w) => w.key), ["recap"], "no options, nothing to re-pin");
await handlers.get("agent_end")!({ messages: [reply] }, ctx);
await tick();
editor.handleInput("#");
assert.equal(editorText, "Explain the change", "shift+3 puts option 3 in the input to edit");
assert.equal(inner.sent.length, 1, "without sending it");
assert.equal(widgets.at(-1)!.content, undefined);
editorText = "";

editorText = "";
await handlers.get("agent_end")!({ messages: [reply] }, ctx);
await tick();
editor.handleInput("4");
assert.equal(editorText, "4", "a digit with no option types normally");
assert.equal(widgets.at(-1)!.content, undefined, "typing your own message clears the options");

editorText = "";
await handlers.get("agent_end")!({ messages: [reply] }, ctx);
await tick();
editor.handleInput("\x1b");
assert.equal(widgets.at(-1)!.content, undefined, "Esc dismisses");

editorText = "draft";
const before = calls.length;
await handlers.get("agent_end")!({ messages: [reply] }, ctx);
assert.equal(calls.length, before, "no request while you are typing");

editorText = "";
answer = "[]";
await handlers.get("agent_end")!({ messages: [reply] }, ctx);
await tick();
assert.equal(widgets.at(-1)!.content, undefined, "nothing shown when there is no obvious next step");
console.log("Suggested replies: cache-preserving request, numbered options above the input, editor wrapped");
