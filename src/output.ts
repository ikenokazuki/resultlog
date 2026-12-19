import { type LogSeverity, write } from "firebase-functions/logger";
import { settings } from "./options.js";

const SECRET_KEY = /password|secret|token|authorization|cookie|api[-_]?key/i;

// Token counts (prompt_tokens, inputTokens, promptTokenCount, ...) measure usage; they are not secrets.
const TOKEN_COUNT_KEY = /tokens$|token_?count$/i;

const TOKEN_DETAILS_KEY = /tokens_?details$/i;

function matchesCustomSecretKey(key: string): boolean {
  if (settings.secretKeys.length === 0) return false;
  const lower = key.toLowerCase();
  return settings.secretKeys.some((rule) => (typeof rule === "string" ? lower === rule : rule.test(key)));
}

function isSecretKey(key: string, value: unknown): boolean {
  if (matchesCustomSecretKey(key)) return true;
  if (!SECRET_KEY.test(key)) return false;
  if (typeof value === "number" && TOKEN_COUNT_KEY.test(key)) return false;
  if (typeof value === "object" && value !== null && TOKEN_DETAILS_KEY.test(key)) return false; // its own keys are judged on their own
  return true;
}

// Secrets that turn up inside values and messages, whatever the key is called.
const SECRET_PATTERNS: [RegExp, string | ((match: string) => string)][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED:private-key]"],
  [/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g, "[REDACTED:jwt]"],
  [/\b(Bearer)\s+[\w.~+/=-]{16,}/gi, "$1 [REDACTED]"],
  [
    /\b(?:[sr]k_(?:live|test)_|whsec_)[A-Za-z0-9]{8,}|\bsk-[\w-]{20,}|\bAIza[\w-]{35}|\bAKIA[0-9A-Z]{16}|\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_\w{22,}|\bxox[abprs]-[\w-]{10,}/g,
    "[REDACTED:key]",
  ],
  [/([?&](?:access_token|id_token|refresh_token|token|api_key|apikey|key|secret|signature|sig|password)=)[^&\s"']+/gi, "$1[REDACTED]"],
  [/\b\d(?:[ -]?\d){12,18}\b/g, (match) => (isCardNumber(match) ? "[REDACTED:card]" : match)],
];

// Visa, Mastercard, Amex, Discover and JCB. A prefix and the Luhn check keep timestamps and ids from matching.
const CARD_NUMBER = /^(?:4\d{12}(?:\d{3}){0,2}|5[1-5]\d{14}|2(?:2[2-9]\d|[3-6]\d\d|7[01]\d|720)\d{12}|3[47]\d{13}|6(?:011|5\d\d|4[4-9]\d)\d{12}|35(?:2[89]|[3-8]\d)\d{12})$/;

const SCAN_LIMIT = 100_000;

function isCardNumber(text: string): boolean {
  const digits = text.replace(/[ -]/g, "");
  if (!CARD_NUMBER.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1 && (digit *= 2) > 9) digit -= 9;
    sum += digit;
  }
  return sum % 10 === 0;
}

function redactString(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement as string);
  for (const pattern of settings.secretPatterns) out = out.replace(pattern, "[REDACTED:custom]");
  return out;
}

const MAX_DEPTH = 5;

const MAX_STRING = 2000;

const MAX_ARRAY = 100;

const MAX_ENTRY_BYTES = 100_000; // Cloud Logging rejects entries over 256 KB

export const REPORTED_ERROR_EVENT = "type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent";

// What an oversized entry keeps: enough to find and investigate the invocation.
const KEY_FIELDS = [
  "authUid",
  "eventId",
  "eventType",
  "taskId",
  "queueName",
  "retryCount",
  "actor",
  "auditEvent",
  "auditEvents",
  "securityEvent",
  "securityEvents",
  "errorName",
  "errorCode",
  "fingerprint",
  "publicMessage",
  "retryable",
  "duplicate",
  "retries",
  "provider",
  "upstream",
  "durationMs",
  "sampleRate",
  "external",
  "spans",
  "llm",
  "coldStart",
  "httpRequest",
  "context",
];

function hasToJSON(value: object): value is { toJSON(): unknown } {
  try {
    return typeof (value as { toJSON?: unknown }).toJSON === "function";
  } catch {
    return false;
  }
}

/**
 * A request or a response that an error carries (axios's `config`, gaxios's `config` and `response`, ...) says which
 * call failed, and also everything that was sent: keys and personal data in the body, which redaction by key name
 * can't reach inside a string, secrets in headers it doesn't know, and in the URL's path or query. What carries
 * headers is such a thing, whatever it is called; only its method, host and status are written.
 */
function withoutExchange(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("headers" in value)) return value;
  const { status, config } = value as { status?: unknown; config?: unknown };
  const request = (typeof config === "object" && config !== null ? config : value) as Record<string, unknown>;
  return {
    status: typeof status === "number" ? status : undefined,
    method: typeof request.method === "string" ? request.method : undefined,
    host: hostOf(request.url) ?? hostOf(request.baseURL),
  };
}

/** The host of an absolute URL (a string or a URL). Never the path or the query, which can hold secrets. */
function hostOf(url: unknown): string | undefined {
  try {
    return url === undefined ? undefined : new URL(String(url)).host || undefined;
  } catch {
    return undefined; // a relative path
  }
}

function safeRead(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return "[Unserializable]";
  }
}

/**
 * An Error as plain fields. Its message, stack and cause are not enumerable, and `toJSON` (axios, HttpsError) is far
 * smaller than the own fields. `stack: false` leaves the stack out, for an error whose stack the entry already holds.
 */
export function errorFields(error: Error, { stack = true }: { stack?: boolean } = {}): Record<string, unknown> {
  const name = safeRead(error as unknown as Record<string, unknown>, "name");
  const message = safeRead(error as unknown as Record<string, unknown>, "message");
  const errorStack = safeRead(error as unknown as Record<string, unknown>, "stack");
  const cause = safeRead(error as unknown as Record<string, unknown>, "cause");
  let source: unknown = error;
  if (hasToJSON(error)) {
    try {
      source = error.toJSON();
    } catch {
      source = error;
    }
  }
  const out: Record<string, unknown> = {};
  if (typeof source === "object" && source !== null) {
    try {
      for (const key of Object.keys(source)) out[key] = safeRead(source as Record<string, unknown>, key);
    } catch {
      // Keep the core error fields even when enumeration throws.
    }
  }
  Object.assign(out, { name, message, stack: errorStack, cause });
  for (const [key, value] of Object.entries(out)) {
    try {
      out[key] = withoutExchange(value);
    } catch {
      out[key] = "[Unserializable]";
    }
  }
  if (!stack) delete out.stack; // toJSON may carry it as well
  return out;
}

function sanitize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "bigint") return value.toString(); // JSON.stringify throws on bigint
  if (typeof value === "string") {
    const text = redactString(value.length > SCAN_LIMIT ? value.slice(0, SCAN_LIMIT) : value); // redact before cutting
    return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}…[+${value.length - MAX_STRING} chars]` : text;
  }
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[Circular]";
  if (depth > MAX_DEPTH) return "[Truncated]";
  seen.add(value);
  try {
    if (value instanceof Error) return sanitize(errorFields(value), depth + 1, seen);
    if (hasToJSON(value)) {
      let json: unknown;
      try {
        json = value.toJSON();
      } catch {
        return "[Unserializable]";
      }
      return sanitize(json, depth + 1, seen); // Date, Timestamp, Buffer, ...
    }
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY).map((v) => sanitize(v, depth + 1, seen));
      return value.length > MAX_ARRAY ? [...items, `[…${value.length - MAX_ARRAY} more]`] : items;
    }
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return "[Unserializable]";
    }
    return Object.fromEntries(
      keys.map((k) => {
        try {
          const v = (value as Record<string, unknown>)[k];
          return [k, isSecretKey(k, v) ? "[REDACTED]" : sanitize(v, depth + 1, seen)];
        } catch {
          return [k, "[Unserializable]"];
        }
      }),
    );
  } finally {
    seen.delete(value);
  }
}

/** One log entry, as written. Besides `severity` and `message` it has whatever the invocation gathered. */
export interface LogEntry {
  severity: LogSeverity;
  message: string;
  [field: string]: unknown;
}

/** Delivers an entry. Logging must never break the code being logged, so a failure here is swallowed. */
function deliver(entry: LogEntry): void {
  try {
    (settings.sink ?? write)(entry);
  } catch {}
}

export function emit(severity: LogSeverity, rawMessage: string, payload: object, extra: object = {}): void {
  const bounded =
    rawMessage.length > SCAN_LIMIT ? `${rawMessage.slice(0, SCAN_LIMIT)}…[+${rawMessage.length - SCAN_LIMIT} chars]` : rawMessage;
  let message = "[Unserializable]";
  try {
    message = redactString(bounded);
    const entry: LogEntry = { ...(sanitize(payload) as Record<string, unknown>), ...extra, severity, message };
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (bytes <= MAX_ENTRY_BYTES) return deliver(entry);
    const kept = Object.fromEntries(KEY_FIELDS.filter((k) => k in entry).map((k) => [k, entry[k]]));
    deliver({ ...kept, ...extra, severity, message: message.slice(0, MAX_STRING), truncatedBytes: bytes });
  } catch (e) {
    deliver({ ...extra, severity, message: message.slice(0, MAX_STRING), loggingError: e instanceof Error ? e.message : String(e) });
  }
}
