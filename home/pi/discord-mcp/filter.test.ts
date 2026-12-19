import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const stateDir = mkdtempSync(join(tmpdir(), "discord-filter-test-"));
process.env.DISCORD_STATE_DIR = stateDir;
process.env.DISCORD_FILTER_NO_PI_AUTH = "1";
process.env.OPENROUTER_API_KEY = "test";
delete process.env.DISCORD_OPENROUTER_API_KEY;
delete process.env.DISCORD_FILTER_API;
delete process.env.DISCORD_FILTER_MODEL;
delete process.env.DISCORD_FILTER_FAIL;

const { judge } = await import("./filter");

afterAll(() => {
	rmSync(stateDir, { recursive: true, force: true });
});

test("attachment-only message with filename formats a non-empty prompt and log", async () => {
	let requestBody: Record<string, unknown> = {};
	const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		requestBody = JSON.parse(String(init?.body ?? "{}"));
		return new Response(JSON.stringify({ answers: { deliver: { noul: 0.02 } } }), { status: 200 });
	}) as unknown as typeof fetch;

	const verdict = await judge(
		{
			channelId: "c-attachment",
			channelName: "general",
			who: "carter",
			text: "",
			attachments: 1,
			attachmentNames: ["movementWIP.rbxl"],
		},
		fakeFetch,
	);
	expect(verdict.deliver).toBe(false);

	const state = JSON.parse(String(requestBody.state)) as {
		message_to_judge: { text: string; attachments: number };
	};
	expect(state.message_to_judge.text).toContain("[attachments: movementWIP.rbxl]");
	expect(state.message_to_judge.text.trim().length).toBeGreaterThan(0);
	expect(state.message_to_judge.attachments).toBe(1);

	const lines = readFileSync(join(stateDir, "filter.log"), "utf8").trim().split("\n");
	const entry = JSON.parse(lines.at(-1)!) as { text: string };
	expect(entry.text).toContain("[attachments: movementWIP.rbxl]");
	expect(entry.text.trim().length).toBeGreaterThan(0);
});
