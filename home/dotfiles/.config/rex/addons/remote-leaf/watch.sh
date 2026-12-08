#!/bin/sh
# watch.sh: mirror a single remote file to /tmp and view it in local `leaf`,
# auto-refreshing whenever the remote file changes.
#
# Usage: watch.sh <host> <remote-path> [poll-seconds]
set -eu

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <host> <remote-path> [poll-seconds]" >&2
  exit 2
fi

HOST="$1"
REMOTE="$2"
INTERVAL="${3:-2}"

# Preserve directory structure under /tmp/rex-remote-leaf/<host>/ so leaf sees
# the exact filename and extension.
REL="${REMOTE#/}"
LOCAL="/tmp/rex-remote-leaf/$HOST/$REL"
mkdir -p "$(dirname -- "$LOCAL")"

SSH_OPTS="-o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=15 -o ControlMaster=auto -o ControlPath=/tmp/rex-rleaf-%C -o ControlPersist=10m"

# Escape a string for safe single-quoted sh transmission.
shquote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

REMOTE_Q="$(shquote "$REMOTE")"

# Detect once whether SSH works directly to HOST (much faster than spinning up
# an fs block via `rex cp` on every poll). Fall back to `rex cp` otherwise.
USE_SSH=0
if ssh $SSH_OPTS "$HOST" "true" >/dev/null 2>&1; then
  USE_SSH=1
fi

remote_stat() {
  if [ "$USE_SSH" -eq 1 ]; then
    ssh $SSH_OPTS "$HOST" "sh -c 'stat -f \"%m %z\" $REMOTE_Q 2>/dev/null || stat -c \"%Y %s\" $REMOTE_Q 2>/dev/null'" 2>/dev/null || true
  fi
}

fetch_file() {
  tmp="${LOCAL}.tmp.$$"
  if [ "$USE_SSH" -eq 1 ]; then
    if ssh $SSH_OPTS "$HOST" "cat -- $REMOTE_Q" > "$tmp" 2>/dev/null && [ -s "$tmp" ]; then
      mv -f "$tmp" "$LOCAL"
      return 0
    fi
    rm -f "$tmp"
  fi
  if rex cp "${HOST}:${REMOTE}" "$LOCAL" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

if ! fetch_file; then
  echo "remote-leaf: failed to fetch ${HOST}:${REMOTE}" >&2
  exit 1
fi

LAST_STAT="$(remote_stat)"

# Background sync loop; dies cleanly when leaf exits.
(
  while sleep "$INTERVAL"; do
    if [ "$USE_SSH" -eq 1 ]; then
      CUR="$(remote_stat)"
      if [ -n "$CUR" ] && [ "$CUR" != "$LAST_STAT" ]; then
        if fetch_file; then
          LAST_STAT="$CUR"
        fi
      fi
    else
      # Without SSH, poll less frequently via rex cp (every 5s)
      sleep 3
      fetch_file || true
    fi
  done
) &
WATCH_PID=$!

cleanup() {
  kill "$WATCH_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

leaf "$LOCAL"
