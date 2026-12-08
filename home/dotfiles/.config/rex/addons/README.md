# Rex add-ons

Small add-ons for the [Rex](https://www.superlogical.com/rex) terminal. They
used to live in `benjuntilla/rex-addons`; they now ship with these dotfiles.

## Aquarium (Ctrl+Cmd+A)

A pixel-art fish tank that floats over your tab and **reacts live to your Mac's state**. Every part of the scene is tied to a reading and changes as that reading changes:

- **Bubble column = CPU.** A lone bubble when idle, a wide roaring column under load.
- **Water level = RAM.** The tank fills as memory fills. A jellyfish drifts in above 80%.
- **Sand depth = disk.** Storage piles up on the tank floor.
- **Time of day = battery.** Bright day when full, golden as it drains, then sunset and night with a moon below 15%. Sun rays mean it's charging.

The same tank under three simulated states:

**Calm:** charging at 90%, CPU 6%, RAM 45%, disk 30%

![Calm](docs/tank-calm.png)

**Busy:** CPU 90%, RAM 86%, battery at 55%

![Busy](docs/tank-busy.png)

**Running low:** battery at 8%, disk 92% full

![Running low](docs/tank-low.png)

CPU use on a MacBook Neo, as a share of one core:

| State | CPU |
|---|---|
| Visible, at about 7.7 fps | ~5% |
| Idle: no activity for 45 seconds, so it drops to a tenth of the frame rate | ~1% |
| Hidden behind another tab | ~0.1% |

To open it in its own tab instead of a float, run `rex do aquarium/aquarium.lua`. To preview any state, run `rex do aquarium/aquarium.lua debug=true cpu=90 mem=86 bat=55 ac=false disk=55 shot=/tmp/tank.ans`.

## Grab (Ctrl+Cmd+G)

A picker for every URL, file path, `host:port`, IP and git hash visible on any pane in any session. **Enter** types the pick into the pane you're in, **Option+Enter** copies it.

![Grab](docs/grab.png)

## What's New (Ctrl+Cmd+U)

"Unread" output for terminals. Tabs whose panes printed something since you last looked get a `● ` mark. What's New lists them with just the new lines, and **Enter** jumps to the tab. Needs the watcher running: `rex do unread/unread.lua`. To remove every mark, run `rex do unread/unread.lua clear=true`.

![What's New](docs/whats-new.png)

## Markdown preview: `rex-preview` / Remote Leaf (Ctrl+Cmd+L)

A native macOS window that draws a Markdown file in Charter, with tables, quotes, code and a pinned word count. It sits pixel-aligned over a placeholder pane (`glow -p` on the file, for phones) and follows the pane as you resize, switch tabs or switch sessions. It refreshes when the file changes.

- `rex-preview <file.md>` (`~/.local/bin`) opens it beside the current pane. Run it on the Mac, or on a remote Rex host, which asks the Mac to open it with `rex -S macbook run …`.
- **Ctrl+Cmd+L** picks a host and a file there; it's the same as `remote-leaf/open.sh <host|local> <path> [anchor-block]`.

The overlay (`remote-leaf/overlay.swift`) is compiled on first use, and again whenever its Swift source changes, into `${XDG_CACHE_HOME:-~/.cache}/rex-md-overlay`. That keeps this directory usable as read-only links. `OverlayStateMachine.swift` holds its show/hide logic. `ModelCheck.swift` and `RemoteOverlay.tla` model-check that logic. `watch.sh` is the older plain-`leaf` mirror.

## Mood (experiment)

`mood/` tints each pane's background by its state (failed command, idle). The Rex app doesn't show per-pane `set_theme` colors yet, so it has no visible effect today.

## Setup

`~/.config/rex/init.lua` loads `addons/init.lua` from its own directory, so
linking `~/.config/rex` from these dotfiles is enough (Guix Home does it; on
macOS link `init.lua` and `addons`). Run `rex config reload` after changes.

`aquarium` and the Markdown overlay are macOS only (they use `pmset`, `vm_stat`,
`ioreg` and AppKit); the other add-ons work anywhere Rex runs.

`aquarium/NOTES.md` covers how the aquarium works and the Rex quirks found along the way: the floating-layer bounds bug, Lua pattern and table-key gotchas, and the action deadlock.
