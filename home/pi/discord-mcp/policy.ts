export type ChannelPolicy = {
	requireMention?: boolean;
	allowFrom?: string[];
	filter?: boolean | "model";
};

export type ThreadContext = {
	isThread: boolean;
	ownerId?: string | null;
	botUserId?: string | null;
	knownBotThread?: boolean;
};

/** A thread started by the bot, or one the bot has posted in. */
export function isBotOwnedThread(t: ThreadContext): boolean {
	if (!t.isThread) return false;
	if (t.ownerId && t.botUserId && t.ownerId === t.botUserId) return true;
	return t.knownBotThread === true;
}

/** Explicit channel configuration wins; "*" covers every other channel. */
export function channelPolicy(
	groups: Record<string, ChannelPolicy | undefined>,
	channelId: string,
): ChannelPolicy | undefined {
	return groups[channelId] ?? groups["*"];
}
