# discord-mcp

A Discord MCP server for pi (and Claude Code channels), forked from the official Claude Code Discord channel plugin
(`anthropics/claude-plugins-official`, `external_plugins/discord`, commit `668a0c6`, Apache-2.0: see `LICENSE`).
Pairing, the permission relay and static access mode were dropped; the allowlist in `access.json` is the only way in.

## Tools

`reply` (with attachments, split at 2,000 characters), `react`, `list_emojis`, `edit_message`, `download_attachment`,
`fetch_messages`, `create_thread` and `poll` (a native Discord poll for a multiple-choice decision). They only reach
chats that `access.json` allows.

## Receiving messages

Only with `DISCORD_INBOX=<file>` (pi: the `discord-inbound` extension tails that file) or `DISCORD_INBOUND=1` (a Claude
Code channel); otherwise the server is send/read only. Run one receiving server per bot, or every message arrives
twice. The user-level pi entry (`home/dotfiles/.pi/agent/mcp.json`) is send/read only; a project that should receive
messages defines `discord` again in its `.pi/mcp.json` with `DISCORD_INBOX`.

Each delivered message is one JSON line in the inbox and a `notifications/claude/channel` event, labelled with
`channel_name`, `in_thread`, `parent_channel_id`, `kind` (`mention_or_reply`, `thread`, `judged`, `poll_vote`),
`filter_why` and `caught_up`. Bot and webhook messages are never delivered.

Beside the inbox:

- `<inbox>.handled`: one line per successful reply, reaction, thread, edit or poll, so discord-inbound can replay the
  events nobody answered.
- `<inbox>.alive` (touched every 30 s) and `<inbox>.catchup.log`: at startup the server reads back every allowed
  channel and active thread from the last time it was alive (at most `CATCHUP_HOURS`, default 24, and `CATCHUP_MAX`
  messages, default 100) and sends what it never saw through the same filter.

`DISCORD_SHADOW=<file>` turns every sending tool into a draft appended to that file.

## access.json

`~/.claude/channels/discord/access.json`, read on every message, so edits apply at once.

```jsonc
{
  "dmPolicy": "allowlist",               // "disabled" drops every inbound message
  "allowFrom": ["184695080709324800"],   // users whose DMs are delivered
  "groups": {
    // per channel; threads use their parent's entry; "*" covers every channel without its own entry
    "846209781206941736": {
      "requireMention": true,            // deliver only mentions and replies to the bot
      "allowFrom": [],                   // only these senders (empty: anyone)
      "filter": true                     // also every thread message, and whatever the decision model passes
    }
  },
  "mentionPatterns": ["^hey sentry\\b"], // case-insensitive regexes that count as a mention
  "ackReaction": "👀",                   // react on receipt to messages addressed to the bot ("" disables)
  "replyToMode": "first",                // which chunks of a long reply quote the message: first | all | off
  "textChunkLimit": 2000,
  "chunkMode": "newline"                 // length: cut at the limit; newline: prefer paragraph breaks
}
```

With `"filter": "model"`, mentions and replies still bypass the model, but thread messages are judged too.

## The decision model

`filter.ts` asks a model through OpenRouter whether an unaddressed message in a filtered channel should be delivered.
It sees the message, up to seven before it and `~/.claude/channels/discord/filter-prompt.md` (a generic default is in
`filter.ts`). It only picks deliver or drop; it cannot let a sender past an allowlist. Settings go in
`~/.claude/channels/discord/.env` next to the bot token:

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | none | required for judging |
| `DISCORD_FILTER_MODEL` | `typesafe/jev-router` | any OpenRouter model id |
| `DISCORD_FILTER_FAIL` | `deliver` | when the model cannot be asked: `deliver` or `drop` |
| `DISCORD_FILTER_TIMEOUT_MS` | `8000` | |

Messages under four characters with no attachment are dropped without a call. Every decision is appended to
`~/.claude/channels/discord/filter.log`.

Checks: `bun filter.ts` (offline), `bun test policy.test.ts`, and `bun filter.ts --live [samples.json]` (sample
messages against the real model, `[["message", wantDeliver], ...]`).

## Setup

1. Create a bot in the Discord Developer Portal, enable **Message Content Intent**, and invite it with View Channels,
   Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Attach Files, Add Reactions.
2. Write `~/.claude/channels/discord/.env` (mode 600) with `DISCORD_BOT_TOKEN=...` and, for the filter,
   `OPENROUTER_API_KEY=...`.
3. Write `access.json` and, for filtered channels, `filter-prompt.md`.

`bun install` runs on every start, so the first start on a new machine installs the dependencies.
