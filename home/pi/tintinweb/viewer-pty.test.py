#!/usr/bin/env python3
"""Offline Pi PTY smoke test; fixture workers, real FleetView and /agents."""
import errno
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

HERE = Path(__file__).resolve().parent
PATCHES = HERE.parent / 'patches/@tintinweb/pi-subagents@0.27.0'
SOURCE = Path(os.environ.get('TINTINWEB_MODULES') or Path.home() / '.pi/agent/npm/node_modules')
PI = Path.home() / '.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
PACKAGE = '@tintinweb/pi-subagents'
NEEDLE = b'\x1b[7m'
DOWN = b'\x1b[B'
ESC = b'\x1b'
ENTER = b'\r'
ANSI = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)')
FIXTURE = '''
import { appendFileSync } from 'node:fs';
const note = line => appendFileSync('events.txt', line + '\\n');
export function seed(manager) {
  const now = Date.now();
  for (const [id, status, startedAt] of [['alpha', 'running', now - 2000], ['beta', 'completed', now - 1000], ['queued', 'queued', now]]) {
    const description = `fixture-${id}`;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const messages = [{ role: 'user', content: Array.from({length: 75}, (_, i) =>
      i === 4 ? 'NEEDLE ONE' : i === 32 ? 'NEEDLE TWO' : `${id}-line-${String(i).padStart(2, '0')}`).join('\\n') }];
    if (id === 'alpha') {
      messages.push({role: 'assistant', content: [{type: 'toolCall', id: 'call-1', name: 'offline_fixture', arguments: {}}]});
      messages.push({role: 'toolResult', toolCallId: 'call-1', toolName: 'offline_fixture', isError: false,
        content: [{type: 'text', text: Array.from({length: 26}, (_, i) => `${i} tool output`).join('\\n') + '\\nTOOL-END-ONLY'}]});
    }
    manager.agents.set(id, { id, type: 'general-purpose', status, description, startedAt,
      // FleetView drops finished rows 4 s after completedAt; keep beta listed for the whole run.
      completedAt: status === 'completed' ? now + 600000 : undefined, toolUses: id === 'alpha' ? 1 : 0,
      lifetimeUsage: usage, ownUsage: usage, compactionCount: 0,
      abortController: { abort: () => note(`abort:${id}`) },
      session: id === 'queued' ? undefined : {
        messages, extensionRunner: { resolveToolRenderers: () => ({}) },
        sessionManager: { getCwd: () => process.cwd() },
        subscribe: () => { note(`open:${id}`); return () => note(`close:${id}`); },
        steer: async msg => note(`steer:${id}:${msg}`), abort: async () => {}, dispose: () => {},
      },
    });
  }
}
'''


def run(cwd, entry, mode, isolated=False):
    cwd.mkdir(exist_ok=True)
    (cwd / 'profile').mkdir(exist_ok=True)
    env = {'PATH': os.environ['PATH'], 'TERM': 'xterm-256color', 'HOME': str(cwd),
           'XDG_CONFIG_HOME': str(cwd / 'config'), 'XDG_DATA_HOME': str(cwd / 'data'),
           'XDG_CACHE_HOME': str(cwd / 'cache'), 'PI_CODING_AGENT_DIR': str(cwd / 'profile'),
           'PI_SKIP_VERSION_CHECK': '1', 'NO_COLOR': '1'}
    pid, fd = pty.fork()
    if not pid:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 32, 100, 0, 0))
        os.chdir(cwd)
        os.execvpe('node', ['node', str(PI), '--no-session', '--no-extensions', '--no-skills',
                            '--no-context-files', '--no-prompt-templates', '--no-tools', '--no-mcp',
                            '--no-themes', '--no-approve', '--tui-mode', mode, '-e', str(entry)], env)
    tape = bytearray()
    cursor = 0

    def read(seconds, *, quitting=False):
        if select.select([fd], [], [], seconds)[0]:
            try:
                tape.extend(os.read(fd, 65536))
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise
                if not quitting:
                    raise AssertionError('Pi exited unexpectedly') from exc

    def fresh(mark, *, raw=False, wait=None):
        nonlocal cursor
        marker = mark.encode() if isinstance(mark, str) else mark
        # Rendering is quick; worker startup and reload can take longer on a busy host
        end = time.monotonic() + (wait or (25 if not tape else 4))
        while time.monotonic() < end:
            view = bytes(tape[cursor:])
            if marker in (view if raw else ANSI.sub(b'', view)):
                cursor = len(tape)
                return
            read(0.05)
        raise AssertionError(f'{mode}: missing fresh frame marker {marker!r}')

    def press(key):
        nonlocal cursor
        # Let one input dispatch/render finish before injecting the next key.
        end = time.monotonic() + .12
        while time.monotonic() < end:
            read(.025)
        cursor = len(tape)
        os.write(fd, key)

    def events():
        path = cwd / 'events.txt'
        return path.read_text().splitlines() if path.exists() else []

    try:
        if isolated:
            fresh('lab-ready')
            press(b'/lab-start alpha')
            press(ENTER)
            fresh('alpha')
            press(b'/lab-start beta')
            press(ENTER)
            fresh('beta')
            fresh('workers-online', wait=60)
            pids = (cwd / 'worker-pids').read_text().splitlines()
            assert len(set(pids)) == 2, pids
            press(b'/lab-reload')
            press(ENTER)
            fresh('lab-ready', wait=30)
            press(DOWN)
            fresh('select')
            press(b'j')
            press(ENTER)
            fresh('fixture prompt alpha')
            press(b']')
            fresh('fixture prompt beta')
            press(ENTER)
            fresh('Enter send')
            press(b'after-reload-ok')
            press(ENTER)
            fresh('after-reload-ok')
            press(ESC)
            press(ESC)
            press(b'/agents')
            press(ENTER)
            fresh('Running agents (2)')
            press(ENTER)
            fresh('completed')
            press(ENTER)
            fresh('after-reload-ok')
            press(b']')
            fresh('fixture prompt alpha')
            press(b'S')
            fresh('y confirms')
            press(b'y')
            fresh('Esc close')
            press(ESC)
            fresh('stopped')
            press(ESC)
            press(ESC)
            assert (cwd / 'worker-pids').read_text().splitlines() == pids
            assert b'ctx is stale' not in tape
            print(f'{mode}: two isolated workers in real FleetView + /agents, reload, steer, history and stop passed')
            return
        fresh('fixture-alpha')
        # j/k at the prompt are ordinary text, not a way into FleetView.
        press(b'jk')
        fresh('jk')
        press(b'\x15')  # clear draft, never submit it
        press(DOWN)
        fresh('select')
        press(b'jjk')  # main -> alpha -> beta -> alpha
        press(ENTER)
        fresh('x tools')
        assert events() == ['open:alpha'], events()
        press(b'\x1b[H')  # Home, for a known scroll origin
        fresh('alpha-line-00')
        press(b'j')
        fresh('alpha-line-14' if mode == 'regular' else 'alpha-line-26')
        press(b'k')
        fresh('[User]')
        press(b'/')
        fresh('Enter find')
        press(b'needle')  # literal, case-insensitive, over rendered rows
        press(ENTER)
        fresh(NEEDLE + b'NEEDLE ONE', raw=True)
        press(b'n')
        fresh(NEEDLE + b'NEEDLE TWO', raw=True)
        press(b'N')
        fresh(NEEDLE + b'NEEDLE ONE', raw=True)
        press(b'/')
        press(b'\x15')
        press(b'NO_SUCH_LINE')
        press(ENTER)
        fresh('No match: NO_SUCH_LINE')
        press(b'\x1b[F')
        press(b'x')
        fresh('TOOL-END-ONLY')
        press(b'x')
        press(b'S')
        fresh('y confirms')
        press(ESC)
        fresh('S stop')
        press(b'y')
        assert not any(e.startswith('abort:') for e in events()), events()
        press(ENTER)
        fresh('Enter send')
        press(b'jkx[]/S y')
        press(ENTER)
        fresh('x tools')
        assert events() == ['open:alpha', 'steer:alpha:jkx[]/S y'], events()
        press(b']')
        fresh('beta-line-74')
        assert events()[-2:] == ['close:alpha', 'open:beta'], events()
        press(b'[')
        fresh('S stop')
        assert events()[-2:] == ['close:beta', 'open:alpha'], events()
        press(ESC)
        fresh('select')
        press(ESC)  # exit keyboard fleet mode
        press(b'/agents')
        press(ENTER)
        fresh('Running agents (3)')
        press(b'jk')  # root selection moves away and back
        press(ENTER)
        fresh('2. Agent (fixture-beta)')
        press(b'j')  # queued -> completed (newest first)
        press(ENTER)
        fresh('beta-line-74')
        press(b'/')
        fresh('Enter find')
        press(b'needle')
        press(ENTER)
        fresh(NEEDLE + b'NEEDLE ONE', raw=True)
        press(b']')  # skip queued with no session when wrapping
        fresh('S stop')
        press(b'S')
        fresh('y confirms')
        press(b'y')
        fresh('Esc close')
        assert events() == ['open:alpha', 'steer:alpha:jkx[]/S y', 'close:alpha',
                            'open:beta', 'close:beta', 'open:alpha', 'close:alpha',
                            'open:beta', 'close:beta', 'open:alpha', 'abort:alpha'], events()
        press(ESC)
        fresh('fixture-beta')
        press(ESC)
        fresh('Running agents (3)')
        press(ESC)
        press(b'\x04')
        end = time.monotonic() + 4
        while time.monotonic() < end:
            finished, status = os.waitpid(pid, os.WNOHANG)
            if finished:
                pid = None
                assert os.waitstatus_to_exitcode(status) == 0, status
                print(f'{mode}: FleetView, /agents, scroll, search, expand, switch, steer isolation, stop confirmation')
                return
            read(.05, quitting=True)
        raise AssertionError('Pi did not exit cleanly')
    except Exception:
        print(ANSI.sub(b'', bytes(tape[-18000:])).decode(errors='replace'))
        print('last PTY bytes:', repr(bytes(tape[-500:])))
        print('events:', events())
        raise
    finally:
        if pid:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(fd)


with tempfile.TemporaryDirectory(prefix='viewer-pty-') as tmp:
    root = Path(tmp)
    # Copy the pinned package and only its runtime dependency trees. Never copy
    # the Pi agent profile or any of its configuration files.
    if os.environ.get('TINTINWEB_PACKAGE'):
        for mode in ('regular', 'fullscreen'):
            cwd = root / mode
            entry = subprocess.check_output(['node', str(HERE / 'isolation/host.fixture.ts'), str(cwd),
                                             str(PI.parents[2]), os.environ['TINTINWEB_PACKAGE']], text=True).strip()
            run(cwd, Path(entry), mode, isolated=True)
        raise SystemExit(0)
    for name in [PACKAGE, 'ajv', 'croner', 'nanoid', 'fast-deep-equal', 'fast-uri',
                 'json-schema-traverse', 'require-from-string']:
        shutil.copytree(SOURCE / name, root / 'node_modules' / name)
    pkg = root / 'node_modules' / PACKAGE
    patches = [str(PATCHES / '04-viewer-controls.patch'), str(PATCHES / '05-viewer-index.patch')]
    # The installed copy may already carry them; patch only a clean copy.
    if subprocess.run(['git', 'apply', '-R', '--check', *patches], cwd=pkg, capture_output=True).returncode:
        subprocess.run(['git', 'apply', *patches], cwd=pkg, check=True)
    entry = pkg / 'src/index.ts'
    (entry.parent / 'viewer-fixture.ts').write_text(FIXTURE)
    anchor = '    manager.restoreTombstones(latestAgentRecordEntries(ctx.sessionManager.getBranch()));'
    source = entry.read_text()
    assert source.count(anchor) == 1, 'fixture injection point changed'
    entry.write_text('import { seed } from "./viewer-fixture.js";\n' + source.replace(anchor, anchor + '\n    seed(manager);\n    fleet.update();'))
    for mode in ('regular', 'fullscreen'):
        run(root / mode, entry, mode)
