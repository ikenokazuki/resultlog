import type { LlmCall } from "./llm.js";
import type { LogEntry } from "./output.js";

export interface LogOptions {
  /** Share (0–1) of successful invocations that are logged. Failures, slow runs, audits, handled errors, retries, duplicates and cold starts are always kept. */
  successSampleRate?: number;
  /** Successful invocations at least this slow (ms) are always logged. */
  slowMs?: number;
  /**
   * Your functions' timeout in seconds, as given to `setGlobalOptions`. The platform doesn't expose it, so say it
   * here to turn the timeout guard on. A handler's own `timeoutSeconds` overrides it.
   */
  timeoutSeconds?: number;
  /** The guard steps in this long (ms) before the timeout, leaving time to write the entry and to answer. Default 1000. */
  timeoutMarginMs?: number;
  /** Summarize outgoing HTTP calls per host in each entry. Default true. */
  recordExternalCalls?: boolean;
  /** Further secret patterns to redact, on top of the built-in ones. */
  secretPatterns?: RegExp[];
  /**
   * Further key names (case-insensitive exact match) or regexes to redact as `"[REDACTED]"`, on top of the built-in
   * secret keys. Matches take precedence over token-count exemptions.
   */
  secretKeys?: (string | RegExp)[];
  /**
   * Attributes attached to every entry by default (e.g. `{ release: process.env.K_REVISION }`). Invocation attributes
   * and `logContext.set()` override them.
   */
  defaultAttrs?: Record<string, unknown>;
  /**
   * Prices one LLM call, in whatever unit you like, for `llm.cost` in the entry. resultlog ships no price list: prices
   * change, and yours may differ. Return undefined for a call you can't price.
   */
  price?: (call: LlmCall) => number | undefined;
  /**
   * Which entries carry the actor (who made the request: uid, address, user agent, App Check state). "security"
   * (the default) puts it on audit and security entries only, which keeps ordinary entries small and personal data
   * out of them. "all" puts it on every entry, so that a digest can see one account used from many addresses, or one
   * address across many accounts, in ordinary traffic. It adds about 100 to 250 bytes to each entry.
   */
  actor?: "security" | "all";
  /**
   * How many proxies sit between the client and your function, counting the one that connects to it. Google's front end
   * is one, and that is the default. `actor.ip` is the address that many places from the right in `X-Forwarded-For`:
   * Express's `req.ip` is the left-most entry, which is whatever the client wrote, and a client that changes it on every
   * request escapes any rule that counts per address. The meaning is that of Express's `trust proxy` set to a number.
   * Behind Firebase Hosting or another CDN there are more: set it to the number of entries from the client's address to
   * the end of a real entry's `forwardedFor`, the client's own included.
   */
  proxyHops?: number;
  /**
   * Receives every entry instead of the platform logger: to capture entries in a test (see `captureLogs` in
   * `resultlog/testing`), or to write them somewhere else. A sink that throws is ignored.
   */
  sink?: (entry: LogEntry) => void;
}

/** Per-handler timeout settings. They override the ones from `configure`. */
export interface HandlerOptions {
  timeoutSeconds?: number;
  timeoutMarginMs?: number;
}

export const settings = {
  successSampleRate: 1,
  slowMs: 1000,
  timeoutSeconds: undefined as number | undefined,
  timeoutMarginMs: 1000,
  recordExternalCalls: true,
  price: undefined as LogOptions["price"],
  /** `LogOptions.secretPatterns`, compiled to global regular expressions. */
  secretPatterns: [] as RegExp[],
  /** `LogOptions.secretKeys`, strings lowercased and regexes stripped of stateful flags (`g`/`y`). */
  secretKeys: [] as (string | RegExp)[],
  defaultAttrs: undefined as Record<string, unknown> | undefined,
  sink: undefined as LogOptions["sink"],
  actor: "security" as "security" | "all",
  proxyHops: 1 as number | undefined,
};

/** Sets process-wide logging options. Call it once when the module loads. */
export function configure({ secretPatterns, secretKeys, ...rest }: LogOptions): void {
  Object.assign(settings, rest);
  if (secretPatterns) settings.secretPatterns = secretPatterns.map((p) => (p.global ? p : new RegExp(p.source, `${p.flags}g`)));
  if (secretKeys) {
    settings.secretKeys = secretKeys.map((key) =>
      typeof key === "string" ? key.toLowerCase() : new RegExp(key.source, key.flags.replace(/[gy]/g, "")),
    );
  }
}
