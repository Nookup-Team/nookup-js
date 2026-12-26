// Everything a bot can do, one command each. Write !help in a group.
import { Audio, Bot, BuiltinTrack, Button, Embed, Field, File, Modal, NewPoll, NotRoomManager, Option, Permission, SAMPLE_RATE, Scene, Video } from "nookup";

const HELP = `Commands:
\`!me\` who I am
\`!poll Question | Yes | No\` a poll
\`!file\` a file
\`!card\` an embed with buttons
\`!say\` a sound in the call
\`!film <link>\` a video as a shared screen
\`!record\` listens for five seconds and tells who spoke
\`!walk\` a walk in the room
\`!night\` the room at night (the room chief must allow it)
\`!speaker\` music on the speaker (same)
\`!bye\` leaves the call
\`/dice\` and \`/review\` in the menu`;

const bot = Bot.fromEnv();
bot.permissions(...Object.values(Permission)); // All of them. Declare only what your bot uses.

bot.command("help", (ctx) => ctx.reply(HELP));

bot.command("me", async (ctx) => {
  const me = await ctx.client.http.me();
  await ctx.reply(`I am **${me.name}** (@${me.username}), in ${me.groupCount} groups. My id is \`${me.id}\`.`);
});

bot.command("poll", async (ctx) => {
  const [question, ...options] = ctx.rest.split("|").map((p) => p.trim()).filter(Boolean);
  await ctx.send(new NewPoll(question ?? "Shall we play?", options.length ? options : ["Yes", "No"], { duration: NewPoll.OneHour }));
});

bot.command("file", (ctx) => ctx.reply("Here it is.", { files: [new File("hello.txt", "Hello from a bot!")] }));

bot.command("card", async (ctx) => {
  const embed = new Embed({ title: "Friday party", description: "Everyone is **welcome**.", color: 0x6c00ff })
    .field("Time", "8 pm", { inline: true })
    .field("Place", "Here", { inline: true });
  await ctx.reply(embed, { buttons: [new Button("coming:yes", "I am coming", { style: "success" }), new Button("coming:no", "Not this time", { style: "secondary" })] });
});

bot.button("coming", (ctx) => ctx.replyPrivate(ctx.arg === "yes" ? "See you there!" : "Maybe next time."));

bot.slash("dice", "Rolls a die", [Option.integer("sides", "6 by default", { required: false })], async (ctx) => {
  const sides = Math.max(ctx.integer("sides") ?? 6, 1);
  await ctx.reply(`${1 + Math.floor(Math.random() * sides)}`);
});

bot.slash("review", "Gives your opinion", (ctx) =>
  ctx.openModal(new Modal("review", "Your review", [Field.integer("stars", "Stars, from 1 to 5"), Field.longText("why", "Why?", { required: false })])));

bot.modal("review", (ctx) => ctx.reply(`${ctx.integer("stars")} stars. ${ctx.text("why")}`));

bot.command("say", async (ctx) => {
  const call = await ctx.joinCall();
  // Two notes. For a file: call.play("song.mp3")
  const notes = [523.25, 659.25].flatMap((hz) => Array.from({ length: SAMPLE_RATE / 2 }, (_, i) => Math.sin((i * hz * 2 * Math.PI) / SAMPLE_RATE) * 9000));
  const sound = await call.play(Audio.samples(notes));
  await sound.finished();
});

bot.command("film", async (ctx) => {
  const call = await ctx.joinCall();
  await call.shareScreen(Video.url(ctx.rest));
});

bot.command("record", async (ctx) => {
  const call = await ctx.joinCall();
  const voices = call.listen(), heard = new Map(), end = Date.now() + 5000;
  await ctx.reply("I am listening for five seconds. Nothing is kept.");
  while (Date.now() < end) {
    const voice = await voices.get((end - Date.now()) / 1000);
    if (voice) heard.set(voice.user.id, (heard.get(voice.user.id) ?? 0) + voice.seconds);
  }
  voices.close();
  const lines = await Promise.all([...heard].map(async ([id, seconds]) => `\n- ${(await ctx.client.http.user(id)).name}: ${seconds.toFixed(1)} s`));
  await ctx.reply(`Heard:${lines.join("")}`);
});

bot.command("walk", async (ctx) => {
  const call = await ctx.joinCall();
  for (const [x, y] of [[700, 850], [1300, 850], [1000, 850]]) await call.walkTo(x, y);
  call.sit();
});

async function manage(ctx, action) {
  const call = await ctx.joinCall();
  try {
    action(call);
  } catch (e) {
    if (!(e instanceof NotRoomManager)) throw e;
    await ctx.reply("The room chief has to allow me first.");
  }
}

bot.command("night", (ctx) => manage(ctx, (call) => call.setScene(Scene.ChillquartersNight)));
bot.command("speaker", (ctx) => manage(ctx, (call) => call.speakerPlay(BuiltinTrack.BlueHour)));

bot.command("bye", async (ctx) => {
  await ctx.call?.leave();
});

bot.onMessage(async (ctx) => {
  if (ctx.message.mentionsMe) await ctx.reply("Write `!help` to see what I can do.");
});

bot.onDirectMessage((dm) => dm.reply(`You wrote: ${dm.message.text}`));

bot.event("group.join", (client, event) => client.group(event.groupId).send("Hello! Write `!help` to see what I can do."));

bot.event("poll.end", async (client, event) => {
  if (event.winners.length) await client.group(event.groupId).send(`**${event.question}**: ${event.winners.join(", ")}`);
});

bot.run();
