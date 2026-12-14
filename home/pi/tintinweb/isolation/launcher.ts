import { fork } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import { installTransport } from './fleet.ts';

// Workers share the parent's profile: Pi locks auth.json and settings across
// processes. worker.ts loads only the router and Tintinweb, never the
// profile's other extensions or MCP. Child sessions go to their own directory
// so they do not clutter /resume.
export function isolatedHost(pi, tintinweb, { pkg, ...options }) {
  const piDir = getPackageDir();
  const profile = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent');
  function launch(params = {}) {
    const env = { HOME: process.env.HOME ?? homedir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: profile,
      PI_CODING_AGENT_SESSION_DIR: join(profile, 'worker-sessions'), PI_SKIP_VERSION_CHECK: '1', PI_TINTINWEB_WORKER: '1',
      MULTIPASS_ROUTER_CONFIG: join(profile, 'multipass-router.json') };
    return fork(new URL('./worker.ts', import.meta.url), [piDir, pkg, '--no-mcp'],
      { cwd: params.cwd ?? process.cwd(), env, execArgv: [] });
  }
  tintinweb(pi, (manager, refresh) => installTransport(pi, manager, refresh, launch, options));
}
