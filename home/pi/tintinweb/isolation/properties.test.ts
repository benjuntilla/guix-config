// Seeded scheduling against the actual bridge. No SDK, network or wall-clock delays.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { attachWorkers } from './bridge.ts';

function run(seed, traceFile) {
  let x = seed;
  const pick = n => (x = (1664525 * x + 1013904223) >>> 0) % n;
  const journal = [], jobs = [], retired = [], trace = [];
  let api, pi, epoch = 0, phase = 'on', fault;
  const manager = { getSessionId: () => `seed-${seed}`, getSessionFile: () => '/fixture',
    getEntries() {
      if (fault === 'read') throw Error('unavailable journal');
      return journal;
    } };
  const ctx = { cwd: '/fixture', sessionManager: manager };
  function connect() {
    const host = new EventEmitter();
    host.appendEntry = (customType, data) => {
      assert.equal(host, pi, 'stale publisher');
      assert.equal(phase, 'on');
      if (fault === 'before') { fault = undefined; throw Error('write rejected'); }
      journal.push({ type: 'custom', customType, data });
      if (fault === 'after') { fault = undefined; throw Error('post-commit observer'); }
    };
    pi = host;
    attachWorkers(host, () => {
      const child = Object.assign(new EventEmitter(), { pid: jobs.length + 1, connected: true,
        send(frame) { if (frame.type === 'steer') this.sent++; }, sent: 0, kill() { this.killed = true; } });
      jobs.push({ child });
      return child;
    }, connection => { api = connection; });
    host.emit('session_start', {}, ctx);
  }
  function observe(action) {
    const ack = [], writes = [0, 0], status = ['new', 'new'];
    for (const [i, job] of jobs.entries()) {
      const rows = journal.filter(e => e.data.id === job.id);
      assert.ok(rows.length <= 1, 'duplicate journal entry');
      if (rows.length) assert.deepEqual(rows[0].data, job.expected);
      writes[i] = rows.length;
      status[i] = job.evicted ? 'evicted' : job.expected?.status ?? 'running';
      if (phase === 'on' && job.evicted) {
        assert.equal(api.inspect(job.id), undefined);
        ack.push(i + 1);
      } else if (phase === 'on') {
        const seen = api.inspect(job.id);
        assert.equal(seen.status, status[i]);
        assert.equal(seen.pid, job.child.pid);
        if (seen.delivered) { assert.equal(rows.length, 1); ack.push(i + 1); }
        if (job.expected && !seen.delivered) assert.equal(seen.deliveryPending, true);
      }
    }
    assert.equal(journal.length, writes[0] + writes[1]);
    if (traceFile && action) trace.push({ action, state: { phase, epoch, jobs: status, writes,
      ...(phase === 'on' ? { ack } : {}) } });
  }
  function dismiss(job) {
    if (job.evicted) return;
    const seen = api.inspect(job.id);
    const ok = !!(seen?.delivered && seen.exited);
    assert.equal(api.dismiss(job.id), ok ? 1 : 0, 'only a delivered, exited job is evicted');
    if (ok) { job.evicted = true; evictions++; }
    observe(ok ? 'Evict' : null);
  }
  function start() {
    const id = api.start('fixture');
    const job = jobs.at(-1);
    job.id = id;
    job.child.emit('message', {type: 'ready'});
    observe('Start');
  }
  function detach() {
    retired.push({ api, pi });
    pi.emit('session_shutdown', { reason: 'reload' });
    phase = 'gap';
    observe('Detach');
  }
  function attach() {
    phase = 'on'; epoch++;
    connect();
    observe('Attach');
  }
  function finish(job, how) {
    const { child, id } = job;
    const expected = how === 0 ? { status:'completed', result:`done-${id}` }
      : { status:'error', result: how === 1 ? 'IPC' : 'Worker exited without a result: SIGKILL' };
    const first = !job.expected;
    job.expected ??= { id, ...expected };
    const count = journal.length;
    if (how === 0) child.emit('message', { type:'result', ...expected });
    if (how === 1) child.emit('error', Error('IPC'));
    if (how === 2) child.emit('exit', null, 'SIGKILL');
    if (phase !== 'on' || !first) assert.equal(journal.length, count);
    observe(first ? 'Finish' : null);
  }
  function retry(job) {
    const prior = api.inspect(job.id);
    const ok = api.retryDelivery(job.id);
    assert.equal(ok, !!api.inspect(job.id).delivered);
    observe(prior.deliveryPending ? 'Retry' : null);
  }
  connect();
  start();
  if (traceFile) {
    // Include both uncertain-write outcomes, a crash in the gap, and a duplicate frame.
    const [job] = jobs;
    fault = 'after'; finish(job, 0); finish(job, 1);
    fault = 'read'; retry(job); fault = undefined;
    start(); detach(); finish(jobs[1], 2);
    fault = 'before'; attach(); fault = undefined; retry(jobs[1]); dismiss(jobs[1]);
    detach(); attach();
  } else {
    for (let i = 0; i < 40; i++) {
      const job = jobs[pick(jobs.length)];
      fault = [undefined, 'before', 'after', 'read'][pick(7)];
      switch (pick(11)) {
        case 0: if (phase === 'on' && jobs.length < 2) start(); break;
        case 1: if (phase === 'on' && epoch < 2) detach(); break;
        case 2: if (phase === 'gap') attach(); break;
        case 3: if (phase === 'on' && !job.evicted) retry(job); break;
        case 4: if (retired.length) {
          const old = retired[pick(retired.length)];
          assert.throws(() => old.api.start('no'), /detached/);
          assert.throws(() => old.api.steer(job.id, 'no'), /detached/);
          assert.throws(() => old.api.retryDelivery(job.id), /detached/);
          old.pi.emit('session_shutdown', { reason:'quit' });
        } break;
        case 5: if (phase === 'on') {
          if (job.expected) assert.throws(() => api.steer(job.id, 'late'), /not running/);
          else { const before = job.child.sent; api.steer(job.id, 'go'); assert.equal(job.child.sent, before + 1); }
        } break;
        case 6: job.child.emit('message', { type:'ready' }); break;
        case 7: if (phase === 'on') dismiss(job); break;
        default: finish(job, pick(3));
      }
      observe();
    }
  }
  fault = undefined;
  if (phase === 'gap') attach();
  for (const job of jobs) { if (!job.expected) finish(job, 0); if (!job.evicted) retry(job); }
  assert.equal(journal.length, jobs.length);
  pi.emit('session_shutdown', { reason:'quit' });
  phase = 'quit';
  assert.throws(() => api.inspect(jobs[0].id), /detached/);
  observe('Quit');
  if (traceFile) writeFileSync(traceFile, trace.map(row => JSON.stringify(row)).join('\n') + '\n');
}

let evictions = 0;
for (let seed = 1; seed <= 1000; seed++) {
  try { run(seed); } catch (e) { console.error('Failing seed:', seed); throw e; }
}
if (process.argv[2]) run(1001, process.argv[2]);
console.log(`1,000 schedules × 40 randomized steps (${evictions} evictions) plus clean drain passed`);
