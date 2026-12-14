// Generate a disposable extension entry for the SDK and real Pi PTY tests.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export function fixture(root, piDir, pkg) {
  const here = dirname(fileURLToPath(import.meta.url));
  const profile = join(root, 'profile');
  mkdirSync(profile,{recursive:true});
  writeFileSync(join(profile,'subagents.json'), JSON.stringify({maxConcurrent:2,outputTranscript:false,schedulingEnabled:false}));
  const entry = join(root, 'lab.ts');
  const args = JSON.stringify([piDir,pkg,'--no-mcp']);
  writeFileSync(entry, `
import tintinweb from ${JSON.stringify(join(pkg,'src/index.ts'))};
import { installTransport } from ${JSON.stringify(join(here,'fleet.ts'))};
import { fork } from 'node:child_process';
import { mkdtempSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default function(pi) {
  const lab = globalThis.lab ??= {children:[], events:[]};
  function launch() {
    const cwd = mkdtempSync(join(process.cwd(),'worker-'));
    const child = fork(${JSON.stringify(join(here,'worker.fixture.ts'))},${args}, {
      cwd, env:{ PATH:process.env.PATH, HOME:cwd, PI_CODING_AGENT_DIR:join(cwd,'profile') }, execArgv:[],
    });
    lab.children.push(child);
    child.on('message',frame=>{
      if (frame.type==='ready' && (lab.online=(lab.online??0)+1)===2 && lab.ctx.hasUI) lab.ctx.ui.notify('workers-online','info');
    });
    appendFileSync('worker-pids', child.pid+'\\n');
    return child;
  }
  let agent;
  const host = new Proxy(pi, { get(target, key) {
    if (key !== 'registerTool') return target[key];
    return tool => { if (tool.name === 'Agent') agent = tool; pi.registerTool(tool); };
  } });
  tintinweb(host, (manager,refresh) => {
    lab.manager = manager;
    installTransport(pi, manager, refresh, launch, { triggerTurn:false, connected:api=>{ lab.api=api; } });
  });
  lab.bus = pi.events;
  pi.on('session_start', (_ev,ctx)=>{ lab.ctx = ctx; if (ctx.hasUI) ctx.ui.notify('lab-ready','info'); });
  pi.registerCommand('lab-start', { description:'Start test worker', async handler(args,ctx) {
    await agent.execute('lab-start', {prompt:'fixture prompt '+args, description:args, subagent_type:'Explore',
      run_in_background:true, isolated:true},undefined,undefined,ctx);
  } });
  pi.registerCommand('lab-reload', { description:'Reload test session', async handler(_,ctx) {await ctx.reload();} });
}
`);
  return entry;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(fixture(...process.argv.slice(2)));
}
