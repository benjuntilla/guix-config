import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "scheduled-chat-transcript-row";
const MAX_NAME_LENGTH = 160;
const MAX_MESSAGE_LENGTH = 2000;
const KNOWN_SCHEDULE_NAMES: Record<string, string> = {
	"lead-idle-5m": "5m lead heartbeat",
	"infra-tune-hourly": "hourly infra-tune",
	"player-ship-hourly": "hourly ship check",
};
const GENERIC_NAMES = new Set([
	"background task",
	"scheduled run",
	"scheduled task",
	"task",
	"workflow",
	"workflow (dynamic)",
]);

interface ScheduledChatRow {
	runId: string;
	name: string;
	message: string;
	receivedAt: string;
}

interface ScheduledNotice {
	runId: string;
	name: string;
	message: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function boundedText(value: string, limit: number): string {
	const clean = value
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, "")
		.trim();
	return Array.from(clean).slice(0, limit).join("");
}

function scheduleNames(origin: Record<string, unknown>, id: string): { wireName: string; label: string } | null {
	if (
		!/^[A-Za-z0-9._-]+$/.test(id) ||
		typeof origin.name !== "string" ||
		!origin.name.trim() ||
		origin.name.length > MAX_NAME_LENGTH ||
		/[\r\n]/.test(origin.name)
	) {
		return null;
	}
	const wireName = origin.name;
	const name = boundedText(wireName, MAX_NAME_LENGTH);
	if (!name) return null;
	const label = GENERIC_NAMES.has(name.toLocaleLowerCase()) ? KNOWN_SCHEDULE_NAMES[id] : name;
	return label ? { wireName, label } : null;
}

function isNoticeMessage(message: Record<string, unknown>): boolean {
	if (message.customType !== "subagent-notify") return false;
	if (message.role === "custom") return typeof message.content === "string";
	return message.type === "custom_message" && message.display === true && typeof message.content === "string";
}

function parseNotice(message: unknown): ScheduledNotice | null {
	if (!isRecord(message) || !isNoticeMessage(message) || !isRecord(message.details) || !Array.isArray(message.details.runs)) {
		return null;
	}

	const runs: unknown[] = message.details.runs;
	const [run] = runs;
	if (
		runs.length !== 1 ||
		!isRecord(run) ||
		run.status !== "completed" ||
		typeof run.runId !== "string" ||
		!run.runId.trim() ||
		run.runId.length > 256 ||
		!isRecord(run.scheduleOrigin)
	) {
		return null;
	}

	const origin = run.scheduleOrigin;
	if (typeof origin.id !== "string" || !origin.id.trim() || origin.id.length > 256) {
		return null;
	}

	const names = scheduleNames(origin, origin.id);
	if (!names) return null;
	const header = `Scheduled run from **${names.wireName}** (schedule ${origin.id}).`;
	const content = message.content as string;
	const headerIndex = content.indexOf(header);
	if (headerIndex < 0 || content.indexOf(header, headerIndex + header.length) >= 0) return null;
	if ((content.match(/Scheduled run from \*\*/g) ?? []).length !== 1) return null;

	const prefix = content.slice(0, headerIndex);
	if (
		prefix !== "" &&
		!/^Background task completed: \*\*[^*\n]+\*\*\nWorkflow receipt: [^\n]+\n\n$/.test(prefix)
	) {
		return null;
	}

	const tail = content.slice(headerIndex + header.length);
	const result =
		/^\n\nWorkflow completed with \d+ child run\(s\)\. Return: ([\s\S]*?)\s+Trace: \d+ event\(s\)\.(?=\n|$)([\s\S]*)$/.exec(
			tail,
		);
	if (!result) return null;

	let text = result[1];
	if (
		!/^(?:\n+(?:Workflow receipt|Receipt(?: path)?|Retention-managed async directory|Workflow run|Parent action): [^\n]*)*$/.test(
			result[2],
		)
	) {
		return null;
	}
	text = boundedText(text, MAX_MESSAGE_LENGTH);
	if (!text) return null;
	if (origin.id === "infra-tune-hourly") {
		try {
			const returned = JSON.parse(text) as unknown;
			if (isRecord(returned) && returned.kind === "infra-tune-wake" && returned.executed === false) {
				text = "Infra-tune wake received; no work was executed.";
			}
		} catch {
			// Ordinary text results are displayed unchanged.
		}
	}

	return {
		runId: run.runId,
		name: names.label,
		message: text,
	};
}

function isOurRow(entry: unknown, runId: string): boolean {
	if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== ENTRY_TYPE || !isRecord(entry.data)) {
		return false;
	}
	return entry.data.runId === runId;
}

function validReceivedAt(value: unknown): value is string {
	if (typeof value !== "string" || !value) return false;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && timestamp >= Date.UTC(2000, 0, 1) && timestamp <= Date.now() + 5 * 60_000;
}

function receiptTimestamp(message: unknown): string {
	if (isRecord(message)) {
		const value = message.timestamp;
		let timestamp = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
		if (Number.isFinite(timestamp) && timestamp > 0 && timestamp < 100_000_000_000) {
			timestamp *= 1000;
		}
		if (
			Number.isFinite(timestamp) &&
			timestamp >= Date.UTC(2000, 0, 1) &&
			timestamp <= Date.now() + 5 * 60_000
		) {
			return new Date(timestamp).toISOString();
		}
	}
	return new Date().toISOString();
}

export default function (pi: ExtensionAPI): void {
	pi.registerEntryRenderer<ScheduledChatRow>(ENTRY_TYPE, (entry, _options, theme) => {
		if (
			!isRecord(entry) ||
			!isRecord(entry.data) ||
			typeof entry.data.runId !== "string" ||
			typeof entry.data.name !== "string" ||
			typeof entry.data.message !== "string" ||
			!validReceivedAt(entry.data.receivedAt)
		) {
			return undefined;
		}
		const row = entry.data;
		const time = new Date(row.receivedAt).toLocaleTimeString([], {
			hour: "2-digit",
			minute: "2-digit",
		});
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.fg("dim", time)} ${theme.bold(row.name)}`));
		box.addChild(new Text(row.message));
		return box;
	});

	pi.on("message_end", (event, ctx) => {
		if (
			ctx.mode !== "tui" ||
			!ctx.hasUI ||
			process.env.PI_SUBAGENT_CHILD !== undefined ||
			process.env.PI_SUBAGENT_PARENT_SESSION !== undefined ||
			process.env.PI_SUBAGENT_RUNNER_PID !== undefined
		) {
			return;
		}
		const notice = parseNotice(event.message);
		if (!notice) return;

		const entries = ctx.sessionManager.getBranch();
		if (entries.some((entry) => isOurRow(entry, notice.runId))) return;

		const row: ScheduledChatRow = {
			...notice,
			receivedAt: receiptTimestamp(event.message),
		};
		pi.appendEntry(ENTRY_TYPE, row);
	});
}

export { parseNotice };
