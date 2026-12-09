// FORK ADDITION: the bot token and the OpenRouter key come from varlock, never from a plaintext .env.
// <state dir>/.env.schema declares them; each host's .env.local supplies them (the Mac: exec() of its login Keychain;
// the box: varlock's local encryption). The real environment wins, as with the old .env loader.
// Install: the Mac `brew install varlock`; the FreeBSD box `bun add -g varlock@1.25.0` (~/.bun/bin is on the server's PATH).
import { join } from 'path'

/** Loads <stateDir>'s varlock config into process.env; returns why it could not, or '' when it did. */
export function loadSecrets(stateDir: string): string {
  let r: ReturnType<typeof Bun.spawnSync>
  try {
    r = Bun.spawnSync(['varlock', 'load', '--path', join(stateDir, '/'), '--format', 'json'], { stdout: 'pipe', stderr: 'pipe' })
  } catch (e) {
    return `varlock is not installed (${(e as Error).message})`
  }
  if (r.exitCode !== 0) return `varlock load failed: ${(r.stderr?.toString() ?? '').trim().split('\n').slice(-3).join(' | ').slice(0, 300)}`
  let values: Record<string, unknown>
  try {
    values = JSON.parse(r.stdout?.toString() ?? '')
  } catch {
    return 'varlock load printed no JSON'
  }
  for (const [k, v] of Object.entries(values)) if (process.env[k] === undefined && typeof v === 'string') process.env[k] = v
  return ''
}
