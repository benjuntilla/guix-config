// Run with Pi's typebox on NODE_PATH: bun run home/pi/subagent-compat.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import router from "../dotfiles/.pi/agent/extensions/multipass-router";
import reload from "../dotfiles/.pi/agent/extensions/reload-runtime";

// A factory gets its own event bus, but the virtual model catalog is shared.
function host(tools: string[] = []) {
	const bus = new EventEmitter();
	const handlers = new Map<string, Function>();
	const messages: string[] = [];
	const pi = {
		events: {
			on(channel: string, listener: (...args: any[]) => void) {
				bus.on(channel, listener);
				return () => bus.off(channel, listener);
			},
			emit: bus.emit.bind(bus),
		},
		on: (name: string, fn: Function) => handlers.set(name, fn),
		getAllTools: () => tools.map(name => ({ name })),
		registerVirtualModel: (model: any) => handlers.set(`${model.provider}/${model.id}`, model.route),
		registerCommand: (name: string, command: any) => handlers.set(name, command.handler),
		registerTool: (tool: any) => handlers.set(tool.name, tool.execute),
		sendUserMessage: (text: string) => messages.push(text),
	};
	return { pi: pi as unknown as Parameters<typeof router>[0], bus, handlers, messages };
}

const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
const manager = Symbol.for("pi-subagents:manager");
const globals = globalThis as typeof globalThis & { [manager]?: object };
const keys = ["PI_CODING_AGENT_DIR", "MULTIPASS_ROUTER_CONFIG", "MULTIPASS_ROUTER_EXCLUDE",
	"MULTIPASS_ROUTER_ORCHESTRATOR", "PI_SUBAGENT_CHILD", "PI_SUBAGENT_PARENT_SESSION", "PI_SUBAGENT_RUNNER_PID"];
const env = keys.map(key => process.env[key]);
try {
	for (const key of keys) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.MULTIPASS_ROUTER_CONFIG = join(dir, "fixture.json");
	writeFileSync(process.env.MULTIPASS_ROUTER_CONFIG, JSON.stringify({
		chain: [{ provider: "first" }, { provider: "second" }], quota: { enabled: false }, log: false,
	}));
	const models = ["first", "first-2", "second"].map(provider => ({ provider, id: "test" }));
	const ctx = {
		model: models[1],
		modelRegistry: { find: () => true, getAvailable: () => models, hasConfiguredAuth: () => true },
		sessionManager: { getSessionId: () => "lead", getHeader: () => undefined },
	};
	globals[manager] = {};
	const lead = host(["Agent"]);
	router(lead.pi);
	await lead.handlers.get("session_start")!({}, ctx);
	lead.bus.emit("subagents:ready", {});
	const route = lead.handlers.get("multipass/auto")!;
	for (let i = 0; i < 2; i++) {
		const child = host(["Agent"]);
		router(child.pi);
		await child.handlers.get("session_start")!({}, ctx);
		assert.ok(!child.handlers.has("multipass/auto"), "child must not replace the shared route");
		child.handlers.get("session_shutdown")!({});
	}
	const request = { reason: "continuation", thinkingLevel: "off", previous: { model: models[0] } };
	assert.equal((await route(request, ctx)).model.provider, "second", "exclude the lead's entire provider family");
	ctx.model = models[2];
	assert.equal((await route(request, ctx)).model.provider, "first", "follow live lead selection");
	process.env.MULTIPASS_ROUTER_ORCHESTRATOR = "first";
	assert.equal((await route(request, ctx)).model.provider, "second", "explicit override wins");
	lead.handlers.get("session_shutdown")!({ reason: "reload" });
	const next = host(["Agent"]);
	router(next.pi);
	assert.ok(next.handlers.has("multipass/auto"), "the replacement lead owns a fresh route");
	delete globals[manager];

	const { pi, bus, handlers, messages } = host();
	let reloads = 0;
	const warnings: string[] = [];
	let editorFactory: Function | undefined;
	let autocomplete: Function | undefined;
	const submitted: string[] = [];
	const inner: any = { text: "", getText() { return this.text; }, setText(t: string) { this.text = t; },
		handleInput(d: string) { if (d === "\r") submitted.push(this.text); else this.text += d; } };
	const cmd = { mode: "tui", ui: { notify: (text: string) => warnings.push(text),
		getEditorComponent: () => () => inner, setEditorComponent: (f: Function) => { editorFactory = f; },
		addAutocompleteProvider: (f: Function) => { autocomplete = f; } },
		reload: () => { reloads++; } };
	reload(pi);
	handlers.get("session_start")!({}, cmd);
	const editor = editorFactory!({}, {}, {});
	assert.equal(editor, inner, "wraps the existing editor");
	for (const line of ["/reload", "/reload-runtime", "say /reload"]) {
		editor.setText(line);
		editor.handleInput("\r");
	}
	assert.deepEqual(submitted, ["/ben-reload", "/reload-runtime", "say /reload"], "only a bare /reload is redirected");
	const base = { triggerCharacters: ["/"], getSuggestions: async () => ({ prefix: "/re",
		items: [{ value: "reload", label: "reload" }, { value: "ben-reload", label: "ben-reload" }, { value: "recap", label: "recap" }] }),
		applyCompletion: () => "applied" };
	const menu = autocomplete!(base);
	assert.deepEqual((await menu.getSuggestions([], 0, 0, {})).items.map((i: any) => i.value), ["reload", "recap"], "ben-reload is hidden");
	assert.equal(menu.applyCompletion(), "applied");
	assert.deepEqual(menu.triggerCharacters, ["/"]);
	const command = () => handlers.get("ben-reload")!("", cmd);
	const tool = () => handlers.get("reload_runtime")!("call", {}, undefined, undefined, cmd);
	await command();
	assert.equal(reloads, 1, "no Tintinweb: no RPC required");
	bus.emit("subagents:ready", {});
	const data: Record<string, unknown[]> = { agents: [], workflows: [] };
	for (const channel of ["subagents:rpc:list", "subagents:rpc:workflow_list"]) {
		bus.on(channel, ({ requestId }) => queueMicrotask(() => {
			bus.emit(`${channel}:reply:${requestId}`, { success: true, data });
		}));
	}
	for (const agent of [{ status: "running" }, { status: "queued" }, { status: "stopped", settling: true },
		{ status: "completed", notificationPending: true }]) {
		data.agents = [agent];
		assert.equal((await tool()).isError, true);
		await command();
	}
	data.agents = [{ status: "completed" }];
	data.workflows = [{ status: "paused" }];
	await command();
	assert.equal(reloads, 1);
	assert.equal(warnings.length, 5);
	data.workflows = [];
	assert.equal((await tool()).terminate, true);
	handlers.get("agent_settled")!({}, cmd);
	assert.deepEqual(messages, ["/ben-reload"]);
	handlers.get("agent_settled")!({}, cmd);
	assert.equal(messages.length, 1, "one request, one dispatch");
	data.workflows = [{ status: "running" }];
	await command();
	assert.equal(reloads, 1, "a workflow started between request and dispatch");
	data.workflows = [{ status: "completed" }];
	await command();
	assert.equal(reloads, 2);
	bus.removeAllListeners("subagents:rpc:list");
	await command();
	assert.equal(reloads, 2, "missing RPC reply fails closed");
	assert.ok(!bus.eventNames().some(name => String(name).includes(":reply:")));
	const child = host();
	reload(child.pi);
	child.handlers.get("session_start")!({}, { ...cmd, mode: "rpc" });
	assert.ok(!child.handlers.has("reload_runtime"), "no reload tool outside the interactive TUI");
	console.log("Subagent routing and reload checks passed");
} finally {
	delete globals[manager];
	keys.forEach((key, i) => {
		if (env[i] === undefined) delete process.env[key];
		else process.env[key] = env[i];
	});
	rmSync(dir, { recursive: true, force: true });
}
