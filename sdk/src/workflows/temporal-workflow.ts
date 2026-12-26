import {
    proxyActivities,
    uuid4,
    sleep,
    workflowInfo,
    isCancellation,
    makeContinueAsNewFunc,
    ActivityCancellationType,
    ActivityFailure,
    ApplicationFailure,
    type ActivityOptions,
} from "@temporalio/workflow";
import type { Job, Dispatch } from "./schedules.ts";
import type { RunId } from "../storage/store.ts";
import type { Actor } from "../core/engine.ts";

type Activities = {
    execute(job: Job): ReturnType<Dispatch["run"]>;
    fail(job: Job, message: string, code?: string): Promise<void>;
    expire(scope: Actor, id: string): Promise<void>;
    fire(scope: Actor, schedule: string, id: RunId): ReturnType<Dispatch["fire"]>;
};
// Heartbeats find a lost worker within seconds, so the start-to-close timeout only has to stop
// work that hangs. A job without a time limit gets a long one.
const base: ActivityOptions = {
    startToCloseTimeout: "30 days",
    heartbeatTimeout: "30 seconds",
    retry: {
        initialInterval: "1 second",
        backoffCoefficient: 2,
        maximumInterval: "1 minute",
        maximumAttempts: 10,
    },
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
};
const settle = proxyActivities<Activities>({
    startToCloseTimeout: "1 minute",
    retry: { maximumInterval: "5 minutes", maximumAttempts: 0 },
});
// Wakes per execution before the history is handed over to a fresh one.
const WAKES = 200;
const restart = makeContinueAsNewFunc<typeof agentkitRun>({ workflowType: "agentkitRun" });

export async function agentkitRun(job: Job) {
    const { execute } = proxyActivities<Activities>(
        job.timeout ? { ...base, startToCloseTimeout: job.timeout } : base,
    );
    for (let wakes = 0; ; wakes++) {
        let wake: Awaited<ReturnType<Activities["execute"]>>;
        try {
            wake = await execute(job);
        } catch (error) {
            if (isCancellation(error)) throw error;
            const cause = error instanceof ActivityFailure ? error.cause : undefined;
            if (cause instanceof ApplicationFailure && cause.nonRetryable)
                await settle.fail(job, cause.message, cause.type ?? undefined);
            else await settle.fail(job, "The worker couldn't finish this run after retrying");
            return;
        }
        if (!wake) return;
        await sleep(Math.max(1, wake - Date.now()));
        if (wakes >= WAKES || workflowInfo().continueAsNewSuggested) await restart(job);
    }
}
// Expiry resumes the run, so it runs as long as a segment and must not give up.
const expiry: ActivityOptions = {
    ...base,
    retry: { ...base.retry, maximumInterval: "5 minutes", maximumAttempts: 0 },
};
export async function agentkitExpire(scope: Actor, id: string) {
    await proxyActivities<Activities>(expiry).expire(scope, id);
}
export async function agentkitSchedule(scope: Actor, schedule: string) {
    // A fresh run for each fire; uuid4 here is replay-safe, unlike the SDK's own id helper.
    const id = uuid4() as RunId;
    const wake = await proxyActivities<Activities>(base).fire(scope, schedule, id);
    if (wake) {
        await sleep(Math.max(1, wake - Date.now()));
        await restart({ scope, id, version: 1 });
    }
}
