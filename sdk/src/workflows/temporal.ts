import { fileURLToPath } from "node:url";
import {
    type DataConverter,
    type Month,
    type TLSConfig,
    Client,
    Connection,
    ScheduleNotFoundError,
    WorkflowExecutionAlreadyStartedError,
} from "@temporalio/client";
import {
    NativeConnection,
    Runtime as TemporalRuntime,
    Worker,
    type WorkerOptions,
} from "@temporalio/worker";
import { ApplicationFailure, Context } from "@temporalio/activity";
import type { Dispatch, Durable, Job } from "./schedules.ts";
import type { Runtime, UserClient } from "../runtime.ts";
import type { Actor } from "../core/engine.ts";
import type { RunId } from "../storage/store.ts";
import { AgentkitError, type ErrorCode } from "../core/errors.ts";

export type TemporalSettings = {
    address?: string;
    namespace?: string;
    taskQueue?: string;
    // For Temporal Cloud and other clusters that need TLS, an API key or extra headers.
    tls?: TLSConfig | boolean;
    apiKey?: string;
    metadata?: Record<string, string>;
    // Connections you made yourself, used in place of the settings above and left open on close.
    connection?: Connection;
    nativeConnection?: NativeConnection;
    worker?: Pick<
        WorkerOptions,
        | "identity"
        | "shutdownGraceTime"
        | "maxConcurrentActivityTaskExecutions"
        | "maxConcurrentWorkflowTaskExecutions"
        | "maxCachedWorkflows"
    >;
    // How often a worker looks for saved jobs that were never submitted. Default 30 seconds.
    recoverEvery?: number;
    // Used by both the client and the worker, such as a payload codec that encrypts. Payloads
    // carry only the run's id, version and scope; the run itself is in the store.
    dataConverter?: DataConverter;
};
// Errors that a retry can't fix, so Temporal stops retrying them.
const FINAL = new Set<ErrorCode>([
    "invalid_config",
    "invalid_input",
    "invalid_scope",
    "unknown_target",
    "replay_mismatch",
]);
type Host = { worker: Worker; close(): Promise<void> };
const workers = new WeakMap<object, () => Promise<Host>>();
export function createWorker(runtime: Runtime | UserClient) {
    const factory = workers.get(runtime);
    if (!factory)
        throw new AgentkitError("invalid_config", "Configure temporal() before creating a worker");
    return factory();
}
export function temporal(settings: TemporalSettings = {}): Durable & { close(): Promise<void> } {
    const {
        address = "localhost:7233",
        namespace = "default",
        taskQueue = "agentkit",
        tls,
        apiKey,
        metadata,
    } = settings;
    const secure = {
        ...(tls === undefined ? {} : { tls }),
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(metadata === undefined ? {} : { metadata }),
    };
    let connection: Promise<Connection> | undefined;
    async function client() {
        connection ??= (
            settings.connection
                ? Promise.resolve(settings.connection)
                : Connection.connect({ address, ...secure })
        ).catch((e: unknown) => {
            connection = undefined;
            throw e;
        });
        return new Client({
            connection: await connection,
            namespace,
            ...(settings.dataConverter ? { dataConverter: settings.dataConverter } : {}),
        });
    }
    async function start(job: Job) {
        const api = await client();
        return api.workflow.start("agentkitRun", {
            workflowId: "agentkit-run-" + job.id + "-" + job.version,
            taskQueue,
            args: [job],
            workflowIdConflictPolicy: "USE_EXISTING",
            workflowIdReusePolicy: "REJECT_DUPLICATE",
        });
    }
    async function resume(job: Job) {
        try {
            await start(job);
        } catch (error) {
            if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        }
    }
    async function create(dispatch: Dispatch): Promise<Host> {
        const native =
            settings.nativeConnection ?? (await NativeConnection.connect({ address, ...secure }));
        const owned = !settings.nativeConnection;
        async function active<T>(fn: (signal: AbortSignal) => Promise<T>) {
            const ctx = Context.current();
            ctx.heartbeat();
            const timer = setInterval(() => ctx.heartbeat(), 3000);
            try {
                return await fn(ctx.cancellationSignal);
            } catch (error) {
                if (error instanceof AgentkitError && FINAL.has(error.code))
                    throw ApplicationFailure.nonRetryable(error.message, error.code);
                throw error;
            } finally {
                clearInterval(timer);
            }
        }
        // Submits jobs that were saved but never reached Temporal, such as after a crash between
        // the two writes. A job that already ran or is running is left alone.
        let sweeping: Promise<void> | undefined;
        const sweep = () => {
            sweeping ??= dispatch
                .recover(resume)
                .catch(() => {
                    TemporalRuntime.instance().logger.warn("Agentkit recovery failed", {
                        taskQueue,
                    });
                })
                .finally(() => {
                    sweeping = undefined;
                });
        };
        try {
            const worker = await Worker.create({
                ...settings.worker,
                ...(settings.dataConverter ? { dataConverter: settings.dataConverter } : {}),
                connection: native,
                namespace,
                taskQueue,
                workflowsPath: fileURLToPath(
                    new URL(
                        import.meta.url.endsWith(".ts")
                            ? "./temporal-workflow.ts"
                            : "./temporal-workflow.js",
                        import.meta.url,
                    ),
                ),
                activities: {
                    execute: (job: Job) => active((signal) => dispatch.run(job, signal)),
                    fail: (job: Job, message: string, code?: string) =>
                        active(() => dispatch.fail(job, message, code)),
                    expire: (scope: Actor, id: string) => active(() => dispatch.expire(scope, id)),
                    fire: (scope: Actor, schedule: string, id: RunId) =>
                        active((signal) => dispatch.fire(scope, schedule, id, signal)),
                },
            });
            sweep();
            const timer = setInterval(sweep, settings.recoverEvery ?? 30_000).unref();
            return {
                worker,
                async close() {
                    clearInterval(timer);
                    try {
                        await sweeping;
                    } finally {
                        if (owned) await native.close();
                    }
                },
            };
        } catch (error) {
            if (owned) await native.close();
            throw error;
        }
    }
    return {
        async close() {
            if (!settings.connection) await (await connection)?.close();
            connection = undefined;
        },
        bind(runtime, dispatch) {
            workers.set(runtime, () => create(dispatch));
        },
        async submit(job, signal) {
            let handle;
            try {
                handle = await start(job);
            } catch (error) {
                // That job already finished; the run's record holds its outcome.
                if (error instanceof WorkflowExecutionAlreadyStartedError) return;
                throw error;
            }
            const cancelled = () => handle.cancel().catch(() => undefined);
            const cancel = () => {
                cancelled().catch(() => undefined);
            };
            signal.addEventListener("abort", cancel, { once: true });
            if (signal.aborted) await cancelled();
            try {
                await handle.result();
            } catch (error) {
                if (!signal.aborted) throw error;
            } finally {
                signal.removeEventListener("abort", cancel);
            }
        },
        resume,
        async expire(scope, wait) {
            const api = await client();
            try {
                await api.workflow.start("agentkitExpire", {
                    workflowId: "agentkit-expire-" + wait.id,
                    taskQueue,
                    args: [scope, wait.id],
                    startDelay: Math.max(1, Date.parse(wait.expires) - Date.now()),
                    workflowIdReusePolicy: "REJECT_DUPLICATE",
                });
            } catch (error) {
                if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
            }
        },
        async schedule(scope, s, op) {
            const api = await client();
            const scheduleId = "agentkit-schedule-" + s.id;
            const handle = api.schedule.getHandle(scheduleId);
            try {
                if (op === "delete") return await handle.delete();
                if (op === "pause") return await handle.pause();
                if (op === "resume") return await handle.unpause();
                if (op === "runNow") return await handle.trigger();
            } catch (error) {
                // Deleting is done once the schedule is gone, so a retried delete succeeds.
                if (op === "delete" && error instanceof ScheduleNotFoundError) return;
                throw error;
            }
            // Calendar precision is seconds. Round up before splitting into UTC fields.
            const date = new Date(s.at ? Math.ceil(Date.parse(s.at) / 1000) * 1000 : 0);
            await api.schedule.create({
                scheduleId,
                spec: {
                    ...(s.every
                        ? { intervals: [{ every: s.every }] }
                        : s.cron
                          ? { cronExpressions: [s.cron] }
                          : {
                                calendars: [
                                    {
                                        year: date.getUTCFullYear(),
                                        month: date
                                            .toLocaleString("en-US", {
                                                timeZone: "UTC",
                                                month: "long",
                                            })
                                            .toUpperCase() as Month,
                                        dayOfMonth: date.getUTCDate(),
                                        hour: date.getUTCHours(),
                                        minute: date.getUTCMinutes(),
                                        second: date.getUTCSeconds(),
                                    },
                                ],
                            }),
                    ...(s.at ? { timezone: "UTC" } : s.timezone ? { timezone: s.timezone } : {}),
                },
                ...(s.at ? { state: { remainingActions: 1 } } : {}),
                policies: {
                    overlap: s.overlap === "buffer" ? "BUFFER_ONE" : "SKIP",
                    catchupWindow: s.catchup ?? 3600000,
                },
                action: {
                    type: "startWorkflow",
                    workflowType: "agentkitSchedule",
                    taskQueue,
                    args: [scope, s.id],
                },
            });
        },
    };
}
