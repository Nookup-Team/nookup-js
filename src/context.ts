import { Call } from "./call.js";
import type { Http } from "./http.js";
import type { Content, EditOptions, Embed, FileOptions, Modal, ReplyOptions, SendOptions } from "./messages.js";
import { Message, User, read, readMaybe } from "./models.js";
import type { Ban, DirectMessage, Group, Me, Member, Status } from "./models.js";
import { Permission } from "./permissions.js";

const idOf = (user: string | User) => (typeof user === "string" ? user : user.id);
const moderates = (group: Group, user: User) => user.id === group.ownerId || group.adminIds.includes(user.id);

/** The bot, seen from your functions. */
export class Client {
  readonly http: Http;
  /** The bot as it was at its last connection. `http.me()` asks Nookup for up-to-date values. */
  me: Me | null = null;
  /** @internal */
  readonly calls = new Map<string, Call>();
  /** @internal */
  readonly joining = new Map<string, Promise<Call>>();

  /** @internal */
  constructor(http: Http) {
    this.http = http;
  }

  /**
   * Changes the status of the bot. It stays until the next change, even after a restart.
   *
   * Everyone in the groups of the bot is told, so Nookup accepts 5 changes in a row, then one every 30 seconds.
   */
  setStatus(status: Status): Promise<Me> {
    return this.http.setStatus(status);
  }

  /** Writes in private to someone who shares a group with the bot. `user` is a `User` or an id. */
  sendDirect(user: string | User, content?: string | null, options?: FileOptions): Promise<DirectMessage> {
    return this.http.sendDirectMessage(idOf(user), content, options);
  }

  group(id: string): GroupRef {
    return new GroupRef(this, id);
  }
}

/** A group where the bot can act. */
export class GroupRef {
  readonly client: Client;
  readonly groupId: string;

  /** @internal */
  constructor(client: Client, groupId: string) {
    this.client = client;
    this.groupId = groupId;
  }

  /** Sends a text, an `Embed` or a `NewPoll`, with files and buttons if you want. */
  send(content?: Content, options?: SendOptions): Promise<Message> {
    return this.client.http.sendMessage(this.groupId, content, options);
  }

  /** Replaces a message of the bot: its text, its embeds and its buttons. */
  edit(messageId: string, content?: Content, options?: EditOptions): Promise<Message> {
    return this.client.http.editMessage(this.groupId, messageId, content, options);
  }

  delete(messageId: string): Promise<void> {
    return this.client.http.deleteMessage(this.groupId, messageId);
  }

  typing(): Promise<void> {
    return this.client.http.typing(this.groupId);
  }

  info(): Promise<Group> {
    return this.client.http.group(this.groupId);
  }

  members(): Promise<Member[]> {
    return this.client.http.members(this.groupId);
  }

  /** Removes someone from the group. `user` is a `User` or an id. The bot needs RemoveMembers, and the agreement of the group owner. */
  removeMember(user: string | User): Promise<void> {
    return this.client.http.removeMember(this.groupId, idOf(user));
  }

  /** People banned from the group. The bot needs BanMembers, and the agreement of the group owner. */
  bans(): Promise<Ban[]> {
    return this.client.http.bans(this.groupId);
  }

  /**
   * Bans someone from the group: nobody can add them again before the end of the ban. `duration` is in seconds, from one minute
   * to one year. Without it, the ban has no time limit. The bot needs BanMembers, and the agreement of the group owner.
   */
  banMember(user: string | User, duration?: number): Promise<void> {
    return this.client.http.banMember(this.groupId, idOf(user), duration);
  }

  unbanMember(user: string | User): Promise<void> {
    return this.client.http.unbanMember(this.groupId, idOf(user));
  }

  /**
   * Stops someone from writing, reacting and speaking in the group. `duration` works like in `banMember`.
   * The bot needs MuteMembers, and the agreement of the group owner.
   */
  muteMember(user: string | User, duration?: number): Promise<void> {
    return this.client.http.muteMember(this.groupId, idOf(user), duration);
  }

  unmuteMember(user: string | User): Promise<void> {
    return this.client.http.unmuteMember(this.groupId, idOf(user));
  }

  leave(): Promise<void> {
    return this.client.http.leaveGroup(this.groupId);
  }

  /**
   * Joins the call of the group, or returns the one the bot is already in. Someone must have started it.
   *
   * With `deafened`, the bot comes in with its headset off: it hears nothing until `call.setDeafened(false)`,
   * and people in the call are told that it listens only then.
   *
   * With `speakerOnly`, the bot comes in only to use the speaker of the room: it takes no seat and is not shown
   * in the room. It hears nothing, and only what it plays with `call.speakerLive` is heard. Needs ManageRooms.
   * If the bot is already in the call, it stays as it is.
   */
  async joinCall(options: { deafened?: boolean; speakerOnly?: boolean } = {}): Promise<Call> {
    const { calls, joining, http } = this.client;
    if (this.call) return this.call;
    let entering = joining.get(this.groupId);
    if (!entering) {
      entering = Call.join(http, this.groupId, options.deafened, options.speakerOnly).finally(() => joining.delete(this.groupId));
      joining.set(this.groupId, entering);
    }
    const call = await entering;
    calls.set(this.groupId, call);
    return call;
  }

  /** The call the bot is in, if any. */
  get call(): Call | null {
    const call = this.client.calls.get(this.groupId);
    if (!call?.isClosed) return call ?? null;
    this.client.calls.delete(this.groupId);
    return null;
  }
}

/** A message received by the bot. It also has every function of `GroupRef`. */
export class Context extends GroupRef {
  readonly message: Message;
  /** What follows the name of the command. */
  readonly rest: string;
  /** The same, cut at each space. */
  readonly args: string[];

  /** @internal */
  constructor(client: Client, message: Message, rest: string) {
    super(client, message.groupId);
    this.message = message;
    this.rest = rest.trim();
    this.args = this.rest ? this.rest.split(/\s+/) : [];
  }

  get author(): User {
    return this.message.author;
  }

  reply(content?: Content, options?: ReplyOptions): Promise<Message> {
    return this.send(content, { ...options, replyTo: this.message.id });
  }

  /** Deletes the message. The bot needs DeleteMessages, and the agreement of the group owner. */
  async deleteMessage(): Promise<void> {
    this.client.http.need(Permission.DeleteMessages);
    await this.delete(this.message.id);
  }

  react(emoji: string): Promise<void> {
    return this.client.http.react(this.groupId, this.message.id, emoji);
  }

  /** True if the author owns the group. */
  async authorIsOwner(): Promise<boolean> {
    return (await this.info()).ownerId === this.author.id;
  }

  /** True if the author is an admin of the group, or its owner. */
  async authorIsAdmin(): Promise<boolean> {
    return moderates(await this.info(), this.author);
  }
}

/** A private message received by the bot. */
export class DirectContext {
  readonly client: Client;
  readonly message: DirectMessage;

  /** @internal */
  constructor(client: Client, message: DirectMessage) {
    this.client = client;
    this.message = message;
  }

  get author(): User {
    return this.message.author;
  }

  reply(content?: string | null, options?: FileOptions): Promise<DirectMessage> {
    return this.client.http.sendDirectMessage(this.message.user.id, content, { ...options, replyTo: this.message.id });
  }

  /** Writes in the conversation, without quoting the message. */
  send(content?: string | null, options?: FileOptions): Promise<DirectMessage> {
    return this.client.sendDirect(this.message.user, content, options);
  }

  typing(): Promise<void> {
    return this.client.http.directTyping(this.message.user.id);
  }
}

/**
 * A / command, a click on a button or a filled in window.
 * The bot has 15 minutes and 10 answers. It also has every function of `GroupRef`.
 */
export class Interaction extends GroupRef {
  readonly id: string;
  /** The command, the button or the window. */
  readonly name: string;
  /** What follows the ":" in the id of a button or a window. */
  readonly arg: string;
  readonly user: User;
  /** The message that holds the button. */
  readonly message: Message | null;
  readonly #values: Record<string, any>;
  /** @internal */
  answered = false;

  /** @internal */
  constructor(client: Client, d: any, name: string, values?: Record<string, any> | null) {
    super(client, d.group_id);
    this.id = d.id;
    const cut = name.indexOf(":");
    this.name = cut < 0 ? name : name.slice(0, cut);
    this.arg = cut < 0 ? "" : name.slice(cut + 1);
    this.user = read(User, d.user);
    this.message = readMaybe(Message, d.message);
    this.#values = values ?? {};
  }

  get author(): User {
    return this.user;
  }

  /** Answers in the group. Everyone sees it, with what the person did. */
  async reply(content?: Content, options?: ReplyOptions): Promise<Message> {
    const m = await this.client.http.replyInteraction(this.groupId, this.id, content, options);
    this.answered = true;
    return m;
  }

  /** Answers with a text or embeds that only this person sees. It is not kept: it goes away when they reload Nookup. */
  async replyPrivate(content?: Content, options?: { embeds?: Embed[] }): Promise<void> {
    await this.client.http.replyInteractionPrivate(this.groupId, this.id, content, options);
    this.answered = true;
  }

  /** Replaces the message that holds the button: its text, its embeds and its buttons. */
  async update(content?: Content, options?: EditOptions): Promise<Message> {
    const m = await this.client.http.updateInteraction(this.groupId, this.id, content, options);
    this.answered = true;
    return m;
  }

  /** Opens a window to fill in. Only once, and within 15 seconds after a command or a click. */
  async openModal(modal: Modal): Promise<void> {
    await this.client.http.openModal(this.groupId, this.id, modal);
    this.answered = true;
  }

  /** True if this person owns the group. */
  async authorIsOwner(): Promise<boolean> {
    return (await this.info()).ownerId === this.user.id;
  }

  /** True if this person is an admin of the group, or its owner. */
  async authorIsAdmin(): Promise<boolean> {
    return moderates(await this.info(), this.user);
  }

  #value(name: string): unknown {
    return this.#values[name.toLowerCase()] ?? null;
  }

  /** The option or the field was filled in. */
  has(name: string): boolean {
    return this.#value(name) !== null;
  }

  /** A text or a choice. Empty if it was not filled in. */
  text(name: string): string {
    const v = this.#value(name);
    return typeof v === "string" ? v : "";
  }

  number(name: string): number | null {
    const v = this.#value(name);
    return typeof v === "number" ? v : null;
  }

  integer(name: string): number | null {
    const v = this.number(name);
    return v === null ? null : Math.trunc(v);
  }

  /** False if it was not filled in. */
  boolean(name: string): boolean {
    return this.#value(name) === true;
  }

  member(name: string): User | null {
    return readMaybe(User, this.#value(name));
  }
}
