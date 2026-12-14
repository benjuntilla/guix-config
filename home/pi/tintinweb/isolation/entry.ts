// install.ts copies this into the package as its extension entry and fills in
// the launcher path. In the parent, background Agent calls run in worker
// processes; launcher.ts sets PI_TINTINWEB_WORKER so a worker runs plain Tintinweb.
import { fileURLToPath } from "node:url";
import tintinweb from "./index.ts";
import { isolatedHost } from "@@LAUNCHER@@";

export default (pi: any) => process.env.PI_TINTINWEB_WORKER
  ? tintinweb(pi, undefined, (globalThis as any).observeWorker)
  : isolatedHost(pi, tintinweb, { pkg: fileURLToPath(new URL("..", import.meta.url)) });
