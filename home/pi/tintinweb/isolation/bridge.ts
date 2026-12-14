// The process owns IPC endpoints. Pi activations only subscribe, so a reload
// never leaves a child holding a callback into an invalid ExtensionContext.
import { randomUUID } from 'node:crypto';

const sessions = globalThis[Symbol.for('ben.tintinweb.isolation.prototype.v1')] ??= new Map();
const resultType = 'isolated-worker-result';
const limit = 32;

function changed(pool, job) {
  try { pool.changed?.(job.id); }
  catch (error) { console.error('Worker view update failed:', error.message); }
}

function settleSteer(pool, job, nonce, status) {
  const pending = job.pending.get(nonce);
  if (!pending) return;
  job.pending.delete(nonce);
  clearTimeout(pending.timer);
  job.steering = status;
  pending.resolve(status);
  changed(pool, job);
}

function sendSteer(pool, job, nonce, pending) {
  if (pending.sent) return;
  pending.sent = true;
  const fail = () => settleSteer(pool, job, nonce, 'failed');
  if (!job.child?.connected) return fail();
  try {
    job.child.send({ type: 'steer', nonce, message: pending.message }, err => { if (err) fail(); });
  } catch { fail(); }
}

function finish(pool, job, status, result) {
  if (job.terminal) return;
  job.status = status;
  job.terminal = { status, result };
  job.completedAt = Date.now();
  for (const nonce of job.pending.keys()) settleSteer(pool, job, nonce, 'failed');
  pool.publish?.(job);
  job.resolve();
  if (!job.child) job.resolveExit();
  changed(pool, job);
}

function terminate(job) {
  if (!job.child || job.stopping) return false;
  job.stopping = job.child.kill();
  if (job.stopping) job.killTimer = setTimeout(() => job.child?.kill('SIGKILL'), 3000).unref();
  return job.stopping;
}

function launchJob(pool, job) {
  job.status = 'starting';
  try {
    const child = pool.launch(job.params);
    job.child = child;
    job.pid = child.pid;
    child.on('message', frame => {
      if (job.terminal || !frame || job.stopping) return;
      switch (frame.type) {
        case 'ready':
          job.status = 'running';
          for (const [nonce, pending] of job.pending) sendSteer(pool, job, nonce, pending);
          break;
        case 'turn': job.turns = frame.count; break;
        case 'activity': job.toolUses = (job.toolUses ?? 0) + 1; break;
        case 'line':
          if (frame.role === 'user' && job.messages.length === 1 && job.messages[0].content === frame.text) break;
          job.messages.push({role:frame.role,content:[{type:'text',text:frame.text}]});
          break;
        case 'steer':
          return settleSteer(pool, job, frame.nonce,
            ['queued', 'handled'].includes(frame.status) ? frame.status : 'failed');
        case 'transcript': job.messages = frame.messages; break;
        case 'result': return finish(pool, job, frame.status, frame.result);
        default: return;
      }
      changed(pool, job);
    });
    child.on('error', err => {
      finish(pool, job, 'error', err.message);
      if (!child.pid) { job.child = undefined; job.resolveExit(); drain(pool); }
      else terminate(job);
    });
    child.once('disconnect', () => {
      for (const nonce of job.pending.keys()) settleSteer(pool, job, nonce, 'failed');
      // Node often signals disconnect just before exit. Prefer the OS exit
      // reason, but do not leave a disconnected child running indefinitely.
      if (!job.terminal && !job.stopping) job.disconnectTimer = setTimeout(() => {
        finish(pool, job, 'error', 'Worker disconnected without a result');
        terminate(job);
      }, 500).unref();
    });
    child.once('exit', (code, signal) => {
      clearTimeout(job.killTimer);
      clearTimeout(job.disconnectTimer);
      job.child = undefined;
      job.resolveExit();
      if (job.stopping) finish(pool, job, 'stopped', 'Stopped by operator');
      else finish(pool, job, 'error', `Worker exited without a result: ${signal ?? code}`);
      drain(pool);
    });
    child.send({ type: 'start', prompt: job.prompt, params: job.params });
  } catch (err) {
    finish(pool, job, 'error', err.message);
    terminate(job);
  }
  changed(pool, job);
}

function drain(pool) {
  if (!pool.launch) return;
  // Charge a slot until OS exit, not just until we get a result or signal stop.
  let active = [...pool.jobs.values()].filter(job => job.child).length;
  for (const job of pool.jobs.values()) {
    if (active >= pool.max || !pool.launch) break;
    if (job.status !== 'queued') continue;
    launchJob(pool, job);
    if (job.child) active++;
  }
}

// Stock Tintinweb drops a finished record about 10 minutes after it ends. Only a
// job whose result is journaled and whose process has exited may go: at-most-once
// delivery and the slot charge both depend on it.
const evictable = job => job.terminal && job.delivered && !job.child;
function evict(pool, test) {
  let removed = 0;
  for (const [id, job] of pool.jobs) if (evictable(job) && test(job)) { pool.jobs.delete(id); removed++; }
  if (removed) try { pool.changed?.(); } catch (error) { console.error('Worker view update failed:', error.message); }
  return removed;
}

function shutdown(pool, owner) {
  if (sessions.get(owner) !== pool) return;
  sessions.delete(owner);
  clearInterval(pool.sweeper);
  for (const job of pool.jobs.values()) {
    terminate(job);
    finish(pool, job, 'stopped', 'Session closed');
  }
  pool.jobs.clear();
}

export function attachWorkers(pi, launch, connected, options = {}) {
  let detach;
  pi.on('session_start', (_event, ctx) => {
    const owner = JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile()]);
    const pool = sessions.get(owner) ?? { jobs: new Map() };
    if (pool.publish) throw new Error('Session already has a worker connection');
    const max = options.maxConcurrent?.() ?? 2;
    if (!Number.isSafeInteger(max) || max < 1) throw new Error('Invalid worker limit');
    clearTimeout(pool.orphanTimer);
    pool.max = max;
    const evictMs = options.evictMs ?? 600000;
    clearInterval(pool.sweeper);
    pool.sweeper = setInterval(() => evict(pool, job => Date.now() - job.completedAt >= evictMs),
      Math.min(evictMs, 60000)).unref();
    sessions.set(owner, pool);

    function publish(job) {
      if (!job?.terminal || job.delivered || job.publishing || pool.publish !== publish) return;
      job.publishing = true;
      try {
        // appendEntry can throw *after* changing the session. On retry, check
        // the whole session, not just the branch the user is now viewing.
        const recorded = job.uncertain && ctx.sessionManager.getEntries().some(entry =>
          entry.type === 'custom' && entry.customType === resultType && entry.data?.id === job.id);
        // Enough to answer get_subagent_result after the job is evicted or Pi restarts.
        const meta = job.params?.subagent_type && { type: job.params.subagent_type,
          description: job.params.description, startedAt: job.startedAt, completedAt: job.completedAt };
        if (!recorded) pi.appendEntry(resultType, { id: job.id, ...job.terminal, ...meta });
        job.delivered = true;
        job.uncertain = false;
      } catch {
        job.uncertain = true;
      } finally { job.publishing = false; }
      if (job.delivered) {
        try { options.notify?.(job.id, job.status, ctx); }
        catch (err) { console.error('Worker notification failed:', err.message); }
      }
    }
    pool.publish = publish;
    pool.launch = launch;
    detach = reason => {
      if (pool.publish !== publish) return;
      pool.publish = pool.changed = pool.launch = undefined;
      clearInterval(pool.sweeper);
      if (reason === 'reload') {
        // A failed reload must not orphan workers indefinitely. No new launches
        // while detached. Only the same owner may claim the suspended queue.
        pool.orphanTimer = setTimeout(() => shutdown(pool, owner), options.graceMs ?? 60000).unref();
      } else shutdown(pool, owner);
    };
    function current() {
      if (pool.publish !== publish) throw new Error('Worker connection detached');
    }
    const api = {
      watch(listener) {
        current();
        pool.changed = listener;
        return () => { if (pool.changed === listener) pool.changed = undefined; };
      },
      roster(id) {
        current();
        const jobs = id ? [pool.jobs.get(id)].filter(Boolean) : pool.jobs.values();
        return Array.from(jobs, job => ({
          id: job.id, startedAt: job.startedAt, completedAt: job.completedAt, status: job.status,
          messages: structuredClone(job.messages), turns: job.turns, toolUses: job.toolUses ?? 0, params: { ...job.params },
          promise: job.promise, result: job.terminal?.result, steering: job.steering,
        }));
      },
      // Drop finished rows now: one job, or every evictable job when id is omitted.
      dismiss(id) {
        current();
        return evict(pool, job => id === undefined || job.id === id);
      },
      start(prompt, params = {}) {
        current();
        if ([...pool.jobs.values()].filter(job => !job.terminal).length >= pool.max + limit) throw new Error('Worker queue full');
        const id = randomUUID();
        const { promise, resolve } = Promise.withResolvers();
        const { promise: exited, resolve: resolveExit } = Promise.withResolvers();
        const job = { id, prompt, params, promise, resolve, exited, resolveExit, pending: new Map(),
          status: 'queued', turns: 0, startedAt: Date.now(), messages: [{ role: 'user', content: prompt }] };
        pool.jobs.set(id, job);
        drain(pool);
        if (job.status === 'queued') changed(pool, job);
        return id;
      },
      stop(id) {
        current();
        const job = pool.jobs.get(id);
        if (!job || job.terminal) return false;
        if (job.child) return terminate(job);
        finish(pool, job, 'stopped', 'Stopped before starting');
        return true;
      },
      waitForExit(id) {
        current();
        return pool.jobs.get(id)?.exited ?? Promise.resolve();
      },
      inspect(id) {
        current();
        const job = pool.jobs.get(id);
        if (!job) return;
        const { pid, status, turns, steering, delivered } = job;
        return { pid, status, turns, steering, delivered, exited: !!job.terminal && !job.child,
          ...(job.uncertain && { deliveryPending: true }) };
      },
      retryDelivery(id) {
        current();
        const job = pool.jobs.get(id);
        if (job?.uncertain) publish(job);
        return job?.delivered === true;
      },
      steer(id, message) {
        current();
        const job = pool.jobs.get(id);
        if (!job || job.terminal || job.stopping) throw new Error('Worker not running');
        if (!message?.trim() || job.pending.size >= limit) throw new Error('Invalid steer or full queue');
        const nonce = randomUUID();
        const { promise, resolve } = Promise.withResolvers();
        const timer = setTimeout(() => settleSteer(pool, job, nonce, 'failed'), options.ackMs ?? 15000).unref();
        const pending = { message, timer, resolve };
        job.pending.set(nonce, pending);
        job.steering = 'pending';
        changed(pool, job);
        if (job.status === 'running') sendSteer(pool, job, nonce, pending);
        return promise;
      },
    };
    try {
      connected(api, ctx);
      for (const job of pool.jobs.values()) publish(job);
      drain(pool);
    } catch (err) { detach('reload'); throw err; }
  });
  pi.on('session_shutdown', event => detach?.(event.reason));
}
