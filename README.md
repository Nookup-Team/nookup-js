# nookup

Create bots for [Nookup](https://nookup.me) in JavaScript or TypeScript.

```js
import { Bot, Permission } from "nookup";

const bot = Bot.fromEnv();
bot.permissions(Permission.SendMessages);

bot.command("ping", async (ctx) => {
  await ctx.reply("Pong!");
});

// Shown in the menu that opens when someone types "/".
bot.slash("hello", "Says hello", async (ctx) => {
  await ctx.reply(`Hello ${ctx.author.name}!`);
});

bot.run();
```

1. Create an app on the [developer portal](https://nookup.me/portal), open its Bot page and copy the token.
2. In an empty folder: `npm init -y && npm pkg set type=module && npm install nookup` (Node.js 22.12 or later)
3. Paste the code above in `bot.js`, then start it: `NOOKUP_TOKEN=nkb_… node bot.js`

You can also write `NOOKUP_TOKEN=…` in a `.env` file in the folder where you start the bot. Never publish it.

## Features

| | |
| --- | --- |
| Messages | `ctx.reply`, `ctx.send`, `edit`, `delete`, `react`, Markdown, mentions |
| Members | `ctx.members()`, `ctx.removeMember(user)`, `ctx.authorIsAdmin()` |
| Moderation | `ctx.banMember(user, 7 * 86400)`, `ctx.unbanMember`, `ctx.bans()`, `ctx.muteMember(user, 600)`, `ctx.unmuteMember` |
| `/` commands | `bot.slash("play", "Plays a track", [Option.text("title", "Title or link")], run)`, `ctx.replyPrivate` |
| Embeds | `new Embed({ title: "Party", color: 0x6C00FF, image: "https://…" })` |
| Buttons | `ctx.reply("Coming?", { buttons: [new Button("yes", "Yes")] })`, then `bot.button("yes", run)` |
| Windows to fill in | `ctx.openModal(new Modal("review", "Review", [Field.longText("why", "Why?")]))`, then `bot.modal("review", run)` |
| Private messages | `bot.onDirectMessage(run)`, `ctx.client.sendDirect(user, "Hi")` |
| Status | `bot.status(Status.Dnd)`, then `ctx.client.setStatus(Status.Idle)` |
| Files | `ctx.reply("Look", { files: ["cat.mp4"] })`, 50 MB each |
| Polls | `ctx.send(new NewPoll("Tonight?", ["Yes", "No"]))` |
| Events | `bot.event("reaction.add", run)`, or `bot.onEvent(run)` for all of them |
| Sound in a call | `const call = await ctx.joinCall()`, `await call.play("song.mp3")` |
| Microphone and headset | `call.setMuted(true)`, `call.setDeafened(true)`, `ctx.joinCall({ deafened: true })` |
| Hearing people | `for await (const voice of call.listen())`, for bots verified by Nookup |
| Screen sharing | `await call.shareScreen("film.mp4")` |
| Rooms | `await call.walkTo(700, 850)`, `call.setScene(Scene.ExecutiveDecisions)`, `call.speakerPlay(track)`, `await call.speakerLive("My radio", "https://…")`, `call.kick(user)` |

Durations are in seconds, dates in milliseconds since 1970.

## Calls

Calls need [ffmpeg](https://ffmpeg.org/download.html) to read sounds and videos. Set `NOOKUP_FFMPEG` if it is not in the `PATH`. Calls are end-to-end encrypted, the module handles the keys.

## Examples

- [`ping.js`](https://github.com/Nookup-Team/nookup-js/blob/main/examples/ping.js): the smallest bot
- [`music.js`](https://github.com/Nookup-Team/nookup-js/blob/main/examples/music.js): plays links in a call
- [`tour.js`](https://github.com/Nookup-Team/nookup-js/blob/main/examples/tour.js): one command per feature

## Hosting

There is an egg for [Pterodactyl](https://nookup.me/portal/eggs/egg-nookup-bot-node.json) and one for [Pelican](https://nookup.me/portal/eggs/egg-nookup-bot-node.yaml).

Full guide and error codes: <https://nookup.me/docs/bots>
