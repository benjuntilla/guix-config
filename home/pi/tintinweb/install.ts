#!/usr/bin/env node
// Install patched Tintinweb into <profile>/local/tintinweb-0.27.0. Guix Home runs this on
// every reconfigure (home/home.scm); it does nothing unless the lockfile, patches or entry
// changed since the last install, so it only needs the network when they did.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const base = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'), 'local');
const target = join(base, 'tintinweb-0.27.0');
const stampFile = join(target, '.inputs');
const patches = ['parent-bg', 'worker-policy', 'stability', 'viewer-controls', 'viewer-index', 'isolation/transport', 'isolation/project-agents'];
const inputs = ['package.json', 'package-lock.json', 'isolation/entry.ts', ...patches.map((p) => `${p}.patch`)];
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });

// The launcher path is baked into the entry, so a moved checkout counts as a change too
const hash = createHash('sha256').update(here);
for (const f of inputs) hash.update(f).update(readFileSync(join(here, f)));
const stamp = hash.digest('hex');
if (existsSync(stampFile) && readFileSync(stampFile, 'utf8') === stamp) process.exit(0);

mkdirSync(base, { recursive: true });
const stage = mkdtempSync(join(base, '.tintinweb.'));
const old = `${target}.old`;
try {
  for (const f of ['package.json', 'package-lock.json']) copyFileSync(join(here, f), join(stage, f));
  sh('npm', ['ci', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund'], stage);
  const pkg = join(stage, 'node_modules/@tintinweb/pi-subagents');
  for (const p of patches) sh('git', ['apply', '--whitespace=error', join(here, `${p}.patch`)], pkg);
  // Background Agent calls run as separate worker processes (isolation/README.md).
  const entry = readFileSync(join(here, 'isolation/entry.ts'), 'utf8');
  writeFileSync(join(pkg, 'src/isolated-host.ts'), entry.replaceAll('@@LAUNCHER@@', join(here, 'isolation/launcher.ts')));
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  manifest.pi.extensions = ['./src/isolated-host.ts'];
  writeFileSync(join(pkg, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(stage, '.inputs'), stamp);
  // Swap in the new tree; running Pi processes pick it up on their next /reload
  rmSync(old, { recursive: true, force: true });
  if (existsSync(target)) renameSync(target, old);
  renameSync(stage, target);
  console.log(`Installed patched Tintinweb into ${target}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
}
