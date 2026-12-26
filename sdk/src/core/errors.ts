export type ErrorCode =
    // Thrown to callers
    | "invalid_config"
    | "invalid_scope"
    | "invalid_input"
    | "unknown_target"
    | "wait_unavailable"
    | "conflict"
    | "unavailable"
    | "replay_mismatch"
    | "child_failed"
    | "tool_failed"
    | "step_failed"
    // Carried by results and error events
    | "model_error"
    | "model_refused"
    | "max_tokens"
    | "context_window"
    | "invalid_output"
    | "step_limit"
    | "cost_limit"
    | "time_limit"
    | "unknown_outcome"
    | "interrupted"
    | "persist_failed"
    // A store returned or was given data that isn't a valid record
    | "invalid_record"
    | "internal";

const CODES = new Set<string>([
    "invalid_config",
    "invalid_scope",
    "invalid_input",
    "unknown_target",
    "wait_unavailable",
    "conflict",
    "unavailable",
    "replay_mismatch",
    "child_failed",
    "tool_failed",
    "step_failed",
    "model_error",
    "model_refused",
    "max_tokens",
    "context_window",
    "invalid_output",
    "step_limit",
    "cost_limit",
    "time_limit",
    "unknown_outcome",
    "interrupted",
    "persist_failed",
    "invalid_record",
    "internal",
] satisfies ErrorCode[]);
export const isCode = (value: unknown): value is ErrorCode =>
    typeof value === "string" && CODES.has(value);

export type Issue = { message: string; path?: readonly PropertyKey[] };

export class AgentkitError extends Error {
    override name = "AgentkitError";
    readonly code: ErrorCode;
    readonly issues?: readonly Issue[];
    constructor(
        code: ErrorCode,
        message: string,
        options: { cause?: unknown; issues?: readonly Issue[] } = {},
    ) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.code = code;
        if (options.issues) this.issues = options.issues;
    }
}

/**
 * A model call failed. `retryable` errors may succeed on the same model after a pause. `code` is
 * "context_window" when the provider reports a full context as an error, and "model_refused"
 * when it reports a refusal as one; both move the run to the next model in the agent's list.
 * `retryAfter` is how long the provider asked callers to wait, in milliseconds.
 */
export class ModelError extends AgentkitError {
    override name = "ModelError";
    readonly model: string;
    readonly status?: number;
    readonly retryable: boolean;
    readonly retryAfter?: number;
    declare readonly code: "model_error" | "context_window" | "model_refused";
    constructor(
        model: string,
        message: string,
        options: {
            status?: number;
            retryable?: boolean;
            code?: "model_error" | "context_window" | "model_refused";
            cause?: unknown;
            retryAfter?: number;
        } = {},
    ) {
        super(options.code ?? "model_error", message, { cause: options.cause });
        this.model = model;
        if (options.status !== undefined) this.status = options.status;
        if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
        this.retryable = options.retryable ?? false;
    }
}

/** Standard Schema issues as plain records, accepting bare strings from hand-written schemas. */
export function toIssues(issues: readonly unknown[]): Issue[] {
    return issues.map((issue) => {
        if (typeof issue === "string") return { message: issue };
        if (!issue || typeof issue !== "object") return { message: String(issue) };
        const { message, path } = issue as { message?: unknown; path?: unknown };
        const keys = Array.isArray(path)
            ? path.map((p: unknown) =>
                  p && typeof p === "object" && "key" in p ? (p.key as PropertyKey) : p,
              )
            : undefined;
        return {
            message: typeof message === "string" ? message : "Invalid value",
            ...(keys?.length ? { path: keys as PropertyKey[] } : {}),
        };
    });
}

export function describeIssues(issues: readonly Issue[], max = 5): string {
    const shown = issues
        .slice(0, max)
        .map((i) => (i.path?.length ? i.path.map(String).join(".") + ": " : "") + i.message);
    if (issues.length > max) shown.push(issues.length - max + " more");
    return shown.join("; ");
}

/** A name and class for an error from code the SDK doesn't own, without its message. */
export function errorKind(error: unknown): string {
    return error instanceof Error ? error.name : typeof error;
}

/** Marks a branch the types say can't happen; reaching it at run time is a bug in the SDK. */
export function unreachable(value: never, what: string): never {
    throw new AgentkitError("internal", `Unexpected ${what}: ${JSON.stringify(value)}`);
}

// Pino's argument order, which `console` also accepts. Errors are under `err`.
export type Logger = {
    warn(data: Record<string, unknown>, message: string): void;
    error(data: Record<string, unknown>, message: string): void;
};
export function log(
    shared: { config: { logger?: Logger } },
    level: "warn" | "error",
    message: string,
    data: Record<string, unknown>,
) {
    try {
        shared.config.logger?.[level](data, message);
    } catch {
        // A failing logger must not change the run's outcome.
    }
}
