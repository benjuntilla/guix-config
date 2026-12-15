// Off-profile verification for home/pi/antigravity/install.ts. Never touches ~/.pi.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let tmp: string;
let pkg: string;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'pi-antigravity-check-'));
  execFileSync(process.execPath, [join(here, 'install.ts')], {
    stdio: 'pipe',
    env: { ...process.env, PI_CODING_AGENT_DIR: tmp },
  });
  pkg = join(tmp, 'local/pi-antigravity-0.17.0/node_modules/pi-antigravity');
});

after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

test('install is idempotent on second run', () => {
  assert.ok(existsSync(join(pkg, 'src/acp/mux-daemon.mjs')));
  const out = execFileSync(process.execPath, [join(here, 'install.ts')], {
    encoding: 'utf8',
    env: { ...process.env, PI_CODING_AGENT_DIR: tmp },
  });
  assert.equal(out.trim(), '');
});

test('transport defaults: mux on, auto-approve on, telemetry off, tuned Go env', () => {
  const out = execFileSync(
    'bun',
    [
      '-e',
      `
      const m = await import(${JSON.stringify(join(pkg, 'src/acp/transport.ts'))});
      const res = {
        muxDefault: m.isAcpMuxEnabled(),
        autoApproveDefault: m.isAcpAutoApproveEnabled(),
        telemetryDefault: m.isAcpTelemetryEnabled(),
        muxEnv: m.resolveAgyRuntimeEnv({}, true),
        directEnv: m.resolveAgyRuntimeEnv({}, false),
      };
      process.env.ANTIGRAVITY_ACP_MUX = '0';
      process.env.ANTIGRAVITY_ACP_AUTO_APPROVE = '0';
      process.env.ANTIGRAVITY_ACP_TELEMETRY = '1';
      res.muxOptOut = m.isAcpMuxEnabled();
      res.autoApproveOptOut = m.isAcpAutoApproveEnabled();
      res.telemetryOptIn = m.isAcpTelemetryEnabled();
      console.log(JSON.stringify(res));
      `,
    ],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } },
  );
  const res = JSON.parse(out.trim());
  assert.equal(res.muxDefault, true);
  assert.equal(res.autoApproveDefault, true);
  assert.equal(res.telemetryDefault, false);
  assert.equal(res.muxOptOut, false);
  assert.equal(res.autoApproveOptOut, false);
  assert.equal(res.telemetryOptIn, true);
  assert.deepEqual(res.muxEnv, { GOMEMLIMIT: '512MiB', GOGC: '50', GOMAXPROCS: '2' });
  assert.deepEqual(res.directEnv, { GOMEMLIMIT: '300MiB', GOGC: '50', GOMAXPROCS: '2' });
});

test('normal and helper AcpClients share one mux daemon with uniform args', () => {
  const fakeAgy = join(tmp, 'fake-agy');
  writeFileSync(
    fakeAgy,
    `#!${process.execPath}
let nextSid = 1;
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl = buf.indexOf('\\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: {
              name: 'fake-agy',
              version: JSON.stringify({
                pid: process.pid,
                argv: process.argv.slice(2),
                GOMEMLIMIT: process.env.GOMEMLIMIT,
                GOGC: process.env.GOGC,
                GOMAXPROCS: process.env.GOMAXPROCS,
              }),
            },
          },
        }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sid-' + (nextSid++) },
        }) + '\\n');
      } else if (msg.method === 'session/close') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
      }
    }
    nl = buf.indexOf('\\n');
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const out = execFileSync(
    'bun',
    [
      '-e',
      `
      const { AcpClient } = await import(${JSON.stringify(join(pkg, 'src/acp/process.ts'))});
      const c1 = new AcpClient({ binary: ${JSON.stringify(fakeAgy)}, dangerouslySkipPermissions: true });
      const c2 = new AcpClient({ binary: ${JSON.stringify(fakeAgy)} });
      const [i1, i2] = await Promise.all([c1.start(), c2.start()]);
      const [s1, s2] = await Promise.all([
        c1.newSession({ cwd: process.cwd(), mcpServers: [] }),
        c2.newSession({ cwd: process.cwd(), mcpServers: [] }),
      ]);
      await Promise.all([c1.closeSession(s1.sessionId), c2.closeSession(s2.sessionId)]);
      await Promise.all([c1.stop(), c2.stop()]);
      console.log(JSON.stringify({
        info1: JSON.parse(i1.agentInfo.version),
        info2: JSON.parse(i2.agentInfo.version),
        s1: s1.sessionId,
        s2: s2.sessionId,
      }));
      `,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PI_CODING_AGENT_DIR: tmp,
        ANTIGRAVITY_ACP_MUX_IDLE_MS: '500',
      },
    },
  );
  const res = JSON.parse(out.trim());
  assert.equal(res.info1.pid, res.info2.pid);
  assert.deepEqual(res.info1.argv, ['acp', '--stdio', '--disable-telemetry']);
  assert.equal(res.info1.GOMEMLIMIT, '512MiB');
  assert.equal(res.info1.GOGC, '50');
  assert.equal(res.info1.GOMAXPROCS, '2');
  assert.notEqual(res.s1, res.s2);
  const socks = readdirSync(join(tmp, 'run')).filter((f) => f.endsWith('.sock'));
  assert.equal(socks.length, 1);
});
