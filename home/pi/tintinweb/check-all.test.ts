// Every off-profile acceptance check for GOAL.md, against Tintinweb installed the way Pi installs it
// and patched by ../patch.ts (../patches/@tintinweb/pi-subagents@0.27.0).
//   npm test                                    (in home/pi/tintinweb)
//   node --test --test-name-pattern=worker check-all.test.ts
// Needs Node, Bun, Git, Python and a Pi install. The model check needs Java and tla2tools.jar
// in ~/.local/share/tla, or JAVA, TLC_JAR and EVERYSTATE; it is skipped without them. Never touches ~/.pi.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyAll } from '../patch.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_DIR ?? join(homedir(), '.bun/install/global/node_modules/@earendil-works/pi-coding-agent');
// Optional: the old pi-background-tasks, if still installed, reproduces the original crash warnings
const oldBg = join(homedir(), '.pi/agent/npm/node_modules/pi-background-tasks/dist/extensions/background-tasks.js');
const bg = process.env.PI_BG_EXTENSION ?? (existsSync(oldBg) ? oldBg : '');
const globals = dirname(dirname(pi));
// Model checkers: env overrides, else ~/.local/share/tla (Java + tla2tools.jar) and Everystate from npm
const tla = join(homedir(), '.local/share/tla');
const found = (env: string | undefined, path: string) => env ?? (existsSync(path) ? path : undefined);
const JAVA = found(process.env.JAVA, join(tla, 'jre/bin/java'));
const TLC_JAR = found(process.env.TLC_JAR, join(tla, 'tla2tools.jar'));
const EVERYSTATE = found(process.env.EVERYSTATE, join(homedir(), 'src/propengine/node_modules/everystate/native/linux-x64/everystate'));
let tmp, lab, pkg;

// Run one check; show its last line on success and its full output on failure.
function run(t, cmd, args, env = {}) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ...env } });
    t.diagnostic(out.trim().split('\n').at(-1));
  } catch (e) {
    throw new Error(`${cmd} ${args.join(' ')}\n${e.stdout ?? ''}${e.stderr ?? ''}`);
  }
}
const bun = (t, file, ...args) => run(t, 'bun', ['--no-env-file', '--no-install', 'run', file, ...args], { NODE_PATH: globals });

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'tintinweb-check-'));
  lab = join(tmp, 'npm');
  execFileSync('npm', ['install', '@tintinweb/pi-subagents@0.27.0', '--prefix', lab, '--legacy-peer-deps', '--no-audit', '--no-fund'], { stdio: 'ignore' });
  const { errors } = applyAll(tmp);
  if (errors.length) throw new Error(errors.join('\n'));
  pkg = join(lab, 'node_modules/@tintinweb/pi-subagents');
});
after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

test('compatibility: router and reload guard', t => bun(t, join(here, '../subagent-compat.test.ts')));
test('stability: eviction', t => run(t, 'node', [join(here, 'eviction.test.ts'), pi], { TINTINWEB_PACKAGE: pkg }));
test('stability: slow shutdown and crash control', t => run(t, 'node', [join(here, 'stability.test.ts'), pi, lab, ...(bg ? [bg] : [])]));
test('bridge: randomized properties', t => run(t, 'node', [join(here, 'isolation/properties.test.ts')]));
test('bridge: steering, failed reload and eviction', t => run(t, 'node', [join(here, 'isolation/steering.test.ts')]));
test('reload guard against the staged RPC', t => bun(t, join(here, 'isolation/reload-guard.test.ts'), lab));
test('SDK reload handoff', t => run(t, 'node', [join(here, 'isolation/host.test.ts'), pi, lab]));
test('installed entry', t => run(t, 'node', [join(here, 'isolation/entry.test.ts'), pi, lab]));
test('worker process', t => run(t, 'node', [join(here, 'isolation/worker.test.ts'), pi, lab]));
test('FleetView and /agents in a real terminal', t =>
  run(t, 'python3', [join(here, 'viewer-pty.test.py')], { TINTINWEB_MODULES: join(lab, 'node_modules') }));
test('isolated workers in a real terminal', t =>
  run(t, 'python3', [join(here, 'viewer-pty.test.py')], { TINTINWEB_PACKAGE: pkg }));
test('TLC, Everystate and trace conformance', { skip: !(JAVA && TLC_JAR && EVERYSTATE) && 'install ~/.local/share/tla or set JAVA, TLC_JAR and EVERYSTATE' },
  t => run(t, 'node', [join(here, 'isolation/check.ts')], { JAVA, TLC_JAR, EVERYSTATE } as Record<string, string>));
