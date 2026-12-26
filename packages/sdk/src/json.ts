import { AgentkitError, type ErrorCode } from "./errors.ts";

type Dropped = undefined | symbol | ((...args: never[]) => unknown);
type Flat<T> = { [K in keyof T]: T[K] } & {};
// The type a value has once it is stored as JSON and read back, as workflow steps, tool calls
// and workflow outputs are: a Date becomes its ISO string, and an object field that is undefined
// or a function goes away. Values the store refuses, such as a BigInt or a Map, become never.
export type Jsonify<T> = unknown extends T
    ? T
    : T extends string | number | boolean | null
      ? T
      : T extends bigint | Dropped
        ? never
        : T extends { toJSON(): infer J }
          ? Jsonify<J>
          : T extends ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>
            ? never
            : T extends readonly unknown[]
              ? { [K in keyof T]: T[K] extends Dropped ? null : Jsonify<T[K]> }
              : T extends object
                ? Flat<
                      {
                          [
                              K in keyof T as K extends string
                                  ? undefined extends T[K]
                                      ? never
                                      : T[K] extends Dropped
                                        ? never
                                        : K
                                  : never
                          ]: Jsonify<T[K]>;
                      } & {
                          [
                              K in keyof T as K extends string
                                  ? undefined extends T[K]
                                      ? Exclude<T[K], undefined> extends Dropped
                                          ? never
                                          : K
                                      : never
                                  : never
                          ]?: Jsonify<Exclude<T[K], undefined>>;
                      }
                  >
                : never;

// Strict mode, for what the runtime itself saves, also refuses what JSON would silently change:
// a Date or other object with toJSON, and undefined in a list.
function problem(
    value: unknown,
    path: string,
    seen: Set<object>,
    strict = false,
): string | undefined {
    const at = path ? ` at ${path}` : "";
    switch (typeof value) {
        case "bigint":
            return "a BigInt" + at;
        case "function":
            return "a function" + at;
        case "symbol":
            return "a symbol" + at;
        case "number":
            return Number.isFinite(value) ? undefined : `${value}${at}`;
        case "string":
            if (value.includes("\u0000")) return "a NUL character" + at;
            return value.isWellFormed() ? undefined : "a lone surrogate" + at;
        case "object":
            break;
        case "undefined":
        case "boolean":
            return undefined;
    }
    if (value === null) return undefined;
    if (seen.has(value)) return "a circular reference" + at;
    if (value instanceof Map || value instanceof Set)
        return `a ${value instanceof Map ? "Map" : "Set"}${at}`;
    if ("toJSON" in value && typeof value.toJSON === "function")
        return strict
            ? `${value instanceof Date ? "a Date" : "an object with toJSON"}${at}`
            : problem((value as { toJSON(): unknown }).toJSON(), path, seen);
    seen.add(value);
    try {
        for (const [key, item] of Object.entries(value)) {
            if (key.includes("\u0000") || !key.isWellFormed())
                return "a NUL character or lone surrogate in a key" + at;
            if (strict && item === undefined && Array.isArray(value))
                return `undefined at ${path}[${key}]`;
            const found = problem(
                item,
                Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`,
                seen,
                strict,
            );
            if (found) return found;
        }
    } finally {
        seen.delete(value);
    }
    return undefined;
}

// Everything the stores keep goes through JSON, so a value is normalized the same way in memory and
// in Postgres: dates become ISO strings and undefined object fields disappear. Values JSON can't
// hold faithfully are rejected rather than silently changed.
export function toJson<T>(value: T, what: string, code: ErrorCode = "invalid_input"): T {
    return value === undefined ? value : (JSON.parse(jsonText(value, what, code)) as T);
}
export function jsonText(
    value: unknown,
    what: string,
    code: ErrorCode = "invalid_input",
    strict = false,
) {
    const found = problem(value, "", new Set(), strict);
    if (found) throw new AgentkitError(code, `${what} must be JSON, but has ${found}`);
    return JSON.stringify(value);
}

const text = (s: string) => s.toWellFormed().replaceAll("\u0000", "\ufffd");
// For values that already cost something to make, such as tool output and model text: a NUL
// character or lone surrogate becomes U+FFFD and a BigInt a string, so storing them can't fail
// after the side effect. Throws only for a value JSON can't express at all, like a cycle.
export function clean<T>(value: T): T {
    if (value === undefined) return value;
    const json = JSON.stringify(value, function (_key, item: unknown) {
        if (typeof item === "string") return text(item);
        if (typeof item === "bigint") return item.toString();
        if (item && typeof item === "object" && !Array.isArray(item)) {
            const keys = Object.keys(item);
            if (keys.some((k) => text(k) !== k))
                return Object.fromEntries(
                    keys.map((k) => [text(k), (item as Record<string, unknown>)[k]]),
                );
        }
        return item;
    });
    return json === undefined ? (undefined as T) : (JSON.parse(json) as T);
}
