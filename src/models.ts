/** What Nookup sends. Dates are in milliseconds since 1970, like everywhere in the API. */
import { Button, Embed } from "./messages.js";

/** Status of a member, or of the bot. */
export const Status = {
  Online: "online",
  Idle: "idle",
  /** Do not disturb. */
  Dnd: "dnd",
  /** The bot works, but looks offline. */
  Invisible: "invisible",
  /** Never chosen by a bot: only read on members. */
  Offline: "offline",
} as const;
export type Status = (typeof Status)[keyof typeof Status];

type Reader = (value: any) => unknown;
type Readers = Record<string, Reader>;
type Model<T> = { new (): T; readers?: Readers };

const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** Fills in the fields of a model; what Nookup did not send keeps its default value. */
export function read<T extends object>(model: Model<T>, d: any): T {
  const out = new model() as Record<string, unknown>;
  for (const key of Object.keys(out)) {
    const value = d[snake(key)];
    if (value !== null && value !== undefined) out[key] = model.readers?.[key]?.(value) ?? value;
  }
  return out as T;
}

export function readMaybe<T extends object>(model: Model<T>, d: any): T | null {
  return d && typeof d === "object" ? read(model, d) : null;
}

const one = <T extends object>(model: Model<T>): Reader => (d) => read(model, d);
const many = <T extends object>(model: Model<T>): Reader => (d) => d.map(one(model));
const status: Reader = (v) => (Object.values(Status).includes(v) ? v : Status.Offline);

export class Permissions {
  sendMessages = false;
  sendFiles = false;
  createPolls = false;
  readAllMessages = false;
  joinCalls = false;
  shareScreen = false;
  listenToCalls = false;
  manageRooms = false;
  deleteMessages = false;
  sendDirectMessages = false;
  removeMembers = false;
  banMembers = false;
  muteMembers = false;
}

export class Me {
  id = "";
  username = "";
  name = "";
  bio = "";
  prefix = "";
  avatarUrl: string | null = null;
  public = false;
  verified = false;
  status: Status = Status.Online;
  groupCount = 0;
  /** Null once the bot is verified: no limit. */
  groupLimit: number | null = null;
  permissions = new Permissions();
  commandCount = 0;
  createdAt = 0;
  /** @internal */
  static readers: Readers = { permissions: one(Permissions), status };
}

export class User {
  id = "";
  username = "";
  name = "";
  bot = false;
  deleted = false;
  avatarUrl: string | null = null;

  /** Text that notifies this person once sent in a message. */
  get mention(): string {
    return `@${this.username}`;
  }
}

export class Group {
  id = "";
  name = "";
  ownerId: string | null = null;
  /** The admins chosen by the owner. The owner is not in the list. */
  adminIds: string[] = [];
  createdAt = 0;
  /** People only: bots are counted in `botCount`. */
  memberCount = 0;
  botCount = 0;
  inCall = false;
  /** What the bot can do here: the group owner can turn permissions off. */
  permissions = new Permissions();
  /** @internal */
  static readers: Readers = { permissions: one(Permissions) };
}

export class Member extends User {
  online = false;
  /** "offline" also covers people who are invisible. */
  status: Status = Status.Offline;
  owner = false;
  admin = false;
  /** Muted by the group: this person can read, but neither write nor speak. */
  muted = false;
  /** Null when `muted` has no time limit. */
  mutedUntil: number | null = null;
  joinedAt: number | null = null;
  /** @internal */
  static readers: Readers = { status };
}

/** Someone banned from a group. */
export class Ban {
  user = new User();
  /** The name of the person or the bot who did it. */
  bannedBy: string | null = null;
  createdAt = 0;
  /** Null for no time limit. */
  until: number | null = null;
  /** @internal */
  static readers: Readers = { user: one(User) };
}

export class CallParticipant extends User {
  muted = false;
  deafened = false;
}

export class ReplyTo {
  id = "";
  authorId: string | null = null;
}

export class Attachment {
  id = "";
  name = "";
  mime: string | null = null;
  kind: string | null = null;
  size = 0;
  width: number | null = null;
  height: number | null = null;
  url = "";
}

export class PollOption {
  id = 0;
  text = "";
  votes = 0;
}

export class Poll {
  question = "";
  multiple = false;
  endsAt = 0;
  closed = false;
  voterCount = 0;
  options: PollOption[] = [];
  /** @internal */
  static readers: Readers = { options: many(PollOption) };
}

export class Message {
  id = "";
  groupId = "";
  author = new User();
  text = "";
  createdAt = 0;
  editedAt: number | null = null;
  replyTo: ReplyTo | null = null;
  /** The message mentions the bot or replies to it. */
  mentionsMe = false;
  attachments: Attachment[] = [];
  poll: Poll | null = null;
  embeds: Embed[] = [];
  buttons: Button[] = [];
  /** @internal */
  static readers: Readers = {
    author: one(User), replyTo: one(ReplyTo), attachments: many(Attachment), poll: one(Poll),
    embeds: (d) => d.map(Embed.read), buttons: (d) => d.map(Button.read),
  };
}

/** A private message between the bot and someone. */
export class DirectMessage {
  id = "";
  /** The person the bot talks with, whoever wrote the message. */
  user = new User();
  author = new User();
  /** Empty when the message only contains files. */
  text = "";
  createdAt = 0;
  editedAt: number | null = null;
  replyTo: ReplyTo | null = null;
  attachments: Attachment[] = [];
  /** @internal */
  static readers: Readers = { user: one(User), author: one(User), replyTo: one(ReplyTo), attachments: many(Attachment) };
}

/** A track of the bot's own music library, which the speaker of a room can play. */
export class Track {
  id = "";
  name = "";
  duration: number | null = null;
}

interface GroupEvent {
  groupId: string;
}

/** What each event gives, on top of `name`, `groupId` and `data`. */
export interface EventMap {
  "message.create": GroupEvent & { message: Message };
  "message.update": GroupEvent & { message: Message };
  "message.delete": GroupEvent & { messageId: string };
  "direct_message.create": { message: DirectMessage };
  "reaction.add": GroupEvent & { messageId: string; user: User; emoji: string };
  "reaction.remove": GroupEvent & { messageId: string; user: User; emoji: string };
  "poll.vote": GroupEvent & { messageId: string; user: User; optionIds: number[] };
  "poll.end": GroupEvent & { question: string; winners: string[]; votes: number };
  "member.join": GroupEvent & { members: User[]; addedBy: User | null };
  "member.leave": GroupEvent & { member: User; removedBy: User | null; banned?: boolean };
  "member.mute": GroupEvent & { member: User; by: User | null; until: number | null };
  "member.unmute": GroupEvent & { member: User; by: User | null };
  "member.unban": GroupEvent & { member: User; by: User | null };
  "group.join": GroupEvent & { group: Group; addedBy: User | null };
  "group.update": GroupEvent & { group: Group };
  "group.leave": GroupEvent;
  "call.start": GroupEvent & { startedBy: User | null };
  "call.update": GroupEvent & { participants: CallParticipant[] };
  "call.end": GroupEvent;
}

interface EventBase {
  /** Null for what does not happen in a group. */
  groupId: string | null;
  /** What Nookup sent, untouched. */
  data: Record<string, any>;
}

/** What happens in the groups of the bot. `name` says what, the rest depends on it: see `EventMap`. */
export type BotEvent<K extends keyof EventMap = keyof EventMap> = { [N in K]: { name: N } & EventBase & EventMap[N] }[K];

const EVENT_READERS: Readers = {
  bot: one(Me), groups: many(Group), group: one(Group), user: one(User), member: one(User), members: many(User),
  added_by: one(User), removed_by: one(User), started_by: one(User), by: one(User), participants: many(CallParticipant),
};

export function readEvent(name: string, data: Record<string, any>): BotEvent {
  const event: Record<string, unknown> = {};
  if (name === "message.create" || name === "message.update") event.message = read(Message, data);
  else if (name === "direct_message.create") event.message = read(DirectMessage, data);
  else for (const [key, value] of Object.entries(data)) event[camel(key)] = value === null ? null : EVENT_READERS[key]?.(value) ?? value;
  return { ...event, name, data, groupId: data.group_id ?? data.group?.id ?? null } as unknown as BotEvent;
}
