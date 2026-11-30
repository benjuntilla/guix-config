/**
 * Child-only, opt-in loader for the installed OpenCode Console Pi extension.
 * This file is intended to be loaded by Pi (and therefore its jiti extension
 * loader). Keep the Console import dynamic: its module registers policy hooks,
 * skills and workspace instructions during initialization.
 */
import { homedir } from "node:os";
import { join } from "node:path";

const BINDINGS_ENV = "PI_SUBAGENT_EXTENSION_BINDINGS";
const BINDING_NAME = "sentry.opencode-console/1";
const CONSOLE_ENTRY = join(
  homedir(),
  ".pi",
  "agent",
  "npm",
  "node_modules",
  "@opencode",
  "console",
  "pi-extension.js",
);

function hasExplicitEnablement(): boolean {
  const raw = process.env[BINDINGS_ENV];
  if (!raw) return false;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }

    const binding = (parsed as Record<string, unknown>)[BINDING_NAME];
    if (binding === null || typeof binding !== "object" || Array.isArray(binding)) {
      return false;
    }

    const values = binding as Record<string, unknown>;
    return Object.keys(values).length === 1 && values.enabled === true;
  } catch {
    // Missing, invalid JSON, and non-canonical binding shapes all fail closed.
    return false;
  }
}

export default async function loadConsoleForSubagent(pi: unknown): Promise<void> {
  if (!hasExplicitEnablement()) return;

  // Use Pi's existing extension loader context for its host module aliases.
  const { default: consoleExtension } = await import(CONSOLE_ENTRY);
  if (typeof consoleExtension !== "function") {
    throw new TypeError("OpenCode Console entry did not provide a default Pi extension");
  }

  await consoleExtension(pi);
}
