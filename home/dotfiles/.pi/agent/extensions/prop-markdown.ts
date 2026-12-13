import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI) {
  const entry = join(homedir(), "src/propengine/integrations/pi/index.ts");
  if (existsSync(entry)) (await import(entry)).default(pi);
}
