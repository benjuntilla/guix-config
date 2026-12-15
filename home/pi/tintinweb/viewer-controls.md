# Tintinweb 0.27.0 viewer controls

Apply `04-viewer-controls.patch` and `05-viewer-index.patch` (in `../patches/@tintinweb/pi-subagents@0.27.0/`) from a disposable copy of the pinned `@tintinweb/pi-subagents` package root. The first patch contains the UI components and `/agents` pickers. The second wires the `/agents` viewer in `src/index.ts`; the separate file lets the isolation work merge that wiring without having to merge the UI changes.

| Control | Action |
|---|---|
| `j` / `k` | Move through an active FleetView or `/agents` picker. Scroll one line in a conversation. Arrow keys still work. |
| `/`, then Enter | Find a case-insensitive literal on a rendered transcript line. `n` and `N` wrap forward and backward. Submit an empty query to clear the search. |
| `[` / `]` | Switch to the previous or next openable conversation. FleetView uses its visible agent roster; `/agents` stays within the current workflow or the non-workflow roster. |
| `x` | Toggle tool details. The existing Pi expand binding still works. |
| `S`, then `y` | Ask to stop the active worker, then confirm. Esc cancels without closing the viewer. No stop action on completed workers. |
| Enter | Open the existing steering composer for an active worker. The composer receives all its text and editing keys directly. |

## Integration

`src/ui/conversation-viewer.ts` exports `ConversationViewer`, `getConversationOverlayOptions`, `adjacentConversation(records, id, direction)`, and `ViewerDirection` (`-1 | 1`). The existing `onSteer(message: string): void` callback and its argument position did not change. The optional final constructor argument is `onSwitch(direction: ViewerDirection): void`. The owner resolves the next record, ends the current overlay with `done(next)`, and opens a fresh overlay for that record. No switch callback means no switch keys or hint. Each new viewer owns its own subscription, search, scroll, and composer.

Alternatively use `FleetList.showConversation(record)` after setting its UI context. Its manager port accepts `Pick<AgentManager, "listAgents" | "abort" | "steer">`; it need not be an `AgentManager` instance. Only one enabled FleetList per TUI should own the stock `fleet` widget and empty-editor arrow activation.

## Check

Run `python3 home/pi/tintinweb/viewer-pty.test.py`. It copies the pinned package and runtime dependencies, applies both patches, and starts the installed Pi CLI in regular and fullscreen modes with new homes and profiles. It sends keys through OS pseudoterminals and checks the actual rendered output plus fixture subscription, steer, and abort events. It does not load live settings, credentials, MCP, or project files. There is no provider call.

Search scans all rendered transcript lines, including lines outside the viewport. It does not scan hidden thinking, omitted or collapsed output, or phrases crossing a rendered line break. Expand tool output before searching its details. The PTY check uses one fixed terminal size and seeded live/completed/queued records. It does not exercise model streaming, real child processes, reload, or steering delivery. These patches are not installed.
