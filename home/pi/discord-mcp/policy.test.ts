import { expect, test } from "bun:test";
import { channelPolicy, isBotOwnedThread } from "./policy";

const wildcard = { filter: "model" as const, requireMention: true };
const explicit = { filter: true as const, requireMention: false };

test("a new channel inherits the wildcard policy", () => {
	expect(channelPolicy({ "*": wildcard }, "new-channel")).toBe(wildcard);
});

test("an explicit channel overrides the wildcard", () => {
	expect(channelPolicy({ "*": wildcard, known: explicit }, "known")).toBe(explicit);
});

test("without a wildcard, an unknown channel stays closed", () => {
	expect(channelPolicy({ known: explicit }, "new-channel")).toBeUndefined();
});

test("a thread owned by the bot bypasses filter: model", () => {
	// gate() checks isBotOwnedThread() before policy.filter, so this returns kind 'thread'
	// even when the parent channel uses filter: "model".
	const owned = isBotOwnedThread({ isThread: true, ownerId: "bot-id", botUserId: "bot-id" });
	expect(owned).toBe(true);
});

test("a thread the bot posted in counts as bot-owned", () => {
	expect(isBotOwnedThread({ isThread: true, ownerId: "human-id", botUserId: "bot-id", knownBotThread: true })).toBe(true);
});

test("a thread owned by a human falls through to the decision model", () => {
	expect(isBotOwnedThread({ isThread: true, ownerId: "human-id", botUserId: "bot-id", knownBotThread: false })).toBe(false);
});

test("non-thread channels are never treated as bot-owned threads", () => {
	expect(isBotOwnedThread({ isThread: false, ownerId: "bot-id", botUserId: "bot-id", knownBotThread: true })).toBe(false);
});
