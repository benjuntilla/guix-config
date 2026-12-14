// Production Tintinweb Agent tool in a disposable Pi host, with an offline two-response model.
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { runBackgroundAgent } from './agent-worker.ts';

assert.ok(process.send && process.env.PI_CODING_AGENT_DIR === join(process.cwd(), 'profile'));
process.once('disconnect', () => process.exit(0));
const [{ prompt, params }] = await once(process, 'message');
const [, , piDir, pkg] = process.argv;
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } =
  await import(join(piDir, 'dist/index.js'));
const { emitSessionShutdownEvent } = await import(join(piDir, 'dist/core/extensions/runner.js'));
const { createAssistantMessageEventStream } = await import(join(piDir, '../pi-ai/dist/utils/event-stream.js'));
const cwd = process.cwd(), agentDir = process.env.PI_CODING_AGENT_DIR;
mkdirSync(agentDir);
const save = (name, obj) => writeFileSync(join(agentDir, name), JSON.stringify(obj));
const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
const models = runtime.getModels().filter(m => m.type === 'chat' && m.reasoning);
const lead = models[0], physical = models.find(m => m.provider !== lead.provider);
save('settings.json', { subagents: { defaultModel: 'multipass/auto', defaultThinking: 'medium',
  modelScope: {enforce: true, allow: ['multipass/*']} } });
save('multipass-router.json', { chain: [lead, physical].map(m => ({provider: m.provider, model: m.id})),
  exclude: [], excludeOrchestratorProvider: true, log: false, quota: { enabled: false } });
save('subagents.json', { schedulingEnabled: false, outputTranscript: false, rememberAgents: false });
runtime.hasConfiguredAuth = () => true;
runtime.getAvailableSnapshot = () => [lead, physical, runtime.getModel('multipass', 'auto')].filter(Boolean);
let release, turns = 0;
runtime.streamSimple = (model, context) => {
  assert.equal(model.provider, physical.provider, 'multipass must exclude the lead provider');
  const stream = createAssistantMessageEventStream();
  function answer(text) {
    const message = { role: 'assistant', content: [{ type: 'text', text }], model: model.id, provider: model.provider,
      api: model.api, timestamp: Date.now(), stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
        totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end();
    process.send({ type: 'turn', count: ++turns });
  }
  if (!release) {
    release = () => answer('initial response');
    process.send({ type: 'ready' });
  } else {
    const last = context.messages.findLast(m => m.role === 'user').content;
    answer(typeof last === 'string' ? last : last.find(block => block.type === 'text').text);
  }
  return stream;
};
const router = fileURLToPath(new URL('../../../dotfiles/.pi/agent/extensions/multipass-router.ts', import.meta.url));
const settingsManager = SettingsManager.create(cwd, agentDir, {projectTrusted:false});
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles:true, noSkills:true,
  additionalExtensionPaths: [router, join(pkg, 'src/index.ts')] });
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const {session} = await createAgentSession({cwd, agentDir, resourceLoader, modelRuntime:runtime, model:lead,
  settingsManager, sessionManager:SessionManager.inMemory(cwd)});
const errors = [];
await session.bindExtensions({onError: error => errors.push(error.error)});
const port = {
  on: process.on.bind(process), off: process.off.bind(process),
  send(frame) {
    process.send(frame);
    if (frame.type === 'steer' && frame.status === 'queued') release();
  },
};
try {
  const result = await runBackgroundAgent(session, port, prompt, params);
  assert.deepEqual(errors, []);
  process.send(result);
} finally {
  await emitSessionShutdownEvent(session.extensionRunner, {type:'session_shutdown',reason:'quit'});
  session.dispose();
  process.disconnect();
}
