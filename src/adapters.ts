import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { CallableRequest, CallableResponse, Request, Response } from "firebase-functions/v2/https";
import type { AuthBlockingEvent } from "firebase-functions/v2/identity";
import type { Request as TaskRequest } from "firebase-functions/v2/tasks";
import { ok } from "neverthrow";
import { logContext } from "./context.js";
import { settle, toAppError } from "./core.js";
import { EventInFlight, EventTooOld, httpStatus, toHttpsError, Unauthenticated } from "./errors.js";
import type { IdempotencyStore } from "./idempotency.js";
import { type HandlerOptions, settings } from "./options.js";
import { isStandardSchema, parseInput, type SchemaInput, type SchemaOutput, type StandardSchemaV1 } from "./schema.js";
import type { Outcome, Settled } from "./types.js";

function splitArgs<F extends Function>(
  first: StandardSchemaV1 | F,
  second?: F | HandlerOptions,
  third?: HandlerOptions,
): [StandardSchemaV1 | undefined, F, HandlerOptions] {
  return typeof first === "function" && !isStandardSchema(first)
    ? [undefined, first, (second as HandlerOptions | undefined) ?? {}]
    : [first as StandardSchemaV1, second as F, third ?? {}];
}

/** An address as an X-Forwarded-For entry writes it, without a port or brackets; undefined if the entry is no address. */
function addressOf(entry: string): string | undefined {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(entry)?.[1]; // [2001:db8::1]:443
  const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(entry)?.[1]; // 203.0.113.9:4711
  const address = bracketed ?? withPort ?? entry;
  return isIP(address) === 0 ? undefined : address;
}

/**
 * The address of the client. Express's `req.ip` is the left-most `X-Forwarded-For` entry, because the Functions Framework
 * trusts every proxy, and that entry is whatever the client wrote: a client that changes it on every request escapes any
 * rule that counts per address. What can be trusted are the entries your own proxies added, on the right. With
 * `proxyHops` of them in front of the function, the client is the entry that many places from the right (Express's
 * `trust proxy` set to a number does the same). An entry that is no address gives none, never the one the client wrote.
 */
function clientAddress(req: Request | undefined): string | undefined {
  const header = req?.headers?.["x-forwarded-for"];
  const entries = (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return req?.ip; // no proxy said anything: the address of the connection
  const configured = settings.proxyHops;
  const hops = typeof configured === "number" && Number.isInteger(configured) && configured >= 1 ? configured : 1;
  return addressOf(entries[Math.max(0, entries.length - hops)] as string);
}

/** The address of the client, and the raw X-Forwarded-For next to it for whoever wants to read it differently. */
function requestActor(req: Request | undefined): Record<string, unknown> {
  return { ip: clientAddress(req), forwardedFor: req?.headers?.["x-forwarded-for"], userAgent: req?.headers?.["user-agent"] };
}

function callActor(request: CallableRequest): Record<string, unknown> {
  const token = request.auth?.token;
  return {
    uid: request.auth?.uid ?? null,
    signInProvider: token?.firebase?.sign_in_provider,
    authTime: typeof token?.auth_time === "number" ? new Date(token.auth_time * 1000).toISOString() : undefined,
    appId: request.app?.appId,
    // What App Check says about the call: a token it vouched for, none, or one that was used before (a replay).
    appCheck: request.app ? (request.app.alreadyConsumed ? "replayed" : "verified") : "missing",
    ...requestActor(request.rawRequest),
  };
}

/** The status of the response: 200 for a value, the error code's HTTP status for an error. */
const statusOf = (settled: Settled<unknown>) => (settled.ok ? 200 : httpStatus(settled.error.code));

export interface CallOptions extends HandlerOptions {
  /** Reject unauthenticated callers with `Unauthenticated` (logging `authz_fail`) before input validation, and narrow `request.auth`. */
  auth?: "required" | "optional";
}

type AuthedCallableRequest<D> = CallableRequest<D> & { auth: NonNullable<CallableRequest["auth"]> };

type CallHandler<T> = (request: CallableRequest<any>, response?: CallableResponse) => Outcome<T>;

/**
 * For `onCall`. Ok → returned to the client; Err → `HttpsError(code, publicMessage)`.
 * With a Standard Schema v1 schema (Zod, zod/mini, Valibot, ArkType, ...), `request.data` is parsed (and typed) before `fn` runs.
 * `response` is the streaming response of `onCall` (`response.sendChunk`).
 */
export function wrapCall<T>(
  fn: (request: AuthedCallableRequest<unknown>, response?: CallableResponse) => Outcome<T>,
  options: CallOptions & { auth: "required" },
): (request: CallableRequest, response?: CallableResponse) => Promise<T>;

export function wrapCall<T>(
  fn: (request: CallableRequest<unknown>, response?: CallableResponse) => Outcome<T>,
  options?: CallOptions,
): (request: CallableRequest, response?: CallableResponse) => Promise<T>;

export function wrapCall<S extends StandardSchemaV1, T>(
  schema: S,
  fn: (request: AuthedCallableRequest<SchemaOutput<S>>, response?: CallableResponse) => Outcome<T>,
  options: CallOptions & { auth: "required" },
): (request: CallableRequest<SchemaInput<S>>, response?: CallableResponse) => Promise<T>;

export function wrapCall<S extends StandardSchemaV1, T>(
  schema: S,
  fn: (request: CallableRequest<SchemaOutput<S>>, response?: CallableResponse) => Outcome<T>,
  options?: CallOptions,
): (request: CallableRequest<SchemaInput<S>>, response?: CallableResponse) => Promise<T>;

export function wrapCall<T>(schemaOrFn: StandardSchemaV1 | ((request: any, response?: CallableResponse) => Outcome<T>), second?: ((request: any, response?: CallableResponse) => Outcome<T>) | CallOptions, third?: CallOptions): (request: CallableRequest<any>, response?: CallableResponse) => Promise<T> {
  const [schema, fn, handler] = splitArgs(schemaOrFn, second, third) as [StandardSchemaV1 | undefined, CallHandler<T>, CallOptions];
  return async (request: CallableRequest, response?: CallableResponse): Promise<T> => {
    const settled = await settle(
      { authUid: request.auth?.uid ?? null },
      async () => {
        // A replayed token is recorded, not refused: refusing is your policy (or `enforceAppCheck`'s).
        if (request.app?.alreadyConsumed) {
          logContext.security("authn_token_reuse", { appId: request.app.appId }, { severity: "CRITICAL" });
        }
        // Check auth before schema validation so unauthenticated callers never learn schema details.
        if (handler.auth === "required" && !request.auth) {
          throw new Unauthenticated("Authentication required");
        }
        return fn(schema ? { ...request, data: await parseInput(schema, request.data) } : request, response);
      },
      callActor(request),
      handler,
      {},
      { method: request.rawRequest?.method ?? "POST", path: request.rawRequest?.path, status: statusOf },
    );
    if (settled.ok) return settled.value;
    throw toHttpsError(settled.error);
  };
}

export interface BlockingOptions extends HandlerOptions {
  /**
   * What to do when the policy itself breaks (a thrown exception, a timeout): false, the default, denies the sign-in;
   * true lets it through and logs the failure. A denial the policy returns on purpose is always honoured.
   */
  failOpen?: boolean;
}

/**
 * For the Identity Platform blocking triggers `beforeUserSignedIn` and `beforeUserCreated` (they need the project to be
 * upgraded to Firebase Authentication with Identity Platform). Every sign-in that gets through is recorded as the
 * audit event `authn_login_success` (a sign-up as `user_created`) with the address, user agent and sign-in method, and
 * a denial is logged as the security event `authn_login_fail` unless the error names its own. `fn` returns what
 * Firebase accepts (custom claims, `disabled`, ...) or an `AppError` to deny. Firebase gives these functions 7 seconds,
 * so the timeout guard defaults to 7. They run after the credentials were verified: a failed password never gets here.
 */
export function wrapBlocking<R = void>(fn: (event: AuthBlockingEvent) => Outcome<R>, options: BlockingOptions = {}) {
  const { failOpen = false, ...handler } = options;
  return async (event: AuthBlockingEvent): Promise<R | undefined> => {
    const signUp = /beforeCreate/.test(event.eventType ?? "");
    const method = event.eventType?.includes(":") ? event.eventType.slice(event.eventType.lastIndexOf(":") + 1) : undefined;
    const settled = await settle(
      { eventId: event.eventId, eventType: event.eventType },
      async () => {
        const result = await fn(event);
        if (result.isOk()) logContext.audit(signUp ? "user_created" : "authn_login_success");
        return result;
      },
      { uid: event.data?.uid ?? null, signInProvider: method, locale: event.locale, ip: event.ipAddress, userAgent: event.userAgent },
      { timeoutSeconds: 7, ...handler }, // the platform's limit, whatever the global timeout says
      { securityEvent: "authn_login_fail" },
    );
    if (settled.ok) return settled.value;
    if (failOpen && settled.error.severity !== "WARNING") return undefined;
    throw toHttpsError(settled.error);
  };
}

type RequestHandler<T> = (req: Request, res: Response) => Outcome<T>;

/**
 * For `onRequest`. Ok → 200 JSON (204 with no body for `undefined`); Err → callable-style `{ error: { status, message } }`.
 * With a Standard Schema v1 schema (Zod, zod/mini, Valibot, ArkType, ...), `req.body` is parsed (and typed) before `fn` runs.
 */
export function wrapRequest<T>(fn: RequestHandler<T>, options?: HandlerOptions): (req: Request, res: Response) => Promise<void>;

export function wrapRequest<S extends StandardSchemaV1, T>(
  schema: S,
  fn: (req: Request & { body: SchemaOutput<S> }, res: Response) => Outcome<T>,
  options?: HandlerOptions,
): (req: Request, res: Response) => Promise<void>;

export function wrapRequest<T>(schemaOrFn: StandardSchemaV1 | RequestHandler<T>, second?: RequestHandler<T> | HandlerOptions, third?: HandlerOptions) {
  const [schema, fn, handler] = splitArgs(schemaOrFn, second, third);
  return async (req: Request, res: Response): Promise<void> => {
    const settled = await settle(
      {},
      async () => {
        if (schema) req.body = await parseInput(schema, req.body);
        return fn(req, res);
      },
      requestActor(req),
      handler,
      {},
      {
        method: req.method,
        path: req.path,
        status: (settled) => (res.headersSent ? res.statusCode : settled.ok && settled.value === undefined ? 204 : statusOf(settled)), // a response the handler sent itself decides
      },
    );
    if (res.headersSent) return; // the handler already responded
    if (settled.ok) {
      if (settled.value === undefined) {
        res.status(204);
        if (typeof res.end === "function") res.end();
        else if (typeof res.send === "function") res.send("");
        return;
      }
      res.status(200).json(settled.value);
      return;
    }
    const error = toHttpsError(settled.error);
    res.status(error.httpErrorCode.status).json({ error: error.toJSON() });
  };
}

export interface EventOptions<E = unknown> extends HandlerOptions {
  /** Acknowledge (log as WARNING, skip `fn`) events whose CloudEvent `time` is older than this, so retries end. */
  maxEventAgeMs?: number;
  /** Skip events that were processed already. See `firestoreIdempotency`. */
  idempotency?: IdempotencyStore;
  /** Custom key for idempotency (e.g. a business id, or when an event has no `id`). Defaults to `event.id`, or `jobName:scheduleTime` for `onSchedule`. */
  idempotencyKey?: (event: E) => string | undefined;
  /** How long a claim blocks redeliveries. Defaults to the timeout plus 60 s (540 s without a configured timeout). */
  leaseMs?: number;
}

/** Shared claim/complete/release helper with a fencing token, used by `wrapEvent` and `wrapTask`. */
async function runWithIdempotency<T>(
  idempotency: IdempotencyStore,
  rawKey: string,
  leaseMs: number | undefined,
  handlerTimeout: number | undefined,
  runFn: () => Outcome<T> | Promise<Outcome<T>>,
): Promise<Outcome<T | undefined>> {
  const key = `${process.env.K_SERVICE ?? "fn"}:${rawKey.replaceAll("/", "_")}`;
  const lease = leaseMs ?? ((handlerTimeout ?? settings.timeoutSeconds ?? 540) * 1000 + 60_000);
  const token = randomUUID();
  const claim = await idempotency.claim(key, lease, token);
  if (claim === "done") {
    logContext.set({ duplicate: true });
    return ok(undefined);
  }
  if (claim === "in-flight") throw new EventInFlight(`Event ${rawKey} is being processed by another instance`);
  // From here on the claim is ours: keep it if the event is dealt with, give it back if a retry should run.
  const settleClaim = (done: boolean, error?: unknown) =>
    (done ? idempotency.complete(key, token) : idempotency.release(key, token)).catch((e) =>
      logContext.error(e, { step: done ? "idempotency.complete" : "idempotency.release", cause: error }),
    );
  try {
    const result = await runFn();
    await settleClaim(result.isOk() || !toAppError(result.error).retryable); // a plain Error counts as a thrown one: retryable
    return result;
  } catch (e) {
    await settleClaim(false, e);
    throw e;
  }
}

function defaultEventKey(id: unknown, jobName: unknown, scheduleTime: unknown): string | undefined {
  if (typeof id === "string" && id !== "") return id;
  if (typeof scheduleTime === "string" && scheduleTime !== "") {
    return typeof jobName === "string" && jobName !== "" ? `${jobName}:${scheduleTime}` : scheduleTime;
  }
  return undefined;
}

/**
 * For event triggers (Pub/Sub, Firestore, Scheduler, Storage, ...). A `retryable` error is rethrown so the trigger
 * retries it; anything else is acknowledged.
 * The event type is not inferred through generic triggers: annotate it, e.g. `(event: CloudEvent<MessagePublishedData>)`.
 */
export function wrapEvent<E>(fn: (event: E) => Outcome<unknown>, eventOptions: EventOptions<E> = {}) {
  const { maxEventAgeMs, idempotency, idempotencyKey, leaseMs, ...handler } = eventOptions;
  return async (event: E): Promise<void> => {
    const { id, type, time, jobName, scheduleTime } = (event ?? {}) as {
      id?: unknown;
      type?: unknown;
      time?: unknown;
      jobName?: unknown;
      scheduleTime?: unknown;
    };
    const ageMs = typeof time === "string" ? Date.now() - Date.parse(time) : 0;
    const rawKey = idempotency ? (idempotencyKey ? idempotencyKey(event) : defaultEventKey(id, jobName, scheduleTime)) : undefined;
    const settled = await settle(
      {
        eventId: id,
        eventType: type,
        ...(typeof jobName === "string" ? { jobName } : {}),
        ...(typeof scheduleTime === "string" ? { scheduleTime } : {}),
      },
      async () => {
        if (maxEventAgeMs !== undefined && ageMs > maxEventAgeMs) {
          throw new EventTooOld(`Event is ${ageMs} ms old`, { context: { eventTime: time, maxEventAgeMs } });
        }
        if (!idempotency || !rawKey) return fn(event);
        return runWithIdempotency(idempotency, rawKey, leaseMs, handler.timeoutSeconds, () => fn(event));
      },
      {},
      handler,
    );
    if (!settled.ok && settled.error.retryable) throw settled.error;
  };
}

export interface TaskOptions<T = unknown> extends HandlerOptions {
  /** Skip tasks that were processed already. See `firestoreIdempotency`. */
  idempotency?: IdempotencyStore;
  /** Custom key for idempotency (evaluated after schema validation when a schema is provided). Defaults to `request.id`. */
  idempotencyKey?: (request: TaskRequest<T>) => string | undefined;
  /** How long a claim blocks redeliveries. Defaults to the timeout plus 60 s (540 s without a configured timeout). */
  leaseMs?: number;
}

type TaskHandler<T> = (request: TaskRequest<any>) => Outcome<T>;

/**
 * For Cloud Tasks (`onTaskDispatched`). Records `taskId`, `queueName`, and `retryCount`.
 * A `retryable` error is rethrown as `HttpsError` so Cloud Tasks retries without Firebase logging a duplicate
 * `"Unhandled error"`. Non-retryable errors (including `InvalidInput`) are acknowledged.
 */
export function wrapTask<T>(
  fn: (request: TaskRequest<unknown>) => Outcome<T>,
  options?: TaskOptions<unknown>,
): (request: TaskRequest<unknown>) => Promise<void>;

export function wrapTask<S extends StandardSchemaV1, T>(
  schema: S,
  fn: (request: TaskRequest<SchemaOutput<S>>) => Outcome<T>,
  options?: TaskOptions<SchemaOutput<S>>,
): (request: TaskRequest<SchemaInput<S>>) => Promise<void>;

export function wrapTask<T>(
  schemaOrFn: StandardSchemaV1 | TaskHandler<T>,
  second?: TaskHandler<T> | TaskOptions<any>,
  third?: TaskOptions<any>,
) {
  const [schema, fn, taskOptions] = splitArgs(schemaOrFn, second, third) as [StandardSchemaV1 | undefined, TaskHandler<T>, TaskOptions<any>];
  const { idempotency, idempotencyKey, leaseMs, ...handler } = taskOptions;
  // Must stay a 1-arg function: Firebase's onDispatchHandler treats `length === 2` as the legacy `(data, context)` form.
  return async (request: TaskRequest<any>): Promise<void> => {
    const attrs: Record<string, unknown> = {
      taskId: request.id,
      queueName: request.queueName,
      retryCount: request.retryCount,
      ...(request.executionCount !== undefined ? { executionCount: request.executionCount } : {}),
      ...(request.scheduledTime !== undefined ? { scheduledTime: request.scheduledTime } : {}),
      ...(request.previousResponse !== undefined ? { previousResponse: request.previousResponse } : {}),
      ...(request.retryReason !== undefined ? { retryReason: request.retryReason } : {}),
    };
    const settled = await settle(
      attrs,
      async () => {
        if (!idempotency) {
          const parsed = schema ? { ...request, data: await parseInput(schema, request.data) } : request;
          return fn(parsed);
        }
        if (idempotencyKey) {
          const parsed = schema ? { ...request, data: await parseInput(schema, request.data) } : request;
          const rawKey = idempotencyKey(parsed);
          if (!rawKey) return fn(parsed);
          return runWithIdempotency(idempotency, rawKey, leaseMs, handler.timeoutSeconds, () => fn(parsed));
        }
        const rawKey = typeof request.id === "string" && request.id !== "" ? request.id : undefined;
        if (!rawKey) {
          const parsed = schema ? { ...request, data: await parseInput(schema, request.data) } : request;
          return fn(parsed);
        }
        return runWithIdempotency(idempotency, rawKey, leaseMs, handler.timeoutSeconds, async () => {
          const parsed = schema ? { ...request, data: await parseInput(schema, request.data) } : request;
          return fn(parsed);
        });
      },
      {},
      handler,
    );
    if (!settled.ok && settled.error.retryable) throw toHttpsError(settled.error);
  };
}
