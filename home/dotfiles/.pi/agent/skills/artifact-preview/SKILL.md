---
name: artifact-preview
description: Show a live Markdown artifact beside Pi in Rex with Charter text and a pinned word count, on the Mac or from a remote Rex host (ovh-gb, ...). Use when asked to preview a draft, open a Markdown artifact or plan, or show a live word count in Rex.
compatibility: A Mac running Rex.app with the guix-config dotfiles (Xcode command line tools build the overlay on first use). Remote hosts need `rex-preview` on PATH and a Rex host label `macbook` for the Mac. The multi-file Leaf preview also needs Leaf and Node.js 22.18+.
---

# Artifact preview

## Live terminal Markdown or TODO: `rex-glow`

When the user asks for a terminal split, Glow, or a live TODO pane, run `rex-glow TODO.md` from the current Rex terminal (substitute the requested file). It opens to the right without moving focus and uses Glow's auto colors. The pane redraws within about a second of a file edit and clears stale scrollback. Enter forces a reload; Ctrl-D closes it. It needs Bash and Glow on the host, but no Mac overlay. If the helper is not on PATH in a Guix checkout, run `home/dotfiles/.local/bin/rex-glow` from that checkout by absolute path.

## One file: `rex-preview` (default for the Mac overlay)

Run it from the Rex terminal Pi is in, with the Markdown file the user wants to see:

```sh
rex-preview draft.md
```

It opens a new pane to the right of the current one (`$REX_BLOCK`) without taking focus. A native macOS window draws the file over that pane in Charter. It shows tables, quotes and code, pins a word count at the top, and refreshes when the file is saved. The count excludes headings, code, references, and any top-level section titled `Assignment prompt`.

- **On the Mac**, it runs the remote-leaf add-on (`~/.config/rex/addons/remote-leaf/open.sh`) directly.
- **On a remote Rex host**, it asks the Mac to open it with `rex -S macbook run -s rex-hosts --focus=false --wait -- …`. The Mac then follows the remote file over ssh. If `rex -S macbook` fails, the host has no `macbook` label. Ask before running `rex hosts add macbook https://rex-macbook.<tailnet>.ts.net`. `REX_PREVIEW_MAC`, `REX_PREVIEW_SESSION` and `REX_PREVIEW_HOST` override the Mac's label, the Mac session, and how the Mac reaches this host.

Phones and other Rex clients see the same pane as `glow -p` on the file.

The preview pane is labeled with the file's name. Find it with `rex block list`, adding `-S <host>` on the Mac for a remote file. If the user already has a preview of the file open, reuse it instead of opening another. To close it, run `rex block close <pane-id>` on that pane only; the overlay exits with it. If the overlay itself breaks, its log is `${TMPDIR:-/tmp}/rex-md-overlay.log` on the Mac.

## Several files or a URL: Leaf preview (Mac only)

Use the bundled `scripts/preview.ts` (resolve it relative to this skill's directory) when the user wants a picker across several Markdown files or a loopback URL. If the dependencies are missing, run `npm ci --omit=dev --ignore-scripts` inside the skill directory. Run the script from the project directory so relative document paths work:

```sh
node /absolute/path/to/artifact-preview/scripts/preview.ts -- draft.md notes.md
```

The script opens regular Leaf WebKit to the right of Pi without taking focus. It renders a white page in Charter and refreshes when a file is saved, with the same word count rules. It does not edit the source files.

The script prints the loopback URL, server PID, and Rex pane ID. Keep these for cleanup. If the same preview is already open, use it; do not open another copy. For a different set of files, close the previous artifact pane and stop its known server before opening a replacement. Use `rex block close <pane-id>` and `kill <server-pid>` only for processes or panes verified to belong to this preview.

The server only sends the selected Markdown files and only listens on loopback. Use `--no-open` if the user wants a URL without a pane. If Leaf is missing, offer `brew install deepanshumishraa/tap/leaf`; do not install it without authorization.
