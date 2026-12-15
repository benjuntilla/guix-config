// node entry.test.ts /path/to/pi-coding-agent /path/to/dir-with-node_modules
// The installed package must load through the entry patch.ts adds (src/isolated-host.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [, , piDir, lab] = process.argv.map((a, i) => (i > 1 ? resolve(a) : a));
const pkg = join(lab, 'node_modules/@tintinweb/pi-subagents');
assert.deepEqual(JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).pi.extensions, ['./src/isolated-host.ts']);
const root = mkdtempSync(join(tmpdir(), 'pi-entry-'));
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
try {
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } =
    await import(join(piDir, 'dist/index.js'));
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: process.env.PI_CODING_AGENT_DIR, settingsManager,
    noContextFiles: true, additionalExtensionPaths: [pkg] });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const host = extensions.find(e => e.path.endsWith('isolated-host.ts'));
  assert.ok(host, 'installed entry loaded');
  for (const tool of ['Agent', 'get_subagent_result', 'steer_subagent']) assert.ok(host.tools.has(tool), tool);
  assert.ok(loader.getSkills().skills.some(s => s.name === 'workflow-authoring'), 'package skills still load');
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
  const { session } = await createAgentSession({ cwd: root, resourceLoader: loader, modelRuntime, settingsManager,
    sessionManager: SessionManager.inMemory(root), model: modelRuntime.getModels().find(m => m.type === 'chat') });
  const bindErrors = [];
  await session.bindExtensions({ onError: e => bindErrors.push(e.error) });
  assert.deepEqual(bindErrors, []);
  session.dispose();
  console.log('Installed entry: isolated host loads with Agent tools and package skills');
} finally { rmSync(root, { recursive: true, force: true }); }
