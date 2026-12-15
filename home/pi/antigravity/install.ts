#!/usr/bin/env node
// Install patched pi-antigravity into <profile>/local/pi-antigravity-0.17.0. Guix Home runs
// this on every reconfigure (home/home.scm); it does nothing unless the lockfile or patches
// changed since the last install, so it only needs the network when they did.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const base = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'), 'local');
const target = join(base, 'pi-antigravity-0.17.0');
const stampFile = join(target, '.inputs');
const patches = ['acp-mux-and-defaults'];
const inputs = ['package.json', 'package-lock.json', ...patches.map((p) => `${p}.patch`)];
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });

const hash = createHash('sha256');
for (const f of inputs) hash.update(f).update(readFileSync(join(here, f)));
const stamp = hash.digest('hex');
if (existsSync(stampFile) && readFileSync(stampFile, 'utf8') === stamp) process.exit(0);

mkdirSync(base, { recursive: true });
const stage = mkdtempSync(join(base, '.pi-antigravity.'));
const old = `${target}.old`;
try {
  for (const f of ['package.json', 'package-lock.json']) copyFileSync(join(here, f), join(stage, f));
  sh('npm', ['ci', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund'], stage);
  const pkg = join(stage, 'node_modules/pi-antigravity');
  for (const p of patches) sh('git', ['apply', '--whitespace=error', join(here, `${p}.patch`)], pkg);
  writeFileSync(join(stage, '.inputs'), stamp);
  // Swap in the new tree; running Pi processes pick it up on their next /reload
  rmSync(old, { recursive: true, force: true });
  if (existsSync(target)) renameSync(target, old);
  renameSync(stage, target);
  console.log(`Installed patched pi-antigravity into ${target}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
}
