import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { ApiError, Bot, Button, ConfigError, Permission } from "nookup";

const USER = { id: "a", username: "bob", name: "Bob" };
const ME = { id: "b", username: "dj", name: "Dj", prefix: "!", group_count: 1, status: "online" };

/** A small Nookup: `answer(request)` returns [status, body]; `events` are sent as soon as a bot connects. */
async function nookup(t, { answer = () => [200, {}], events = [], refuse } = {}) {
  const requests = [], server = createServer(async (req, res) => {
    let text = "";
    for await (const piece of req) text += piece;
    const request = { method: req.method, path: req.url, body: text && req.headers["content-type"] === "application/json" ? JSON.parse(text) : text, headers: req.headers };
    requests.push(request);
    const [status, body] = answer(request);
    res.writeHead(status, { "content-type": "application/json" }).end(body === null ? "" : JSON.stringify(body));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    requests.push({ method: "WS", path: req.url, headers: req.headers });
    if (refuse) {
      const body = JSON.stringify(refuse);
      return socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      for (const [event, data] of [["ready", { bot: ME }], ...events]) ws.send(JSON.stringify({ event, data }));
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    server.closeAllConnections();
    server.close();
  });
  process.env.NOOKUP_API = `http://127.0.0.1:${server.address().port}/api`;
  t.after(() => { delete process.env.NOOKUP_API; });
  return { requests, wss };
}

const message = (text) => ["message.create", { id: "7", group_id: "g-1", author: USER, text }];

test("runs commands, clicks and events", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await nookup(t, {
    events: [message("!PING  a b"), message("hello"), ["button.click", { id: "i1", group_id: "g-1", user: USER, button: "vote:12" }], ["reaction.add", { group_id: "g-1", message_id: "7", user: USER, emoji: "👍" }]],
  });
  const seen = [], bot = new Bot("nkb_test").permissions(Permission.SendMessages);
  bot.command("ping", async (ctx) => {
    seen.push(["ping", ctx.args]);
    await ctx.reply("Pong!", { buttons: [new Button("vote:12", "Vote")] });
  });
  bot.slash("hello", "Says hello", () => {});
  bot.onMessage((ctx) => { seen.push(["message", ctx.rest]); });
  bot.button("vote", (ctx) => { seen.push(["vote", ctx.arg]); });
  const last = new Promise((resolve) => bot.event("reaction.add", (client, e) => resolve(e.emoji)));
  const running = bot.start();
  assert.equal(await last, "👍");
  while (!requests.some((r) => r.path.endsWith("/done")) || !requests.some((r) => r.path.endsWith("/messages"))) await new Promise((r) => setTimeout(r, 5));
  await bot.stop();
  await running;
  assert.deepEqual(seen, [["ping", ["a", "b"]], ["message", "hello"], ["vote", "12"]]);
  assert.equal(requests[0].path, "/api/gateway?permissions=send_messages");
  assert.equal(requests[0].headers.authorization, "Bot nkb_test");
  const find = (end) => requests.find((r) => r.path.endsWith(end));
  assert.deepEqual(find("/me/commands").body.commands, [{ name: "hello", description: "Says hello", options: [] }]);
  assert.deepEqual([find("/messages").body.text, find("/messages").body.reply_to], ["Pong!", "7"]);
  assert.deepEqual(find("/interactions/i1/done").body, { failed: false });
});

test("stops when a permission is off, and when another copy starts", async (t) => {
  t.mock.method(console, "log", () => {});
  await t.test("refused by the portal", async (t) => {
    await nookup(t, { refuse: { error: { code: "missing_permissions", message: "Turn on Join calls." } } });
    await assert.rejects(new Bot("nkb_test").permissions(Permission.JoinCalls).start(), (e) => e instanceof ApiError && e.code === "missing_permissions");
  });
  await t.test("used without being declared", async (t) => {
    await nookup(t, { events: [message("!poll")] });
    const bot = new Bot("nkb_test").permissions(Permission.SendMessages);
    bot.command("poll", (ctx) => ctx.client.http.endPoll(ctx.groupId, "7"));
    await assert.rejects(bot.start(), /Permission\.CreatePolls/);
  });
  await t.test("started somewhere else", async (t) => {
    const { wss } = await nookup(t);
    const bot = new Bot("nkb_test").permissions();
    bot.onReady(() => { for (const ws of wss.clients) ws.close(4003); });
    await assert.rejects(bot.start(), (e) => e instanceof ConfigError && /somewhere else/.test(e.message));
  });
});

test("waits when it is too fast, and never sends a message twice", async (t) => {
  const answers = [[429, { error: { code: "rate_limited", message: "Slow down.", retry_after: 0.01 } }], [200, { id: "8", group_id: "g-1", author: USER, text: "hi" }], [500, null]];
  const { requests } = await nookup(t, { answer: () => answers.shift() });
  const group = new Bot("nkb_test").permissions(Permission.SendMessages).client.group("g-1");
  assert.equal((await group.send("hi")).id, "8");
  await assert.rejects(group.send("again"), (e) => e.code === "unavailable" && e.status === 500);
  assert.equal(requests.length, 3);
});

test("bans and mutes", async (t) => {
  const { requests } = await nookup(t, { answer: ({ method }) => (method === "GET" ? [200, { bans: [{ user: USER, banned_by: "Ann", created_at: 5, until: null }] }] : [204, null]) });
  const group = new Bot("nkb_test").permissions(Permission.BanMembers, Permission.MuteMembers).client.group("g-1");
  await group.banMember("a");
  await group.banMember("a", 7 * 86400);
  await group.unbanMember("a");
  await group.muteMember("a", 600);
  await group.unmuteMember("a");
  const [ban] = await group.bans();
  assert.deepEqual(requests.map((r) => [r.method, r.path.replace("/api/groups/g-1", ""), r.body]), [
    ["PUT", "/bans/a", {}], ["PUT", "/bans/a", { duration: 604800 }], ["DELETE", "/bans/a", ""],
    ["PUT", "/mutes/a", { duration: 600 }], ["DELETE", "/mutes/a", ""], ["GET", "/bans", ""],
  ]);
  assert.deepEqual([ban.user.name, ban.bannedBy, ban.until], ["Bob", "Ann", null]);
});
