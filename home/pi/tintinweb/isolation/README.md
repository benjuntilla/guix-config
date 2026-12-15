# Isolated background workers

`../../patch.ts` installs this into Pi's npm copy of Tintinweb, from `../../patches/@tintinweb/pi-subagents@0.27.0/`: it applies `06-transport.patch`, and `08-isolated-host-entry.patch` makes `files/src/isolated-host.ts` the package's extension entry.
Each background `Agent` or RPC spawn then runs in its own Node process (`worker.ts`), started by `launcher.ts`.

## Design

Workers share your normal profile (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). They use its settings,
`models.json`, credentials and role files. Pi locks `auth.json` and settings across processes, as it does for
several open tabs. The worker's own session loads the Multipass router, your profile's Tintinweb (in worker
mode, via `PI_TINTINWEB_WORKER`) and any profile extension that registers a provider or virtual model
(for example `gemini-app`, `cursor-acp`, `copilot-auto` and `anthropic-auth`). Other extension factories run
once and are discarded. The agent session inside the worker loads extensions according to its role, as
in-process. MCP is never loaded. Worker child sessions go to `worker-sessions/` in the profile, so they stay out of `/resume`. Each job
runs in the parent's working directory at spawn time. Process separation is not a security sandbox.

- `bridge.ts` owns the processes for the life of the Pi process, so `/reload` does not stop them. A new
  activation reconnects by session (cwd, ID and file) and job ID. Completion is journaled once per job and
  produces one notification. When delivery is uncertain, the bridge checks the journal before it writes again.
  A failed reload keeps workers for `graceMs` (60 s), then stops them. Quit and session switch stop them at once.
- `fleet.ts` adapts remote jobs to the `AgentManager` read surface. FleetView, `/agents`, `get_subagent_result`,
  `steer_subagent` and RPC `list/get/stop/steer` see them without other UI changes. Remote records are
  never added to the manager's private map, so shutdown never aborts them on reload.
- A finished job is evicted 10 minutes after it ends (Tintinweb's own timing), or at once with
  `/agents-clear`. Only a job whose result is journaled and whose process has exited is evicted, so
  delivery and the slot charge are unaffected. Only a running job holds its name; a finished one does not.
  After eviction, a reload or a restart, `get_subagent_result` answers from the journaled result.
- Concurrency uses Tintinweb's `maxConcurrent`. A slot stays charged until the OS process exits. The queue
  limit is `maxConcurrent + 32`.
- Steering returns `queued`, `handled` or `failed`. Only the worker's acknowledgement for a matching nonce
  confirms delivery. Rejection, a pipe error, disconnect, termination or a 15 s timeout fails it. A steer sent
  before the worker is ready waits and is sent at readiness.
- The worker enforces the model policy (`02-worker-policy.patch`) itself. The parent sends its lead model, which
  the router excludes.
- Roles: the built-in roles (`Explore`, `Plan`, `general-purpose`) and the profile's `reader` and `writer`,
  plus named agents from a trusted project's `.pi/agents/` (`07-project-agents.patch`). The parent sends its
  trust decision for the cwd; the worker reads agent files only from `<cwd>/.pi/agents/` and the git root's
  `.pi/agents/`, refusing symlinks. A project agent gets its own `tools:` list and loads only its declared
  local extension files (`extensions:` or `subagentOnlyExtensions:`, inside the project), not the profile's
  extensions, packages or MCP. The worker ignores project `subagents.json`. An unknown role, or a project agent
  from an untrusted cwd, is refused with `Unsupported isolated role`; there is no `fallbackSubagent`.
- The launcher's environment is a fixed allowlist (`HOME`, `PATH`, the profile and worker paths). A named
  project agent may add only the variables listed for it in `launcher.ts`: `studio-worker` gets
  `SSH_AUTH_SOCK`, `SWARM` and `TURN_MAX` for Brainrot's `tools/pi/studio.ts`.

### Unsupported work

The following run in-process as before, and the reload guard still blocks reload while they are active:
foreground (blocking) calls, nested children and `SubagentWorkflow` agents. `reload-guard.patch` lets
`/ben-reload` ignore only records marked `isolatedProcess`. Scheduled jobs, background `resume`, inherited
context, other working directories, worktrees and structured output are rejected with an error, not executed
in-process. Remote transcripts carry user and assistant text only.

## Checks

`npm test` (`../check-all.test.ts`) installs Tintinweb into a temporary profile the way Pi does and patches it with `../../patch.ts`, then runs every check against that copy. Run one with `node --test --test-name-pattern=<name> check-all.test.ts`. The model checks need Java and `tla2tools.jar` in `~/.local/share/tla` (or `JAVA`, `TLC_JAR` and `EVERYSTATE`) and are skipped without them.
With `TINTINWEB_STUDIO_REPO=~/src/brainrot`, `worker.test.ts` also starts Brainrot's real `studio-worker` from `swarm/lead-pi` in a worker process, against the scripted model, and checks that `studio status` answers `no turn is open`. It never opens a Studio turn or contacts the box.

| Check | What it exercises |
|---|---|
| `properties.test.ts` | 1,000 seeded schedules × 40 steps of the real bridge. Includes faults before and after journal writes, unreadable journals, crashes, duplicate frames and stale handles. It also records a trace. |
| `steering.test.ts` | Steering acknowledgements, a pending steer across reload, failed reload and grace expiry, and the slot charge until exit. |
| `reload-guard.test.ts` | The patched guard against the staged RPC list. The unpatched guard is the negative control. |
| `entry.test.ts` | The installed package loads through the generated entry, with its tools and skills. |
| `host.test.ts` | SDK reloads with real Tintinweb `Agent`: tool and RPC steering, stop, concurrency, notification, name reuse, `/agents-clear`, result lookup after eviction and reload, an uncertain real-SDK journal write, and session switch. Uses a scripted model. |
| `worker.test.ts` | The production `launcher.ts` and `worker.ts` against a loopback OpenAI-compatible server. Parent and worker share one profile. Covers role tool lists, a project `studio-worker` with its extension and environment, refusal of an unknown role and of an untrusted project's agent, model refusal, lead exclusion and its control, reload, steering acknowledgement, cancellation, crash and parent death. |
| `../viewer-pty.test.py` | Two isolated workers in a real Pi terminal (regular and fullscreen). Covers reload, FleetView, `/agents`, steering, history and stop. |
| `check.ts` | Randomized properties, TLC 2.19 and Everystate on `Handoff.tla`, five broken models, and trace conformance. |

## What the model covers

`Handoff.tla` models one parent session, two workers and two reloads. Its actions are start and queue, launch,
finish (optionally with exit), exit, cancel, steer, acknowledgement, timeout, detach, attach, retry, a stale
command, quit and grace expiry. `Handoff.cfg` uses one slot; `HandoffTrace.cfg` uses two to match the recorded
trace.

Invariants: `AtMostOnce` (journal entries), `Sound` (acknowledgements and terminal writes), `Fenced` (stale
handles), `Bounded` (live processes), `EvictSafe` (only delivered, exited jobs are evicted) and `SettledSteer` (no pending steer after a terminal state or close).
Under fairness for attach or expiry, retry and the acknowledgement deadline, `Progress` (each result is
delivered or the session closes) and `SteerResolves` hold. The broken models `blind`, `stale`, `unbounded`,
`leak` and `evict` each fail their invariant in both checkers.

## Limits

Pi loads `launcher.ts`, `fleet.ts` and `bridge.ts` fresh on every `/reload`, so changes to them take effect
then. Running jobs survive it: their state lives on `globalThis`, not in the module. `worker.ts` is read again
for every spawn.

A worker whose configured model is unavailable reports an error, not an in-process fallback.

These checks assume synchronous journal operations, unique IDs and a surviving parent process. They do not
cover `@handle` mentions of isolated workers, disk durability, a restart of the parent process, live providers
or real credentials. A scripted model and a fixed-size PTY cannot establish production readiness.
