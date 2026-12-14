// node worker.test.ts /path/to/pi-coding-agent /path/to/staged-lab
// Production launcher.ts + worker.ts against a loopback OpenAI-compatible server.
// No real provider, credentials, MCP or interactive profile are involved.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const roles = resolve(here, '../../../dotfiles/.pi/agent/agents');

if (process.argv[4] !== '--no-mcp') {
  const root = mkdtempSync(join(tmpdir(), 'pi-worker-process-'));
  try {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), resolve(process.argv[2]),
      resolve(process.argv[3], 'node_modules/@tintinweb/pi-subagents'), '--no-mcp'], {
      cwd: root, stdio: 'inherit', timeout: 170000,
      env: { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: join(root, 'profile'), PI_SKIP_VERSION_CHECK: '1' },
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
} else {
  const [, , piDir, pkg] = process.argv;
  const root = process.cwd();
  const requests = [], held = new Map();
  const lastUser = body => {
    const content = body.messages.filter(m => m.role === 'user').at(-1)?.content;
    return typeof content === 'string' ? content : (content ?? []).map(p => p.text ?? '').join('\n');
  };
  function reply(res, model, text) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = o => res.write(`data: ${JSON.stringify({ id: 'lab', object: 'chat.completion.chunk', created: 1, model, ...o })}\n\n`);
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    chunk({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    res.end('data: [DONE]\n\n');
  }
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const text = lastUser(body);
      const tag = text.match(/\b(HOLD-[a-z]+)\b/)?.[1];
      requests.push({ model: body.model, tools: (body.tools ?? []).map(t => t.function?.name).sort(), text, auth: req.headers.authorization });
      const answer = () => reply(res, body.model, `echo: ${text.slice(-120)}`);
      if (tag) held.set(tag, answer); else answer();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const models = { providers: Object.fromEntries(['a', 'b'].map(id => [`lab-${id}`, {
    baseUrl: base, api: 'openai-completions', apiKey: `lab-key-${id}`,
    models: [{ id, reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 1000 }] }])) };
  const save = (dir, name, value) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), JSON.stringify(value)); };
  const profile = process.env.PI_CODING_AGENT_DIR;
  save(profile, 'models.json', models);
  save(profile, 'subagents.json', { maxConcurrent: 2, schedulingEnabled: false, outputTranscript: false });
  mkdirSync(join(profile, 'agents'), { recursive: true });
  for (const f of ['reader.md', 'writer.md']) cpSync(join(roles, f), join(profile, 'agents', f));
  // Parent and workers share one profile, as in the real install.
  // Profile extensions: one provider extension (must load in workers), one
  // ordinary extension (must not), and the profile's own Tintinweb (must not nest).
  const providerExt = join(profile, 'lab-provider.ts'), markerExt = join(profile, 'lab-marker.ts');
  // Like @opencode/console: a provider extension that also registers an MCP server,
  // which reports an error in workers (MCP off) and must not be fatal.
  writeFileSync(providerExt, `export default pi => { pi.registerMcpServer('lab_mcp', { url: 'http://127.0.0.1:9/mcp' }); pi.registerProvider('lab-ext', { baseUrl: ${JSON.stringify(base)},
    api: 'openai-completions', apiKey: 'lab-key-ext',
    models: [{ id: 'c', name: 'c', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }); };`);
  writeFileSync(markerExt, `import { appendFileSync } from 'node:fs';
export default pi => pi.on('session_start', () => appendFileSync(${JSON.stringify(join(root, 'marker'))}, process.pid + '\\n'));`);
  save(profile, 'settings.json', { packages: [dirname(dirname(pkg)) + '/@tintinweb/pi-subagents'],
    extensions: [providerExt, markerExt],
    subagents: { defaultModel: 'multipass/auto', defaultThinking: 'off', modelScope: { enforce: true, allow: ['multipass/*'] } } });
  save(profile, 'multipass-router.json', { chain: [{ provider: 'lab-a', model: 'a' }, { provider: 'lab-ext', model: 'c' }, { provider: 'lab-b', model: 'b' }],
    exclude: [], excludeOrchestratorProvider: true, log: false, quota: { enabled: false } });
  const entry = join(root, 'host.ts');
  writeFileSync(entry, `import tintinweb from ${JSON.stringify(join(pkg, 'src/index.ts'))};
import { isolatedHost } from ${JSON.stringify(join(here, 'launcher.ts'))};
export default pi => isolatedHost(pi, tintinweb, { pkg: ${JSON.stringify(pkg)}, triggerTurn: false,
  connected: api => { globalThis.lab = { api, bus: pi.events }; } });`);

  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } =
    await import(join(piDir, 'dist/index.js'));
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: profile, settingsManager,
    noContextFiles: true, noSkills: true, additionalExtensionPaths: [entry] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
  const lead = modelRuntime.getModel('lab-a', 'a');
  assert.ok(lead);
  const { session } = await createAgentSession({ cwd: root, agentDir: profile, resourceLoader, modelRuntime,
    settingsManager, model: lead, sessionManager: SessionManager.inMemory(root) });
  const errors = [];
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  const ctx = () => session.extensionRunner.createContext();
  const tool = (name, params) => session.extensionRunner.getToolDefinition(name).execute(randomUUID(), params, undefined, undefined, ctx());
  const until = async (test, what, ms = 40000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
      const value = test(); if (value) return value;
    }
    throw new Error(`Timed out waiting for ${what}`);
  };
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  async function start(prompt, subagent_type = 'Explore', extra = {}) {
    const r = await tool('Agent', { prompt, description: prompt.slice(0, 20), subagent_type, run_in_background: true, ...extra });
    assert.ok(r.details?.agentId, JSON.stringify(r.content));
    return r.details.agentId;
  }
  async function done(id) {
    await globalThis.lab.api.waitForExit(id);
    return globalThis.lab.api.roster(id)[0];
  }
  const forTag = tag => requests.filter(r => r.text.includes(tag));
  try {
    // Role and tool restrictions, plus the explicit Writer Console opt-in.
    const reader = await done(await start('echo reader-check', 'reader'));
    assert.equal(reader.status, 'completed', reader.result);
    const [readerReq] = forTag('reader-check');
    assert.equal(readerReq.model, 'c', 'lead lab-a excluded; provider extension lab-ext loaded in the worker');
    assert.equal(readerReq.auth, 'Bearer lab-key-ext');
    assert.ok(!existsSync(join(root, 'marker')), 'non-provider profile extension must not bind in the worker');
    // The worker's Tintinweb is the profile's own entry in worker mode; a completed job shows it did not nest.
    assert.ok(readerReq.tools.includes('read'));
    for (const name of ['write', 'edit', 'bash']) assert.ok(!readerReq.tools.includes(name), `${name}: ${JSON.stringify(readerReq)}`);
    const writer = await done(await start('echo writer-check', 'writer'));
    assert.equal(writer.status, 'completed', writer.result);
    const [writerReq] = forTag('writer-check');
    for (const name of ["write", "edit"]) assert.ok(writerReq.tools.includes(name), `${name}: ${JSON.stringify(writerReq)}`);
    assert.ok(!writerReq.tools.includes('bash'));
    const explore = await done(await start('echo explore-check'));
    assert.ok(forTag('explore-check')[0].tools.includes('bash'));
    assert.match(explore.result, /explore-check/);

    // Model restriction is enforced inside the worker, not trusted from the parent.
    const denied = await done(await start('echo forbidden-model', 'Explore', { model: 'lab-a/a' }));
    assert.equal(denied.status, 'error');
    assert.match(denied.result, /outside/);
    assert.equal(forTag('forbidden-model').length, 0);
    // Control: without the parent's lead identity the router uses lab-a first.
    const registry = globalThis[Symbol.for('pi-subagents:manager')];
    const control = registry.spawn(undefined, { model: { provider: 'other', id: 'x' } }, 'Explore', 'echo lead-control',
      { description: 'lead control', isBackground: true });
    assert.equal((await done(control)).status, 'completed');
    assert.equal(forTag('lead-control')[0].model, 'a');

    // Reload continuity and steering acknowledgement on a real held request.
    const steerId = await start('please HOLD-steer');
    await until(() => held.get('HOLD-steer'), 'held steer request');
    const pid = globalThis.lab.api.inspect(steerId).pid;
    assert.ok(alive(pid) && pid !== process.pid);
    const oldApi = globalThis.lab.api;
    await session.reload();
    assert.notEqual(globalThis.lab.api, oldApi);
    assert.equal(globalThis.lab.api.inspect(steerId).pid, pid);
    const ack = await tool('steer_subagent', { agent_id: steerId, message: 'steer-after-reload' });
    assert.match(ack.content[0].text, /Steering queued/);
    held.get('HOLD-steer')();
    const steered = await done(steerId);
    assert.equal(steered.status, 'completed', steered.result);
    assert.match(steered.result, /steer-after-reload/);
    assert.equal(forTag('steer-after-reload').length, 1);
    const late = await tool('steer_subagent', { agent_id: steerId, message: 'too-late' });
    assert.match(late.content[0].text, /Steering failed/);
    assert.equal(forTag('too-late').length, 0);

    // Cancellation and crash both end the process and settle exactly once.
    const cancelId = await start('please HOLD-cancel');
    await until(() => held.get('HOLD-cancel'), 'held cancel request');
    const cancelPid = globalThis.lab.api.inspect(cancelId).pid;
    const stop = await new Promise((resolveStop, reject) => {
      const requestId = randomUUID(), channel = 'subagents:rpc:stop';
      const off = globalThis.lab.bus.on(`${channel}:reply:${requestId}`, r => { off(); r.success ? resolveStop(r.data) : reject(Error(r.error)); });
      globalThis.lab.bus.emit(channel, { requestId, agentId: cancelId });
    });
    assert.equal(stop.settled, true);
    assert.equal((await done(cancelId)).status, 'stopped');
    assert.ok(!alive(cancelPid));
    const crashId = await start('please HOLD-crash');
    await until(() => held.get('HOLD-crash'), 'held crash request');
    process.kill(globalThis.lab.api.inspect(crashId).pid, 'SIGKILL');
    const crashed = await done(crashId);
    assert.equal(crashed.status, 'error');
    assert.match(crashed.result, /SIGKILL/);

    // Parent death: the worker exits rather than continuing unsupervised.
    const parent = spawn(process.execPath, ['--input-type=module', '-e', `
      import { fork } from 'node:child_process';
      const c = fork(${JSON.stringify(join(here, 'worker.ts'))}, [${JSON.stringify(piDir)}, ${JSON.stringify(pkg)}, '--no-mcp'],
        { cwd: ${JSON.stringify(root)}, execArgv: [], env: { HOME: ${JSON.stringify(root)}, PATH: process.env.PATH,
          PI_CODING_AGENT_DIR: ${JSON.stringify(profile)}, PI_SKIP_VERSION_CHECK: '1', PI_TINTINWEB_WORKER: '1',
          PI_CODING_AGENT_SESSION_DIR: ${JSON.stringify(join(profile, 'worker-sessions'))} } });
      c.send({ type: 'start', prompt: 'please HOLD-orphan', params: { subagent_type: 'Explore', description: 'orphan' } });
      console.log(c.pid); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    parent.stdout.on('data', d => { out += d; });
    await until(() => held.get('HOLD-orphan'), 'orphan request');
    const orphan = Number(out.trim());
    assert.ok(alive(orphan));
    parent.kill('SIGKILL');
    await until(() => !alive(orphan), 'orphaned worker to exit', 8000);

    await session.reload();
    const notes = session.sessionManager.getEntries().filter(e => e.type === 'custom_message' && e.customType === 'isolated-worker-notification');
    const ids = notes.map(e => e.details.id);
    assert.equal(new Set(ids).size, ids.length, 'one completion notification per worker');
    assert.equal(ids.length, 8);
    assert.ok(existsSync(join(profile, 'worker-sessions')), 'worker child sessions kept out of /resume');
    assert.ok(!existsSync(join(profile, 'sessions')), 'nothing written to the interactive sessions directory');
    assert.deepEqual(errors, []);
    console.log(`worker.ts via launcher: ${requests.length} loopback requests; shared profile, provider extensions, roles, tools, model policy, lead exclusion, reload, steer ack, cancel, crash and parent exit passed`);
  } finally {
    for (const answer of held.values()) try { answer(); } catch {}
    session.dispose();
    server.close();
  }
}
