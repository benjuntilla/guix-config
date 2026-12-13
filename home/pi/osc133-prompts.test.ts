// bun run home/pi/osc133-prompts.test.ts [path/to/pi-tui/dist/index.js]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import extension from "../dotfiles/.pi/agent/extensions/osc133-prompts";

function brewTui() {
  const prefix = execFileSync("brew", ["--prefix", "pi-coding-agent"]).toString().trim();
  return Bun.resolveSync("@earendil-works/pi-tui", `${prefix}/libexec/lib/node_modules/@earendil-works/pi-coding-agent`);
}
const { TuiMainScreen } = await import(process.argv[2] ?? brewTui());
const mark = "\x1b]133;A\x07";
let output = "";
const terminal = {
  columns: 80, rows: 3, hideCursor() {}, showCursor() {},
  write(data: string) { output += data; },
  programStatus: { state: "working" },
  writeProgramStatus() { output += `[${this.programStatus.state}]`; },
};
const tui = new TuiMainScreen(terminal);
const lines = [mark + "question", "\x1b]133;B\x07\x1b]133;C\x07answer", "", "idle"];
tui.addChild({ render: () => [...lines], invalidate() {} });
let widget: { dispose(): void };
extension({ on(_, start) {
  start({}, { mode: "tui", ui: { setWidget(_, factory) { widget = factory(tui); } } });
} });

tui.renderNow();
assert.ok(output.includes(mark + "question"));
assert.ok(!output.includes("133;B") && !output.includes("133;C"));
assert.ok(output.endsWith("[working]"));
output = "";
lines[3] = "spinner";
tui.renderNow();
assert.ok(!output.includes(mark) && !output.includes("[working]"));
terminal.programStatus.state = "blocked";
lines.push("\x1b]133;A\x1b\\next");
tui.renderNow();
assert.ok(output.includes(mark + "next") && output.endsWith("[blocked]"));
output = "";
for (const chunk of ["\x1b]13", "3;A\x07\x1b[?20", "26l"]) terminal.write(chunk);
assert.equal(output, mark + "\x1b[?2026l[blocked]");
widget!.dispose();
output = "";
tui.renderNow(true);
assert.ok(!output.includes(mark));
