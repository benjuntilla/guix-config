#!/usr/bin/env node
// Install patched Tintinweb into <profile>/local/tintinweb-0.27.0. Run once per Pi
// profile before starting Pi. Leaves Pi's managed npm tree alone.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const base = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'), 'local');
const target = join(base, 'tintinweb-0.27.0');
const patches = ['parent-bg', 'worker-policy', 'stability', 'viewer-controls', 'viewer-index', 'isolation/transport'];
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });

mkdirSync(base, { recursive: true });
const stage = mkdtempSync(join(base, '.tintinweb.'));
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
  if (!existsSync(target)) renameSync(stage, target);
  else {
    try { sh('diff', ['-qr', join(target, 'node_modules/@tintinweb/pi-subagents'), pkg]); }
    catch { throw new Error(`Move ${target} aside before replacing the local patch set.`); }
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
