import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import type { WebSocket } from "ws";
import { Client, Context, DirectContext, Interaction } from "./context.js";
import { ApiError, ConfigError, NetworkError, NookupError, isPermissionError } from "./errors.js";
import { Http } from "./http.js";
import type { Option } from "./messages.js";
import { Me, read, readEvent } from "./models.js";
import type { BotEvent, EventMap, Status } from "./models.js";
import type { Permission } from "./permissions.js";

type Handler<A extends unknown[]> = (...args: A) => unknown;

const CLOSED: Record<number, string> = {
  4003: "This bot was started somewhere else with the same token. Only one can run at a time.",
  4004: "The token of this bot was changed. Use the new one.",
  4005: "This bot has been suspended by the Nookup team.",
  4006: "This bot was deleted.",
};
const PERMISSIONS_CHANGED = 4007;
const REFUSED = new Set(["missing_token", "invalid_token", "bot_suspended"]);

const log = (text: string) => console.error(`[nookup] ${text}`);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function fromEnvironment(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  try {
    return parseEnv(readFileSync(".env", "utf8"))[name];
  } catch {
    return undefined;
  }
}

/**
 * Your bot. Give it functions, then call `run`.
 *
 *     const bot = Bot.fromEnv();
 *     bot.permissions(Permission.SendMessages);
 *
 *     bot.command("ping", async (ctx) => {
 *       await ctx.reply("Pong!");
 *     });
 *
 *     bot.run();
 */
export class Bot {
  /** Access to the API without waiting for an event. */
  readonly client: Client;
  readonly #commands = new Map<string, Handler<[Context]>>();
  readonly #slash = new Map<string, { data: object; run: Handler<[Interaction]> }>();
  readonly #buttons = new Map<string, Handler<[Interaction]>>();
  readonly #modals = new Map<string, Handler<[Interaction]>>();
  readonly #messages: Handler<[Context]>[] = [];
  readonly #directs: Handler<[DirectContext]>[] = [];
  readonly #ready: Handler<[Client]>[] = [];
  readonly #events: { only: string | null; run: Handler<[Client, any]> }[] = [];
  #error: ((e: unknown) => unknown) | null = null;
  #status: Status | null = null;
  #declared: Permission[] | null = null;
  /** Seconds before the next attempt. */
  #wait = 1;
  /** Aborted by `stop`, or with the error that prevents the bot from working. */
  #halt = new AbortController();

  constructor(token: string) {
    const http = new Http(token, process.env.NOOKUP_API || undefined);
    http.declared = new Set();
    this.client = new Client(http);
  }

  /** Reads the token from NOOKUP_TOKEN, in the environment or in a .env file in the folder where the bot is started. */
  static fromEnv(): Bot {
    const token = fromEnvironment("NOOKUP_TOKEN");
    if (!token) throw new ConfigError("NOOKUP_TOKEN is missing. Put the token of your bot in this environment variable or in a .env file.");
    return new Bot(token);
  }

  /**
   * Declares what the bot uses. Turn on the same permissions in the developer portal, under Bot > Permissions:
   * if one is off, the bot stops as soon as it starts and says which one.
   *
   *     bot.permissions(Permission.SendMessages, Permission.JoinCalls)
   */
  permissions(...permissions: Permission[]): this {
    this.client.http.declared = new Set(permissions);
    this.#declared = [...this.client.http.declared];
    return this;
  }

  /** Status the bot takes when it connects. Later, use `client.setStatus`. */
  status(status: Status): this {
    this.#status = status;
    return this;
  }

  /** Runs when someone writes the prefix followed by this name, such as !play. Capital letters do not matter. */
  command(name: string, run: Handler<[ctx: Context]>): this {
    this.#commands.set(name.toLowerCase(), run);
    return this;
  }

  /**
   * A command shown in the menu that opens when someone types "/". The bot sends its list to Nookup each time it connects.
   *
   *     bot.slash("play", "Plays a track", [Option.text("title", "Title or link")], async (ctx) => {
   *       await ctx.reply(`Playing ${ctx.text("title")}`);
   *     });
   */
  slash(name: string, description: string, run: Handler<[ctx: Interaction]>): this;
  slash(name: string, description: string, options: Option[], run: Handler<[ctx: Interaction]>): this;
  slash(name: string, description: string, ...rest: [Handler<[Interaction]>] | [Option[], Handler<[Interaction]>]): this {
    const [options, run] = rest.length === 1 ? [[], rest[0]] : rest;
    name = name.replace(/^\/+/, "").toLowerCase();
    this.#slash.set(name, { data: { name, description, options: options.map((o) => o.data) }, run });
    return this;
  }

  /** Runs when someone clicks a `Button` with this id, or with this id followed by ":" and anything else. */
  button(id: string, run: Handler<[ctx: Interaction]>): this {
    this.#buttons.set(id, run);
    return this;
  }

  /** Runs when someone fills in a `Modal` with this id, or with this id followed by ":" and anything else. */
  modal(id: string, run: Handler<[ctx: Interaction]>): this {
    this.#modals.set(id, run);
    return this;
  }

  /**
   * Runs for every message the bot receives that is not one of its commands.
   *
   * Without ReadAllMessages, that means messages starting with the prefix, mentions and replies to the bot.
   */
  onMessage(run: Handler<[ctx: Context]>): this {
    this.#messages.push(run);
    return this;
  }

  /** Runs when someone writes to the bot in private. It needs SendDirectMessages. */
  onDirectMessage(run: Handler<[ctx: DirectContext]>): this {
    this.#directs.push(run);
    return this;
  }

  /** Runs once the bot is connected, and again after each new connection. */
  onReady(run: Handler<[client: Client]>): this {
    this.#ready.push(run);
    return this;
  }

  /** Runs for everything that happens. */
  onEvent(run: Handler<[client: Client, event: BotEvent]>): this {
    this.#events.push({ only: null, run });
    return this;
  }

  /** Runs for one kind of event, such as "reaction.add". See `EventMap` for what each one gives. */
  event<K extends keyof EventMap>(name: K, run: Handler<[client: Client, event: BotEvent<K>]>): this {
    this.#events.push({ only: name, run });
    return this;
  }

  /** Receives the errors thrown by your functions. They are written to the console otherwise. */
  onError(run: (error: unknown) => unknown): this {
    this.#error = run;
    return this;
  }

  /**
   * Connects the bot and keeps it connected. Stops the program only if the bot can no longer work:
   * missing permission, wrong token, suspended bot, or the same bot started somewhere else.
   */
  run(): void {
    const stop = () => { void this.stop(); };
    process.once("SIGINT", stop).once("SIGTERM", stop);
    this.start().then(() => process.exit(0), (e) => {
      console.error(e instanceof NookupError ? `Error: ${e.message}` : e);
      process.exit(1);
    });
  }

  /** The same as `run`, inside a bigger program. It ends with `stop`, or throws the error that stopped the bot. */
  async start(): Promise<void> {
    if (!this.#declared) throw new ConfigError("Declare what your bot uses before bot.run(), for example: bot.permissions(Permission.SendMessages), then turn on the same permissions in the developer portal.");
    this.#halt = new AbortController();
    this.#wait = 1;
    const { signal } = this.#halt;
    const path = `/gateway?permissions=${this.#declared.join(",")}`;
    try {
      while (!signal.aborted) {
        try {
          await this.#listen(path, signal);
        } catch (e) {
          if (!(e instanceof NookupError) || isPermissionError(e) || e instanceof ConfigError || REFUSED.has(e.code ?? "")) throw e;
          if (e instanceof ApiError) this.#wait = Math.max(this.#wait, e.retryAfter ?? 0);
          log(`Disconnected: ${e.message} New attempt in ${Math.round(this.#wait)} s.`);
        }
        // Random delay: after an outage, all bots would come back at the same second.
        await sleep((this.#wait + Math.random()) * 1000, undefined, { signal }).catch(() => {});
        this.#wait = Math.min(this.#wait * 2, 60);
      }
      if (signal.reason instanceof NookupError) throw signal.reason;
    } finally {
      await Promise.all([...this.client.calls.values()].map((call) => call.leave()));
    }
  }

  /** Leaves the calls and disconnects the bot. */
  async stop(): Promise<void> {
    this.#halt.abort();
  }

  /** Returns when the bot is disconnected on purpose; throws otherwise. */
  async #listen(path: string, signal: AbortSignal): Promise<void> {
    const ws: WebSocket = await this.client.http.socket(path);
    const code = await new Promise<number>((resolve) => {
      const leave = () => {
        ws.close();
        setTimeout(() => ws.terminate(), 3000).unref();
      };
      ws.on("message", (data, binary) => {
        this.#wait = 1;
        if (!binary && !signal.aborted) this.#receive(data.toString());
      });
      ws.once("close", (code) => {
        signal.removeEventListener("abort", leave);
        resolve(code);
      });
      if (signal.aborted) leave();
      else signal.addEventListener("abort", leave, { once: true });
      ws.resume();
    });
    if (signal.aborted || code === PERMISSIONS_CHANGED) return;
    throw CLOSED[code] ? new ConfigError(CLOSED[code]) : new NetworkError("connection closed.");
  }

  #receive(text: string): void {
    try {
      const m = JSON.parse(text);
      if (typeof m?.event === "string") this.#dispatch(m.event, m.data ?? {});
    } catch (e) {
      log(`An event could not be read: ${messageOf(e)}`);
    }
  }

  /** Runs one of the bot's functions without waiting for it. */
  async #start<A extends unknown[]>(run: Handler<A>, ...args: A): Promise<void> {
    try {
      await run(...args);
    } catch (e) {
      if (isPermissionError(e)) return this.#halt.abort(e);
      try {
        if (this.#error) await this.#error(e);
        else console.error(e instanceof NookupError ? `[nookup] ${e.message}` : e);
      } catch (again) {
        console.error(again);
      }
    }
  }

  /** Runs the function, then tells the app to stop waiting if it gave no answer. */
  async #answer(run: Handler<[Interaction]>, ctx: Interaction): Promise<void> {
    let failed = true;
    try {
      await run(ctx);
      failed = false;
    } finally {
      // If this fails too, the app gives up by itself.
      if (!ctx.answered) await this.client.http.finishInteraction(ctx.groupId, ctx.id, failed).catch(() => {});
    }
  }

  async #greet(me: Me): Promise<void> {
    const { http } = this.client;
    if (this.#slash.size || me.commandCount) {
      await http.setCommands([...this.#slash.values()].map((c) => c.data)).catch((e) => {
        // A mistake in the code: better to stop than to run without commands.
        if (e.code === "invalid_commands") this.#halt.abort(e);
        else log(`The / commands could not be sent: ${messageOf(e)}`);
      });
    }
    if (this.#status && this.#status !== me.status) {
      await http.setStatus(this.#status).catch((e) => log(`The status could not be changed: ${messageOf(e)}`));
    }
  }

  #dispatch(name: string, d: any): void {
    const { client } = this;
    const event = readEvent(name, d);
    if (name === "ready") {
      const me = client.me = read(Me, d.bot);
      // Hosting panels wait for this line to show the bot as started.
      console.log(`[nookup] Connected as ${me.name} (@${me.username}), in ${me.groupCount} group(s).`);
      void this.#greet(me);
      for (const run of this.#ready) void this.#start(run, client);
    } else if (event.name === "message.create") {
      this.#dispatchMessage(event);
    } else if (event.name === "direct_message.create") {
      for (const run of this.#directs) void this.#start(run, new DirectContext(client, event.message));
    } else if (name === "command.use") {
      const known = this.#slash.get(d.command);
      if (known) void this.#start(() => this.#answer(known.run, new Interaction(client, d, d.command, d.options)));
    } else if (name === "button.click" || name === "modal.submit") {
      this.#dispatchClick(name === "button.click" ? "button" : "modal", d);
    }
    for (const { only, run } of this.#events) if (only === null || only === name) void this.#start(run, client, event);
  }

  #dispatchMessage({ message }: BotEvent<"message.create">): void {
    const { client } = this, prefix = client.me?.prefix;
    if (prefix && message.text.startsWith(prefix)) {
      const [, command = "", rest = ""] = /^\s*(\S*)([^]*)$/.exec(message.text.slice(prefix.length)) ?? [];
      const known = this.#commands.get(command.toLowerCase());
      if (known) return void this.#start(known, new Context(client, message, rest));
    }
    for (const run of this.#messages) void this.#start(run, new Context(client, message, message.text));
  }

  #dispatchClick(kind: "button" | "modal", d: any): void {
    const ctx = new Interaction(this.client, d, d[kind], d.values);
    const known = (kind === "button" ? this.#buttons : this.#modals).get(ctx.name);
    if (known) return void this.#start(() => this.#answer(known, ctx));
    if (this.#events.length) return;
    log(`Nothing answers the ${kind} "${ctx.name}". Add bot.${kind}("${ctx.name}", …) to your code.`);
    void this.client.http.finishInteraction(ctx.groupId, ctx.id, true).catch(() => {});
  }
}
