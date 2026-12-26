// A music bot. Start a call in the group, then: !play <link>, !pause, !resume, !volume <0-200>, !stop, !leave
import { Audio, Bot, NookupError, Permission } from "nookup";

const bot = Bot.fromEnv();
bot.permissions(Permission.SendMessages, Permission.JoinCalls);
const playing = new Map();

function current(ctx) {
  const sound = playing.get(ctx.groupId);
  return sound?.isDone ? undefined : sound;
}

bot.command("play", async (ctx) => {
  if (!ctx.rest) return ctx.reply("Give me a link: `!play https://…/song.mp3`");
  try {
    const call = await ctx.joinCall();
    // Audio.url refuses anything that is not a link: nobody can play the files of your machine.
    playing.set(ctx.groupId, await call.play(Audio.url(ctx.rest)));
  } catch (e) {
    if (!(e instanceof NookupError)) throw e;
    return ctx.reply(e.code === "no_active_call" ? "Start a call first, then I will join you." : `I cannot play this: ${e.message}`);
  }
  await ctx.react("👍");
});

for (const action of ["pause", "resume", "stop"]) {
  bot.command(action, async (ctx) => {
    const sound = current(ctx);
    if (!sound) return;
    sound[action]();
    await ctx.react("👍");
  });
}

bot.command("volume", async (ctx) => {
  const sound = current(ctx), volume = parseInt(ctx.rest);
  if (!sound || Number.isNaN(volume)) return ctx.reply("Play something, then write a number: `!volume 50`");
  sound.setVolume(volume / 100);
  await ctx.react("👍");
});

bot.command("leave", async (ctx) => {
  await ctx.call?.leave();
});

bot.run();
