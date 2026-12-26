import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { ApiError, ConfigError, MissingPermission, NetworkError, NookupError } from "./errors.js";
import { Draft } from "./messages.js";
import type { Content, EditOptions, Embed, FileOptions, Modal, ReplyOptions, SendOptions } from "./messages.js";
import { Ban, CallParticipant, DirectMessage, Group, Me, Member, Message, Track, User, read } from "./models.js";
import type { Status } from "./models.js";
import { Permission } from "./permissions.js";
import { VERSION } from "./version.js";

/** Longest wait accepted before a request is sent again, in seconds. */
const MAX_WAIT = 30;
const PING_EVERY = 25_000;
const SILENCE_LIMIT = 70_000;

export const encode = encodeURIComponent;

const reasonOf = (e: any): string => e?.cause?.message || e?.cause?.code || e?.message || "no answer";
const lasting = (duration?: number) => (duration === undefined ? {} : { duration: Math.trunc(duration) });

function parse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function changes(content: Content | undefined, options: EditOptions | undefined) {
  const m = new Draft(content, options);
  if (m.files.length || m.poll) throw new NookupError("Only the text, the embeds and the buttons of a message can change.");
  return m.json();
}

/**
 * Direct access to the API. Most bots only need the context given to their functions, which knows the current group.
 *
 * Requests refused because the bot is too fast wait for the delay given by Nookup, then are sent again.
 */
export class Http {
  #token: string;
  #base: string;
  /** @internal Null when used without a Bot: only Nookup checks. */
  declared: Set<Permission> | null = null;

  constructor(token: string, base = "https://nookup.me/api/bot/v1") {
    this.#token = token.trim().replace(/^Bot /, "");
    if (!/^nkb_[\x21-\x7e]+$/.test(this.#token)) throw new ConfigError('This does not look like a Nookup bot token: it starts with "nkb_". Copy it from the developer portal.');
    this.#base = base.replace(/\/+$/, "");
  }

  /** @internal */
  need(p: Permission): void {
    if (this.declared && !this.declared.has(p)) throw new MissingPermission(p);
  }

  #headers(): Record<string, string> {
    return { Authorization: `Bot ${this.#token}`, "User-Agent": `nookup-js/${VERSION}` };
  }

  /** @internal */
  async request(method: string, path: string, body?: unknown, file?: { name: string; bytes: Uint8Array }): Promise<any> {
    const headers = this.#headers();
    let data: string | Uint8Array<ArrayBuffer> | undefined;
    if (file) {
      headers["Content-Type"] = "application/octet-stream";
      headers["X-File-Name"] = encode(file.name);
      data = file.bytes as Uint8Array<ArrayBuffer>;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      data = JSON.stringify(body);
    }
    for (let tries = 1; ; tries++) {
      let status: number, answer: string;
      try {
        const r = await fetch(this.#base + path, { method, headers, body: data, redirect: "manual", signal: AbortSignal.timeout(120_000) });
        status = r.status;
        answer = await r.text();
      } catch (e) {
        // Only requests that change nothing are sent again: a message must never arrive twice.
        if (method === "GET" && tries < 3) {
          await sleep(500 * tries);
          continue;
        }
        throw new NetworkError(reasonOf(e));
      }
      const value = answer ? parse(answer) : null;
      if (status >= 200 && status < 300) {
        if (value === undefined) throw new NetworkError("unexpected answer");
        return value;
      }
      const refused = ApiError.read(status, value);
      if (refused.code === "rate_limited" && refused.retryAfter !== null && refused.retryAfter <= MAX_WAIT && tries < 6) {
        await sleep(Math.max(refused.retryAfter, 0.05) * 1000 + 50);
      } else if (status >= 500 && method === "GET" && tries < 3) {
        await sleep(700 * tries);
      } else {
        throw refused;
      }
    }
  }

  /** @internal Opens a WebSocket of the API, paused: `resume` it once something listens. If it is refused, throws the reason given by Nookup. */
  socket(path: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.#base.replace(/^http/, "ws") + path, { headers: this.#headers(), handshakeTimeout: 20_000, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
      ws.on("error", (e) => reject(new NetworkError(reasonOf(e))));
      ws.once("unexpected-response", (request, response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (piece: string) => { text += piece; });
        response.once("error", (e) => reject(new NetworkError(reasonOf(e))));
        response.once("end", () => {
          const value = parse(text);
          reject(value === undefined ? new NetworkError(`HTTP ${response.statusCode}`) : ApiError.read(response.statusCode ?? 0, value));
          request.destroy();
        });
      });
      ws.once("open", () => {
        let heard = Date.now();
        const alive = () => { heard = Date.now(); };
        const pings = setInterval(() => {
          if (Date.now() - heard > SILENCE_LIMIT) ws.terminate();
          else ws.ping();
        }, PING_EVERY);
        ws.on("pong", alive).on("ping", alive).on("message", alive).once("close", () => clearInterval(pings));
        ws.pause();
        resolve(ws);
      });
    });
  }

  /** The bot: id, name, picture, number of groups, limit, permissions. */
  async me(): Promise<Me> {
    return read(Me, await this.request("GET", "/me"));
  }

  async setBio(bio: string): Promise<Me> {
    return read(Me, await this.request("PATCH", "/me", { bio }));
  }

  async setStatus(status: Status): Promise<Me> {
    return read(Me, await this.request("PATCH", "/me", { status }));
  }

  /** @internal */
  async setCommands(commands: unknown[]): Promise<void> {
    await this.request("PUT", "/me/commands", { commands });
  }

  async groups(): Promise<Group[]> {
    return (await this.request("GET", "/me/groups")).groups.map((g: unknown) => read(Group, g));
  }

  async group(group: string): Promise<Group> {
    return read(Group, await this.request("GET", `/groups/${encode(group)}`));
  }

  async leaveGroup(group: string): Promise<void> {
    await this.request("DELETE", `/groups/${encode(group)}`);
  }

  async members(group: string): Promise<Member[]> {
    return (await this.request("GET", `/groups/${encode(group)}/members`)).members.map((m: unknown) => read(Member, m));
  }

  /** Removes someone from a group, from their id. It needs the agreement of the group owner. Never the owner nor another bot. */
  async removeMember(group: string, user: string): Promise<void> {
    this.need(Permission.RemoveMembers);
    await this.request("DELETE", `/groups/${encode(group)}/members/${encode(user)}`);
  }

  /** People banned from a group. Like every function about bans, it needs the agreement of the group owner. */
  async bans(group: string): Promise<Ban[]> {
    this.need(Permission.BanMembers);
    return (await this.request("GET", `/groups/${encode(group)}/bans`)).bans.map((b: unknown) => read(Ban, b));
  }

  /**
   * Removes someone from a group, and nobody can add them again before the end of the ban. Never the owner, an admin nor another bot.
   *
   * `duration` is in seconds, from one minute to one year. Without it, the ban has no time limit.
   */
  async banMember(group: string, user: string, duration?: number): Promise<void> {
    this.need(Permission.BanMembers);
    await this.request("PUT", `/groups/${encode(group)}/bans/${encode(user)}`, lasting(duration));
  }

  async unbanMember(group: string, user: string): Promise<void> {
    this.need(Permission.BanMembers);
    await this.request("DELETE", `/groups/${encode(group)}/bans/${encode(user)}`);
  }

  /** Stops someone from writing, reacting and speaking in a group. Never the owner, an admin nor another bot. `duration` works like in `banMember`. */
  async muteMember(group: string, user: string, duration?: number): Promise<void> {
    this.need(Permission.MuteMembers);
    await this.request("PUT", `/groups/${encode(group)}/mutes/${encode(user)}`, lasting(duration));
  }

  async unmuteMember(group: string, user: string): Promise<void> {
    this.need(Permission.MuteMembers);
    await this.request("DELETE", `/groups/${encode(group)}/mutes/${encode(user)}`);
  }

  async user(user: string): Promise<User> {
    return read(User, await this.request("GET", `/users/${encode(user)}`));
  }

  /** People in the call of a group. Empty when there is no call. */
  async callParticipants(group: string): Promise<CallParticipant[]> {
    return (await this.request("GET", `/groups/${encode(group)}/call`)).participants.map((p: unknown) => read(CallParticipant, p));
  }

  async typing(group: string): Promise<void> {
    await this.request("POST", `/groups/${encode(group)}/typing`);
  }

  async #upload(path: string, m: Draft): Promise<string[]> {
    const ids: string[] = [];
    for (const f of m.files) ids.push((await this.request("POST", path, undefined, { name: f.name, bytes: await f.bytes() })).id);
    return ids;
  }

  async #post(group: string, to: string, m: Draft): Promise<any> {
    if (m.poll) this.need(Permission.CreatePolls);
    else if (m.text.trim() || !m.files.length || m.embeds.length || m.buttons.length) this.need(Permission.SendMessages);
    if (m.files.length) this.need(Permission.SendFiles);
    const body: Record<string, unknown> = m.poll ? { poll: m.poll.json() } : m.json();
    if (!m.poll && m.files.length) body.attachments = await this.#upload(`/groups/${encode(group)}/attachments`, m);
    if (m.replyTo) body.reply_to = m.replyTo;
    return this.request("POST", `/groups/${encode(group)}/${to}`, body);
  }

  /** Sends a text, an `Embed` or a `NewPoll`. Files are uploaded first. */
  async sendMessage(group: string, content?: Content, options?: SendOptions): Promise<Message> {
    return read(Message, await this.#post(group, "messages", new Draft(content, options)));
  }

  async message(group: string, message: string): Promise<Message> {
    return read(Message, await this.request("GET", `/groups/${encode(group)}/messages/${encode(message)}`));
  }

  /** Latest messages, newest first (50 by default, 100 at most). Needs ReadAllMessages. */
  async history(group: string, options: { limit?: number; before?: string } = {}): Promise<Message[]> {
    this.need(Permission.ReadAllMessages);
    const before = options.before ? `&before=${encode(options.before)}` : "";
    return (await this.request("GET", `/groups/${encode(group)}/messages?limit=${options.limit ?? 50}${before}`)).messages.map((m: unknown) => read(Message, m));
  }

  /** Replaces the text, the embeds and the buttons of a message of the bot. */
  async editMessage(group: string, message: string, content?: Content, options?: EditOptions): Promise<Message> {
    this.need(Permission.SendMessages);
    return read(Message, await this.request("PATCH", `/groups/${encode(group)}/messages/${encode(message)}`, changes(content, options)));
  }

  /** Deletes a message. For the messages of others, see `Permission.DeleteMessages`. */
  async deleteMessage(group: string, message: string): Promise<void> {
    await this.request("DELETE", `/groups/${encode(group)}/messages/${encode(message)}`);
  }

  async react(group: string, message: string, emoji: string): Promise<void> {
    this.need(Permission.SendMessages);
    await this.request("PUT", `/groups/${encode(group)}/messages/${encode(message)}/reactions`, { emoji });
  }

  async unreact(group: string, message: string, emoji: string): Promise<void> {
    this.need(Permission.SendMessages);
    await this.request("DELETE", `/groups/${encode(group)}/messages/${encode(message)}/reactions?emoji=${encode(emoji)}`);
  }

  async endPoll(group: string, message: string): Promise<Message> {
    this.need(Permission.CreatePolls);
    return read(Message, await this.request("POST", `/groups/${encode(group)}/messages/${encode(message)}/poll/end`));
  }

  /** Writes in private to someone who shares a group with the bot. It accepts text and files. */
  async sendDirectMessage(user: string, content?: string | null, options: FileOptions & { replyTo?: string } = {}): Promise<DirectMessage> {
    this.need(Permission.SendDirectMessages);
    const m = new Draft(content, options);
    if (m.poll || m.embeds.length || m.buttons.length) throw new ConfigError("A direct message accepts text and files, but no poll, embed or button.");
    if (m.files.length) this.need(Permission.SendFiles);
    const attachments = await this.#upload(`/users/${encode(user)}/attachments`, m);
    return read(DirectMessage, await this.request("POST", `/users/${encode(user)}/messages`, { text: m.text, attachments, reply_to: m.replyTo }));
  }

  async editDirectMessage(user: string, message: string, text: string): Promise<DirectMessage> {
    return read(DirectMessage, await this.request("PATCH", `/users/${encode(user)}/messages/${encode(message)}`, { text }));
  }

  async deleteDirectMessage(user: string, message: string): Promise<void> {
    await this.request("DELETE", `/users/${encode(user)}/messages/${encode(message)}`);
  }

  async directTyping(user: string): Promise<void> {
    await this.request("POST", `/users/${encode(user)}/typing`);
  }

  #interaction(group: string, id: string, action: string, body: unknown): Promise<any> {
    return this.request("POST", `/groups/${encode(group)}/interactions/${encode(id)}/${action}`, body);
  }

  async replyInteraction(group: string, id: string, content?: Content, options?: ReplyOptions): Promise<Message> {
    return read(Message, (await this.#post(group, `interactions/${encode(id)}/reply`, new Draft(content, options))).message);
  }

  /** Answers with a text or embeds that only this person sees. */
  async replyInteractionPrivate(group: string, id: string, content?: Content, options?: { embeds?: Embed[] }): Promise<void> {
    this.need(Permission.SendMessages);
    const m = new Draft(content, options);
    if (m.poll || m.buttons.length || m.files.length) throw new NookupError("A private reply only accepts a text and embeds.");
    await this.#interaction(group, id, "reply", { text: m.text, embeds: m.embeds.map((e) => e.json()), private: true });
  }

  /** Replaces the message that holds the button. */
  async updateInteraction(group: string, id: string, content?: Content, options?: EditOptions): Promise<Message> {
    this.need(Permission.SendMessages);
    return read(Message, await this.#interaction(group, id, "update", changes(content, options)));
  }

  async openModal(group: string, id: string, modal: Modal): Promise<void> {
    this.need(Permission.SendMessages);
    await this.#interaction(group, id, "modal", modal.json());
  }

  /** Tells the app that no answer will come. */
  async finishInteraction(group: string, id: string, failed = false): Promise<void> {
    await this.#interaction(group, id, "done", { failed });
  }

  /** The bot's own music library, for the speaker of a room. */
  async music(): Promise<Track[]> {
    return (await this.request("GET", "/me/music")).tracks.map((t: unknown) => read(Track, t));
  }

  async uploadMusic(path: string): Promise<Track> {
    this.need(Permission.ManageRooms);
    return read(Track, await this.request("POST", "/me/music", undefined, { name: basename(path), bytes: await readFile(path) }));
  }

  async deleteMusic(id: string): Promise<void> {
    await this.request("DELETE", `/me/music/${encode(id)}`);
  }
}
