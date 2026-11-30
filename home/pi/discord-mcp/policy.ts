export type ChannelPolicy = {
	requireMention?: boolean;
	allowFrom?: string[];
	filter?: boolean | "model";
};

/** Explicit channel configuration wins; "*" covers every other channel. */
export function channelPolicy(
	groups: Record<string, ChannelPolicy | undefined>,
	channelId: string,
): ChannelPolicy | undefined {
	return groups[channelId] ?? groups["*"];
}
