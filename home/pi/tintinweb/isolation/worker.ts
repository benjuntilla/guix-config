// One job per process. The launcher supplies a profile path and a narrow
// environment, not the parent's in-memory credentials or session.
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runBackgroundAgent } from './agent-worker.ts';

if (!process.send || !process.argv.includes('--no-mcp')) throw Error('Use the isolated launcher');
process.once('disconnect', () => process.exit(0));
const [{ prompt, params }] = await once(process, 'message');
const [, , piDir, pkg] = process.argv;
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } =
  await import(join(piDir,'dist/index.js'));
const { emitSessionShutdownEvent } = await import(join(piDir,'dist/core/extensions/runner.js'));
const agentDir = resolve(process.env.PI_CODING_AGENT_DIR);
const cwd = process.cwd();
const router = fileURLToPath(new URL('../../../dotfiles/.pi/agent/extensions/multipass-router.ts', import.meta.url));
const runtime = await ModelRuntime.create({allowModelNetwork:false});
const settingsManager = SettingsManager.create(cwd, agentDir, {projectTrusted:false});
const port = process;
// Refusals are reported as a result frame, not an anonymous crash.
function refuse(reason) {
  port.send({type:'result',status:'error',result:reason}, () => port.disconnect());
  return new Promise(() => {});
}
const policy = settingsManager.getGlobalSettings().subagents;
if (!policy?.modelScope?.enforce || !policy.defaultModel) await refuse('Worker profile must define a model policy');
const type = params.subagent_type;
const builtinRole = ['Explore','Plan','general-purpose','reader','writer'].includes(type);
let unsubscribe, turns = 0;
globalThis.observeWorker = child => {
  unsubscribe = child.subscribe(event => {
    if (event.type === 'agent_start') port.send({type:'ready'});
    if (event.type === 'turn_end') port.send({type:'turn',count:++turns});
    if (event.type === 'tool_execution_start') port.send({type:'activity',tool:event.toolName});
    if (event.type === 'message_end' && ['user','assistant'].includes(event.message.role)) {
      const {role,content} = event.message;
      const text = typeof content === 'string' ? content : content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
      if (text) port.send({type:'line',role,text});
    }
  });
};
let session;
try {
  if (!builtinRole && params.projectTrusted !== true) await refuse('Unsupported isolated role');
  globalThis.isolatedWorkerRole = { type, builtinRole, projectTrusted: params.projectTrusted === true };
  // Existing roles keep their original default; a custom agent can opt in to tools.
  params.isolated ??= builtinRole;

  // Load the profile's extensions, but keep only those that register a provider
  // or virtual model (e.g. gemini-app, cursor-acp, copilot-auto, anthropic-auth).
  // Factories run once either way, as they do for in-process children.
  // Tintinweb comes from the profile too: PI_TINTINWEB_WORKER makes its entry run plain
  // Tintinweb instead of nesting another transport. background-tasks stays in the parent.
  const real = p => { try { return realpathSync(p); } catch { return p; } };
  const loader = new DefaultResourceLoader({cwd, agentDir, settingsManager, noContextFiles:true, noSkills:true,
    additionalExtensionPaths:[router], extensionsOverride: base => {
      const rt = base.runtime;
      const providers = new Set([...rt.pendingProviderRegistrations, ...rt.pendingNativeProviderRegistrations,
        ...rt.pendingVirtualModelRegistrations].map(r => real(r.extensionPath)));
      const seen = new Set();
      const extensions = base.extensions.filter(e => {
        const id = real(e.path);
        if (seen.has(id) || /[\\/]pi-background-tasks[\\/]/.test(id)) return false;
        seen.add(id);
        return id === real(router) || /[\\/]@tintinweb[\\/]pi-subagents[\\/]/.test(id) || providers.has(id);
      });
      const kept = new Set(extensions.map(e => real(e.path)));
      for (const k of ['pendingProviderRegistrations','pendingNativeProviderRegistrations','pendingVirtualModelRegistrations']) {
        rt[k] = rt[k].filter(r => kept.has(real(r.extensionPath)));
      }
      return { ...base, extensions };
    }});
  await loader.reload();
  const loadErrors = loader.getExtensions().errors;
  if (!process.env.PI_TINTINWEB_WORKER) throw Error('Start workers through launcher.ts');
  if (loadErrors.length) throw Error(`Worker extensions failed to load: ${loadErrors.map(e => `${e.path}: ${e.error}`).join('; ')}`);
  // The real lead identity comes from the parent. Never choose a provider based
  // on the worker host's own default model or disclose the parent's history.
  if (params.lead) process.env.MULTIPASS_ROUTER_ORCHESTRATOR = params.lead;
  const model = runtime.getModels().find(m=>m.type==='chat');
  ({session} = await createAgentSession({cwd,agentDir,modelRuntime:runtime,model,
    settingsManager,resourceLoader:loader,sessionManager:SessionManager.inMemory(cwd)}));
  // Only the router and Tintinweb are required. Other extensions are kept for their
  // providers; their bind errors (e.g. opencode's MCP servers, with MCP off) are not fatal.
  // They go to a log file, since the worker shares the parent's terminal and would print over its TUI.
  const required = p => real(p) === real(router) || /[\\/]@tintinweb[\\/]pi-subagents[\\/]/.test(real(p));
  const errors = [];
  await session.bindExtensions({onError: e => {
    const line = `${e.extensionPath} (${e.event}): ${e.error}`;
    if (required(e.extensionPath)) errors.push(line);
    else try { appendFileSync(join(agentDir, 'tintinweb-worker.log'), `${new Date().toISOString()} ${process.pid} ignoring ${line}\n`); } catch {}
  }});
  if (errors.length) throw Error(`Worker extension initialization failed: ${errors.join('; ')}`);
  const result = await runBackgroundAgent(session,port,prompt,params);
  port.send(result);
} catch (error) {
  port.send({type:'result',status:'error',result:error.message});
} finally {
  unsubscribe?.();
  if (session) {
    await emitSessionShutdownEvent(session.extensionRunner,{type:'session_shutdown',reason:'quit'});
    session.dispose();
  }
  port.disconnect();
}
