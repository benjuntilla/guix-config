// NODE_PATH=<pi global node_modules> bun run home/pi/suggested-replies.test.ts
import assert from "node:assert/strict";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import extension, { parseSuggestions } from "../dotfiles/.pi/agent/extensions/suggested-replies";

assert.deepEqual(parseSuggestions('Sure: ["Run the tests", "run the tests", "Commit it", "Ship", "Extra"]'),
	["Run the tests", "Commit it", "Ship"], "dedupe, cap at three");
assert.deepEqual(parseSuggestions("[]"), []);
assert.deepEqual(parseSuggestions("no json"), []);
assert.deepEqual(parseSuggestions(`["${"x".repeat(101)}", "two\\nlines", "NONE", "ok"]`), ["ok"]);

const handlers = new Map<string, Function>();
const widgets: { content: any; options: any }[] = [];
let editorText = "";
let calls: any[] = [];
let answer = '["Run the tests", "Commit it", "Explain the change"]';
const physical = { provider: "anthropic", id: "claude-opus-5-5", reasoning: true };
const pi: any = { on: (n: string, f: Function) => handlers.set(n, f), getThinkingLevel: () => "high" };
const ui: any = {
	setWidget: (_key: string, content: any, options: any) => widgets.push({ content, options }),
	getEditorText: () => editorText,
	getEditorComponent: () => previousFactory,
	setEditorComponent: (f: Function) => { editorFactory = f; },
};
let editorFactory: Function | undefined;
// Stands in for another extension's editor, which must be wrapped, not replaced
const inner: any = {
	wrapped: true, keys: [] as string[],
	getText: () => editorText, setText: (t: string) => { editorText = t; },
	handleInput(d: string) { this.keys.push(d); if (d.length === 1 && d >= " ") editorText += d; },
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
const lines = shown.content({}, { fg: (_c: string, s: string) => s }).render(80);
assert.deepEqual(lines, [" 1. Run the tests", " 2. Commit it", " 3. Explain the change"]);

editor.handleInput("2");
assert.equal(editorText, "Commit it", "a digit in the empty input takes that option");
assert.equal(widgets.at(-1)!.content, undefined, "and the options go away");
assert.deepEqual(inner.keys, [], "the digit never reaches the editor");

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
