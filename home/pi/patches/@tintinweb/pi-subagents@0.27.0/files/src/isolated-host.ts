// patch.ts copies this into the package as src/isolated-host.ts, its extension entry
// (08-isolated-host-entry.patch), with the launcher path below pointing into this checkout.
// In the parent, background Agent calls run in worker processes; launcher.ts sets
// PI_TINTINWEB_WORKER so a worker runs plain Tintinweb.
import { fileURLToPath } from "node:url";
import tintinweb from "./index.ts";
import { isolatedProjectAgent, loadCustomAgents, loadIsolatedProjectAgents } from "./custom-agents.ts";
import { isolatedHost } from "@@PI_HOME@@/tintinweb/isolation/launcher.ts";

export default (pi: any) => {
  if (!process.env.PI_TINTINWEB_WORKER) {
    return isolatedHost(pi, tintinweb, { pkg: fileURLToPath(new URL("..", import.meta.url)) });
  }
  const { observeWorker, isolatedWorkerRole } = globalThis as any;
  // A Pi started from a worker's shell inherits PI_TINTINWEB_WORKER but not this
  // process role: it runs plain Tintinweb with its own normal agent discovery.
  if (!isolatedWorkerRole) return tintinweb(pi, undefined, observeWorker);
  const { type, builtinRole, projectTrusted } = isolatedWorkerRole;
  const cwd = process.cwd();
  const agents = loadCustomAgents(cwd, false, { includeProject: false, packageDirs: [], packageFiles: [] });
  if (!builtinRole) {
    const agent = projectTrusted ? loadIsolatedProjectAgents(cwd).get(type) : undefined;
    if (!agent || agent.enabled === false) throw Error("Unsupported isolated role");
    agents.set(type, isolatedProjectAgent(agent));
  }
  return tintinweb(pi, undefined, observeWorker, agents);
};
