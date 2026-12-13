import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const prompt = "\x1b]133;A\x07";
const promptStart = /^\x1b\]133;A(?:\x07|\x1b\\)/;
const frameEnd = "\x1b[?2026l";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;

    ctx.ui.setWidget("osc133-prompts", (tui) => {
      const widget = { render: () => [], invalidate() {} };
      if (tui.mode !== "regular") return widget;

      // Pi 1.10 passes a proxy that follows renderer switches. Hook only the
      // regular renderer, and only for this terminal. See earendil-works/pi#11565.
      const screen = Object.getPrototypeOf(tui);
      const prepare = screen.prepareFrame;
      const terminal = tui.terminal as typeof tui.terminal & {
        programStatus?: { state: string };
        writeProgramStatus?: () => void;
      };
      if (typeof prepare !== "function" || typeof terminal.writeProgramStatus !== "function") return widget;

      screen.prepareFrame = function (width: number, height: number) {
        const frame = prepare.call(this, width, height);
        if (this.terminal !== terminal) return frame;

        // Restore just the jump targets, not command/busy markers. Offscreen
        // rows can already contain the mark from the previous frame.
        const { rawLines, lines } = frame;
        if (!rawLines || !lines) return frame;
        for (let i = 0; i < rawLines.length; i++) {
          if (promptStart.test(rawLines[i]) && !promptStart.test(lines[i])) {
            lines[i] = prompt + lines[i];
          }
        }
        return frame;
      };

      // Terminals clear transient OSC 7501 status at each prompt. Reassert it once
      // after the frame, even if Pi splits an escape across 1 MiB writes.
      const write = terminal.write;
      let tail = "";
      let marked = false;
      terminal.write = function (data) {
        write.call(this, data);
        const chunk = tail + data;
        marked ||= chunk.includes(prompt);
        if (!chunk.endsWith(frameEnd)) {
          tail = chunk.slice(1 - frameEnd.length);
          return;
        }
        tail = "";
        if (!marked) return;
        marked = false;
        const state = terminal.programStatus?.state;
        if (state === "working" || state === "blocked" || state === "idle") terminal.writeProgramStatus?.();
      };

      return {
        ...widget,
        dispose() {
          screen.prepareFrame = prepare;
          terminal.write = write;
        },
      };
    });
  });
}
