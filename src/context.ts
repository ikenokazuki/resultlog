import { Err, ResultAsync } from "neverthrow";
import { llm } from "./llm.js";
import { settings } from "./options.js";
import { emit } from "./output.js";
import { als, type Breadcrumb, hasActor, LABELS, type SpanStats, type Store } from "./state.js";

const MAX_CRUMBS = 50;
const MAX_SPANS = 30;

function recordSpan(store: Store, name: string, ms: number, errored: boolean): void {
  let stats: SpanStats | undefined = store.spans.get(name);
  if (!stats && store.spans.size < MAX_SPANS) {
    stats = { calls: 0, errors: 0, totalMs: 0, maxMs: 0 };
    store.spans.set(name, stats);
  }
  if (!stats) return;
  stats.calls++;
  if (errored) stats.errors++;
  stats.totalMs += ms;
  stats.maxMs = Math.max(stats.maxMs, ms);
}

function addCrumb(level: Breadcrumb["level"], message: string, data?: Record<string, unknown>): void {
  const crumbs = als.getStore()?.crumbs;
  if (crumbs && crumbs.push({ timestamp: new Date().toISOString(), level, message, data }) > MAX_CRUMBS) {
    crumbs.shift();
  }
}

export const logContext = {
  /**
   * Aborts when the timeout guard is about to cut the invocation off. Pass it to fetch and SDK calls so they stop
   * too. Undefined outside a wrapped handler.
   */
  get signal(): AbortSignal | undefined {
    return als.getStore()?.signal;
  },
  /**
   * Records an LLM call: tokens, model and finish reason are read from the response, whatever SDK it came from. Pass
   * numbers as the second argument for anything it can't read. Given a stream, it returns the same chunks and also
   * records the time to the first one and whether the stream was cut short. No-op outside a wrapped handler.
   */
  llm,
  /**
   * Times a sync, Promise, Result, or ResultAsync operation and folds it into the entry's `spans` summary without
   * emitting an extra log line. Passes the return value through (preserving ResultAsync chains).
   */
  span<T>(name: string, fn: () => T): T {
    const store = als.getStore();
    if (!store) return fn();
    const start = performance.now();
    let result: T;
    try {
      result = fn();
    } catch (e) {
      recordSpan(store, name, performance.now() - start, true);
      throw e;
    }
    if (result instanceof ResultAsync) {
      return new ResultAsync(
        Promise.resolve(result).then(
          (r) => {
            recordSpan(store, name, performance.now() - start, r.isErr());
            return r;
          },
          (e) => {
            recordSpan(store, name, performance.now() - start, true);
            throw e;
          },
        ),
      ) as T;
    }
    if (typeof result === "object" && result !== null && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
      return Promise.resolve(result).then(
        (v) => {
          recordSpan(store, name, performance.now() - start, v instanceof Err);
          return v;
        },
        (e) => {
          recordSpan(store, name, performance.now() - start, true);
          throw e;
        },
      ) as T;
    }
    recordSpan(store, name, performance.now() - start, result instanceof Err);
    return result;
  },
  /** Adds attributes to this invocation's single log entry. No-op outside a wrapped handler. */
  set(attrs: Record<string, unknown>): void {
    const store = als.getStore();
    if (store) Object.assign(store.attrs, attrs);
  },
  /** Buffers a breadcrumb that is logged only if the invocation fails. No-op outside a wrapped handler. */
  debug(message: string, data?: Record<string, unknown>): void {
    addCrumb("DEBUG", message, data);
  },
  /** Records an error you recovered from under `handledErrors`; the invocation still succeeds. No-op outside a wrapped handler. */
  error(error: unknown, data?: Record<string, unknown>): void {
    const store = als.getStore();
    if (store) ((store.attrs.handledErrors ??= []) as unknown[]).push({ ...data, error });
  },
  /** Adds to who made the request, e.g. a uid you verified yourself in `onRequest`. No-op outside a wrapped handler. */
  setActor(fields: Record<string, unknown>): void {
    const store = als.getStore();
    if (store) Object.assign(store.actor, fields);
  },
  /**
   * Writes an audit entry (NOTICE) immediately, even outside a wrapped handler. The invocation's final entry lists
   * it again with the outcome. Prefer OWASP Logging Vocabulary names such as "authz_change" or "sensitive_read".
   */
  audit(event: string, data?: Record<string, unknown>): void {
    const store = als.getStore();
    store?.auditEvents.push(event);
    addCrumb("NOTICE", event, data);
    emit(
      "NOTICE",
      event,
      { ...settings.defaultAttrs, ...store?.attrs, ...data, auditEvent: event, ...actorOf(store) },
      { [LABELS]: { audit: "true" } },
    );
  },
  /**
   * Records a security event (an OWASP Logging Vocabulary name such as "sensitive_read", "authz_fail" or
   * "malicious_direct_reference") at once, with the actor and the label `security`, even outside a wrapped handler.
   * It is for places where nothing fails but something deserves a trail. To answer a request with a harmless error
   * and still record it, declare `securityEvent` on the error instead: record an event one way or the other, not
   * both. The invocation's final entry lists it under `securityEvents`.
   */
  security(
    event: string,
    data?: Record<string, unknown>,
    options: { severity?: "NOTICE" | "WARNING" | "ERROR" | "CRITICAL" } = {},
  ): void {
    const store = als.getStore();
    store?.securityEvents.push(event);
    addCrumb("NOTICE", event, data);
    emit(
      options.severity ?? "WARNING",
      event,
      { ...settings.defaultAttrs, ...store?.attrs, ...data, securityEvent: event, ...actorOf(store) },
      { [LABELS]: { security: event } },
    );
  },
};

const actorOf = (store: { actor: Record<string, unknown> } | undefined) => (store && hasActor(store.actor) ? { actor: store.actor } : {});
