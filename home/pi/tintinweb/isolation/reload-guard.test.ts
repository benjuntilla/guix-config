// NODE_PATH=<pi global node_modules> bun run reload-guard.test.ts <staged-lab>
// The real staged RPC list feeds both the patched guard and an unpatched control.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const lab = resolve(process.argv[2]!, "node_modules/@tintinweb/pi-subagents/src");
const { registerRpcHandlers } = await import(join(lab, "cross-extension-rpc.ts"));
const source = resolve(import.meta.dir, "../../../dotfiles/.pi/agent/extensions/reload-runtime.ts");
const dir = mkdtempSync(join(tmpdir(), "reload-guard-"));
const usage = { input: 0, output: 0, cacheWrite: 0, cost: 0 };
const record = (id: string, status: string, remote = false) => ({ id, type: "Explore", description: id, status,
  startedAt: Date.now(), toolUses: 0, lifetimeUsage: usage, ownUsage: usage, ...(remote ? { remoteSteer() {} } : {}) });

async function attempt(file: string, agents: any[], runs: any[] = []) {
  const bus = new EventEmitter();
  const events = { on: (c: string, f: any) => { bus.on(c, f); return () => bus.off(c, f); }, emit: bus.emit.bind(bus) };
  const handlers: Record<string, any> = {};
  const pi: any = { events, on: (n: string, f: any) => { handlers[n] = f; },
    registerCommand: (n: string, c: any) => { handlers[n] = c.handler; }, registerTool() {}, getAllTools: () => [], sendUserMessage() {} };
  const { default: extension } = await import(`${file}?${Math.random()}`);
  extension(pi);
  let reloads = 0;
  const notes: string[] = [];
  const ctx = { mode: "tui", ui: { notify: (t: string) => notes.push(t), getEditorComponent() {}, setEditorComponent() {}, addAutocompleteProvider() {} }, reload: () => { reloads++; } };
  handlers.session_start({}, ctx);
  registerRpcHandlers({ events, pi, getCtx: () => ctx, workflows: { list: () => runs, get: () => undefined },
    manager: { listAgents: () => agents, isNotificationPending: () => false, isSettling: () => false } });
  events.emit("subagents:ready", {});
  await handlers["ben-reload"]("", ctx);
  return { reloads, notes };
}
try {
  for (const side of ["patched", "control"]) cpSync(source, join(dir, side, "reload-runtime.ts"));
  // The repo copy carries the patch; the control reverses it.
  execFileSync("git", ["apply", "-R", "--directory=control", resolve(import.meta.dir, "reload-guard.patch")], { cwd: dir });
  const patched = join(dir, "patched/reload-runtime.ts"), control = join(dir, "control/reload-runtime.ts");
  const remote = [record("w", "running", true)];
  assert.equal((await attempt(patched, remote)).reloads, 1, "isolated worker must not block reload");
  const blocked = await attempt(control, remote);
  assert.equal(blocked.reloads, 0, "negative control: the unpatched guard blocks isolated workers");
  assert.match(blocked.notes[0], /wait for subagents/);
  assert.equal((await attempt(patched, [...remote, record("local", "running")])).reloads, 0, "in-process agent still blocks");
  assert.equal((await attempt(patched, remote, [{ status: "running" }])).reloads, 0, "workflow still blocks");
  assert.equal((await attempt(patched, [{ ...record("odd", "mystery", true) }])).reloads, 1);
  console.log("Reload guard: isolated workers allowed; in-process agents, workflows and control blocked");
} finally { rmSync(dir, { recursive: true, force: true }); }
