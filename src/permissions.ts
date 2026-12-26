/**
 * What a bot is allowed to do. Each one must be turned on in the developer portal, under Bot > Permissions,
 * then declared in the code with `bot.permissions(...)`.
 */
export const Permission = {
  /** Write, reply, edit its messages, add reactions. */
  SendMessages: "send_messages",
  SendFiles: "send_files",
  /** Start a poll and end it. */
  CreatePolls: "create_polls",
  /** Receive every message, and read the history. Without it, the bot only gets its commands, mentions and replies. */
  ReadAllMessages: "read_all_messages",
  /** Enter a call, speak, play sound and move in the room. */
  JoinCalls: "join_calls",
  /** Share a screen in a call. Needs JoinCalls too. */
  ShareScreen: "share_screen",
  /** Receive the voices and the shared screens of a call. Needs JoinCalls too. */
  ListenToCalls: "listen_to_calls",
  /** Change the place and use the speaker, if the room chief allows it too. */
  ManageRooms: "manage_rooms",
  /** Delete the messages of others, if the group owner allows it too. */
  DeleteMessages: "delete_messages",
  /** Write in private to people who share a group with the bot, and receive their answers. */
  SendDirectMessages: "send_direct_messages",
  /** Remove people from a group, if the group owner allows it too. */
  RemoveMembers: "remove_members",
  /** Ban people from a group and unban them, if the group owner allows it too. */
  BanMembers: "ban_members",
  /** Mute people in a group and unmute them, if the group owner allows it too. */
  MuteMembers: "mute_members",
} as const;
export type Permission = (typeof Permission)[keyof typeof Permission];
