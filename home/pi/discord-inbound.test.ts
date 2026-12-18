import { expect, test } from "bun:test";
import { unanswered } from "../dotfiles/.pi/agent/extensions/discord-inbound";

const now = Date.parse("2026-12-18T02:00:00.000Z");
const line = (meta: Record<string, string>, content = "hello") => JSON.stringify({ content, meta });

test("fail-open judged events are not replayed on restart/reload", () => {
	const inbox = [
		line({ message_id: "1", chat_id: "c1", ts: "2026-12-18T00:00:00.000Z", kind: "judged", filter_why: "filter unavailable: HTTP 404" }, "yeah"),
		line({ message_id: "2", chat_id: "c1", ts: "2026-12-18T00:01:00.000Z", kind: "judged", filter_why: "Reports a specific bug" }, "buy button broken"),
		line({ message_id: "3", chat_id: "c1", ts: "2026-12-18T00:02:00.000Z", kind: "mention_or_reply" }, "@bot ping"),
		line({ message_id: "4", chat_id: "dm1", ts: "2026-12-18T00:03:00.000Z" }, "dm question"),
	].join("\n");

	const missed = unanswered(inbox, "", now);
	expect(missed.map((e) => e.meta.message_id)).toEqual(["2", "3", "4"]);
});

test("answered events and events before baseline are not replayed", () => {
	const inbox = [
		line({ message_id: "10", chat_id: "c1", ts: "2026-12-17T10:00:00.000Z", kind: "mention_or_reply" }),
		line({ message_id: "11", chat_id: "c1", ts: "2026-12-18T00:00:00.000Z", kind: "mention_or_reply" }),
		line({ message_id: "12", chat_id: "c1", ts: "2026-12-18T00:05:00.000Z", kind: "mention_or_reply" }),
	].join("\n");
	const handled = [
		JSON.stringify({ at: "2026-12-17T12:00:00.000Z", baseline: true }),
		JSON.stringify({ at: "2026-12-18T00:01:00.000Z", tool: "react", chat_id: "c1", message_id: "11" }),
	].join("\n");

	const missed = unanswered(inbox, handled, now);
	expect(missed.map((e) => e.meta.message_id)).toEqual(["12"]);
});
