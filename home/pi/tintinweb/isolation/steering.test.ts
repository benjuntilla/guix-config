// Bridge-level acknowledgement, disconnect and failed-reload cases with scripted children.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { attachWorkers } from './bridge.ts';

let session = 0;
const keepAlive = setInterval(() => {}, 1000); // ack deadlines are unref'd timers
function lab(options = {}) {
  const id = `s${session++}`;
  const children = [], ctx = { cwd: '/lab', sessionManager: { getSessionId: () => id, getSessionFile: () => '', getEntries: () => [] } };
  let api, fail = false, appendFails = 0;
  function activate() {
    const pi = Object.assign(new EventEmitter(), { appendEntry() { if (appendFails > 0) { appendFails--; throw new Error('journal down'); } } });
    attachWorkers(pi, () => {
      const child = Object.assign(new EventEmitter(), { pid: 100 + children.length, connected: true, frames: [],
        send(frame, done) {
          if (child.broken) throw new Error('EPIPE');
          child.frames.push(frame); done?.();
        },
        kill() { child.killed = true; queueMicrotask(() => child.emit('exit', null, 'SIGTERM')); return true; } });
      children.push(child);
      return child;
    }, connection => { if (fail) { fail = false; throw new Error('activation failed'); } api = connection; }, options);
    try { pi.emit('session_start', {}, ctx); } catch {}
    return pi;
  }
  return { children, activate, get api() { return api; }, failNext() { fail = true; }, failAppends(n) { appendFails = n; } };
}

const tick = () => new Promise(r => setTimeout(r, 5));
const steersTo = (child, i = -1) => child.frames.filter(f => f.type === 'steer').at(i);

// queued and handled come only from the worker's own acknowledgement.
let t = lab({ ackMs: 30 });
t.activate();
const a = t.api.start('a');
const [child] = t.children;
const early = t.api.steer(a, 'before ready');
assert.equal(steersTo(child), undefined, 'pre-start steer must wait for readiness');
child.emit('message', { type: 'ready' });
child.emit('message', { type: 'steer', nonce: steersTo(child).nonce, status: 'queued' });
assert.equal(await early, 'queued');
const handled = t.api.steer(a, 'consumed by extension');
child.emit('message', { type: 'steer', nonce: steersTo(child).nonce, status: 'handled' });
assert.equal(await handled, 'handled');
const rejected = t.api.steer(a, 'refused');
child.emit('message', { type: 'steer', nonce: steersTo(child).nonce, status: 'rejected' });
assert.equal(await rejected, 'failed');
const forged = t.api.steer(a, 'forged ack');
child.emit('message', { type: 'steer', nonce: 'not-the-nonce', status: 'queued' });
assert.equal(await forged, 'failed', 'an unknown nonce cannot acknowledge, so the deadline fails it');
child.broken = true;
assert.equal(await t.api.steer(a, 'pipe'), 'failed');
child.broken = false;
const pending = t.api.steer(a, 'pending at disconnect');
child.connected = false;
child.emit('disconnect');
assert.equal(await pending, 'failed');
assert.equal(await t.api.steer(a, 'after close'), 'failed');
assert.throws(() => t.api.steer(a, '  '), /not running|Invalid/);
child.emit('exit', 0, null);
assert.equal(t.api.inspect(a).status, 'error');

// A pending steer survives reload and is acknowledged to the new activation.
t = lab({ ackMs: 1000 });
const first = t.activate();
const b = t.api.start('b');
t.children[0].emit('message', { type: 'ready' });
const across = t.api.steer(b, 'during reload');
first.emit('session_shutdown', { reason: 'reload' });
t.children[0].emit('message', { type: 'steer', nonce: steersTo(t.children[0]).nonce, status: 'queued' });
t.activate();
assert.equal(await across, 'queued');
assert.equal(t.api.inspect(b).steering, 'queued');

// Failed reload: the replacement activation throws, a later one recovers the
// same worker; with no replacement at all the grace timer stops the worker.
t = lab({ graceMs: 40 });
let host = t.activate();
const c = t.api.start('c');
const before = t.api;
t.children[0].emit('message', { type: 'ready' });
host.emit('session_shutdown', { reason: 'reload' });
t.failNext();
host = t.activate();
assert.equal(t.api, before, 'failed activation must not publish a connection');
host = t.activate();
assert.notEqual(t.api, before);
assert.equal(t.api.inspect(c).pid, 100);
assert.equal(t.children.length, 1, 'no restart on reattach');
host.emit('session_shutdown', { reason: 'reload' });
await new Promise(r => setTimeout(r, 80));
assert.ok(t.children[0].killed, 'orphaned worker is stopped after the grace period');
const recovered = t.activate();
assert.equal(t.api.inspect(c), undefined, 'an expired pool is not resurrected');
recovered.emit('session_shutdown', { reason: 'quit' });

// Bounded launch: a third job waits, and a stopped job frees its slot only at exit.
t = lab({ maxConcurrent: () => 2 });
t.activate();
const ids = ['x', 'y', 'z'].map(p => t.api.start(p));
assert.equal(t.children.length, 2);
assert.equal(t.api.inspect(ids[2]).status, 'queued');
assert.equal(t.api.stop(ids[0]), true);
assert.equal(t.children.length, 2, 'slot stays charged until the OS exit');
await tick();
assert.equal(t.children.length, 3);
assert.equal(t.api.inspect(ids[0]).status, 'stopped');
assert.equal(t.api.stop(ids[0]), false);
// Eviction: only a delivered job whose process has exited, by timer or dismiss.
t = lab({ evictMs: 40, maxConcurrent: () => 3 });
host = t.activate();
const [done, running, uncertain] = ['done', 'running', 'uncertain'].map(p => t.api.start(p));
for (const c of t.children) c.emit('message', { type: 'ready' });
t.children[0].emit('message', { type: 'result', status: 'completed', result: 'ok' });
assert.equal(t.api.dismiss(done), 0, 'result delivered but the process has not exited yet');
t.children[0].emit('exit', 0, null);
t.failAppends(1);
t.children[2].emit('message', { type: 'result', status: 'completed', result: 'ok' });
t.children[2].emit('exit', 0, null);
assert.equal(t.api.inspect(uncertain).deliveryPending, true);
assert.equal(t.api.dismiss(running), 0, 'a running job is never evicted');
let views = 0;
t.api.watch(() => { views++; });
await new Promise(r => setTimeout(r, 120));
assert.equal(t.api.inspect(done), undefined, 'evicted once delivered, exited and older than evictMs');
assert.equal(t.api.inspect(uncertain)?.deliveryPending, true, 'an uncertain write blocks eviction');
assert.equal(t.api.inspect(running).status, 'running');
assert.ok(views > 0, 'the view is told to drop evicted rows');
assert.equal(t.api.retryDelivery(uncertain), true);
assert.equal(t.api.dismiss(), 1, 'dismiss() takes every evictable job, not the running one');
assert.deepEqual(t.api.roster().map(j => j.id), [running]);
host.emit('session_shutdown', { reason: 'quit' });

clearInterval(keepAlive);
console.log('Eviction (timer, dismiss, delivered and exited only), steering acks (queued, handled, rejected, forged, broken pipe, disconnect), reload handoff, failed reload, grace expiry and concurrency passed');
