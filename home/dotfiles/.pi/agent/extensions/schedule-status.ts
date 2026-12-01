// Passive lead-TUI status widget for native pi-subagents schedules.
// Reads bounded schedule.json metadata. Does not arm, fire, or migrate anything.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** A session that owns schedules is the lead; no session id is pinned here.
 * The store already tags every sessionOnly schedule with its owner's session
 * file, so "owns at least one" is the honest test and survives restarts and
 * other machines. LEAD_SESSION stays as the documented default session id. */
export const LEAD_SESSION = "01a225e9-aa32-7460-8ec8-f33369faf48f";
export const STATUS_KEY = "schedules";
export const WIDGET_KEY = STATUS_KEY;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SCHEDULES = 64;
const MAX_WIDGET_ROWS = 10;
const STATUS_RESERVE = 14; // columns kept free for the status text
const LABEL_OVERRIDES: Record<string, string> = {
  "player-ship-hourly": "hourly ship check",
};
const GENERIC_LABELS = new Set(["workflow (dynamic)"]);

export type ScheduleTriggerKind = "once" | "interval" | "calendar";

export interface ScheduleRecord {
  id: string;
  name: string;
  paused: boolean;
  sessionOnly: boolean;
  ownerSessionFile?: string;
  nextRunAt?: string;
  activeRunId?: string;
}

export type SchedulerConfigResult =
  | { ok: true; enabled: boolean; storeRoot?: string }
  | { ok: false };

export interface ScheduleDirEntry {
  name: string;
  isDirectory(): boolean;
}

export interface ScheduleFs {
  existsSync(filePath: string): boolean;
  readdirSync(dirPath: string, options: { withFileTypes: true }): ScheduleDirEntry[];
  readFileSync(filePath: string, encoding: "utf8"): string;
}

export interface ReadScheduleRecordsResult {
  records: ScheduleRecord[];
  unknown: number;
  missing?: boolean;
  error?: boolean;
}

export type StatusAvailability = "ok" | "disabled" | "unavailable";

export interface StatusInput {
  availability?: StatusAvailability;
  records?: readonly ScheduleRecord[];
  unknown?: number;
  sessionFile?: string;
  storeDir?: string;
  missing?: boolean;
}

export interface StatusFormatOptions {
  timeZone?: string;
  width?: number;
}

export interface StatusPresentation {
  statusText: string | undefined;
  widgetLines: string[] | undefined;
  fullText: string;
}

export interface LoadStatusInputOptions {
  cwd: string;
  sessionFile?: string;
  fs: ScheduleFs;
  configPath: string;
  home?: string;
}

export interface PreviewProjectOptions {
  cwd: string;
  sessionFile?: string;
  fs?: ScheduleFs;
  configPath?: string;
  home?: string;
  timeZone?: string;
  width?: number;
}

export interface LocalClock {
  clock: string;
  zone: string;
}

export interface ScheduleWatcher {
  close?(): void;
}

export type ScheduleWatchFn = (dir: string, onChange: () => void) => ScheduleWatcher;

export type ScheduleTimerFn = (fn: () => void) => () => void;

export interface StatusStdout {
  columns?: number;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
  removeListener?(event: "resize", listener: () => void): unknown;
}

export interface StatusWidgetOptions {
  placement?: "aboveEditor" | "belowEditor";
}

export interface PiUiContext {
  setStatus?(key: string, text: string | undefined): void;
  setWidget?(key: string, content: string[] | undefined, options?: StatusWidgetOptions): void;
}

export interface PiSessionManager {
  getSessionId?(): string | undefined;
  getSessionFile?(): string | undefined;
}

export interface LeadTuiContext {
  mode?: string;
  sessionManager?: PiSessionManager;
}

export interface PiExtensionContext extends LeadTuiContext {
  cwd: string;
  sessionManager: PiSessionManager;
  ui?: PiUiContext;
}

export interface PiToolExecutionEndEvent {
  toolName?: string;
}

export interface PiExtensionAPI {
  on(event: "session_start", handler: (event: unknown, ctx: PiExtensionContext) => void): (() => void) | void;
  on(event: "session_shutdown", handler: (event: unknown, ctx: PiExtensionContext) => void): (() => void) | void;
  on(event: "tool_execution_end", handler: (event: PiToolExecutionEndEvent, ctx?: PiExtensionContext) => void): (() => void) | void;
}

export interface InstallScheduleStatusDeps {
  fs?: ScheduleFs;
  watch?: ScheduleWatchFn;
  env?: NodeJS.ProcessEnv;
  home?: string;
  configPath?: string;
  timeZone?: string;
  setTimer?: ScheduleTimerFn;
  width?: number | (() => number | undefined);
  stdout?: StatusStdout;
}

export function schedulerConfigPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const configured = env.PI_CODING_AGENT_DIR;
  let agentDir: string;
  if (configured === "~") agentDir = home;
  else if (typeof configured === "string" && (configured.startsWith("~/") || configured.startsWith("~\\"))) {
    agentDir = path.join(home, configured.slice(2));
  } else if (configured) agentDir = configured;
  else agentDir = path.join(home, ".pi", "agent");
  return path.join(agentDir, "extensions", "subagent", "config.json");
}

export function scheduleStoreDir(cwd: string, storeRoot?: string): string {
  const resolved = path.resolve(cwd);
  if (!storeRoot) return path.join(resolved, ".pi", "subagents", "schedules");
  const key = createHash("sha256").update(resolved).digest("hex").slice(0, 20);
  return path.join(path.resolve(storeRoot), key);
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function readSchedulerConfig(
  fsImpl: ScheduleFs,
  configPath: string,
  home: string = os.homedir(),
): SchedulerConfigResult {
  if (!fsImpl.existsSync(configPath)) return { ok: true, enabled: true };
  let raw: unknown;
  try {
    raw = JSON.parse(fsImpl.readFileSync(configPath, "utf8"));
  } catch {
    return { ok: false };
  }
  if (!isRecord(raw)) return { ok: false };
  const scheduled = raw.scheduledRuns;
  if (scheduled === undefined) return { ok: true, enabled: true };
  if (!isRecord(scheduled)) return { ok: false };
  if (scheduled.enabled !== undefined && typeof scheduled.enabled !== "boolean") return { ok: false };
  let storeRoot: string | undefined;
  if (scheduled.storeRoot !== undefined) {
    if (typeof scheduled.storeRoot !== "string" || !scheduled.storeRoot.trim()) return { ok: false };
    storeRoot = path.resolve(expandHome(scheduled.storeRoot.trim(), home));
    if (!path.isAbsolute(storeRoot)) return { ok: false };
  }
  return { ok: true, enabled: scheduled.enabled !== false, storeRoot };
}

function finiteIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

export function parseScheduleRecord(value: unknown): ScheduleRecord | null {
  if (!isRecord(value)) return null;
  if ((value.schemaVersion !== 1 && value.schemaVersion !== 2) || typeof value.id !== "string" || !ID_RE.test(value.id)) return null;
  if (typeof value.name !== "string" || typeof value.paused !== "boolean") return null;
  const trigger = value.trigger;
  if (!isRecord(trigger)) return null;
  if (trigger.kind !== "once" && trigger.kind !== "interval" && trigger.kind !== "calendar") return null;
  if (value.sessionOnly !== undefined && typeof value.sessionOnly !== "boolean") return null;
  const ownerSessionFile =
    value.sessionOnly === true
      ? typeof value.ownerSessionFile === "string" && value.ownerSessionFile.trim()
        ? value.ownerSessionFile
        : null
      : undefined;
  if (ownerSessionFile === null) return null;
  return {
    id: value.id,
    name: value.name,
    paused: value.paused,
    sessionOnly: value.sessionOnly === true,
    ownerSessionFile,
    nextRunAt: finiteIso(trigger.nextRunAt),
    activeRunId: typeof value.activeRunId === "string" && value.activeRunId.trim() ? value.activeRunId.trim() : undefined,
  };
}

function sessionFileKey(value: string | undefined): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const normalized = path.normalize(path.resolve(value));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function appliesToSession(
  record: Pick<ScheduleRecord, "sessionOnly" | "ownerSessionFile">,
  sessionFile?: string,
): boolean {
  if (!record.sessionOnly) return true;
  const owner = sessionFileKey(record.ownerSessionFile);
  const current = sessionFileKey(sessionFile);
  return owner !== undefined && current !== undefined && owner === current;
}

function cleanLabel(name: string, id: string): string {
  const raw = String(name ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  const override = Object.prototype.hasOwnProperty.call(LABEL_OVERRIDES, id) ? LABEL_OVERRIDES[id] : undefined;
  if (override && (!raw || raw === id || GENERIC_LABELS.has(raw.toLowerCase()) || /^workflow\b/i.test(raw))) {
    return override;
  }
  if (!raw || GENERIC_LABELS.has(raw.toLowerCase())) {
    return override || id;
  }
  return raw;
}

export function formatLocalClock(iso: string, timeZone?: string): LocalClock | null {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).formatToParts(date);
  } catch {
    return null;
  }
  const pick = (type: Intl.DateTimeFormatPartTypes): string | undefined =>
    parts.find((part) => part.type === type)?.value;
  const hour = pick("hour");
  const minute = pick("minute");
  const zone = pick("timeZoneName");
  if (!hour || !minute || !zone) return null;
  return { clock: `${hour}:${minute}`, zone };
}

interface DescribedSchedule {
  id: string;
  label: string;
  rank: number;
  nextRunAt: string;
  status: string;
}

function describeSchedule(record: ScheduleRecord, timeZone?: string): DescribedSchedule {
  const label = cleanLabel(record.name, record.id);
  if (record.paused) {
    return {
      id: record.id,
      label,
      rank: 3,
      nextRunAt: "",
      status: record.activeRunId ? "paused (running)" : "paused",
    };
  }
  if (record.nextRunAt) {
    const clock = formatLocalClock(record.nextRunAt, timeZone);
    const timeText = clock ? `${clock.clock} ${clock.zone}` : "time unavailable";
    return {
      id: record.id,
      label,
      rank: 0,
      nextRunAt: record.nextRunAt,
      status: record.activeRunId ? `running, next ${timeText}` : timeText,
    };
  }
  if (record.activeRunId) {
    return {
      id: record.id,
      label,
      rank: 1,
      nextRunAt: "",
      status: "running",
    };
  }
  return {
    id: record.id,
    label,
    rank: 2,
    nextRunAt: "",
    status: "unscheduled",
  };
}

function packWidgetRows(rows: string[]): string[] {
  if (rows.length <= MAX_WIDGET_ROWS) return rows;
  // InteractiveMode slices string[] widgets at 10 lines; pack overflow with "\n" so Text wraps all rows.
  return [...rows.slice(0, MAX_WIDGET_ROWS - 1), rows.slice(MAX_WIDGET_ROWS - 1).join("\n")];
}

export function statusPresentation(
  input: StatusInput | null | undefined,
  options: StatusFormatOptions = {},
): StatusPresentation {
  const width = typeof options.width === "number" && Number.isFinite(options.width) ? options.width : undefined;
  const emptyState = (message: string): StatusPresentation => {
    const overflows = width !== undefined && message.length > width;
    return {
      statusText: overflows ? undefined : message,
      widgetLines: overflows ? [message] : undefined,
      fullText: message,
    };
  };

  if (!input || input.availability === "unavailable") return emptyState("schedules unavailable");
  if (input.availability === "disabled") return emptyState("schedules disabled");

  const applicable: ScheduleRecord[] = [];
  for (const record of input.records ?? []) {
    if (!appliesToSession(record, input.sessionFile)) continue;
    applicable.push(record);
  }
  if (applicable.length === 0) {
    // No schedules: nothing in the footer at all.
    if ((input.unknown ?? 0) === 0) return { statusText: undefined, widgetLines: undefined, fullText: "" };
    return emptyState("schedules unavailable");
  }

  const entries = applicable.map((record) => describeSchedule(record, options.timeZone));
  entries.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.nextRunAt.localeCompare(b.nextRunAt) ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );

  const singleLine = `Schedules: ${entries.map((entry) => `${entry.label} ${entry.status}`).join(" · ")}`;
  const styled = powerline(["schedules", ...entries.map((entry) => `${entry.label} ${entry.status}`)]);
  const overflows = width !== undefined && Math.max(singleLine.length, styled.width) > width;
  if (!overflows) {
    return {
      statusText: styled.text,
      widgetLines: undefined,
      fullText: singleLine,
    };
  }

  const rows = entries.map((entry) => `Schedule: ${entry.label} · ${entry.status}`);
  return {
    statusText: undefined,
    widgetLines: packWidgetRows(rows),
    fullText: rows.join("\n"),
  };
}

/**
 * Powerline-style segments for the footer (pi's footer keeps colour codes): a title segment, then one segment per
 * schedule on alternating greys, joined by the powerline arrow U+E0B0 (needs a Nerd/Powerline font). `width` is the
 * visible width, for the overflow check; plain text (fullText) stays the form previews and tests read.
 */
export function powerline(parts: string[]): { text: string; width: number } {
  const ESC = "\x1b[";
  const ARROW = "\ue0b0";
  const segs = parts.map((text, i) => ({
    text: ` ${text} `,
    bg: i === 0 ? 24 : i % 2 ? 238 : 236,
    fg: i === 0 ? 231 : 252,
    bold: i === 0,
  }));
  let out = "";
  let width = 0;
  segs.forEach((seg, i) => {
    out += `${ESC}0;${seg.bold ? "1;" : ""}38;5;${seg.fg};48;5;${seg.bg}m${seg.text}`;
    const next = segs[i + 1];
    out += next ? `${ESC}0;38;5;${seg.bg};48;5;${next.bg}m${ARROW}` : `${ESC}0;38;5;${seg.bg}m${ARROW}${ESC}0m`;
    width += seg.text.length + 1;
  });
  return { text: out, width };
}

export function statusLine(input: StatusInput | null | undefined, options: StatusFormatOptions = {}): string {
  return statusPresentation(input, options).fullText;
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function readScheduleRecords(fsImpl: ScheduleFs, storeDir: string): ReadScheduleRecordsResult {
  if (!fsImpl.existsSync(storeDir)) return { missing: true, records: [], unknown: 0 };
  let entries: ScheduleDirEntry[];
  try {
    entries = fsImpl.readdirSync(storeDir, { withFileTypes: true });
  } catch {
    return { error: true, records: [], unknown: 0 };
  }
  const records: ScheduleRecord[] = [];
  let unknown = 0;
  const dirs = entries.filter((entry) => entry.isDirectory() && ID_RE.test(entry.name)).slice(0, MAX_SCHEDULES);
  for (const entry of dirs) {
    const file = path.join(storeDir, entry.name, "schedule.json");
    if (!inside(storeDir, file)) {
      unknown += 1;
      continue;
    }
    let text: string;
    try {
      if (!fsImpl.existsSync(file)) {
        unknown += 1;
        continue;
      }
      text = fsImpl.readFileSync(file, "utf8");
    } catch {
      unknown += 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(text));
    } catch {
      unknown += 1;
      continue;
    }
    const record = parseScheduleRecord(parsed);
    if (!record || record.id !== entry.name) {
      unknown += 1;
      continue;
    }
    records.push(record);
  }
  return { records, unknown };
}

export function loadStatusInput(options: LoadStatusInputOptions): StatusInput {
  const fsImpl = options.fs;
  const config = readSchedulerConfig(fsImpl, options.configPath, options.home);
  if (!config.ok) return { availability: "unavailable", records: [], unknown: 0 };
  if (!config.enabled) {
    return { availability: "disabled", records: [], unknown: 0, storeDir: scheduleStoreDir(options.cwd, config.storeRoot) };
  }
  const storeDir = scheduleStoreDir(options.cwd, config.storeRoot);
  const listed = readScheduleRecords(fsImpl, storeDir);
  if (listed.error) return { availability: "unavailable", records: [], unknown: 0, storeDir };
  return {
    availability: "ok",
    records: listed.records,
    unknown: listed.unknown,
    sessionFile: options.sessionFile,
    storeDir,
    missing: listed.missing === true,
  };
}

export function previewProject(options: PreviewProjectOptions): string {
  const input = loadStatusInput({
    cwd: options.cwd,
    sessionFile: options.sessionFile,
    fs: options.fs ?? fs,
    configPath: options.configPath ?? schedulerConfigPath(),
    home: options.home,
  });
  return statusLine(input, { timeZone: options.timeZone, width: options.width });
}

function safeStatus(ctx: PiExtensionContext | undefined, text: string | undefined): void {
  try {
    ctx?.ui?.setStatus?.(STATUS_KEY, text);
  } catch {
    // The widget is passive. A closed UI must not surface into the session.
  }
}

function safeWidget(ctx: PiExtensionContext | undefined, lines: string[] | undefined): void {
  try {
    if (lines === undefined) ctx?.ui?.setWidget?.(WIDGET_KEY, undefined);
    else ctx?.ui?.setWidget?.(WIDGET_KEY, lines, { placement: "belowEditor" });
  } catch {
    // The widget is passive. A closed UI must not surface into the session.
  }
}

function clearUi(ctx: PiExtensionContext | undefined): void {
  safeStatus(ctx, undefined);
  safeWidget(ctx, undefined);
}

function applyPresentation(ctx: PiExtensionContext | undefined, presentation: StatusPresentation): void {
  if (presentation.widgetLines && typeof ctx?.ui?.setWidget === "function") {
    safeStatus(ctx, undefined);
    safeWidget(ctx, presentation.widgetLines);
    return;
  }
  safeWidget(ctx, undefined);
  safeStatus(ctx, presentation.statusText ?? (presentation.fullText || undefined)); // nothing: clear the footer entry
}

function defaultWatch(dir: string, onChange: () => void): ScheduleWatcher {
  let watcher: ScheduleWatcher;
  try {
    watcher = fs.watch(dir, { persistent: false, recursive: true }, onChange);
  } catch {
    watcher = fs.watch(dir, { persistent: false }, onChange);
  }
  return watcher;
}

export function isLeadTui(ctx?: LeadTuiContext | null, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!ctx || ctx.mode !== "tui") return false;
  if (env.PI_SUBAGENT_CHILD === "1") return false;
  return ctx.sessionManager?.getSessionId?.() === LEAD_SESSION;
}

interface ActiveStatusBinding {
  refresh(): void;
  dispose(): void;
}

export function installScheduleStatus(pi: PiExtensionAPI, deps: InstallScheduleStatusDeps = {}): () => void {
  const fsImpl = deps.fs ?? fs;
  const watchImpl = deps.watch ?? defaultWatch;
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const configPath = deps.configPath ?? schedulerConfigPath(env, home);
  const timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const setTimer: ScheduleTimerFn =
    deps.setTimer ??
    ((fn) => {
      const timer = setTimeout(fn, 75);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  let active: ActiveStatusBinding | null = null;

  function bind(ctx: PiExtensionContext): ActiveStatusBinding {
    let closed = false;
    let watcher: ScheduleWatcher | undefined;
    let cancelTimer: () => void = () => {};
    const width = (): number | undefined => (typeof deps.width === "function" ? deps.width() : deps.width);
    const stdout: StatusStdout | undefined = deps.stdout ?? process.stdout;
    const onResize = (): void => refresh();
    if (typeof deps.width === "function" && stdout?.on) stdout.on("resize", onResize);
    const refresh = (): void => {
      if (closed) return;
      let input: StatusInput;
      try {
        input = loadStatusInput({
          cwd: ctx.cwd,
          sessionFile: ctx.sessionManager.getSessionFile?.(),
          fs: fsImpl,
          configPath,
          home,
        });
      } catch {
        input = { availability: "unavailable" };
      }
      applyPresentation(ctx, statusPresentation(input, { timeZone, width: width() }));
      if (closed || input.availability === "disabled" || input.availability === "unavailable" || !input.storeDir || input.missing) return;
      if (watcher) return;
      try {
        watcher = watchImpl(input.storeDir, () => {
          cancelTimer();
          cancelTimer = setTimer(refresh);
        });
      } catch {
        watcher = undefined;
      }
    };
    refresh();
    return {
      refresh,
      dispose() {
        closed = true;
        cancelTimer();
        if (stdout?.off) stdout.off("resize", onResize);
        else stdout?.removeListener?.("resize", onResize);
        try {
          watcher?.close?.();
        } catch {
          // Closing a watcher twice is harmless.
        }
        watcher = undefined;
      },
    };
  }

  /** True when this session is the owner of at least one schedule in the store,
   * which is what makes a TUI the lead's TUI: it needs no pinned session id. */
  function ownsSchedules(ctx: PiExtensionContext): boolean {
    try {
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      if (!sessionFile) return false;
      const input = loadStatusInput({ cwd: ctx.cwd, sessionFile, fs: fsImpl, configPath, home });
      return (input.records ?? []).some((record) => appliesToSession(record, sessionFile));
    } catch {
      return false;
    }
  }

  const offs = [
    pi.on("session_start", (_event, ctx) => {
      if (!isLeadTui(ctx, env) && !ownsSchedules(ctx)) {
        if (active) {
          active.dispose();
          active = null;
          clearUi(ctx);
        }
        return;
      }
      active?.dispose();
      active = bind(ctx);
    }),
    pi.on("session_shutdown", (_event, ctx) => {
      active?.dispose();
      active = null;
      clearUi(ctx);
    }),
    pi.on("tool_execution_end", (event, ctx) => {
      // A schedule created after session_start makes this session the lead's TUI
      // without a restart, so bind here too when nothing is bound yet.
      if (!active) {
        if (ctx && ownsSchedules(ctx)) active = bind(ctx);
        return;
      }
      if (event?.toolName !== "subagent") return;
      active.refresh();
    }),
  ];

  return function dispose(): void {
    for (const off of offs) {
      if (typeof off === "function") off();
    }
    active?.dispose();
    active = null;
  };
}

export function terminalSlotWidth(stdout: Pick<StatusStdout, "columns"> | undefined = process.stdout): number | undefined {
  const columns = stdout?.columns;
  if (typeof columns !== "number" || !Number.isInteger(columns) || columns <= 0) return undefined;
  return Math.max(0, columns - STATUS_RESERVE);
}

export default function scheduleStatusExtension(pi: PiExtensionAPI): void {
  installScheduleStatus(pi, { width: () => terminalSlotWidth() });
}
