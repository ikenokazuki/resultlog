import { InvalidInput } from "./errors.js";

/** A path segment object as some Standard Schema v1 libraries (e.g. Valibot) emit in issue paths. */
export interface StandardSchemaPathSegment {
  readonly key: PropertyKey;
}

/** One validation issue reported by a Standard Schema v1 validator. */
export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | StandardSchemaPathSegment> | undefined;
}

/** Result returned by a Standard Schema v1 `validate` call. */
export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> };

/** Minimal Standard Schema v1 interface (zero dependencies; works with Zod 4 / zod/mini / zod/compile / Zod 3.24+, Valibot, ArkType, etc.). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export type SchemaInput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["input"];
export type SchemaOutput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["output"];

interface LegacySafeParseSchema {
  safeParseAsync(value: unknown): Promise<{ success: true; data: unknown } | { success: false; error: { issues: ReadonlyArray<StandardSchemaIssue> } }>;
}

/** Callable validators (e.g. ArkType) are functions carrying `"~standard"`, so check this before treating an arg as a handler. */
export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return (typeof value === "object" || typeof value === "function") && value !== null && "~standard" in value;
}

function normalizePath(path: StandardSchemaIssue["path"]): (string | number)[] {
  if (!Array.isArray(path)) return [];
  return path.map((segment) => {
    const key = typeof segment === "object" && segment !== null && "key" in segment ? segment.key : segment;
    return typeof key === "number" ? key : String(key);
  });
}

function invalidInputFrom(rawIssues: ReadonlyArray<StandardSchemaIssue>): InvalidInput {
  const issues = rawIssues.map((issue) => ({ ...issue, path: normalizePath(issue.path) }));
  return new InvalidInput("Invalid input", { context: { issues }, details: { issues } });
}

/** Parses untrusted input with a Standard Schema v1 validator (or a legacy `safeParseAsync` schema); failures become WARNING-level `invalid-argument`. */
export async function parseInput<S extends StandardSchemaV1>(schema: S, value: unknown): Promise<SchemaOutput<S>> {
  if (isStandardSchema(schema)) {
    const result = await schema["~standard"].validate(value);
    if (result.issues) throw invalidInputFrom(result.issues);
    return result.value as SchemaOutput<S>;
  }
  const legacy = schema as unknown as Partial<LegacySafeParseSchema>;
  if (typeof legacy.safeParseAsync === "function") {
    const parsed = await legacy.safeParseAsync(value);
    if (parsed.success) return parsed.data as SchemaOutput<S>;
    throw invalidInputFrom(parsed.error.issues);
  }
  throw new TypeError("Schema must implement Standard Schema v1 (~standard.validate) or safeParseAsync");
}
