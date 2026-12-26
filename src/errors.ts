import { Permission } from "./permissions.js";

const PERMISSION_CODES = new Set(["missing_permission", "missing_permissions", "missing_read_permission", "invalid_permissions", "verification_required"]);

/** Every error thrown by this module. */
export class NookupError extends Error {
  /** The code of an API error, for example "group_not_found". Null for the other errors. */
  readonly code: string | null = null;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Nookup refused the request. `code` is stable and listed in the documentation; `reason` explains it in English. */
export class ApiError extends NookupError {
  override readonly code: string;
  readonly reason: string;
  /** The HTTP status. */
  readonly status: number;
  /** Seconds to wait before a new attempt. */
  readonly retryAfter: number | null;
  readonly requestId: string | null;

  constructor(code: string, reason: string, status = 0, retryAfter: number | null = null, requestId: string | null = null) {
    super(`${reason} (${code}, HTTP ${status})${requestId ? ` [request ${requestId}]` : ""}`);
    this.code = code;
    this.reason = reason;
    this.status = status;
    this.retryAfter = retryAfter;
    this.requestId = requestId;
  }

  /** @internal */
  static read(status: number, body: any): ApiError {
    const e = body?.error;
    if (typeof e?.code !== "string") return new ApiError("unavailable", "Nookup is unavailable for now.", status);
    return new ApiError(e.code, String(e.message ?? ""), status, e.retry_after ?? null, e.request_id ?? null);
  }
}

/** Nookup could not be reached. */
export class NetworkError extends NookupError {
  constructor(reason: string) {
    super(`Nookup could not be reached: ${reason}`);
  }
}

/** Something is missing or wrong in the bot's setup, such as the token. */
export class ConfigError extends NookupError {}

/** A sound or a video could not be read or sent. */
export class MediaError extends NookupError {}

/** The call is over, or the bot has left it. */
export class CallClosed extends NookupError {
  constructor() {
    super("The call is over, or the bot has left it.");
  }
}

/** The room chief has not allowed this bot to manage the room. */
export class NotRoomManager extends NookupError {
  constructor() {
    super("The room chief has not allowed this bot to manage the room.");
  }
}

/** The code uses something it has not declared with `bot.permissions(...)`. */
export class MissingPermission extends NookupError {
  readonly permission: Permission;

  constructor(permission: Permission) {
    const name = Object.entries(Permission).find(([, value]) => value === permission)?.[0];
    super(`This bot uses the "${permission}" permission without declaring it. Add Permission.${name} to bot.permissions(...) in your code, and turn it on in the developer portal.`);
    this.permission = permission;
  }
}

/** A permission is missing, in the code or in the portal: the bot stops rather than work halfway. */
export function isPermissionError(e: unknown): boolean {
  return e instanceof MissingPermission || (e instanceof NookupError && PERMISSION_CODES.has(e.code ?? ""));
}
