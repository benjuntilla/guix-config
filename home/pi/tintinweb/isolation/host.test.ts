// End-to-end: real Agent on both sides of IPC, real package and disposable SDK host.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fixture } from './host.fixture.ts';

if (process.argv[4] !== '--no-mcp') {
  const root = mkdtempSync(join(tmpdir(),'pi-isolated-host-'));
  try {
    execFileSync(process.execPath,[fileURLToPath(import.meta.url),resolve(process.argv[2]),
      resolve(process.argv[3],'node_modules/@tintinweb/pi-subagents'),'--no-mcp'], {
        cwd: root,stdio:'inherit',timeout:60000,
        env:{HOME:root,PATH:process.env.PATH,PI_CODING_AGENT_DIR:join(root,'profile')} });
  } finally { rmSync(root,{recursive:true,force:true}); }
} else {
  const [, , piDir, pkg] = process.argv;
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } =
    await import(join(piDir,'dist/index.js'));
  const { emitSessionShutdownEvent } = await import(join(piDir,'dist/core/extensions/runner.js'));
  const cwd = process.cwd(), agentDir = process.env.PI_CODING_AGENT_DIR;
  const entry = fixture(cwd,piDir,pkg);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles:true,
    noSkills:true, additionalExtensionPaths:[entry] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors,[]);
  const modelRuntime = await ModelRuntime.create({modelsPath:null,allowModelNetwork:false});
  const {session} = await createAgentSession({resourceLoader, modelRuntime, settingsManager,
    sessionManager:SessionManager.inMemory(), model:modelRuntime.getModels().find(m=>m.type==='chat')});
  const errors = [];
  await session.bindExtensions({onError: e => errors.push(e.error)});
  const {lab} = globalThis;
  function tool(name,params) {
    return session.extensionRunner.getToolDefinition(name).execute(randomUUID(),params,undefined,undefined,session.extensionRunner.createContext());
  }
  async function start(name, extra={}) {
    const result = await tool('Agent',{prompt:`prompt-${name}`,name,description:name,subagent_type:'Explore',
      run_in_background:true,isolated:true,...extra});
    assert.ok(result.details?.agentId, JSON.stringify(result));
    return result.details.agentId;
  }
  function rpc(method, args={}) {
    const channel = `subagents:rpc:${method}`, requestId = randomUUID();
    return new Promise((resolve,reject) => {
      const unsub = lab.bus.on(`${channel}:reply:${requestId}`, response=>{
        unsub(); clearTimeout(timer); if (response.success) resolve(response.data); else reject(Error(response.error));
      });
      const timer = setTimeout(()=>{unsub(); reject(Error('RPC timeout'));},20000);
      lab.bus.emit(channel,{requestId,...args});
    });
  }
  function notifications() {
    return session.sessionManager.getEntries().filter(e => e.type==='custom_message' && e.customType==='isolated-worker-notification')
      .map(e=>e.details.id).sort();
  }
  function untilReady(child) {
    return new Promise((resolve,reject)=>{
      child.once('exit',()=>reject(Error('Worker exited before ready')));
      child.on('message',frame=>{ if(frame.type==='ready') resolve(); });
    });
  }
  try {
    assert.deepEqual(errors,[]);
    const first = await start('first');
    const firstReady = untilReady(lab.children[0]);
    const second = await start('second');
    const secondReady = untilReady(lab.children[1]);
    const third = await start('third');
    assert.equal(lab.children.length,2);
    assert.equal(lab.api.inspect(third).status,'queued');
    const firstPid = lab.api.inspect(first).pid;
    assert.notEqual(firstPid,process.pid);
    assert.notEqual(firstPid,lab.api.inspect(second).pid);
    await Promise.all([firstReady,secondReady]);
    const before = lab.api;
    await session.reload();
    assert.notEqual(lab.api,before);
    assert.equal(lab.api.inspect(first).pid,firstPid);
    assert.deepEqual((await rpc('list')).agents.map(r=>r.id).sort(),[first,second,third].sort());
    assert.throws(()=>before.start('stale'),/detached/);
    const prestart = rpc('steer',{agentId:third,message:'early steering'});
    const steer = await tool('steer_subagent',{agent_id:'first',message:'after reload'});
    assert.match(steer.content[0].text,/Steering queued/);
    const transcript = await tool('get_subagent_result',{agent_id:first,wait:true,verbose:true});
    assert.match(transcript.content[0].text,/\[Assistant\]: after reload/);
    assert.deepEqual(await prestart,{status:'queued'});
    assert.equal(lab.children.length,3);
    assert.equal((await rpc('stop',{agentId:second})).settled,true);
    await Promise.all([first,second,third].map(id=>lab.api.waitForExit(id)));
    assert.equal(lab.api.inspect(second).status,'stopped');
    assert.equal(lab.api.inspect(third).turns,2);
    assert.equal(lab.manager.getRecord(third).result,'early steering');
    await session.reload();
    assert.deepEqual(notifications(),[first,second,third].sort());
    assert.equal(lab.children.length,3,'must not respawn after reload');
    const history = await tool('get_subagent_result',{agent_id:'third',verbose:true});
    assert.match(history.content[0].text,/\[Assistant\]: early steering/);
    // A finished worker does not hold its name; the running one wins @name lookups.
    const again = await start('first');
    assert.notEqual(again, first);
    await untilReady(lab.children.at(-1));
    const steered = await tool('steer_subagent',{agent_id:'first',message:'again'});
    assert.match(steered.content[0].text, new RegExp(`Steering queued for agent ${again}`));
    await lab.api.waitForExit(again);
    // /agents-clear drops every finished row now (the timer does after evictMs).
    const listed = (await rpc('list')).agents.map(r => r.id);
    for (const id of [first, second, third, again]) assert.ok(listed.includes(id));
    await session.prompt('/agents-clear');
    const after = (await rpc('list')).agents.map(r => r.id);
    for (const id of [first, second, third, again]) assert.ok(!after.includes(id), `row ${id} dismissed`);
    // Evicted, yet get_subagent_result still answers from the journaled result.
    const gone = await tool('get_subagent_result',{agent_id:first});
    assert.match(gone.content[0].text, /Status: completed/);
    assert.match(gone.content[0].text, /after reload/);
    // Uncertain journal write: the real SDK appends, then the call throws.
    // After reload the bridge must find the entry by job ID, not write it again.
    const manager = session.sessionManager, append = manager.appendCustomEntry.bind(manager);
    manager.appendCustomEntry = (type, data) => {
      const id = append(type, data);
      if (type === 'isolated-worker-result') { manager.appendCustomEntry = append; throw new Error('after write'); }
      return id;
    };
    const flaky = await start('flaky');
    const flakyChild = lab.children.at(-1);
    await untilReady(flakyChild);
    assert.match((await tool('steer_subagent',{agent_id:flaky,message:'release'})).content[0].text,/Steering queued/);
    await lab.api.waitForExit(flaky);
    assert.equal(lab.api.inspect(flaky).deliveryPending,true);
    const results = () => session.sessionManager.getEntries().filter(e => e.customType==='isolated-worker-result' && e.data.id===flaky);
    assert.equal(results().length,1);
    await session.reload();
    assert.equal(lab.api.inspect(flaky).delivered,true);
    assert.equal(results().length,1,'no second journal entry after an uncertain write');
    // A new activation rebuilds evicted results from the journal (also covers a restart).
    assert.match((await tool('get_subagent_result',{agent_id:third})).content[0].text, /early steering/);
    const switching = await start('switching');
    const old = lab.api;
    const exited = old.waitForExit(switching);
    await emitSessionShutdownEvent(session.extensionRunner,{type:'session_shutdown',reason:'switch'});
    await exited;
    assert.throws(()=>old.inspect(switching),/detached/);
    assert.deepEqual(errors,[]);
    console.log('Agent transport: 2 concurrent, 1 queued, same PIDs, tool and RPC steer, stop, results, notifications, name reuse, /agents-clear, evicted result lookup, uncertain write, reload and switch passed');
  } finally {
    for (const child of lab.children) if (child.exitCode == null && child.signalCode == null) child.kill();
    session.dispose();
  }
}
