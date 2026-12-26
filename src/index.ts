/**
 * Create bots for Nookup (https://nookup.me).
 *
 *     import { Bot, Permission } from "nookup";
 *
 *     const bot = Bot.fromEnv();
 *     bot.permissions(Permission.SendMessages);
 *
 *     bot.command("ping", async (ctx) => {
 *       await ctx.reply("Pong!");
 *     });
 *
 *     bot.run();
 *
 * The token comes from the developer portal (https://nookup.me/portal), in the NOOKUP_TOKEN variable.
 */
export { Bot } from "./bot.js";
export { BuiltinTrack, Call, Playback, Scene, ScreenShare, Stream, seatsOf } from "./call.js";
export type { CallEvent, Caller, Position, ScreenFrame, Speaker, Voice } from "./call.js";
export { Client, Context, DirectContext, GroupRef, Interaction } from "./context.js";
export { ApiError, CallClosed, ConfigError, MediaError, MissingPermission, NetworkError, NookupError, NotRoomManager } from "./errors.js";
export { Http } from "./http.js";
export { Audio, SAMPLE_RATE, Video } from "./media.js";
export type { Samples, VideoOptions } from "./media.js";
export { Button, Embed, Field, File, Modal, NewPoll, Option } from "./messages.js";
export type { ButtonOptions, ButtonStyle, Content, EditOptions, EmbedData, EmbedField, FieldSettings, FileOptions, OptionSettings, ReplyOptions, SendOptions, TextFieldSettings } from "./messages.js";
export { Attachment, Ban, CallParticipant, DirectMessage, Group, Me, Member, Message, Permissions, Poll, PollOption, ReplyTo, Status, Track, User } from "./models.js";
export type { BotEvent, EventMap } from "./models.js";
export { Permission } from "./permissions.js";
export { VERSION } from "./version.js";
