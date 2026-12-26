import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import test from "node:test";
import { Audio, Bot, Button, Embed, Field, File, Http, MissingPermission, Modal, NewPoll, Option, Permission, SAMPLE_RATE, Stream, VERSION } from "nookup";
import { loudnessAt } from "../dist/call.js";
import { Client, Context, Interaction } from "../dist/context.js";
import { Crypto } from "../dist/crypto.js";
import { Decoder, Encoder, FRAME, Pcm, input, level, scale } from "../dist/media.js";
import { Group, Member, Message, read, readEvent } from "../dist/models.js";

const USER = { id: "a", username: "bob", name: "Bob", bot: false, avatar_url: null };

test("the version is the one of the package", () => {
  assert.equal(VERSION, JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
});

test("describes options", () => {
  const options = [Option.text("Title", "Title or link"), Option.integer("volume", "0 to 100", { required: false }), Option.choice("mode", "How", ["once", "loop"])];
  assert.deepEqual(options.map((o) => o.data), [
    { name: "title", description: "Title or link", type: "text", required: true },
    { name: "volume", description: "0 to 100", type: "integer", required: false },
    { name: "mode", description: "How", type: "choice", required: true, choices: ["once", "loop"] },
  ]);
});

test("reads an interaction", () => {
  const d = { id: "1", group_id: "g-1", user: USER, modal: "review:12:b", message: null };
  const ctx = new Interaction(new Client(new Http("nkb_test")), d, d.modal, { title: "Night", volume: 40, to: USER, loud: true });
  assert.deepEqual([ctx.name, ctx.arg, ctx.message], ["review", "12:b", null]);
  assert.deepEqual([ctx.text("Title"), ctx.text("none")], ["Night", ""]);
  assert.deepEqual([ctx.integer("volume"), ctx.number("none"), ctx.integer("loud")], [40, null, null]);
  assert.deepEqual([ctx.boolean("loud"), ctx.boolean("none"), ctx.has("to"), ctx.has("none")], [true, false, true, false]);
  assert.equal(ctx.member("to").username, "bob");
});

test("cuts the arguments of a command", () => {
  const ctx = new Context(new Client(new Http("nkb_test")), read(Message, { id: "1", group_id: "g-1", author: USER }), "  one   two ");
  assert.deepEqual([ctx.rest, ctx.args], ["one   two", ["one", "two"]]);
});

test("writes embeds, buttons, windows and polls", async () => {
  const json = { title: "Party", color: "#6c00ff", author: { name: "Bob", icon: "https://a.fr/i.png" }, fields: [{ name: "Where", value: "Here", inline: true }], footer: { text: "Bye" }, timestamp: 12 };
  const e = new Embed({ title: "Party", color: 0x6c00ff, author: "Bob", authorIcon: "https://a.fr/i.png", footer: "Bye", timestamp: 12 }).field("Where", "Here", { inline: true });
  assert.deepEqual(e.json(), json);
  assert.deepEqual(Embed.read(json).json(), json);
  assert.deepEqual(new Button("ok:1", "OK", { style: "success", emoji: "👍" }).json(), { id: "ok:1", label: "OK", emoji: "👍", style: "success", disabled: false });
  assert.deepEqual(Button.link("https://a.fr", "Site").json(), { url: "https://a.fr", label: "Site", emoji: "", disabled: false });
  assert.deepEqual(new Modal("review:1", "Review", [Field.integer("Stars", "Stars"), Field.longText("why", "Why?", { placeholder: "Tell us", required: false })]).json(), {
    id: "review:1", title: "Review", fields: [
      { name: "stars", label: "Stars", type: "integer", required: true },
      { name: "why", label: "Why?", type: "long_text", required: false, placeholder: "Tell us" },
    ],
  });
  assert.deepEqual(new NewPoll("?", ["a", "b"], { duration: NewPoll.OneHour }).json(), { question: "?", options: ["a", "b"], multiple: false, duration: 3600 });
  assert.equal(new File("a/b.txt").name, "b.txt");
  assert.deepEqual(await new File("b.txt", "é").bytes(), Buffer.from("é"));
});

test("reads events", () => {
  const e = readEvent("member.join", { group_id: "g-1", members: [USER], added_by: null, later_on: 1 });
  assert.deepEqual([e.groupId, e.members[0].mention, e.addedBy, e.laterOn], ["g-1", "@bob", null, 1]);
  assert.equal(readEvent("group.join", { group: { id: "g-2", name: "G" } }).groupId, "g-2");
  const { message } = readEvent("message.create", { id: "1", group_id: "g-1", author: USER, text: "hi", poll: null, buttons: [{ id: "x", label: "X", style: "primary" }] });
  assert.deepEqual([message.author.name, message.poll, message.buttons[0].id], ["Bob", null, "x"]);
  assert.equal(read(Member, { ...USER, status: "new one", owner: true }).status, "offline");
  assert.deepEqual(read(Group, { id: "g-1" }).adminIds, []);
});

test("refuses what is not declared", async () => {
  const bot = new Bot("nkb_test").permissions(Permission.SendMessages);
  const refused = (e) => e instanceof MissingPermission && e.message.includes("Permission.CreatePolls");
  await assert.rejects(bot.client.group("g-1").send(new NewPoll("?", ["a", "b"])), refused);
  await assert.rejects(new Bot("nkb_test").start(), /Declare what your bot uses/);
});

test("the token stays out of the logs", () => {
  assert.ok(!inspect(new Bot("nkb_secret"), { depth: 9, showHidden: true }).includes("secret"));
  assert.throws(() => new Http("secret"), (e) => !e.message.includes("secret"));
});

test("two bots understand each other, and someone who left does not", () => {
  const a = new Crypto(0), b = new Crypto(3);
  const ka = a.receive({ ...b.announce(0), from: 3 }), kb = b.receive({ ...a.announce(3), from: 0 });
  a.receive({ ...kb, from: 3 });
  b.receive({ ...ka, from: 0 });
  const from = (frame) => Buffer.concat([Buffer.from([0]), frame]);
  const frame = from(a.seal(Buffer.from([42]), Buffer.from("sound")));
  assert.equal(b.open(frame, 1).toString(), "sound");
  frame[1] ^= 1;
  assert.equal(b.open(frame, 1), null, "the header is protected");
  a.left(3);
  assert.equal(b.open(from(a.seal(Buffer.from([42]), Buffer.from("secret"))), 1), null);
  for (const wrong of [{ from: 5, k: "pub", pub: "???" }, { from: 5, k: "pub", pub: Buffer.alloc(65, 4).toString("base64") }, { from: 5, k: "sk" }, { k: 1 }]) assert.equal(a.receive(wrong), null);
});

test("a tone survives encoding", () => {
  const sound = Buffer.from(Int16Array.from({ length: FRAME * 10 }, (_, i) => Math.sin((i * 440 * 2 * Math.PI) / SAMPLE_RATE) * 12000).buffer);
  const encoder = new Encoder(64_000), decoder = new Decoder();
  const heard = Array.from({ length: 10 }, (_, i) => decoder.decode(encoder.encode(sound.subarray(i * FRAME * 2, (i + 1) * FRAME * 2))));
  assert.ok(heard.every((h) => h.length === FRAME * 2));
  assert.ok(Math.abs(level(heard.at(-1)) - level(sound.subarray(0, FRAME * 2))) < 12);
  assert.equal(level(Buffer.alloc(FRAME * 2)), 0);
  const half = scale(sound, 0.5);
  assert.ok(Math.max(...new Int16Array(half.buffer, half.byteOffset, half.length / 2)) <= 6000);
});

test("a link never reads the disk", () => {
  for (const link of ["/etc/passwd", "file:///etc/passwd"]) assert.throws(() => input("url", link), /must start with https/);
});

test("sounds come 20 milliseconds at a time", async () => {
  const frames = async (audio) => {
    const pcm = await Pcm.open(audio), out = [];
    for (let f = await pcm.next(); f; f = await pcm.next()) out.push(f);
    return out;
  };
  async function* pieces() {
    yield Array(700).fill(1);
    yield new Int16Array(700).fill(2);
  }
  assert.deepEqual((await frames(Audio.samples(Array(1000).fill(1)))).map((f) => f.length), [1920, 1920]);
  const two = await frames(Audio.stream(pieces()));
  assert.equal(two.length, 2);
  assert.deepEqual([two[1].readInt16LE(0), two[1].readInt16LE(1918)], [2, 0]);
});

test("a sound that never comes can be stopped", async () => {
  const pcm = await Pcm.open(Audio.stream((async function* () { await new Promise(() => {}); })()));
  const next = pcm.next();
  pcm.close();
  assert.equal(await next, null);
});

test("a slow reader loses the oldest", async () => {
  let closed = 0;
  const s = new Stream(2, () => { closed += 1; });
  for (const i of [0, 1, 2]) s.put(i);
  assert.deepEqual([await s.get(), await s.get(), await s.get(0.01)], [1, 2, null]);
  s.put(9);
  for await (const x of s) {
    assert.equal(x, 9);
    break;
  }
  assert.deepEqual([closed, await s.get()], [1, null]);
});

test("voices fade like between people", () => {
  assert.deepEqual([0, 200, 550, 900, 2000].map(loudnessAt), [1, 1, 0.25, 0, 0]);
});
