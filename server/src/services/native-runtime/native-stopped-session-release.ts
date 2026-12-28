import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import {
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import {
  hasNativeLocalProcessStop,
  PROCESS_IDENTITY_RECORDED,
  PROCESS_START_REQUESTED,
  recordNativeLocalProcessStop,
} from "../native-local-process-stop.js";

type Run = typeof heartbeatRuns.$inferSelect;
const LOCAL_PROCESS_STOPPED = "native.local_process_stopped";

export const STOPPED_SESSION_RELEASED_EVENT = "native.stopped_conversation_verified";
export const STOPPED_SESSION_ALARM_CAUSE = "native_session_cleanup_unverified";
const REFUSED = "native_session_cleanup_quarantined";
const STOPPED_STATUSES = ["failed", "cancelled", "interrupted", "timed_out"];
/** A session close may take 10 s to fail. Never certify a run before its lock can exist. */
const SETTLE_MS = 60_000;
/** Without a refused run, stop re-proving an ordinary failure after this long. */
const UNPROMPTED_WINDOW_MS = 10 * 60_000;
const BATCH = 25;

const processStartedAt = () => new Date(Date.now() - process.uptime() * 1000);

function providerKind(run: Run): string | null {
  const execution = run.runnerProfileJson?.nativeExecutionInput as
    | { provider?: { kind?: unknown } }
    | undefined;
  return typeof execution?.provider?.kind === "string" ? execution.provider.kind : null;
}

/** Save the host's own observation that the process is gone, then clear its identity. */
async function recordStop(db: Db, runId: string) {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
    );
    const [run] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
    if (!run?.finishedAt || !STOPPED_STATUSES.includes(run.status)) return;
    if (!(await recordNativeLocalProcessStop(tx as unknown as Db, run))) return;
    await tx.update(heartbeatRuns)
      .set({ processPid: null, processGroupId: null, processStartedAt: null, updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));
  });
}

/**
 * A failed session close leaves an in-memory lock that refuses every later run
 * for the same company and provider. Release it once the old process is proven
 * gone; otherwise tell an operator on the first refusal.
 *
 * This never replays the stopped run. The lock lives in this server process, so
 * only runs that finished since it started can hold one.
 */
export async function releaseStoppedNativeSessions(
  db: Db,
  now: Date,
  options: {
    verifyStoppedSession: (run: Run) => Promise<{
      evidence: Record<string, unknown>;
      retire: () => boolean;
    } | null>;
    since?: Date;
  },
) {
  const since = options.since ?? processStartedAt();
  const refusals = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.runtimeMode, "native"),
    eq(heartbeatRuns.errorCode, REFUSED),
    inArray(heartbeatRuns.status, STOPPED_STATUSES),
    gte(heartbeatRuns.finishedAt, since),
  )).orderBy(desc(heartbeatRuns.finishedAt)).limit(BATCH);

  const releasedAt = sql<string | null>`(
    select (extract(epoch from max(e.created_at)) * 1000)::text from heartbeat_run_events e
    where e.run_id = "heartbeat_runs"."id" and e.event_type = ${STOPPED_SESSION_RELEASED_EVENT})`;
  const candidates = await db.select({ run: heartbeatRuns, releasedAt }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.runtimeMode, "native"),
    inArray(heartbeatRuns.status, STOPPED_STATUSES),
    gte(heartbeatRuns.finishedAt, since),
    isNotNull(heartbeatRuns.nativeSessionId),
    isNotNull(heartbeatRuns.runnerInstanceId),
    // A refused run never launched a process, so it can never be the lock's owner.
    sql`(${heartbeatRuns.processPid} is not null or exists (
      select 1 from heartbeat_run_events e where e.run_id = "heartbeat_runs"."id"
        and e.event_type in (${PROCESS_START_REQUESTED}, ${PROCESS_IDENTITY_RECORDED}, ${LOCAL_PROCESS_STOPPED})))`,
  )).orderBy(desc(heartbeatRuns.finishedAt)).limit(BATCH);

  let released = 0;
  const unresolved: Run[] = [];
  for (const candidate of candidates) {
    const { run } = candidate;
    const finished = run.finishedAt!.getTime();
    const lastRelease = candidate.releasedAt ? Number(candidate.releasedAt) : null;
    const refused = refusals.some((refusal) => blocks(run, refusal) &&
      (lastRelease === null || refusal.finishedAt!.getTime() > lastRelease));
    if (lastRelease !== null && !refused) continue;
    const age = now.getTime() - finished;
    if (!refused && (age < SETTLE_MS || age > UNPROMPTED_WINDOW_MS)) continue;
    try {
      if (!(await hasNativeLocalProcessStop(db, run.companyId, run.id))) await recordStop(db, run.id);
      const stopped = await options.verifyStoppedSession(run);
      if (stopped?.retire()) {
        await appendHeartbeatRunEvent(db, {
          companyId: run.companyId, runId: run.id, agentId: run.agentId,
          eventType: STOPPED_SESSION_RELEASED_EVENT, stream: "system", level: "info",
          message: "The stopped runner and provider are gone. New runs are admitted; nothing was replayed.",
          payload: stopped.evidence,
        });
        released += 1;
        // Refused again after an earlier release: that release did not clear the lock.
        if (lastRelease !== null) unresolved.push(run);
        continue;
      }
    } catch (error) {
      logger.warn({ err: error, runId: run.id }, "stopped native session could not be released; it will be retried");
    }
    if (refused) unresolved.push(run);
  }

  let alarmed = 0;
  for (const companyId of new Set(refusals.map((refusal) => refusal.companyId))) {
    // Newest first: one alarm covers every refusal already seen.
    const refusal = refusals.find((run) => run.companyId === companyId && run.nativeIssueId);
    if (!refusal) continue;
    try {
      const owners = unresolved.filter((run) => blocks(run, refusal));
      const known = candidates.some(({ run }) => blocks(run, refusal));
      if (owners.length === 0 && known) {
        await resolveAlarm(db, companyId);
        continue;
      }
      if (await raiseAlarm(db, refusal, owners)) alarmed += 1;
    } catch (error) {
      logger.error({ err: error, runId: refusal.id }, "native session lock alarm could not be recorded; it will be retried");
    }
  }
  return { scanned: candidates.length, released, alarmed };
}

/** The runner locks a whole company and provider, not one agent or task. */
function blocks(owner: Run, refusal: Run) {
  const kind = providerKind(refusal);
  return owner.id !== refusal.id && owner.companyId === refusal.companyId &&
    owner.createdAt.getTime() <= refusal.finishedAt!.getTime() &&
    (kind === null || providerKind(owner) === kind);
}

async function latestAlarm(db: Db, companyId: string) {
  const [alarm] = await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId),
    eq(issueRecoveryActions.cause, STOPPED_SESSION_ALARM_CAUSE),
  )).orderBy(desc(issueRecoveryActions.createdAt)).limit(1);
  return alarm;
}

async function resolveAlarm(db: Db, companyId: string) {
  const alarm = await latestAlarm(db, companyId);
  if (!alarm || !["active", "escalated"].includes(alarm.status)) return;
  await issueRecoveryActionService(db).resolveActiveForIssue({
    companyId, sourceIssueId: alarm.sourceIssueId, actionId: alarm.id,
    status: "resolved", outcome: "restored",
    resolutionNote: "The stopped process was verified gone and new runs are admitted.",
  });
}

async function raiseAlarm(db: Db, refusal: Run, owners: Run[]) {
  const previous = await latestAlarm(db, refusal.companyId);
  if (previous && (["active", "escalated"].includes(previous.status) ||
      previous.createdAt >= refusal.finishedAt!)) return false;
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
    );
    await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, refusal.nativeIssueId!)).for("update");
    await issueRecoveryActionService(tx as unknown as Db).upsertSourceScoped({
      companyId: refusal.companyId,
      sourceIssueId: refusal.nativeIssueId!,
      kind: "active_run_watchdog",
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: refusal.agentId,
      cause: STOPPED_SESSION_ALARM_CAUSE,
      fingerprint: `${STOPPED_SESSION_ALARM_CAUSE}:${refusal.id}`,
      evidence: { runId: refusal.id, blockingRunIds: owners.map((run) => run.id) },
      nextAction: "New runs are refused because an earlier session's process could not be verified as stopped. " +
        "Check that process, then restart the server when no run is active.",
      wakePolicy: null,
      maxAttempts: 3,
      supersedeOnIdentityChange: true,
    });
  });
  logger.error(
    { companyId: refusal.companyId, refusedRunId: refusal.id, blockingRunIds: owners.map((run) => run.id) },
    "native session lock needs an operator: new runs are being refused",
  );
  return true;
}
