// EVERYSTATE=/path/to/everystate JAVA=/path/to/java TLC_JAR=/path/to/tla2tools.jar node check.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { EVERYSTATE = 'everystate', JAVA = 'java', TLC_JAR } = process.env;
assert.ok(TLC_JAR, 'Set TLC_JAR to the path of tla2tools.jar');
const here = fileURLToPath(new URL('.', import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), 'pi-handoff-'));
function check(cmd, args, expected = 0) {
  const { error, status, stdout, stderr } = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60000 });
  if (error) throw error;
  assert.equal(status, expected, `${cmd}: ${stdout}\n${stderr}`);
  return stdout;
}
try {
  copyFileSync(join(here, 'Handoff.tla'), join(cwd, 'Handoff.tla'));
  copyFileSync(join(here, 'HandoffTrace.cfg'), join(cwd, 'HandoffTrace.cfg'));
  const config = readFileSync(join(here, 'Handoff.cfg'), 'utf8');
  console.log(check(process.execPath, [join(here, 'properties.test.ts'), 'trace.jsonl']).trim());
  const tlc = (cfg, meta, code) => check(JAVA, ['-XX:-UseContainerSupport', '-XX:ActiveProcessorCount=2', '-XX:+UseSerialGC',
    '-Xmx1g', '-cp', resolve(TLC_JAR), 'tlc2.TLC', '-workers', '1', '-metadir', meta, '-config', cfg, 'Handoff.tla'], code);
  for (const [bug, violation] of [['none'], ['blind', 'AtMostOnce'], ['stale', 'Fenced'], ['unbounded', 'Bounded'], ['leak', 'SettledSteer'], ['evict', 'EvictSafe']]) {
    const cfg = `Handoff-${bug}.cfg`;
    writeFileSync(join(cwd, cfg), config.replace('"none"', JSON.stringify(bug)));
    const configs = violation ? [cfg] : [cfg, 'HandoffTrace.cfg'];
    for (const file of configs) {
      const code = violation ? 12 : 0;
      const es = JSON.parse(check(EVERYSTATE, ['-json', '-config', file, 'Handoff.tla'], code).trim().split('\n').at(-1));
      const out = tlc(file, `states-${file}`, code);
      if (violation) {
        assert.equal(es.name, violation);
        assert.ok(out.includes(`Invariant ${violation} is violated`), out);
        console.log(`Negative control ${bug}: TLC and Everystate both report ${violation}`);
      } else {
        assert.equal(es.status, 'ok');
        assert.match(out, /Model checking completed. No error has been found/);
        // TLC prints progress lines too; the final summary is the last one.
        const count = Number([...out.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1].replaceAll(',', ''));
        assert.equal(count, es.distinct);
        console.log(`${file}: TLC and Everystate agree on ${count} states; safety, Progress and SteerResolves hold`);
      }
    }
  }
  console.log(check(EVERYSTATE, ['conform', '-trace', 'trace.jsonl', '-config', 'HandoffTrace.cfg', 'Handoff.tla']).trim());
} finally { rmSync(cwd, { recursive: true, force: true }); }
