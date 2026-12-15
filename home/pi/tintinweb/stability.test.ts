// Run against a disposable staged package, then reverse only the two stability patches.
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const here = dirname(fileURLToPath(import.meta.url));
const [, , pi, staged, bg] = process.argv;
const control = mkdtempSync(join(tmpdir(), 'pi-eviction-control-'));
function check(folder, mode, fails = false) {
  const {status,stdout,stderr,error} = spawnSync(process.execPath,[join(here,'eviction.test.ts'),resolve(pi)],{
    // The real pi-background-tasks reproduces the original warnings; the slow fixture alone still covers the race
    env: { PATH: process.env.PATH, SLOW:mode, ...(bg && { REAL_BG: resolve(bg) }),
      TINTINWEB_PACKAGE:resolve(folder,'node_modules/@tintinweb/pi-subagents') },
    encoding:'utf8',timeout:26000 });
  if (error) throw error;
  if (fails) {
    assert.equal(status,1);
    assert.match(stderr, /This extension ctx is stale/);
    assert.match(stderr, /Timeout\..*slow\.ts/);
    console.log('Negative control: unhandled stale UI timer terminated the disposable SDK host');
  } else {
    assert.equal(status,0,stdout+stderr);
    if (mode === 'control') assert.match(stdout,/stale timer callbacks/);
    else assert.match(stdout,/timers: 0, stopped: 3, stale: 0/);
    console.log(stdout.trim());
  }
}
try {
  cpSync(join(staged,'node_modules'),join(control,'node_modules'),{ recursive:true,verbatimSymlinks:true });
  const cwd = join(control,'node_modules/@tintinweb/pi-subagents');
  for (const name of ['03-stability','01-parent-bg']) {
    execFileSync('git',['apply','-R',join(here,`../patches/@tintinweb/pi-subagents@0.27.0/${name}.patch`)],{cwd});
  }
  check(control,'control');
  check(control,'fatal',true);
  check(staged,'fatal');
} finally { rmSync(control,{recursive:true,force:true}); }
