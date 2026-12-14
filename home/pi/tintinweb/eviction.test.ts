// node home/pi/tintinweb/eviction.test.ts /path/to/@earendil-works/pi-coding-agent
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// Only the installed code crosses into the fixture, not the user's settings or credentials.
if (process.argv[4] !== '--no-mcp') {
  const pkg = process.env.TINTINWEB_PACKAGE || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'),
    'local/tintinweb-0.27.0/node_modules/@tintinweb/pi-subagents');
  const root = mkdtempSync(join(tmpdir(), 'pi-eviction-'));
  try {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), resolve(process.argv[2]), pkg, '--no-mcp'], {
      cwd: root, stdio: 'inherit', timeout: 20000,
      env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: join(root, 'profile'),
        PI_BG_DISABLE_UPDATE_CHECK: '1', PI_BG_FEATURES: 'process',
        SLOW: process.env.SLOW, REAL_BG: process.env.REAL_BG },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else {
  const [, , piDir, pkg] = process.argv;
  const profile = join(process.cwd(), 'profile');
  assert.equal(process.env.PI_CODING_AGENT_DIR, profile);
  mkdirSync(profile);
  const core = join(piDir, 'dist/core');
  const { loadExtensions } = await import(join(core, 'extensions/loader.js'));
  const { ModelRuntime } = await import(join(core, 'model-runtime.js'));
  const { ModelRegistry } = await import(join(core, 'model-registry.js'));
  const { createAssistantMessageEventStream } = await import(join(piDir, '../pi-ai/dist/utils/event-stream.js'));
  const bg = join(profile, 'pi-background-tasks/dist/extensions');
  mkdirSync(bg, { recursive: true });
  const save = (name, obj) => writeFileSync(join(profile, name), JSON.stringify(obj));
  const router = fileURLToPath(new URL('../../dotfiles/.pi/agent/extensions/multipass-router.ts', import.meta.url));
  const slow = process.env.SLOW;
  const diagnostics = [];
  const originalError = console.error;
  if (slow) console.error = (...args) => {
    if (String(args[0]).includes('ctx is stale')) diagnostics.push(String(args[0]).split(':')[0]);
    else originalError(...args);
  };
  globalThis.lifecycle = { timers: 0, stopped: 0, stale: 0, delayed: 0 };
  if (slow) writeFileSync(join(profile, 'slow.ts'), `export default pi => {
    let timer;
    pi.on('session_start', (_event, ctx) => {
      lifecycle.timers++;
      timer = setInterval(() => {
        if (process.env.SLOW === 'fatal') { void ctx.hasUI; return; }
        try { void ctx.hasUI; } catch { lifecycle.stale++; }
      }, 30);
    });
    pi.on('session_shutdown', async () => {
      if (++lifecycle.delayed === 1) await new Promise(resolve => setTimeout(resolve, 4300));
      clearInterval(timer); lifecycle.timers--; lifecycle.stopped++;
    });
  }`);
  const extras = slow ? ['./slow.ts', ...(process.env.REAL_BG ? [process.env.REAL_BG] : [])] : [];
  save('settings.json', { packages: [...extras, './pi-background-tasks', router],
    subagents: { defaultModel: 'multipass/auto', defaultThinking: 'medium', modelScope: { enforce: true, allow: ['multipass/*'] } } });
  save('pi-background-tasks/package.json', { name: 'pi-background-tasks', pi: { extensions: ['./dist/extensions/background-tasks.js'] } });
  save('pi-background-tasks/dist/package.json', { name: 'pi-background-tasks', type: 'module' });
  // Same layout as 2.6.10, instrumented instead of starting a real task service.
  globalThis.counts = { factories: 0, starts: 0, stops: 0 };
  writeFileSync(join(bg, 'background-tasks.js'), `export default pi => {
    counts.factories++; pi.on('session_start', () => { counts.starts++; });
    pi.on('session_shutdown', () => { counts.stops++; });
  }`);
  writeFileSync('capture.ts', `import {AgentManager} from ${JSON.stringify(join(pkg, 'src/agent-manager.ts'))};
    export default pi => {
      globalThis.manager = new AgentManager();
      globalThis[Symbol.for('pi-subagents:manager')] = manager;
      globalThis.ready = () => pi.events.emit('subagents:ready', {});
    };`);
  const parent = await loadExtensions([resolve('capture.ts'), router, join(bg, 'background-tasks.js')], process.cwd());
  assert.deepEqual(parent.errors, []);
  const { manager, counts } = globalThis;
  const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
  const models = runtime.getModels().filter(m => m.type === 'chat' && m.reasoning);
  const lead = models[0];
  const physical = models.find(m => m.provider !== lead.provider);
  assert.ok(physical);
  save('multipass-router.json', { chain: [lead, physical].map(m => ({provider: m.provider, model: m.id})),
    exclude: [], excludeOrchestratorProvider: true, log: false, quota: { enabled: false } });
  runtime.hasConfiguredAuth = () => true;
  const registry = new ModelRegistry(runtime);
  const ctx = { cwd: process.cwd(), isProjectTrusted: () => false, modelRegistry: registry, model: lead,
    sessionManager: { getHeader: () => ({}), getSessionId: () => 'fixture' }, getSystemPrompt: () => '', ui: { notify() {} } };
  parent.runtime.createContext = () => ctx;
  for (const { definition } of parent.runtime.pendingVirtualModelRegistrations) runtime.registerVirtualModel(definition);
  registry.getAvailable = () => [lead, physical, registry.find('multipass','auto')];
  globalThis.ready();
  const hooks = parent.extensions.at(-1).handlers;
  await hooks.get('session_start')[0]({}, ctx);
  let responses = 0;
  runtime.streamSimple = model => {
    assert.equal(model.provider, physical.provider);
    assert.equal(model.id, physical.id);
    responses++;
    const stream = createAssistantMessageEventStream();
    const message = { role:'assistant', content:[{type:'text', text:'OK'}], model:model.id, provider:model.provider,
      api:model.api, timestamp:Date.now(), stopReason:'stop', usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}} };
    stream.push({type:'done',reason:'stop',message}); stream.end(); return stream;
  };
  const pi = { exec: async () => ({code:1, stdout:''}) };
  const spawn = () => manager.spawn(pi, ctx, 'Explore', 'Reply OK', {isBackground:true,description:'eviction test'});
  try {
    for (const size of [2, 1]) {
      const ids = Array.from({length:size}, spawn);
      await manager.waitForAll();
      const disposed = ids.map(id => {
        const record = manager.getRecord(id);
        assert.equal(record.status, 'completed', record.error);
        assert.equal(record.result, 'OK');
        assert.equal(record.session.model.provider, 'multipass');
        const session = record.session;
        const close = session.dispose.bind(session);
        return new Promise(resolve => { session.dispose = () => { close(); resolve(); }; });
      });
      manager.cleanup();
      for (const id of ids) manager.getRecord(id).completedAt -= 601000;
      manager.cleanup();
      await Promise.all(disposed);
      for (const id of ids) assert.equal(manager.getRecord(id), undefined);
      // Give the canary a turn after disposal before testing the extension count.
      if (slow === 'fatal') await new Promise(resolve => setTimeout(resolve, 100));
      if (slow === 'control') {
        // Watch the late handler finish after premature disposal in unpatched Tintinweb.
        await new Promise(resolve => setTimeout(resolve, 1550));
        assert.ok(lifecycle.stale > 0, 'negative control did not reproduce stale callbacks');
        if (process.env.REAL_BG) {
          assert.ok(diagnostics.some(s => s.includes('UI update failed')), JSON.stringify(diagnostics));
          assert.ok(diagnostics.some(s => s.includes('host closed frame publication failed')), JSON.stringify(diagnostics));
        }
        console.log('Control: stale timer callbacks', lifecycle.stale, diagnostics);
        break;
      }
      assert.equal(counts.starts, 1); assert.equal(counts.stops, 0);
      if (slow) {
        assert.equal(lifecycle.timers, 0);
        assert.equal(lifecycle.stale, 0);
        assert.deepEqual(diagnostics, []);
      }
    }
    if (slow !== 'control') {
      assert.equal(responses, 3);
      assert.equal(counts.factories, 4);
      await hooks.get('session_shutdown')[0]({}, ctx);
      assert.equal(counts.stops, 1);
      if (slow) assert.equal(lifecycle.stopped, 3);
      console.log('Three SDK children, two eviction cycles, one parent-only background service: passed', lifecycle);
    }
  } finally { await manager.dispose(); }
}
