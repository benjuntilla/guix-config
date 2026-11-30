import { expect, test } from "bun:test";
import { channelPolicy } from "./policy";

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
