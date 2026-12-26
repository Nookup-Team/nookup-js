/** Sounds and videos. Files and addresses are read with ffmpeg, which must be installed next to the bot. */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import type { Readable } from "node:stream";
import { Decoder as OpusDecoder, Encoder as OpusEncoder } from "@evan/opus";
import { MediaError } from "./errors.js";

/** Samples per second of every sound: 48,000, on one channel. */
export const SAMPLE_RATE = 48_000;
/** Samples sent every 20 milliseconds. */
export const FRAME = 960;
const FRAME_BYTES = FRAME * 2;

/** 48,000 samples per second, one channel, 16 bits. Bytes are in little endian. */
export type Samples = Int16Array | Uint8Array | number[];

type Kind = "file" | "url" | "samples" | "stream" | "screen" | "pictures";

const isLink = (s: unknown): s is string => typeof s === "string" && /^https?:\/\//.test(s);
const clamp = (x: number, min: number, max: number) => Math.min(Math.max(x, min), max);

function bytes(samples: Samples): Buffer {
  if (Array.isArray(samples)) samples = Int16Array.from(samples);
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

function numbers(pcm: Uint8Array): Int16Array {
  // An Int16Array cannot start on an odd address.
  if (pcm.byteOffset % 2) pcm = new Uint8Array(pcm);
  return new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1);
}

/** A sound to play in a call. `call.play("song.mp3")` is enough for a file. Use `Audio.url` for a link given by someone: it never reads the disk. */
export class Audio {
  /** @internal */
  constructor(/** @internal */ readonly kind: Kind, /** @internal */ readonly source: any) {}

  /** Any sound or video file that ffmpeg can read. */
  static file(path: string): Audio {
    return new Audio("file", path);
  }

  /** A direct link to a sound, or an online radio. */
  static url(url: string): Audio {
    return new Audio("url", url);
  }

  /** Samples made by the bot. */
  static samples(samples: Samples): Audio {
    return new Audio("samples", samples);
  }

  /** Samples received little by little, for example from a synthetic voice: an async generator of pieces. */
  static stream(pieces: AsyncIterable<Samples>): Audio {
    return new Audio("stream", pieces);
  }

  /** @internal */
  static of(a: Audio | string): Audio {
    if (a instanceof Audio) return a;
    return isLink(a) ? Audio.url(a) : Audio.file(a);
  }
}

/** -i with only the protocols this kind of source needs: a link can never open a local file. */
export function input(kind: Kind, source: unknown): string[] {
  if (kind === "file") {
    if (!existsSync(String(source))) throw new MediaError(`${source}: file not found`);
    return ["-protocol_whitelist", "file", "-i", `file:${source}`];
  }
  if (!isLink(source)) throw new MediaError("A link must start with https:// or http://");
  return ["-protocol_whitelist", "http,https,tcp,tls,crypto,httpproxy", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-i", source];
}

/** A running ffmpeg, whose output is read by exact sizes. */
class Ffmpeg {
  readonly process: ChildProcess;
  readonly #out: Readable;
  #complaint = "";
  #wake = () => {};

  private constructor(process: ChildProcess) {
    this.process = process;
    this.#out = process.stdout!;
    for (const event of ["readable", "end", "close", "error"]) this.#out.on(event, () => this.#wake());
    process.stderr!.setEncoding("utf8").on("data", (text: string) => { this.#complaint = (this.#complaint + text).slice(-4000); });
  }

  static async start(args: string[], stdin = false): Promise<Ffmpeg> {
    const program = process.env.NOOKUP_FFMPEG || "ffmpeg";
    const p = spawn(program, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], { stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
    const ffmpeg = new Ffmpeg(p);
    try {
      await once(p, "spawn");
    } catch (e: any) {
      throw new MediaError(e.code === "ENOENT" ? "ffmpeg was not found. Install it, or give its path in the NOOKUP_FFMPEG variable." : `ffmpeg could not start: ${e.message}`);
    }
    p.on("error", () => {});
    return ffmpeg;
  }

  /** `size` bytes, or fewer at the end. */
  async read(size: number): Promise<Buffer> {
    for (;;) {
      const piece: Buffer | null = this.#out.read(size);
      if (piece) return piece;
      if (this.#out.readableEnded || this.#out.destroyed) return Buffer.alloc(0);
      await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
  }

  /** Why nothing came out. */
  async error(): Promise<MediaError> {
    if (this.process.exitCode === null && this.process.signalCode === null) await once(this.process, "close", { signal: AbortSignal.timeout(5000) }).catch(() => {});
    return new MediaError(`ffmpeg could not read this source. ${this.#complaint.trim().split("\n").at(-1) || "It contains nothing to play."}`);
  }

  close(): void {
    this.process.kill("SIGKILL");
    this.#out.destroy();
  }
}

/** Gives a sound 20 milliseconds at a time. */
export class Pcm {
  #ffmpeg: Ffmpeg | null = null;
  #pieces: AsyncIterator<Samples> | null = null;
  #rest: Buffer = Buffer.alloc(0);
  #started = false;
  #closed = false;
  #giveUp = () => {};

  static async open(a: Audio): Promise<Pcm> {
    const pcm = new Pcm();
    if (a.kind === "samples") pcm.#rest = bytes(a.source);
    else if (a.kind === "stream") pcm.#pieces = a.source[Symbol.asyncIterator]();
    else pcm.#ffmpeg = await Ffmpeg.start([...input(a.kind, a.source), "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "pipe:1"]);
    return pcm;
  }

  /** The next frame, completed with silence at the end. Null once finished or closed. */
  next(): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      if (this.#closed) return resolve(null);
      this.#giveUp = () => resolve(null);
      this.#next().then(resolve, reject);
    });
  }

  async #next(): Promise<Buffer | null> {
    let f: Buffer;
    if (this.#ffmpeg) {
      f = await this.#ffmpeg.read(FRAME_BYTES);
      if (!f.length && !this.#started && !this.#closed) throw await this.#ffmpeg.error();
      this.#started = true;
    } else {
      while (this.#pieces && this.#rest.length < FRAME_BYTES) {
        const { done, value } = await this.#pieces.next();
        if (done) this.#pieces = null;
        else this.#rest = Buffer.concat([this.#rest, bytes(value)]);
      }
      f = this.#rest.subarray(0, FRAME_BYTES);
      this.#rest = this.#rest.subarray(FRAME_BYTES);
    }
    if (!f.length) return null;
    return f.length === FRAME_BYTES ? f : Buffer.concat([f], FRAME_BYTES);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#giveUp();
    this.#ffmpeg?.close();
    this.#pieces?.return?.().catch(() => {});
  }
}

/** Loudness written in front of each sound, on the same scale as the app. */
export function level(pcm: Uint8Array): number {
  const s = numbers(pcm);
  let sum = 0;
  for (const x of s) sum += x * x;
  const mean = sum / Math.max(s.length, 1) / 32768 ** 2;
  return clamp(Math.round((20 * Math.log10(Math.sqrt(mean) + 1e-6) + 60) * 4.25), 0, 255);
}

export function scale(pcm: Buffer, volume: number): Buffer {
  return volume === 1 ? pcm : bytes(numbers(pcm).map((x) => clamp(x * volume, -32768, 32767)));
}

export class Encoder {
  readonly #opus = new OpusEncoder({ channels: 1, sample_rate: SAMPLE_RATE, application: "audio" });

  constructor(bitrate: number) {
    this.#opus.bitrate = bitrate;
  }

  encode(pcm: Uint8Array): Uint8Array {
    return this.#opus.encode(pcm);
  }
}

export class Decoder {
  readonly #opus = new OpusDecoder({ channels: 1, sample_rate: SAMPLE_RATE });

  /** Null when the packet cannot be read. */
  decode(packet: Uint8Array): Buffer | null {
    try {
      return bytes(this.#opus.decode(packet));
    } catch {
      return null;
    }
  }
}

export interface VideoOptions {
  /** 1280 by default, 1920 at most. */
  width?: number;
  /** 720 by default, 1920 at most. */
  height?: number;
  /** Pictures per second: 30 by default, 60 at most. */
  fps?: number;
  /** In kilobits per second: 2,500 by default, 8,000 at most. */
  bitrate?: number;
}

/**
 * Something to show in a call as a shared screen. The picture keeps its proportions.
 *
 *     Video.file("film.mp4", { width: 1920, height: 1080, fps: 30, bitrate: 4000 })
 */
export class Video {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly bitrate: number;

  /** @internal */
  constructor(/** @internal */ readonly kind: Kind, /** @internal */ readonly source: any, options: VideoOptions = {}) {
    this.width = clamp(options.width ?? 1280, 64, 1920) & ~1;
    this.height = clamp(options.height ?? 720, 64, 1920) & ~1;
    this.fps = Math.round(clamp(options.fps ?? 30, 1, 60));
    this.bitrate = Math.round(clamp(options.bitrate ?? 2500, 100, 8000));
  }

  /** A video file, with its sound. */
  static file(path: string, options?: VideoOptions): Video {
    return new Video("file", path, options);
  }

  /** A direct link to a video, with its sound. */
  static url(url: string, options?: VideoOptions): Video {
    return new Video("url", url, options);
  }

  /** The screen of the machine that runs the bot. */
  static screen(options?: VideoOptions): Video {
    return new Video("screen", null, options);
  }

  /** Pictures drawn by the bot, in RGBA (width * height * 4 bytes each): an async generator. The sharing ends with it. */
  static pictures(pictures: AsyncIterable<Uint8Array>, options: VideoOptions & { width: number; height: number }): Video {
    const v = new Video("pictures", pictures, options);
    if (v.width !== options.width || v.height !== options.height) throw new MediaError("The width and the height must be even numbers from 64 to 1920.");
    return v;
  }

  /** @internal */
  static of(v: Video | string): Video {
    if (v instanceof Video) return v;
    return isLink(v) ? Video.url(v) : Video.file(v);
  }

  /** @internal */
  get sound(): Audio | null {
    return this.kind === "file" || this.kind === "url" ? new Audio(this.kind, this.source) : null;
  }
}

function screenInput(fps: string): string[] {
  if (process.platform === "win32") return ["-f", "gdigrab", "-framerate", fps, "-i", "desktop"];
  if (process.platform === "darwin") return ["-f", "avfoundation", "-framerate", fps, "-i", "Capture screen 0:none"];
  if (process.env.DISPLAY) return ["-f", "x11grab", "-framerate", fps, "-i", process.env.DISPLAY];
  throw new MediaError("This machine has no screen (DISPLAY is not set).");
}

export interface Picture {
  /** From the start of the video. */
  seconds: number;
  /** A full picture, which does not need the ones before it. */
  key: boolean;
  data: Buffer;
}

/** Encoded pictures (VP8), read from ffmpeg. */
export class Vp8 {
  readonly #ffmpeg: Ffmpeg;
  #tick = 1;
  #closed = false;

  private constructor(ffmpeg: Ffmpeg) {
    this.#ffmpeg = ffmpeg;
  }

  static async open(v: Video): Promise<Vp8> {
    const { width: w, height: h } = v, fps = String(v.fps), rate = `${v.bitrate}k`, drawn = v.kind === "pictures";
    const source = v.kind === "screen" ? screenInput(fps) : drawn ? ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${w}x${h}`, "-r", fps, "-i", "pipe:0"] : input(v.kind, v.source);
    // On a busy machine, threads that wait for each other make the encoding ten times slower.
    const threads = w * h * v.fps > 1280 * 720 * 30 ? "2" : "1";
    const ffmpeg = await Ffmpeg.start([
      ...source, "-an", "-vf", `fps=${fps},scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
      // A full picture every second: someone who starts watching never waits longer.
      "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-lag-in-frames", "0", "-auto-alt-ref", "0", "-g", fps,
      "-b:v", rate, "-maxrate", rate, "-bufsize", rate, "-threads", threads, "-flush_packets", "1", "-f", "ivf", "pipe:1",
    ], drawn);
    const pictures = new Vp8(ffmpeg);
    if (drawn) void pictures.#feed(v.source, w * h * 4);
    const head = await ffmpeg.read(32);
    if (head.length < 32 || head.toString("latin1", 0, 4) !== "DKIF") {
      const e = await ffmpeg.error();
      pictures.close();
      throw e;
    }
    pictures.#tick = Math.max(head.readUInt32LE(20), 1) / Math.max(head.readUInt32LE(16), 1);
    return pictures;
  }

  async #feed(pictures: AsyncIterable<Uint8Array>, size: number): Promise<void> {
    const to = this.#ffmpeg.process.stdin!;
    to.on("error", () => {});
    try {
      for await (const p of pictures) {
        if (this.#closed || to.destroyed) break;
        if (p.length !== size) throw new MediaError(`A picture must be ${size} bytes long (width * height * 4), not ${p.length}.`);
        await new Promise<void>((resolve) => { to.write(p, () => resolve()); });
      }
    } catch (e) {
      console.error(`[nookup] The pictures stopped: ${e instanceof Error ? e.message : e}`);
    } finally {
      to.end();
    }
  }

  async next(): Promise<Picture | null> {
    const h = await this.#ffmpeg.read(12);
    const size = h.length === 12 ? h.readUInt32LE(0) : 0;
    if (!size) return null;
    const data = await this.#ffmpeg.read(size);
    if (data.length < size) return null;
    return { seconds: Number(h.readBigUInt64LE(4)) * this.#tick, key: (data[0]! & 1) === 0, data };
  }

  close(): void {
    this.#closed = true;
    this.#ffmpeg.close();
  }
}
