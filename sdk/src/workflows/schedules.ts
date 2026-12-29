import { randomUUID } from "node:crypto";
import { AgentkitError } from "../core/errors.ts";
import { toJson } from "../core/json.ts";
import { workflowInput } from "./workflow.ts";
import type { Agent, Workflow } from "../runtime.ts";
import type { Actor, Duration } from "../core/engine.ts";
import type { RunId, Store } from "../storage/store.ts";
import type { Schedules, Target } from "../clients.ts";

export type ScheduleOptions = {
    input: unknown;
    // "skip" (default) drops a fire while the last run is still going or waiting on a person.
    // "buffer" keeps one fire until the last run's workflow ends.
    overlap?: "skip" | "buffer";
    at?: Date;
    every?: Duration;
    cron?: string;
    // An IANA time zone for `cron`, such as "America/Vancouver". Default UTC.
    timezone?: string;
    // How late a fire missed while workers were down may still run. Default 1 hour.
    catchup?: Duration;
};
export type Schedule = {
    app?: string;
    id: string;
    target: string;
    input: unknown;
    paused: boolean;
    at?: string;
    every?: number;
    cron?: string;
    timezone?: string;
    catchup?: number;
    overlap: "skip" | "buffer";
    // The run the last fire started.
    last?: RunId;
};
// One segment of a run for a durable driver to execute. `timeout` is the most it may take, in
// ms, when the target sets a time limit.
export type Job = { scope: Actor; id: RunId; version: number; timeout?: number };
export type Dispatch = {
    run: (job: Job, signal: AbortSignal) => Promise<number | undefined | void>;
    // Ends a run whose job kept failing, so it doesn't read as running forever.
    fail: (job: Job, message: string, code?: string) => Promise<void>;
    // Passes each job saved for dispatch that no worker picked up to `resume`, which submits it
    // unless it already ran. Logs failures and never throws.
    recover: (resume: (job: Job) => Promise<void>) => Promise<void>;
    expire: (scope: Actor, id: string) => Promise<void>;
    fire: (
        scope: Actor,
        schedule: string,
        id: RunId,
        signal: AbortSignal,
    ) => Promise<number | undefined | void>;
};
/**
 * Runs jobs somewhere that outlives a process. `temporal()` implements it. The runtime calls
 * `bind` once with the `Dispatch` callbacks a worker uses to execute jobs. This interface is for
 * adapter authors and may change in a minor version before 1.0.
 */
export interface Durable {
    bind(runtime: object, dispatch: Dispatch): void;
    expire(scope: Actor, wait: { id: string; expires: string }): Promise<void>;
    submit(job: Job, signal: AbortSignal): Promise<void>;
    // Starts a job's workflow unless it already ran or is running, without waiting for it.
    resume(job: Job): Promise<void>;
    schedule(
        scope: Actor,
        s: Schedule,
        operation: "create" | "pause" | "resume" | "delete" | "runNow",
    ): Promise<void>;
}
function validZone(zone: string) {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}
export function schedules(
    store: Store,
    scope: Actor,
    // The definition a target names for this scope; throws `unknown_target` when there is none.
    lookup: (target: Target, scope: Actor) => Promise<Agent<unknown> | Workflow>,
    duration: (value: string, field: string) => number,
    checkInput: (input: string) => void,
    durable?: Durable,
    app?: string,
): Schedules {
    const list = async () =>
        ((await store.read<Schedule[]>(scope, "schedules")) ?? []).filter(
            (s) => (s.app ?? "") === (app ?? ""),
        );
    async function change(id: string, op: "pause" | "resume" | "delete" | "runNow") {
        const row = (await list()).find((s) => s.id === id);
        if (!row || !durable)
            throw new AgentkitError("unavailable", `Schedule "${id}" unavailable`);
        if (op === "runNow" && row.paused)
            throw new AgentkitError("conflict", `Schedule "${id}" is paused: resume it first`);
        await durable.schedule(scope, row, op);
        if (op === "runNow") return;
        await store.update<Schedule[]>(scope, "schedules", (rows = []) =>
            rows.flatMap((s) =>
                s.id !== id ? [s] : op === "delete" ? [] : [{ ...s, paused: op === "pause" }],
            ),
        );
    }
    return {
        list,
        async add(target, opts) {
            if (!durable)
                throw new AgentkitError("unavailable", "Schedules require a durable driver");
            const a = await lookup(target, scope);
            const name = a.name;
            const input =
                "run" in a
                    ? workflowInput(a, opts.input, checkInput)
                    : toJson(opts.input, "Scheduled input");
            if (!("run" in a)) {
                if (typeof input !== "string")
                    throw new AgentkitError(
                        "invalid_input",
                        `Invalid scheduled input for "${name}"`,
                    );
                if (!input.trim())
                    throw new AgentkitError("invalid_input", "Scheduled input must not be empty");
                checkInput(input);
            }
            if (
                [opts.at, opts.every, opts.cron].filter(Boolean).length !== 1 ||
                (opts.at && !(opts.at.getTime() > Date.now()))
            )
                throw new AgentkitError(
                    "invalid_input",
                    "Choose one of at (a future Date), every or cron",
                );
            if (opts.timezone !== undefined && (!opts.cron || !validZone(opts.timezone)))
                throw new AgentkitError(
                    "invalid_input",
                    `Invalid timezone ${JSON.stringify(opts.timezone)}: use an IANA name with cron`,
                );
            if (opts.overlap !== undefined && opts.overlap !== "skip" && opts.overlap !== "buffer")
                throw new AgentkitError("invalid_input", "overlap is \"skip\" or \"buffer\"");
            const row: Schedule = {
                id: randomUUID(),
                ...(app ? { app } : {}),
                target: name,
                input,
                paused: false,
                overlap: opts.overlap ?? "skip",
                ...(opts.timezone ? { timezone: opts.timezone } : {}),
                ...(opts.catchup ? { catchup: duration(opts.catchup, "catchup") } : {}),
                ...(opts.at ? { at: opts.at.toISOString() } : {}),
                ...(opts.every ? { every: duration(opts.every, "every") } : {}),
                ...(opts.cron ? { cron: opts.cron } : {}),
            };
            await store.update<Schedule[]>(scope, "schedules", (rows = []) => [...rows, row]);
            try {
                await durable.schedule(scope, row, "create");
            } catch (error) {
                await store.update<Schedule[]>(scope, "schedules", (rows = []) =>
                    rows.filter((s) => s.id !== row.id),
                );
                throw error;
            }
            return row;
        },
        pause: (id: string) => change(id, "pause"),
        resume: (id: string) => change(id, "resume"),
        delete: (id: string) => change(id, "delete"),
        runNow: (id: string) => change(id, "runNow"),
    };
}
