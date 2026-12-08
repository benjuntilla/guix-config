#!/bin/sh
# open.sh: split a placeholder block beside an anchor block and pin the native
# macOS Charter overlay (`rex-md-overlay`) pixel-aligned over it.
#
# Usage: open.sh <host> <path> [anchor-block-id]
#   host    Rex host label (or server address) the file and anchor live on;
#           "" or "local" means this Mac's own Rex server and a local file.
#   path    absolute path of the Markdown file on that host.
#   anchor  block to split beside; defaults to $REX_BLOCK for local files,
#           else the focused block of the host's active window.
#
# macOS only. The overlay is compiled on first use (and whenever its Swift
# source changes) into ${XDG_CACHE_HOME:-~/.cache}/rex-md-overlay, so this
# directory can be a read-only symlink (Guix Home store, etc).
set -eu

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <host|local> <path> [anchor-block-id]" >&2
  exit 2
fi

HOST="$1"
FILE_PATH="$2"
ANCHOR="${3:-}"
[ "$HOST" = "local" ] && HOST=""

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)"
REX="${REX_BIN_DIR:+$REX_BIN_DIR/}rex"
command -v "$REX" >/dev/null 2>&1 || REX="rex"
REX="$(command -v "$REX")"

rexh() {
  if [ -n "$HOST" ]; then "$REX" -S "$HOST" "$@"; else "$REX" "$@"; fi
}

# rex-preview on a remote host passes its server address. Prefer this Mac's own
# label for it: the overlay also uses the name for ssh, which is much faster
# than `rex cp` (e.g. https://rex-ovh-gb.<tailnet>.ts.net -> ovh-gb).
case "$HOST" in
  *://*|*.*)
    LABEL_FOR_HOST="$("$REX" hosts 2>/dev/null | awk -v e="$HOST" '
      NR > 1 { ep = $2; sub("^[a-z]+://", "", ep); h = e; sub("^[a-z]+://", "", h)
               sub("/+$", "", ep); sub("/+$", "", h); if (ep == h) { print $1; exit } }')"
    [ -n "$LABEL_FOR_HOST" ] && HOST="$LABEL_FOR_HOST"
    ;;
esac

# --- Build (or reuse) the overlay binary -----------------------------------
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/rex-md-overlay"
OVERLAY="$CACHE/rex-md-overlay"
SOURCES="$SCRIPT_DIR/OverlayStateMachine.swift $SCRIPT_DIR/overlay.swift"
# shellcheck disable=SC2086
WANT="$(cat $SOURCES | shasum -a 256 | cut -d' ' -f1)"
if [ ! -x "$OVERLAY" ] || [ "$(cat "$CACHE/source.sha256" 2>/dev/null)" != "$WANT" ]; then
  mkdir -p "$CACHE"
  echo "remote-leaf: building rex-md-overlay into ${CACHE}…" >&2
  # Build beside the target, then rename: overlays already running keep their
  # old binary and a half-written file is never executed.
  # shellcheck disable=SC2086
  swiftc -O -swift-version 6 \
    -default-isolation MainActor \
    -enable-upcoming-feature NonisolatedNonsendingByDefault \
    -enable-upcoming-feature InferIsolatedConformances \
    -framework AppKit -framework CoreGraphics -framework QuartzCore \
    $SOURCES -o "$OVERLAY.tmp.$$"
  mv -f "$OVERLAY.tmp.$$" "$OVERLAY"
  printf '%s\n' "$WANT" > "$CACHE/source.sha256"
fi

# --- Anchor block and its session ------------------------------------------
if [ -z "$ANCHOR" ] && [ -z "$HOST" ]; then
  ANCHOR="${REX_BLOCK:-}"
fi
if [ -z "$ANCHOR" ]; then
  # No anchor: the focused block of the active window of the host's first session.
  FIRST_SESSION="$(rexh session ls --json 2>/dev/null | python3 -c '
import json, sys
data = json.load(sys.stdin)
items = data if isinstance(data, list) else data.get("sessions", [])
print(items[0].get("session_id") or items[0].get("id") or "")
' 2>/dev/null || true)"
  ANCHOR="$(rexh api call session.view "{\"session_id\":\"$FIRST_SESSION\"}" 2>/dev/null | python3 -c '
import json, sys
v = json.load(sys.stdin)
active = v.get("active_window_id")
for w in v.get("windows", []):
    if w.get("window_id") == active:
        print(w.get("focused_block_id") or "")
        break
' 2>/dev/null || true)"
fi
if [ -z "$ANCHOR" ]; then
  echo "remote-leaf: could not determine an anchor block${HOST:+ on $HOST}" >&2
  exit 1
fi

SESSION_ID="$(rexh block inspect "$ANCHOR" | awk '$1 == "session:" { print $2; exit }')"
if [ -z "$SESSION_ID" ]; then
  echo "remote-leaf: block $ANCHOR not found${HOST:+ on $HOST}" >&2
  exit 1
fi

# --- Placeholder block + overlay -------------------------------------------
LABEL="$(basename -- "$FILE_PATH")"

# The placeholder shows the file with `glow -p` (or less) for clients without
# the overlay, such as phones; under the Mac overlay it just sits idle.
FILE_Q="$(printf "'%s'" "$(printf '%s' "$FILE_PATH" | sed "s/'/'\\\\''/g")")"
PLACEHOLDER="$(rexh split \
  -b "$ANCHOR" \
  --split=right \
  --focus=false \
  --label "$LABEL" \
  -- sh -c "PATH=\"\$PATH:/usr/local/bin:/opt/homebrew/bin\"; if command -v glow >/dev/null 2>&1; then exec glow -p $FILE_Q; else exec less -R $FILE_Q; fi")"

LOG="${TMPDIR:-/tmp}/rex-md-overlay.log"
# Detach the overlay into its own session *before* this script exits: in a
# short-lived Rex terminal (rex-preview from a remote host uses `rex run`), Rex
# kills the terminal's process group the moment we exit, and a plain `nohup &`
# child dies with it. macOS has no setsid(1), so fork in perl: the parent waits
# until the child has called setsid(), prints its pid, and returns.
# shellcheck disable=SC2016
OVERLAY_PID="$(perl -MPOSIX -e '
  my $log = shift;
  pipe(my $ready, my $signal) or die "pipe: $!\n";
  defined(my $pid = fork) or die "fork: $!\n";
  if ($pid) { close $signal; <$ready>; print "$pid\n"; exit 0 }
  close $ready;
  POSIX::setsid();
  open STDIN, "<", "/dev/null";
  open STDOUT, ">", $log;
  open STDERR, ">&", \*STDOUT;
  close $signal;  # EOF tells the parent we are detached
  exec @ARGV or die "exec $ARGV[0]: $!\n";
' "$LOG" "$OVERLAY" \
  --server "$HOST" \
  --session "$SESSION_ID" \
  --block "$PLACEHOLDER" \
  --remote-path "$FILE_PATH" \
  --view-stream "$SCRIPT_DIR/view-stream.lua" \
  --rex "$REX")"

echo "session=$SESSION_ID placeholder=$PLACEHOLDER overlay_pid=$OVERLAY_PID"
