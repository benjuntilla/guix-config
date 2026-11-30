# discord-mcp (fork of the Discord channel plugin)

A fork of the official Claude Code Discord channel plugin
(`anthropics/claude-plugins-official`, `external_plugins/discord`, commit `668a0c6`, Apache-2.0: see `LICENSE`).
`README.md` and `ACCESS.md` are upstream's and still apply. This file lists what the fork changes. Changed places in `server.ts` are marked `FORK:`; `filter.ts` is new.

## What the fork changes

A channel with `"filter": true` in `access.json` delivers a message to Claude when, in this order:

1. the sender is on that channel's `allowFrom` list (always checked first; everyone else is dropped), and
2. one of the hard rules holds (no model is asked):
   - the message mentions the bot, replies to one of its messages, or matches `mentionPatterns`;
   - the message is in a thread of that channel (any thread);
3. or the decision model says so. The model sees the message, the eight messages before it and
   `~/.claude/channels/discord/filter-prompt.md` (a generic default prompt is in `filter.ts`), and answers deliver or
   drop with a short reason.

Channels without `"filter"` behave as upstream (`requireMention` true: mentions and replies only; false: everything).
With `"filter": "model"`, direct mentions and replies still bypass the model, but unaddressed thread messages are
judged too. A `"*"` group entry is the default policy for every channel without an explicit entry, for both inbound
delivery and outbound tools; this covers channels created after the server started. Bot and webhook messages are
never delivered, as upstream.

Inbound is opt-in per project. The server receives messages (gateway message events, the decision model, typing,
pairing, permission buttons) only when `DISCORD_INBOX=<file>` is set (pi: the `discord-inbound` extension tails the
file) or `DISCORD_INBOUND=1` (a Claude Code channel). Without either it is send/read only, on the Guilds intent alone.
The user-level pi entry (`home/dotfiles/.pi/agent/mcp.json`) is send/read only, so every pi session has the tools. A
project that should receive messages defines `discord` again in its `.pi/mcp.json` with `DISCORD_INBOX`; a project
entry with a `command` replaces the user one. Run only one inbound server per bot, or every message arrives twice.

Also changed:

- Each delivered message carries labels: `channel_name`, `in_thread`, `parent_channel_id`, `kind`
  (`mention_or_reply`, `thread`, `judged`) and `filter_why`.
- No typing indicator and no reaction for messages that passed only the thread rule or the model.
- A typed answer to a permission prompt (`yes abcde`) is accepted only from the top-level `allowFrom` list. Upstream
  accepts it from anyone the gate lets through, which includes every member of an opted-in channel. With an empty
  top-level `allowFrom` nobody can answer permission prompts through Discord.

## The decision model

Called through OpenRouter (`filter.ts`). Settings, in `~/.claude/channels/discord/.env` next to the bot token:

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | none | required for judging |
| `DISCORD_FILTER_MODEL` | `typesafe/jev-router` | any OpenRouter model id |
| `DISCORD_FILTER_FAIL` | `deliver` | when the model cannot be asked: `deliver` or `drop` |
| `DISCORD_FILTER_TIMEOUT_MS` | `8000` | |

- Judged messages and the messages before them go to OpenRouter and the model behind it.
- Messages under four characters with no attachment are dropped without a call.
- Every decision is appended to `~/.claude/channels/discord/filter.log` (time, channel, sender, first 80 characters,
  verdict, reason, milliseconds). Read it to tune `filter-prompt.md`.
- The model only picks deliver or drop. It cannot let a sender past the allowlist.

Checks: `bun filter.ts` (offline: parser, short-message rule, failure modes), `bun test policy.test.ts`
(channel precedence and wildcard fallback), and `bun filter.ts --live [samples.json]` (sample messages against the
real model, `[["message", wantDeliver], ...]`; needs the key).

## Setup (once)

1. Create a bot in the Discord Developer Portal, enable **Message Content Intent**, invite it with View Channels,
   Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Attach Files, Add Reactions.
2. Write `~/.claude/channels/discord/.env` (mode 600) with `DISCORD_BOT_TOKEN=...` and, for the filter,
   `OPENROUTER_API_KEY=...`. Neither value goes into a repo.
3. Write `~/.claude/channels/discord/access.json` (see `ACCESS.md`) and, for filtered channels, `filter-prompt.md`.
4. `bun filter.ts --live`.

`bun install` runs on every start (`package.json`), so the first start on a new machine installs the dependencies.
