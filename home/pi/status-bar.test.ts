// NODE_PATH=<pi global node_modules> bun run ./home/pi/status-bar.test.ts
import assert from "node:assert/strict";
import extension, { iconFor } from "../dotfiles/.pi/agent/extensions/status-bar";

assert.equal(iconFor("anthropic"), "✻");
assert.equal(iconFor("anthropic-2"), "✻", "multi-pass accounts share the provider's icon");
assert.equal(iconFor("kiro"), "◆");
assert.equal(iconFor("something-new"), "●");

const handlers = new Map<string, Function>();
const probed: string[] = [];
const probe = async (provider: string) => { probed.push(provider); return provider === "openai-codex" ? 12.4 : undefined; };
extension({ on: (n: string, f: Function) => handlers.set(n, f), getThinkingLevel: () => "high" } as any, probe);
let footer: Function | undefined;
const msg = (provider: string, model: string, total: number) =>
	({ type: "message", message: { role: "assistant", provider, model, usage: { cost: { total } } } });
const branch = [msg("anthropic", "claude-opus-5-5", 0.25), msg("openai-codex", "gpt-6.2-sol", 9)];
const ctx: any = {
	hasUI: true, ui: { setFooter: (f: Function) => { footer = f; } },
	model: { provider: "multipass", id: "auto", reasoning: true, contextWindow: 200000 },
	getContextUsage: () => ({ tokens: 54321, contextWindow: 200000, percent: 27.2 }),
	sessionManager: { getBranch: () => branch },
};
await handlers.get("session_start")!({}, ctx);
// Each color wraps its text in <color>…</>, so coloring is visible in the output
const theme = { fg: (c: string, s: string) => `<${c}>${s}</>` };
const data = { onBranchChange: () => () => {}, getGitBranch: () => "main", getExtensionStatuses: () => new Map([["z", "bg 1 running"]]) };
let renders = 0;
const bar = footer!({ requestRender() { renders++; } }, theme, data);
assert.doesNotMatch(bar.render(400)[0], /left/, "no quota until the first probe returns");
await new Promise((r) => setTimeout(r, 0));
assert.ok(renders > 0, "redraws when the probe returns");
const [line] = bar.render(400);
bar.render(400);
assert.deepEqual(probed, ["openai-codex"], "probes the provider that answered, once per minute");
assert.match(line, /<muted> · 12% left<\/>/, "quota left from the existing login");

assert.match(line, /<accent>⇆ multipass\/auto<\/>/, "icon and selected model");
assert.match(line, /<muted> → ⬡ gpt-6\.2-sol<\/>/, "where the last reply was routed, with its icon");
assert.match(line, /<muted> · high<\/>/);
assert.match(line, /<muted>⎇ main<\/>/);
assert.match(line, /<dim>ctx 54\.3k\/200\.0k 27%<\/>/, "context as plain dim text");
assert.doesNotMatch(line, /<(success|warning|error)>/, "nothing is colored by context size");
assert.doesNotMatch(line, /█|░/, "no bar");
assert.match(line, /<muted>\$0\.250<\/>/, "cost excludes the Codex subscription");
assert.match(line, /bg 1 running$/, "other statuses at the end");
console.log("Status bar: icons, routed model, plain context, cost and statuses");
