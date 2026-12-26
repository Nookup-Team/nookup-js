// The smallest bot. Start it with: NOOKUP_TOKEN=nkb_… node ping.js
import { Bot, Permission } from "nookup";

const bot = Bot.fromEnv();
bot.permissions(Permission.SendMessages);

bot.command("ping", async (ctx) => {
  await ctx.reply("Pong!");
});

bot.run();
