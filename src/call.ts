import { setTimeout as sleep } from "node:timers/promises";
import type { WebSocket } from "ws";
import { Crypto } from "./crypto.js";
import { CallClosed, MediaError, MissingPermission, NookupError, NotRoomManager } from "./errors.js";
import { encode } from "./http.js";
import type { Http } from "./http.js";
import { Audio, Decoder, Encoder, Pcm, SAMPLE_RATE, Video, Vp8, level, scale } from "./media.js";
import type { Track, User } from "./models.js";
import { Permission } from "./permissions.js";

/** Volume of the speaker when nothing was playing: low enough to keep talking. */
const START_VOLUME = 0.1;

/** Places a room can show. */
export const Scene = {
  Chillquarters: "chill",
  ChillquartersNight: "chillnight",
  ExecutiveDecisions: "exec",
} as const;
export type Scene = (typeof Scene)[keyof typeof Scene];

export interface Position {
  x: number;
  y: number;
}

const SEATS: Record<Scene, [number, number][]> = {
  chill: [[855, 345], [1017, 332], [1155, 320], [733, 520], [1252, 518], [845, 660], [1012, 712], [1157, 645]],
  chillnight: [[741, 308], [934, 294], [1098, 278], [596, 515], [1213, 512], [730, 682], [927, 745], [1097, 665]],
  exec: [[837, 345], [982, 332], [1153, 340], [712, 500], [1245, 488], [845, 668], [985, 683], [1178, 643]],
};

const readScene = (id: unknown): Scene => (Object.hasOwn(SEATS, String(id)) ? (id as Scene) : Scene.Chillquarters);

/** Where the seats of a place are. */
export function seatsOf(scene: Scene): Position[] {
  return SEATS[scene].map(([x, y]) => ({ x, y }));
}

/** Tracks offered by Nookup in every room. */
export const BuiltinTrack = {
  Overdrive: { src: "/music/overdrive.mp3", name: "Overdrive", id: "overdrive" },
  BlueHour: { src: "/music/blue-hour.mp3", name: "Blue Hour", id: "blue-hour" },
} as const;
export type BuiltinTrack = (typeof BuiltinTrack)[keyof typeof BuiltinTrack];

export interface Caller {
  /** Same id as `User.id`. */
  id: string;
  bot: boolean;
  muted: boolean;
  deafened: boolean;
  /** Where they stand in the room, once they have moved. */
  position: Position | null;
  sharingScreen: boolean;
  cameraOn: boolean;
}

/** `slot` is the place in the call, `account` what the room chief and the managers are known by. */
interface Peer {
  slot: number;
  account: number;
  caller: Caller;
}

function readPeer(p: any): Peer | null {
  if (!Number.isInteger(p?.slot) || !Number.isInteger(p.id)) return null;
  return {
    slot: p.slot,
    account: p.id,
    caller: {
      id: p.uid ?? "", bot: p.bot === true, muted: p.muted === true, deafened: p.deaf === true, position: Array.isArray(p.pos) ? { x: p.pos[0], y: p.pos[1] } : null,
      sharingScreen: Boolean(p.streams?.screen), cameraOn: Boolean(p.streams?.cam),
    },
  };
}

/** What the speaker of the room is playing. */
export interface Speaker {
  name: string;
  playing: boolean;
  looping: boolean;
  /** Seconds. */
  position: number;
  /** From 0 to 1. */
  volume: number;
}

interface Music extends Speaker {
  src: string;
  id: string;
  readAt: number;
}

function readMusic(m: any): Music | null {
  if (!m?.track?.src) return null;
  const playing = m.playing === true;
  const late = playing ? Math.max((m.now ?? 0) - (m.at ?? 0), 0) / 1000 : 0;
  return { name: m.track.name ?? "", playing, looping: m.loop === true, position: (m.pos ?? 0) + late, volume: m.vol ?? START_VOLUME, src: m.track.src, id: m.track.id ?? "", readAt: performance.now() };
}

/** What happens in the call. See `Call.events`. */
export type CallEvent =
  | { name: "joined" | "left"; caller: Caller }
  /** Muted, deafened, moved, or started or stopped sharing. */
  | { name: "changed"; caller: Caller }
  | { name: "scene"; scene: Scene }
  /** Null when the speaker stops. */
  | { name: "speaker"; speaker: Speaker | null }
  /** During `speakerLive`, the room chief pressed next (`forward`) or previous. The bot chooses what to play. */
  | { name: "skip"; forward: boolean }
  /** The room chief allowed the bot to manage the room, or no longer does. */
  | { name: "manager"; manager: boolean }
  | { name: "closed" };

export interface Voice {
  user: Caller;
  /** 48,000 samples per second, one channel, 16 bits in little endian. */
  samples: Uint8Array;
  seconds: number;
}

/** A picture, or a piece of sound, from someone's shared screen. */
export type ScreenFrame =
  /** Decoding must start on a picture where `key` is true. */
  | { kind: "picture"; data: Uint8Array; codec: "vp8" | "h264"; key: boolean }
  /** Samples like the ones of `Voice`. */
  | { kind: "sound"; data: Uint8Array };

/**
 * What a call gives little by little. Read it with `for await`, or with `get`. It ends with the call, or when the loop is left.
 *
 * A bot that is too slow loses the oldest pieces rather than memory.
 */
export class Stream<T> implements AsyncIterable<T> {
  readonly #size: number;
  readonly #onClose: () => void;
  #items: T[] = [];
  #waiting: ((item: T | null) => void)[] = [];
  #closed = false;

  /** @internal */
  constructor(size: number, onClose: () => void = () => {}) {
    this.#size = size;
    this.#onClose = onClose;
  }

  /** @internal */
  put(item: T): void {
    if (this.#closed) return;
    const reader = this.#waiting.shift();
    if (reader) return reader(item);
    this.#items.push(item);
    if (this.#items.length > this.#size) this.#items.shift();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const reader of this.#waiting.splice(0)) reader(null);
    this.#onClose();
  }

  /** The next piece. Null at the end, or after `timeout` seconds. */
  get(timeout?: number): Promise<T | null> {
    if (this.#items.length) return Promise.resolve(this.#items.shift()!);
    if (this.#closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const reader = (item: T | null) => {
        clearTimeout(timer);
        resolve(item);
      };
      this.#waiting.push(reader);
      if (timeout !== undefined) {
        timer = setTimeout(() => {
          this.#waiting = this.#waiting.filter((r) => r !== reader);
          resolve(null);
        }, timeout * 1000);
      }
    });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, void> {
    try {
      for (let item = await this.get(); item !== null; item = await this.get()) yield item;
    } finally {
      this.close();
    }
  }
}

class Ending {
  #done = false;
  #finish = () => {};
  readonly #finished = new Promise<void>((resolve) => { this.#finish = resolve; });
  /** @internal Called once, when it stops. */
  onStop = () => {};

  stop(): void {
    if (this.#done) return;
    this.#done = true;
    this.onStop();
    this.#finish();
  }

  get isDone(): boolean {
    return this.#done;
  }

  /** Waits for the end. */
  finished(): Promise<void> {
    return this.#finished;
  }
}

/** A sound being played, from `Call.play`. */
export class Playback extends Ending {
  #paused = false;
  #wake = () => {};
  /** @internal */
  volume = 1;

  pause(): void {
    this.#paused = true;
  }

  resume(): void {
    this.#paused = false;
    this.#wake();
  }

  override stop(): void {
    super.stop();
    this.resume();
  }

  get isPaused(): boolean {
    return this.#paused;
  }

  /** 1 is the original volume, 0.5 half of it, 2 at most. */
  setVolume(volume: number): void {
    this.volume = Math.min(Math.max(Number(volume) || 0, 0), 2);
  }

  /** @internal */
  running(): Promise<void> {
    return this.#paused ? new Promise((resolve) => { this.#wake = resolve; }) : Promise.resolve();
  }
}

/** A screen being shared, from `Call.shareScreen`. */
export class ScreenShare extends Ending {}

/** Full volume up to 200, then it fades out until 900. */
export function loudnessAt(distance: number): number {
  return Math.min(Math.max(1 - (distance - 200) / 700, 0), 1) ** 2;
}

const distance = (a: Position, b: Position) => Math.hypot(a.x - b.x, a.y - b.y);

/** Waits until `due`, on the clock of performance.now(). */
async function until(due: number): Promise<void> {
  const wait = due - performance.now();
  if (wait > 0) await sleep(wait);
}

function real(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new NookupError("A position must be a real number.");
}

/** A WebSocket that refuses to send when too much is already waiting for the network. */
class Line {
  #waiting = 0;

  constructor(readonly ws: WebSocket, readonly size: number) {}

  get closed(): boolean {
    return this.ws.readyState !== this.ws.OPEN;
  }

  send(m: string | Uint8Array): boolean {
    if (this.closed || this.#waiting >= this.size) return false;
    this.#waiting++;
    this.ws.send(m, () => { this.#waiting--; });
    return true;
  }

  close(): void {
    this.ws.close();
    setTimeout(() => this.ws.terminate(), 3000).unref();
  }
}

type Who = string | User | Caller;

/** A call the bot has joined, from `ctx.joinCall()`. */
export class Call {
  readonly groupId: string;
  readonly #http: Http;
  readonly #slot: number;
  readonly #crypto: Crypto;
  readonly #line: Line;
  readonly #peers = new Map<number, Peer>();
  readonly #canListen: boolean;
  #chief: number;
  #managers: Set<number>;
  /** The room chief said no since the bot joined. */
  #refused = false;
  #scene: Scene;
  #music: Music | null;
  /** Chosen by the room chief. By default, from 5 people. */
  #proximity: boolean | null;
  readonly #events = new Set<Stream<CallEvent>>();
  readonly #voices = new Map<Stream<Voice>, boolean>();
  readonly #screens = new Map<number, { stream: Stream<ScreenFrame>; codec: "vp8" | "h264" }>();
  readonly #walks = new Map<number, () => void>();
  readonly #ears = new Map<number, Decoder>();
  readonly #screenEars = new Map<number, Decoder>();
  #video: Promise<Line> | null = null;
  readonly #seated: boolean;
  #playing: Playback | null = null;
  #sharing: ScreenShare | null = null;
  readonly #ending = new Ending();
  readonly #tasks = new Set<Promise<void>>();

  /** @internal */
  constructor(http: Http, group: string, ws: WebSocket, hello: any, seated = true) {
    this.#http = http;
    this.groupId = group;
    this.#slot = hello.slot;
    this.#crypto = new Crypto(this.#slot);
    this.#line = new Line(ws, 512);
    for (const p of (hello.peers ?? []).map(readPeer)) if (p) this.#peers.set(p.slot, p);
    this.#canListen = hello.listen === true;
    this.#chief = hello.chief ?? 0;
    this.#managers = new Set(hello.managers ?? []);
    this.#scene = readScene(hello.scene);
    this.#music = readMusic(hello.music);
    this.#proximity = typeof hello.prox === "boolean" ? hello.prox : null;
    for (const slot of this.#peers.keys()) if (slot !== this.#slot) this.#say(this.#crypto.announce(slot));
    this.#seated = seated;
    // Someone without a place is not shown in the room.
    if (seated) this.sit();
  }

  /** @internal */
  static async join(http: Http, group: string, deafened = false, speakerOnly = false): Promise<Call> {
    http.need(Permission.JoinCalls);
    if (speakerOnly) http.need(Permission.ManageRooms);
    const ws = await http.socket(`/call?g=${encode(group)}${speakerOnly ? "&speaker=1" : deafened ? "&deaf=1" : ""}`);
    return new Promise((resolve, reject) => {
      let call: Call | null = null;
      const timer = setTimeout(() => ws.terminate(), 15_000);
      ws.on("message", (data: Buffer, binary: boolean) => {
        if (binary) {
          if (call) call.#hear(data);
          return;
        }
        try {
          const m = JSON.parse(data.toString());
          if (call) return call.#read(m);
          if (m.t !== "hello") return;
          clearTimeout(timer);
          call = new Call(http, group, ws, m, !speakerOnly);
          resolve(call);
        } catch {
          // A message added by a later version of Nookup is ignored.
        }
      });
      ws.once("close", () => {
        clearTimeout(timer);
        if (call) call.#end();
        else reject(new CallClosed());
      });
      ws.resume();
    });
  }

  #spawn(work: Promise<void>): void {
    const task = work.catch((e) => {
      if (!(e instanceof CallClosed)) console.error(e instanceof NookupError ? `[nookup] ${e.message}` : e);
    }).finally(() => this.#tasks.delete(task));
    this.#tasks.add(task);
  }

  #say(m: object): void {
    if (this.isClosed || !this.#line.send(JSON.stringify(m))) throw new CallClosed();
  }

  #tell(event: CallEvent): void {
    for (const s of this.#events) s.put(event);
  }

  #end(): void {
    if (this.isClosed) return;
    this.#ending.stop();
    this.#playing?.stop();
    this.#sharing?.stop();
    for (const arrived of this.#walks.values()) arrived();
    this.#tell({ name: "closed" });
    for (const s of [...this.#events, ...this.#voices.keys(), ...[...this.#screens.values()].map((x) => x.stream)]) s.close();
    this.#ears.clear();
    this.#screenEars.clear();
    this.#line.close();
    this.#video?.then((line) => line.close(), () => {});
  }

  #read(m: any): void {
    const peer = this.#peers.get(m.slot);
    switch (m.t) {
      case "join": {
        const p = readPeer(m.peer);
        if (!p) return;
        this.#crypto.forget(p.slot);
        this.#ears.delete(p.slot);
        this.#peers.set(p.slot, p);
        this.#say(this.#crypto.announce(p.slot));
        return this.#tell({ name: "joined", caller: { ...p.caller } });
      }
      case "leave":
        if (!Number.isInteger(m.slot)) return;
        for (const key of this.#crypto.left(m.slot)) this.#say(key);
        this.#ears.delete(m.slot);
        this.#stopScreen(m.slot);
        this.#peers.delete(m.slot);
        if (peer) this.#tell({ name: "left", caller: { ...peer.caller } });
        return;
      case "e2ee": {
        const answer = this.#crypto.receive(m);
        if (answer) this.#say(answer);
        return;
      }
      case "chief":
        this.#chief = m.id ?? 0;
        return;
      case "skip":
        return this.#tell({ name: "skip", forward: m.forward === true });
      case "manager_refused":
        this.#refused = true;
        return this.#tell({ name: "manager", manager: false });
      case "managers": {
        const before = this.#managers.has(this.#account);
        this.#managers = new Set(m.ids ?? []);
        const manager = this.#managers.has(this.#account);
        this.#refused = before && !manager;
        if (manager !== before) this.#tell({ name: "manager", manager });
        return;
      }
      case "walked":
        this.#walks.get(m.id)?.();
        return;
      case "scene":
        this.#scene = readScene(m.id);
        // Everyone starts again from a seat of the new place.
        for (const p of this.#peers.values()) p.caller.position = null;
        if (this.#seated) this.sit();
        return this.#tell({ name: "scene", scene: this.#scene });
      case "prox":
        this.#proximity = typeof m.v === "boolean" ? m.v : null;
        return;
      case "music":
        this.#music = readMusic(m.m);
        return this.#tell({ name: "speaker", speaker: this.speaker });
      case "pos":
        if (!peer) return;
        peer.caller.position = { x: m.x, y: m.y };
        // The bot's own steps are not news.
        if (m.slot === this.#slot) return;
        break;
      case "flags":
        if (!peer) return;
        peer.caller.muted = m.muted === true;
        peer.caller.deafened = m.deaf === true;
        break;
      case "stream":
        if (!peer) return;
        if (m.kind === "screen") this.#screenChanged(peer, m);
        else peer.caller.cameraOn = m.on === true;
        break;
      default:
        return;
    }
    this.#tell({ name: "changed", caller: { ...peer.caller } });
  }

  #screenChanged(peer: Peer, m: any): void {
    peer.caller.sharingScreen = m.on === true;
    const watched = this.#screens.get(peer.slot);
    if (m.on !== true) this.#stopScreen(peer.slot);
    else if (watched) watched.codec = m.codec === "avc" ? "h264" : "vp8";
  }

  #stopScreen(slot: number): void {
    this.#screens.get(slot)?.stream.close();
  }

  get #me(): Peer | undefined {
    return this.#peers.get(this.#slot);
  }

  get #account(): number {
    return this.#me?.account ?? 0;
  }

  #find(user: Who): Peer | undefined {
    const id = typeof user === "string" ? user : user.id;
    return [...this.#peers.values()].find((p) => p.caller.id === id);
  }

  /** Everyone in the call, the bot included. */
  get callers(): Caller[] {
    return [...this.#peers.values()].map((p) => ({ ...p.caller }));
  }

  caller(user: Who): Caller | null {
    const p = this.#find(user);
    return p ? { ...p.caller } : null;
  }

  /**
   * What happens in the call from now on.
   *
   *     for await (const e of call.events()) {
   *       if (e.name === "joined") …
   *     }
   */
  events(): Stream<CallEvent> {
    const s: Stream<CallEvent> = new Stream(256, () => this.#events.delete(s));
    this.#events.add(s);
    if (this.isClosed) s.close();
    return s;
  }

  get isClosed(): boolean {
    return this.#ending.isDone;
  }

  /** Waits for the end of the call. A bot left alone is removed after 30 seconds. */
  closed(): Promise<void> {
    return this.#ending.finished();
  }

  async leave(): Promise<void> {
    this.#end();
    // Lets the sounds, the videos and ffmpeg stop.
    await Promise.all(this.#tasks);
  }

  /** Turns the microphone of the bot off or on. What it plays is not heard while it is off. */
  setMuted(muted: boolean): void {
    this.#flags(muted, this.isDeafened);
  }

  /**
   * Turns the headset of the bot off or on. While it is off, the bot receives no voice, no screen and no camera, and it can still speak.
   *
   * Everyone in the call is told when a bot that can listen turns it on. Without ListenToCalls, it stays off.
   * To come in with the headset off: `ctx.joinCall({ deafened: true })`.
   */
  setDeafened(deafened: boolean): void {
    if (!deafened) this.#mayListen();
    this.#flags(this.isMuted, deafened);
  }

  get isMuted(): boolean {
    return this.#me?.caller.muted ?? false;
  }

  get isDeafened(): boolean {
    return this.#me?.caller.deafened ?? false;
  }

  #flags(muted: boolean, deafened: boolean): void {
    const me = this.#me?.caller;
    if (!me || (me.muted === muted && me.deafened === deafened)) return;
    this.#say({ t: "flags", muted, deaf: deafened });
    // Nookup does not send the bot its own changes back.
    me.muted = muted;
    me.deafened = deafened;
  }

  /**
   * Plays a sound in the call: a file, a link or samples. It replaces the one already playing.
   *
   * The sound continues on its own. Keep the `Playback` to pause it, change its volume or wait for its end.
   */
  async play(audio: Audio | string): Promise<Playback> {
    if (this.isClosed) throw new CallClosed();
    const pcm = await Pcm.open(Audio.of(audio));
    let first: Buffer | null;
    try {
      first = await pcm.next();
      if (this.isClosed) throw new CallClosed();
    } catch (e) {
      pcm.close();
      throw e;
    }
    const playback = new Playback();
    playback.onStop = () => pcm.close();
    this.#playing?.stop();
    this.#playing = playback;
    this.#spawn(this.#play(playback, pcm, first));
    return playback;
  }

  async #play(p: Playback, pcm: Pcm, frame: Buffer | null): Promise<void> {
    try {
      const encoder = new Encoder(64_000);
      let due = performance.now();
      while (frame && !p.isDone) {
        if (p.isPaused) {
          await p.running();
          due = performance.now();
          continue;
        }
        const sound = scale(frame, p.volume), packet = encoder.encode(sound);
        await until(due);
        if (p.isDone) break;
        this.#line.send(this.#crypto.seal(Buffer.from([level(sound)]), packet));
        due += 20;
        // After a cut in the source, start again from now instead of sending everything at once.
        if (due + 200 < performance.now()) due = performance.now();
        frame = await pcm.next();
      }
    } finally {
      p.stop();
    }
  }

  #hear(frame: Buffer): void {
    if (!this.#voices.size || !frame.length) return;
    const slot = frame[0]!, caller = this.#peers.get(slot)?.caller, packet = this.#crypto.open(frame, 1);
    if (!caller || !packet) return;
    const samples = this.#ear(this.#ears, slot).decode(packet);
    if (!samples?.length) return;
    const loud = this.#loudness(caller), user = { ...caller }, seconds = samples.length / 2 / SAMPLE_RATE;
    for (const [stream, nearby] of this.#voices) {
      if (!nearby || loud >= 1) stream.put({ user, samples, seconds });
      else if (loud > 0) stream.put({ user, samples: scale(samples, loud), seconds });
    }
  }

  #ear(ears: Map<number, Decoder>, slot: number): Decoder {
    let ear = ears.get(slot);
    if (!ear) ears.set(slot, ear = new Decoder());
    return ear;
  }

  /** How loud a person is for the bot: the same rule as between people. */
  #loudness(c: Caller): number {
    const here = this.#me?.caller.position;
    return this.proximity && here && c.position ? loudnessAt(distance(here, c.position)) : 1;
  }

  /** The proximity chat is on: by the choice of the room chief, or else from 5 people in the call. */
  get proximity(): boolean {
    return this.#proximity ?? this.#peers.size >= 5;
  }

  /**
   * Hears what people say. Needs ListenToCalls, for bots verified by Nookup only.
   *
   *     for await (const voice of call.listen()) console.log(voice.user.id, voice.seconds);
   *
   * Everyone is heard at full volume. With `nearby`, the bot hears as someone in the room would: with the proximity chat on,
   * voices fade with the distance to the bot, and people too far away are not heard.
   */
  listen(options: { nearby?: boolean } = {}): Stream<Voice> {
    this.#mayListen();
    const s: Stream<Voice> = new Stream(256, () => this.#voices.delete(s));
    this.#voices.set(s, options.nearby ?? false);
    if (this.isClosed) s.close();
    return s;
  }

  #mayListen(): void {
    this.#http.need(Permission.ListenToCalls);
    if (!this.#canListen) throw new MissingPermission(Permission.ListenToCalls);
  }

  #videoLine(): Promise<Line> {
    return this.#video ??= this.#openVideo().catch((e) => {
      this.#video = null;
      throw e;
    });
  }

  async #openVideo(): Promise<Line> {
    const ws = await this.#http.socket(`/call?g=${encode(this.groupId)}&v=1`);
    ws.on("message", (data: Buffer, binary: boolean) => { if (binary) this.#see(data); });
    ws.once("close", () => { this.#video = null; });
    ws.resume();
    return new Line(ws, 120);
  }

  #see(frame: Buffer): void {
    const slot = frame[0]!, watched = this.#screens.get(slot);
    if (!watched || frame.length < 4 || frame[1] === 1) return;
    const data = this.#crypto.open(frame, 2);
    if (!data) return;
    if (frame[1] === 2) {
      const sound = this.#ear(this.#screenEars, slot).decode(data);
      if (sound?.length) watched.stream.put({ kind: "sound", data: sound });
    } else {
      watched.stream.put({ kind: "picture", data, codec: watched.codec, key: frame[2] === 1 });
    }
  }

  /** Shares a screen in the call: a video, a link, the screen of the machine or pictures drawn by the bot. Needs ShareScreen. */
  async shareScreen(video: Video | string): Promise<ScreenShare> {
    this.#http.need(Permission.ShareScreen);
    if (this.isClosed) throw new CallClosed();
    const v = Video.of(video), pictures = await Vp8.open(v);
    let line: Line;
    try {
      line = await this.#videoLine();
      this.#say({ t: "stream", kind: "screen", on: true, w: v.width, h: v.height, codec: "vp8" });
    } catch (e) {
      pictures.close();
      throw e;
    }
    const share = new ScreenShare(), start = performance.now() + 100;
    let sound: Pcm | null = null;
    share.onStop = () => {
      pictures.close();
      sound?.close();
    };
    const before = this.#sharing;
    this.#sharing = share;
    before?.stop();
    if (v.sound) {
      this.#spawn(Pcm.open(v.sound).then((pcm) => {
        sound = pcm;
        if (share.isDone) return pcm.close();
        return this.#shareSound(share, line, pcm, start);
      }));
    }
    this.#spawn(this.#sharePictures(share, line, pictures, start));
    return share;
  }

  async #shareSound(share: ScreenShare, line: Line, pcm: Pcm, due: number): Promise<void> {
    try {
      const encoder = new Encoder(96_000), header = Buffer.from([2, 0]);
      for (let f = await pcm.next(); f; f = await pcm.next()) {
        await until(due);
        if (share.isDone) break;
        line.send(this.#crypto.seal(header, encoder.encode(f)));
        due += 20;
      }
    } catch (e) {
      // A video without sound is fine.
      if (!(e instanceof MediaError)) throw e;
    } finally {
      pcm.close();
    }
  }

  async #sharePictures(share: ScreenShare, line: Line, pictures: Vp8, start: number): Promise<void> {
    let lost = false, zero: number | null = null;
    try {
      for (let p = await pictures.next(); p; p = await pictures.next()) {
        zero ??= p.seconds;
        await until(start + (p.seconds - zero) * 1000);
        if (share.isDone || line.closed) break;
        // When the line is full, wait for the next full picture: the ones in between could not be shown.
        if (!lost || p.key) lost = !line.send(this.#crypto.seal(Buffer.from([0, p.key ? 1 : 0]), p.data));
      }
    } finally {
      share.stop();
      if (this.#sharing === share) {
        this.#sharing = null;
        if (!this.isClosed) this.#say({ t: "stream", kind: "screen", on: false });
      }
    }
  }

  /** Receives the screen shared by someone. Needs ListenToCalls. */
  async watchScreen(user: Who): Promise<Stream<ScreenFrame>> {
    this.#mayListen();
    const peer = this.#find(user);
    if (!peer?.caller.sharingScreen) throw new NookupError("This person is not sharing their screen.");
    await this.#videoLine();
    this.#stopScreen(peer.slot);
    const stream: Stream<ScreenFrame> = new Stream(240, () => {
      this.#screens.delete(peer.slot);
      this.#screenEars.delete(peer.slot);
    });
    this.#screens.set(peer.slot, { stream, codec: "vp8" });
    this.#say({ t: "watch", slot: peer.slot, kind: "screen", on: true });
    return stream;
  }

  /** Puts the bot on a free seat. It is done for you when the bot joins and when the place changes. */
  sit(): void {
    const taken = [...this.#peers.values()].filter((p) => p.slot !== this.#slot && p.caller.position).map((p) => p.caller.position!);
    const seats = seatsOf(this.#scene), start = this.#slot % seats.length;
    const free = [...seats.slice(start), ...seats.slice(0, start)].find((s) => taken.every((t) => distance(t, s) > 96));
    this.moveTo(free?.x ?? 1000, free?.y ?? 850);
  }

  /**
   * Moves the bot in the room at once. The room is about 2,000 wide and 1,000 high.
   *
   * On furniture, a seat or someone, the bot is put at the nearest free place. The exact place of a seat makes it sit.
   */
  moveTo(x: number, y: number): void {
    real(x, y);
    const position = { x: Math.min(Math.max(x, 0), 2000), y: Math.min(Math.max(y, 0), 1000) };
    this.#say({ t: "pos", ...position });
    if (this.#me) this.#me.caller.position = position;
  }

  /**
   * Makes the bot walk to a place, and returns once it is there. It goes around the furniture, the seats and the people.
   *
   * When the place is taken, it stops right next to it. Another move cancels this one.
   */
  async walkTo(x: number, y: number): Promise<void> {
    real(x, y);
    const id = Math.floor(Math.random() * 2 ** 32);
    this.#say({ t: "walk", id, x, y });
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      this.#walks.set(id, resolve);
      timer = setTimeout(resolve, 60_000);
    });
    clearTimeout(timer);
    this.#walks.delete(id);
  }

  /** Chooses what the bot goes around, until it leaves the call. All of them by default. */
  setCollisions(options: { furniture?: boolean; seats?: boolean; people?: boolean }): void {
    this.#say({ t: "collisions", furniture: options.furniture ?? true, seats: options.seats ?? true, people: options.people ?? true });
  }

  /** The room chief allowed this bot to manage the room: place, speaker, distance and speed. */
  get canManageRoom(): boolean {
    return this.#managers.has(this.#account) || this.#chief === this.#account;
  }

  #manage(m: object): void {
    this.#http.need(Permission.ManageRooms);
    if (!this.canManageRoom) throw new NotRoomManager();
    this.#say(m);
  }

  /**
   * Waits for the room chief to answer. When a bot with `Permission.ManageRooms` joins, Nookup asks the chief by itself.
   * False if the chief refuses, if the call ends or if nobody answers within `seconds`.
   */
  async waitForRoom(seconds = 60): Promise<boolean> {
    this.#http.need(Permission.ManageRooms);
    const news = this.events(), timer = setTimeout(() => news.close(), seconds * 1000);
    try {
      if (!this.canManageRoom && !this.#refused) for await (const _ of news) if (this.canManageRoom || this.#refused) break;
    } finally {
      clearTimeout(timer);
      this.#events.delete(news);
    }
    return this.canManageRoom && !this.isClosed;
  }

  /** Removes someone from the call. Room managers only, and never the room chief. The person can come back. */
  kick(user: Who): void {
    const peer = this.#find(user);
    if (!peer) throw new NookupError("This person is not in the call.");
    if (peer.account === this.#chief) throw new NookupError("The room chief cannot be removed from the call.");
    this.#manage({ t: "kick", id: peer.caller.id });
  }

  get scene(): Scene {
    return this.#scene;
  }

  /** Changes the place shown by the room. Room managers only. */
  setScene(scene: Scene): void {
    this.#manage({ t: "scene", id: scene });
  }

  /** With proximity, people hear each other according to their distance. Room managers only. */
  setProximity(on: boolean): void {
    this.#manage({ t: "prox", v: on });
  }

  /** Walking speed in the room, from 0 to 5. Room managers only. */
  setSpeed(speed: number): void {
    this.#manage({ t: "speed", v: Math.min(Math.max(Math.trunc(speed), 0), 5) });
  }

  /** What the speaker of the room is playing. */
  get speaker(): Speaker | null {
    if (!this.#music) return null;
    const { name, playing, looping, position, volume, readAt } = this.#music;
    return { name, playing, looping, volume, position: position + (playing ? (performance.now() - readAt) / 1000 : 0) };
  }

  /** Plays a track on the speaker of the room: a `BuiltinTrack`, or one of the bot's library (see `Http.uploadMusic`). Room managers only. */
  speakerPlay(track: Track | BuiltinTrack): void {
    const src = "src" in track ? track.src : `/api/music/${track.id}`;
    this.#manage({ t: "music", m: { track: { src, name: track.name, id: track.id }, playing: true, loop: false, pos: 0, vol: this.#music?.volume ?? START_VOLUME } });
  }

  /**
   * Plays a sound live on the speaker of the room, such as an online radio: people hear it from the speaker, which shows `name`.
   * Room managers only.
   *
   * It takes the place of `play`: a bot plays one sound at a time. The sound stops when something else is put on the speaker,
   * and the speaker stops when the sound ends. The room chief can pause it and change its volume.
   *
   * `image` is shown round in the middle of the disc instead of the bot's avatar, such as the logo of the radio: an `https` address
   * of at most 1000 characters, to a PNG, JPEG, GIF, WebP or AVIF of at most 5 MB. A square one looks best.
   * The avatar stays when the picture cannot be loaded.
   */
  async speakerLive(name: string, audio: Audio | string, { image = "" }: { image?: string } = {}): Promise<Playback> {
    this.#http.need(Permission.ManageRooms);
    if (!this.canManageRoom) throw new NotRoomManager();
    const playback = await this.play(audio), news = this.events();
    try {
      this.#manage({ t: "music", m: { track: { src: "live", name, id: "", image }, playing: true, loop: false, pos: 0, vol: this.#music?.volume ?? START_VOLUME } });
    } catch (e) {
      this.#events.delete(news);
      playback.stop();
      throw e;
    }
    this.#spawn(this.#followLive(playback, news));
    return playback;
  }

  async #followLive(playback: Playback, news: Stream<CallEvent>): Promise<void> {
    let started = false;
    void playback.finished().then(() => news.close());
    for await (const e of news) {
      if (playback.isDone) break;
      if (e.name !== "speaker") continue;
      if (this.#music?.src === "live") started = true;
      else if (started) {
        if (this.#playing === playback) playback.stop();
        break;
      }
    }
    this.#events.delete(news);
    // Another sound may already have taken its place.
    if (this.#playing === playback && !this.isClosed && this.#music?.src === "live" && this.canManageRoom) this.speakerStop();
  }

  #speakerChange(changes: Partial<Speaker>): void {
    if (!this.#music) throw new NookupError("The speaker is not playing anything.");
    const s = { ...this.speaker!, ...changes };
    this.#manage({ t: "music", m: { track: { src: this.#music.src, name: s.name, id: this.#music.id }, playing: s.playing, loop: s.looping, pos: s.position, vol: s.volume } });
  }

  speakerPause(): void {
    this.#speakerChange({ playing: false });
  }

  speakerResume(): void {
    this.#speakerChange({ playing: true });
  }

  /** From 0 to 1. */
  speakerVolume(volume: number): void {
    this.#speakerChange({ volume: Math.min(Math.max(volume, 0), 1) });
  }

  /** Seconds from the start of the track. */
  speakerSeek(seconds: number): void {
    this.#speakerChange({ position: Math.max(seconds, 0) });
  }

  speakerLoop(on: boolean): void {
    this.#speakerChange({ looping: on });
  }

  speakerStop(): void {
    this.#manage({ t: "music", m: null });
  }
}
