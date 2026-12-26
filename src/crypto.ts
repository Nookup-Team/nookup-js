/** End-to-end encryption of calls. Nookup only relays bytes it cannot read. */
import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

const TAG = 16;

function encrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array, aad: Uint8Array): Buffer {
  const c = createCipheriv("aes-256-gcm", key, iv).setAAD(aad);
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}

/** Null if the data was changed, or was not for us. */
function decrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array, aad: Uint8Array): Buffer | null {
  if (data.length < TAG) return null;
  const end = data.length - TAG;
  const d = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG }).setAAD(aad).setAuthTag(data.subarray(end));
  try {
    return Buffer.concat([d.update(data.subarray(0, end)), d.final()]);
  } catch {
    return null;
  }
}

export interface KeyMessage {
  t: "e2ee";
  to: number;
  k: "pub" | "sk";
  [key: string]: unknown;
}

export class Crypto {
  readonly #slot: number;
  readonly #secret = createECDH("prime256v1");
  readonly #public = this.#secret.generateKeys();
  readonly #pairs = new Map<number, Buffer>();
  readonly #pubs = new Map<number, Buffer>();
  readonly #keys = new Map<number, Map<number, Buffer>>();
  #epoch = 0;
  #counter = 0n;
  #key = Buffer.alloc(0);

  constructor(slot: number) {
    this.#slot = slot;
    this.#renew();
  }

  #renew(): void {
    this.#epoch = (this.#epoch + 1) & 255;
    this.#counter = 0n;
    this.#key = randomBytes(32);
  }

  /** Our public key, for one participant. */
  announce(to: number): KeyMessage {
    return { t: "e2ee", to, k: "pub", pub: this.#public.toString("base64") };
  }

  #share(to: number, pair: Buffer): KeyMessage {
    const iv = randomBytes(12);
    const ct = encrypt(pair, iv, this.#key, Buffer.from([this.#slot, to, this.#epoch]));
    return { t: "e2ee", to, k: "sk", epoch: this.#epoch, iv: iv.toString("base64"), ct: ct.toString("base64") };
  }

  /** Reads a key message. Returns the answer to send, if any. */
  receive(m: any): KeyMessage | null {
    const from: unknown = m.from;
    if (!Number.isInteger(from) || (from as number) < 0 || (from as number) > 255 || from === this.#slot) return null;
    try {
      if (m.k === "pub") return this.#receivePublic(from as number, Buffer.from(m.pub, "base64"));
      if (m.k === "sk") this.#receiveKey(from as number, m);
    } catch {
      // Written by another participant: anything can be wrong in it.
    }
    return null;
  }

  #receivePublic(from: number, raw: Buffer): KeyMessage | null {
    if (raw.length !== 65 || this.#pubs.get(from)?.equals(raw)) return null;
    const salt = Buffer.from([Math.min(this.#slot, from), Math.max(this.#slot, from)]);
    const pair = Buffer.from(hkdfSync("sha256", this.#secret.computeSecret(raw), salt, "nookup-call-e2ee-v1", 32));
    this.#pubs.set(from, raw);
    this.#pairs.set(from, pair);
    this.#keys.delete(from);
    return this.#share(from, pair);
  }

  #receiveKey(from: number, m: any): void {
    const pair = this.#pairs.get(from), iv = Buffer.from(m.iv, "base64");
    if (!pair || !Number.isInteger(m.epoch) || iv.length !== 12) return;
    const epoch = m.epoch & 255;
    const key = decrypt(pair, iv, Buffer.from(m.ct, "base64"), Buffer.from([from, this.#slot, epoch]));
    if (key?.length !== 32) return;
    const keys = this.#keys.get(from) ?? new Map<number, Buffer>();
    this.#keys.set(from, keys.set(epoch, key));
    for (const e of keys.keys()) if (((epoch - e) & 255) > 3) keys.delete(e);
  }

  forget(slot: number): void {
    this.#pairs.delete(slot);
    this.#pubs.delete(slot);
    this.#keys.delete(slot);
  }

  /** Someone left: they must not be able to read what comes next. */
  left(slot: number): KeyMessage[] {
    this.forget(slot);
    this.#renew();
    return [...this.#pairs].map(([to, pair]) => this.#share(to, pair));
  }

  /** [header, clear] becomes [header, epoch, counter, encrypted]. */
  seal(header: Uint8Array, data: Uint8Array): Buffer {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(this.#counter++, 4);
    return Buffer.concat([header, Buffer.from([this.#epoch]), iv.subarray(4), encrypt(this.#key, iv, data, header)]);
  }

  /** `frame` starts with the slot of its sender, then the same layout as `seal`. `size` is the length of the header, without the slot. */
  open(frame: Buffer, size: number): Buffer | null {
    if (frame.length < 1 + size + 9 + TAG + 1) return null;
    const key = this.#keys.get(frame[0]!)?.get(frame[1 + size]!);
    if (!key) return null;
    const iv = Buffer.alloc(12);
    frame.copy(iv, 4, 2 + size, 10 + size);
    return decrypt(key, iv, frame.subarray(10 + size), frame.subarray(1, 1 + size));
  }
}
