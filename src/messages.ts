/** What a bot writes: embeds, buttons, polls, files, windows to fill in, and the options of / commands. */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { ConfigError } from "./errors.js";

type Json = Record<string, unknown>;

function clean(o: Json): Json {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
}

export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface EmbedData {
  title?: string | null;
  description?: string | null;
  /** Color of the side line, for example 0x6C00FF or "#6c00ff". */
  color?: number | string | null;
  /** Opened by a click on the title. */
  url?: string | null;
  /** Large picture. */
  image?: string | null;
  /** Small picture on the right. */
  thumbnail?: string | null;
  author?: string | null;
  authorIcon?: string | null;
  authorUrl?: string | null;
  footer?: string | null;
  footerIcon?: string | null;
  /** A date in the footer, in milliseconds since 1970. */
  timestamp?: number | Date | null;
  fields?: EmbedField[];
}

/**
 * A framed block in a message. The description and the fields accept Markdown.
 *
 *     new Embed({ title: "Friday party", description: "Everyone is **welcome**.", color: 0x6C00FF }).field("Time", "8 pm", { inline: true })
 *
 * Pictures are public https:// addresses. A message holds 5 embeds and 6,000 characters in them.
 */
export class Embed {
  title: string | null;
  description: string | null;
  color: number | string | null;
  url: string | null;
  image: string | null;
  thumbnail: string | null;
  author: string | null;
  authorIcon: string | null;
  authorUrl: string | null;
  footer: string | null;
  footerIcon: string | null;
  timestamp: number | Date | null;
  fields: EmbedField[];

  constructor(data: EmbedData = {}) {
    this.title = data.title ?? null;
    this.description = data.description ?? null;
    this.color = data.color ?? null;
    this.url = data.url ?? null;
    this.image = data.image ?? null;
    this.thumbnail = data.thumbnail ?? null;
    this.author = data.author ?? null;
    this.authorIcon = data.authorIcon ?? null;
    this.authorUrl = data.authorUrl ?? null;
    this.footer = data.footer ?? null;
    this.footerIcon = data.footerIcon ?? null;
    this.timestamp = data.timestamp ?? null;
    this.fields = [...(data.fields ?? [])];
  }

  /** Adds a field (25 at most). Inline ones are placed next to each other. */
  field(name: string, value: string, options: { inline?: boolean } = {}): this {
    this.fields.push({ name, value, inline: options.inline ?? false });
    return this;
  }

  /** Shows the current date in the footer. */
  now(): this {
    this.timestamp = Date.now();
    return this;
  }

  /** @internal */
  json(): Json {
    const { title, url, description, image, thumbnail, color, timestamp } = this;
    return clean({
      title, url, description, image, thumbnail,
      timestamp: timestamp instanceof Date ? timestamp.getTime() : timestamp,
      color: typeof color === "number" ? `#${(color & 0xffffff).toString(16).padStart(6, "0")}` : color,
      author: this.author !== null || this.authorIcon || this.authorUrl ? clean({ name: this.author ?? "", icon: this.authorIcon, url: this.authorUrl }) : null,
      footer: this.footer !== null || this.footerIcon ? clean({ text: this.footer ?? "", icon: this.footerIcon }) : null,
      fields: this.fields.length ? this.fields : null,
    });
  }

  /** @internal */
  static read(d: any): Embed {
    return new Embed({ ...d, author: d.author?.name, authorIcon: d.author?.icon, authorUrl: d.author?.url, footer: d.footer?.text, footerIcon: d.footer?.icon, fields: d.fields ?? [] });
  }
}

export type ButtonStyle = "primary" | "secondary" | "success" | "danger";

export interface ButtonOptions {
  /** "primary" by default, "secondary" (grey), "success" (green) or "danger" (red). */
  style?: ButtonStyle;
  emoji?: string;
  /** Visible, but nobody can click on it. */
  disabled?: boolean;
}

/**
 * A button under a message. A click runs the function given to `bot.button`.
 *
 * Whatever follows a ":" in the id is yours: `new Button("vote:12", "Vote")` runs `bot.button("vote", …)` with `ctx.arg` equal to "12".
 * Old buttons keep working after a restart, since the id is all the bot needs.
 */
export class Button {
  id: string | null;
  label: string;
  style: ButtonStyle | null;
  emoji: string;
  disabled: boolean;
  url: string | null = null;

  constructor(id: string, label: string, options: ButtonOptions = {}) {
    this.id = id;
    this.label = label;
    this.style = options.style ?? "primary";
    this.emoji = options.emoji ?? "";
    this.disabled = options.disabled ?? false;
  }

  /** A button that opens an address. The bot does not know who clicks on it. */
  static link(url: string, label: string, options: { emoji?: string } = {}): Button {
    return Button.read({ url, label, emoji: options.emoji });
  }

  /** @internal */
  json(): Json {
    return clean({ id: this.id, url: this.url, label: this.label, emoji: this.emoji, style: this.url ? null : this.style, disabled: this.disabled });
  }

  /** @internal */
  static read(d: any): Button {
    const b = new Button("", d.label ?? "", { emoji: d.emoji ?? "", disabled: d.disabled === true });
    b.id = d.id ?? null;
    b.style = d.style ?? null;
    b.url = d.url ?? null;
    return b;
  }
}

/** A file to send: `new File("cat.png")` from the disk, or `new File("notes.txt", "…")` made by the bot. 50 MB each, 10 at most. */
export class File {
  readonly name: string;
  #path: string | null;
  #content: Uint8Array;

  constructor(name: string, content?: string | Uint8Array) {
    this.name = basename(name) || "file";
    this.#path = content === undefined ? name : null;
    this.#content = typeof content === "string" ? Buffer.from(content) : content ?? new Uint8Array();
  }

  /** @internal */
  async bytes(): Promise<Uint8Array> {
    return this.#path === null ? this.#content : readFile(this.#path);
  }
}

/**
 * A poll to send, open for a day unless told otherwise.
 *
 *     await ctx.send(new NewPoll("Movie night?", ["Friday", "Saturday"], { duration: NewPoll.ThreeDays }))
 */
export class NewPoll {
  static readonly OneMinute = 60;
  static readonly OneHour = 3600;
  static readonly FourHours = 14400;
  static readonly EightHours = 28800;
  static readonly OneDay = 86400;
  static readonly ThreeDays = 259200;
  static readonly OneWeek = 604800;

  question: string;
  options: string[];
  multiple: boolean;
  duration: number;

  /** `multiple` lets each person choose several options. `duration` is in seconds: only the durations of this class are accepted. */
  constructor(question: string, options: string[], settings: { multiple?: boolean; duration?: number } = {}) {
    this.question = question;
    this.options = [...options];
    this.multiple = settings.multiple ?? false;
    this.duration = settings.duration ?? NewPoll.OneDay;
  }

  /** @internal */
  json(): Json {
    return { question: this.question, options: this.options, multiple: this.multiple, duration: this.duration };
  }
}

/** A text, an embed or a poll. Null for a message that only holds what is in the options. */
export type Content = string | Embed | NewPoll | null;

export interface EditOptions {
  embeds?: Embed[];
  buttons?: Button[];
}

export interface FileOptions {
  /** Paths, or `File` objects. */
  files?: (File | string)[];
}

export interface ReplyOptions extends EditOptions, FileOptions {}

export interface SendOptions extends ReplyOptions {
  /** Id of the message to answer. */
  replyTo?: string;
}

/** The arguments of send, reply, edit... gathered once. */
export class Draft {
  text = "";
  poll: NewPoll | null = null;
  embeds: Embed[];
  buttons: Button[];
  files: File[];
  replyTo: string | null;

  constructor(content: Content | undefined, options: SendOptions = {}) {
    this.embeds = [...(options.embeds ?? [])];
    this.buttons = [...(options.buttons ?? [])];
    this.files = (options.files ?? []).map((f) => (f instanceof File ? f : new File(f)));
    this.replyTo = options.replyTo ?? null;
    if (content instanceof Embed) this.embeds.unshift(content);
    else if (content instanceof NewPoll) this.poll = content;
    else if (typeof content === "object" && content !== null) throw new ConfigError("The first argument is a text, an Embed or a NewPoll. Embeds, buttons and files go in the second one: ctx.send(\"Hi\", { files: [\"cat.png\"] }).");
    else this.text = String(content ?? "");
  }

  json(): Json {
    return { text: this.text, embeds: this.embeds.map((e) => e.json()), buttons: this.buttons.map((b) => b.json()) };
  }
}

export interface OptionSettings {
  /** True by default. Required options come first. */
  required?: boolean;
}

/** An option of a / command. Read them with `ctx.text`, `ctx.integer`, `ctx.number`, `ctx.boolean` and `ctx.member`. */
export class Option {
  /** @internal */
  readonly data: Json;

  private constructor(type: string, name: string, description: string, settings: OptionSettings = {}, choices?: string[]) {
    this.data = clean({ name: name.toLowerCase(), description, type, required: settings.required ?? true, choices: choices?.map(String) });
  }

  static text(name: string, description: string, settings?: OptionSettings): Option {
    return new Option("text", name, description, settings);
  }

  static integer(name: string, description: string, settings?: OptionSettings): Option {
    return new Option("integer", name, description, settings);
  }

  /** With or without decimals. */
  static number(name: string, description: string, settings?: OptionSettings): Option {
    return new Option("number", name, description, settings);
  }

  static boolean(name: string, description: string, settings?: OptionSettings): Option {
    return new Option("boolean", name, description, settings);
  }

  static member(name: string, description: string, settings?: OptionSettings): Option {
    return new Option("user", name, description, settings);
  }

  /** One text among a list. Read it with `ctx.text`. */
  static choice(name: string, description: string, choices: string[], settings?: OptionSettings): Option {
    return new Option("choice", name, description, settings, choices);
  }
}

export interface FieldSettings {
  /** True by default. */
  required?: boolean;
  /** Shown with the field. */
  help?: string;
}

export interface TextFieldSettings extends FieldSettings {
  placeholder?: string;
  /** Text already written when the window opens. */
  value?: string;
}

/** A field of a `Modal`. */
export class Field {
  /** @internal */
  readonly data: Json;

  private constructor(type: string, name: string, label: string, settings: TextFieldSettings = {}, choices?: string[]) {
    this.data = clean({
      name: name.toLowerCase(), label, type, required: settings.required ?? true, choices: choices?.map(String),
      placeholder: settings.placeholder, value: settings.value, description: settings.help,
    });
  }

  /** One line of text. */
  static text(name: string, label: string, settings?: TextFieldSettings): Field {
    return new Field("text", name, label, settings);
  }

  /** Several lines of text, 2,000 characters at most. Read it with `ctx.text`. */
  static longText(name: string, label: string, settings?: TextFieldSettings): Field {
    return new Field("long_text", name, label, settings);
  }

  static integer(name: string, label: string, settings?: FieldSettings): Field {
    return new Field("integer", name, label, settings);
  }

  static number(name: string, label: string, settings?: FieldSettings): Field {
    return new Field("number", name, label, settings);
  }

  static boolean(name: string, label: string, settings?: FieldSettings): Field {
    return new Field("boolean", name, label, settings);
  }

  static member(name: string, label: string, settings?: FieldSettings): Field {
    return new Field("user", name, label, settings);
  }

  /** One text among a list. Read it with `ctx.text`. */
  static choice(name: string, label: string, choices: string[], settings?: FieldSettings): Field {
    return new Field("choice", name, label, settings, choices);
  }
}

/**
 * A window to fill in, opened with `ctx.openModal`. What the person writes goes to `bot.modal`.
 *
 *     new Modal("review", "Your review", [Field.integer("stars", "Stars, from 1 to 5"), Field.longText("why", "Why?", { required: false })])
 *
 * 10 fields at most. `intro` is a text above them, `submit` the text of the button.
 */
export class Modal {
  id: string;
  title: string;
  fields: Field[];
  intro: string | null;
  submit: string | null;

  constructor(id: string, title: string, fields: Field[], options: { intro?: string; submit?: string } = {}) {
    this.id = id;
    this.title = title;
    this.fields = fields;
    this.intro = options.intro ?? null;
    this.submit = options.submit ?? null;
  }

  /** @internal */
  json(): Json {
    return clean({ id: this.id, title: this.title, text: this.intro, submit: this.submit, fields: this.fields.map((f) => f.data) });
  }
}
