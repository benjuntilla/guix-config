# Tintinweb migration: acceptance checklist

Close the gaps between Ben's previous nicobailon setup and patched Tintinweb 0.27.0. Keep experiments outside the live profile. Require a separate rollout decision before switching the live worker backend. Do not reload the user's session, read credentials or MCP configuration, commit or push.

- [x] **Stability.** Exercise worker eviction, a slow shutdown hook and a new spawn. Check for stale callbacks and leaked timers. Reproduce or rule out the original crash in a disposable profile.
- [x] **Isolation.** Run background `Agent` calls through an isolated process. Preserve model and tool restrictions, progress, cancellation and bounded concurrency. Test a worker crash and parent exit. Do not silently fall back to in-process execution.
- [x] **Reload continuity.** Reconnect by session and job ID without restarting work. Restore the roster, history, commands and completion notification. Verify concurrent jobs, interrupted delivery, failed reload, quit and session switch. Keep guards for unsupported work, including workflows.
- [x] **Steering.** Distinguish queued, handled and failed messages. Test the tool, RPC and viewer paths, including disconnects, a pre-start steer and delivery after reload.
- [x] **Writer integration.** ~~Preserve the explicit opt-in for the OpenCode Console binding~~ (Console binding dropped at Ben's request). Check the reader/writer delegation, context and tool boundaries.
- [x] **FleetView.** Verify live and completed workers in FleetView and `/agents`. Support keyboard navigation, transcript search and direct switching without confusing tool details with stop.

For each change, retain runnable checks and record limitations. Run `subagent-compat.test.ts`, `eviction.test.ts`, the isolated SDK tests, randomized properties, TLC and Everystate. Include negative controls. A simulated model, a headless render or a bounded model check cannot establish live provider, interactive UI or production readiness.

## Evidence

Run `npm test` here. It runs `install.ts` into a temporary profile: Tintinweb 0.27.0 from `package-lock.json` with `parent-bg`, `worker-policy`, `stability`, `viewer-controls`, `viewer-index` and `isolation/transport` applied, and `isolation/entry.ts` as the extension entry. Every check below then runs against that copy.

| Gap | Fix | Checks (negative control) |
|---|---|---|
| Stability | `stability.patch`: eviction waits for every child `session_shutdown` handler before disposing. Only quit keeps the 3 s bound. | `eviction.test.ts`, `stability.test.ts`. Without the fix, a slow hook reproduces both `[background-tasks]` warnings from the crash and 41 stale timer callbacks. An unhandled stale timer terminates the disposable host. With the fix: 0 stale callbacks, 0 remaining timers, 3 stops and new spawns after eviction. |
| Isolation | `isolation/` launcher, worker, bridge and `transport.patch` (see its README). | `worker.test.ts` runs the production worker against a loopback model server. It covers role tool lists, the model-policy refusal, lead exclusion (control: no lead uses the lead's provider), cancellation, `SIGKILL` and parent death. `host.test.ts` covers two concurrent jobs and one queued job. |
| Reload continuity | Bridge outlives the extension activation. It journals each result once and has a 60 s grace period for a failed reload. `reload-guard.patch` ignores only isolated records. | `host.test.ts`, `worker.test.ts`, `steering.test.ts`, `reload-guard.test.ts` (control: unpatched guard blocks), `properties.test.ts`, TLC and Everystate (`blind`, `stale` controls). |
| Steering | Nonce acknowledgements: `queued`, `handled` or `failed`. | `steering.test.ts` covers handled, rejected, forged, broken-pipe, disconnect and pre-start cases. The tool and RPC paths are tested in `host.test.ts` and `worker.test.ts`, and the viewer path in a real PTY. Model `SettledSteer` and `SteerResolves` (control: `leak`). |
| Writer integration | Dropped at Ben's request (2026-12-14): `writer-console.patch` removed and `subagentOnlyExtensions` deleted from `writer.md`. Role files use Tintinweb fields. | `worker.test.ts` checks the reader and writer tool lists in real worker processes. The OpenCode Console is no longer loaded for any agent. |
| FleetView | `viewer-controls.patch`, `viewer-index.patch`: `j/k`, `/` with `n/N`, `[`/`]`, `x` for tool details, `S` then `y` to stop. | `viewer-pty.test.py` runs the real Pi CLI in regular and fullscreen modes, once with fixture records and once with two isolated workers across a reload. See `viewer-controls.md`. |

The formal model (`isolation/Handoff.tla`) passes in TLC 2.19 and Everystate 0.4.11, with matching state counts. Both checkers report the same violation for each of the five broken models, and a recorded bridge trace conforms.

## Limits and rollout

**Installed 2026-12-14, approved by Ben:** Guix Home (`install.ts`, run from `home/home.scm` on reconfigure) installs everything above, including isolated workers. Activate with `/ben-reload`. Background `Agent` calls run as separate processes on your normal profile. `/ben-reload` keeps them running. Rollback copies are at `~/.pi/agent/local/tintinweb-0.27.0.prev-20261214` (original) and `tintinweb-0.27.0.safe-20261214` (in-process patches only).

Workers load the profile's provider extensions (such as `gemini-app` and `cursor-acp`) but not its other extensions. Agent sessions inside a worker load extensions by role, as in-process. Foreground calls, nested agents and workflows remain in-process and still block reload. Schedules, background resume, inherited context, other working directories, worktrees and structured output are refused for isolated jobs. No live provider or credential path was tested. Disk durability, a restart of the parent process and `@handle` mentions of isolated workers are also untested. The process boundary is not a security sandbox.
