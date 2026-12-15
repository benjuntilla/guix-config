// Bind remote records to Tintinweb's existing AgentManager *read* surface.
// Never add them to its private map: shutdown must not abort them on reload.
import { attachWorkers } from './bridge.ts';

export function installTransport(pi, manager, refresh, launch, options = {}) {
  const records = new Map();
  let connection, ui;
  const native = Object.fromEntries(['getRecord', 'listAgents', 'spawn', 'steer', 'abort', 'resolveMention',
    'waitForSettled', 'isSettling'].map(name => [name, manager[name].bind(manager)]));
  manager.listAgents = () => [...records.values(), ...native.listAgents()].sort((a,b) => b.startedAt - a.startedAt);
  // Evicted (or pre-restart) jobs answer from their journaled result, like stock
  // Tintinweb's saved records: read-only, never running, nothing to steer or stop.
  const saved = new Map();
  const usage = {input:0,output:0,cacheWrite:0,cost:0};
  const savedRecord = d => ({ id: d.id, type: d.type ?? 'general-purpose', description: d.description ?? 'isolated worker',
    status: d.status, ...(d.status === 'error' ? { error: d.result } : { result: d.result }),
    startedAt: d.startedAt ?? 0, completedAt: d.completedAt ?? 0, toolUses: 0, compactionCount: 0,
    lifetimeUsage: usage, ownUsage: usage, isBackground: true });
  manager.getRecord = id => records.get(id) ?? native.getRecord(id) ?? saved.get(id);
  const live = r => r.status === 'running' || r.status === 'queued';
  // A finished worker keeps its name for get_subagent_result, but a running one wins.
  manager.resolveMention = name => {
    const handle = name.replace(/^@/, '');
    const named = [...records.values()].filter(r => r.handle === handle || r.alias === handle);
    const record = named.find(live) ?? named.at(-1);
    return record ? {kind:'live', record} : native.resolveMention(name);
  };
  manager.abort = id => records.has(id) ? connection.stop(id) : native.abort(id);
  manager.isSettling = id => records.has(id) ? !connection.inspect(id).exited : native.isSettling(id);
  manager.waitForSettled = async (id, ms) => {
    if (!records.has(id)) return native.waitForSettled(id, ms);
    if (connection.inspect(id).exited) return true;
    let timer;
    try {
      return await Promise.race([connection.waitForExit(id).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); })]);
    } finally { clearTimeout(timer); }
  };
  // FleetView expects synchronous admission. Show the subsequent worker ack
  // independently. No reference to the old UI may run after a reload.
  manager.steer = (id, message) => {
    const record = records.get(id);
    if (!record) return native.steer(id, message);
    if (!['running','queued'].includes(record.status)) return false;
    void record.remoteSteer(message);
    return true;
  };
  manager.spawn = (ref, ctx, type, prompt, opts = {}) => {
    if (opts.blocking || opts.parentAgentId || opts.workflowId) return native.spawn(ref, ctx, type, prompt, opts);
    if (!connection) throw new Error('Worker transport unavailable');
    if (opts.inheritContext || opts.cwd || opts.resumeSessionFile || opts.isolation || opts.structuredOutput) {
      throw new Error('This background request requires unsupported context, workspace, resume or schema options');
    }
    const model = opts.model && `${opts.model.provider}/${opts.model.id}`;
    const name = opts.name?.toLowerCase();
    // Isolated jobs cannot resume, so only a running job holds its name.
    const taken = name && ([...records.values()].some(r => r.alias === name && live(r)) || native.resolveMention(name));
    if (name && (taken || !/^[a-z0-9_-]+$/.test(name))) throw new Error('Duplicate or invalid worker name');
    const id = connection.start(prompt, { subagent_type: type, description: opts.description ?? type,
      name, model, thinking: opts.thinkingLevel, max_turns: opts.maxTurns, isolated: opts.isolated,
      lead: ctx.model && `${ctx.model.provider}/${ctx.model.id}`, cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted?.() === true });
    if (opts.signal) {
      const api = connection;
      const stop = () => { if (connection === api) api.stop(id); };
      if (opts.signal.aborted) stop();
      else {
        opts.signal.addEventListener('abort', stop, { once: true });
        records.get(id).promise.finally(() => opts.signal.removeEventListener('abort', stop));
      }
    }
    return id;
  };

  function update(id) {
    const jobs = connection.roster(id);
    // A full refresh also drops rows the bridge has evicted.
    if (id === undefined) for (const [rid, r] of records) if (!jobs.some(j => j.id === rid)) {
      saved.set(rid, savedRecord({ ...r, result: r.error ?? r.result }));
      records.delete(rid);
    }
    for (const job of jobs) {
      let record = records.get(job.id);
      if (!record) {
        const listeners = new Set();
        const usage = {input:0,output:0,cacheWrite:0,cost:0};
        record = { id: job.id, type: job.params.subagent_type, description: job.params.description,
          handle: `worker-${job.id}`, alias: job.params.name, isBackground: true, startedAt: job.startedAt,
          toolUses: 0, compactionCount: 0, ownUsage: usage, lifetimeUsage: usage, promise: job.promise,
          session: { messages: [], subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
          listeners, remoteSteer: async message => {
            if (!connection || records.get(job.id) !== record) return 'failed';
            try { return await connection.steer(job.id, message); } catch { return 'failed'; }
          } };
        records.set(job.id, record);
      }
      record.status = job.status === 'starting' ? 'queued' : job.status;
      record.completedAt = job.completedAt;
      record.toolUses = job.toolUses;
      record.turns = job.turns;
      if (job.status === 'error') record.error = job.result;
      else record.result = job.result;
      if (record.steering !== job.steering && job.steering && job.steering !== 'pending') {
        ui?.notify(`${record.description}: steering ${job.steering}`, job.steering === 'failed' ? 'warning' : 'info');
      }
      record.steering = job.steering;
      record.session.messages = job.messages;
      for (const fn of record.listeners) fn({ type: 'message_end' });
    }
    refresh();
  }
  attachWorkers(pi, launch, (api, ctx) => {
    connection = api;
    saved.clear();
    for (const e of ctx.sessionManager.getEntries()) {
      if (e.type === 'custom' && e.customType === 'isolated-worker-result' && e.data?.id) saved.set(e.data.id, savedRecord(e.data));
    }
    ui = ctx.hasUI ? ctx.ui : undefined;
    api.watch(update);
    update();
    options.connected?.(api);
  }, {
    maxConcurrent: () => manager.getMaxConcurrent(),
    evictMs: options.evictMs,
    notify(id, status) {
      const record = records.get(id);
      if (record?.resultConsumed) return; // already read via get_subagent_result
      const message = `Worker ${id} ${status}. Use get_subagent_result for the full result.`;
      pi.sendMessage({ customType: 'isolated-worker-notification', content: message, display: true,
        details: { id, status, description: record?.description } }, { triggerTurn: options.triggerTurn ?? true });
    },
  });
  pi.on('session_shutdown', () => { ui = connection = undefined; records.clear(); });
  pi.registerCommand('agents-clear', {
    description: 'Dismiss finished isolated workers now',
    handler: async (_args, ctx) => {
      const n = connection?.dismiss() ?? 0;
      ctx.ui.notify(`Dismissed ${n} finished worker${n === 1 ? '' : 's'}.`, 'info');
    },
  });
}
