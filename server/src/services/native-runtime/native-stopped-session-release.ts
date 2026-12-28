import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lte, ne, or, sql } from "drizzle-orm";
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
type Refusal = Pick<Run, "id" | "companyId" | "agentId" | "nativeIssueId" | "finishedAt">;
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

/** Where the last bounded sweep stopped, so a later one reaches every other owner. */
let cursor: string | null = null;

/**
 * A failed session close leaves an in-memory lock that refuses every later run
 * for the same company and provider. Release it once the old process is proven
 * gone; otherwise tell an operator on the first refusal.
 *
 * This never replays the stopped run. The lock lives in this server process, so
 * only runs that finished since it started can hold one.
 *
 * Each sweep proves at most BATCH runs. Released runs leave the queue in SQL,
 * before that limit, and the rest are visited in rotation, so neither released
 * nor unprovable runs can hide the lock's owner. The alarm is decided from every
 * unreleased owner in the database, never from the page this sweep happened to see.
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
  const refused = refusedSinceRelease(await newestRefusals(db, since));
  const due = and(possibleOwner(since), or(refused, and(
    sql`${releasedAt} is null`,
    lte(heartbeatRuns.finishedAt, new Date(now.getTime() - SETTLE_MS)),
    gte(heartbeatRuns.finishedAt, new Date(now.getTime() - UNPROMPTED_WINDOW_MS)),
  )));
  const page = (after: string | null, upTo: string | null, limit: number) => db
    .select({ run: heartbeatRuns, releasedBefore: sql<boolean>`${releasedAt} is not null` })
    .from(heartbeatRuns)
    .where(and(due, after ? gt(heartbeatRuns.id, after) : undefined, upTo ? lte(heartbeatRuns.id, upTo) : undefined))
    .orderBy(asc(heartbeatRuns.id)).limit(limit);
  const candidates = await page(cursor, null, BATCH);
  if (cursor && candidates.length < BATCH) candidates.push(...await page(null, cursor, BATCH - candidates.length));
  cursor = candidates.at(-1)?.run.id ?? null;

  let released = 0;
  // Refused again after an earlier release: that release did not clear the lock.
  const releasedAgain: Run[] = [];
  for (const { run, releasedBefore } of candidates) {
    try {
      if (!(await hasNativeLocalProcessStop(db, run.companyId, run.id))) await recordStop(db, run.id);
      const stopped = await options.verifyStoppedSession(run);
      if (!stopped?.retire()) continue;
      await appendHeartbeatRunEvent(db, {
        companyId: run.companyId, runId: run.id, agentId: run.agentId,
        eventType: STOPPED_SESSION_RELEASED_EVENT, stream: "system", level: "info",
        message: "The stopped runner and provider are gone. New runs are admitted; nothing was replayed.",
        payload: stopped.evidence,
      });
      released += 1;
      if (releasedBefore) releasedAgain.push(run);
    } catch (error) {
      logger.warn({ err: error, runId: run.id }, "stopped native session could not be released; it will be retried");
    }
  }

  let alarmed = 0;
  // The newest refusal of each company and provider stands for the earlier ones.
  const refusals = await db.selectDistinctOn([heartbeatRuns.companyId, providerKindSql], {
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    nativeIssueId: heartbeatRuns.nativeIssueId, finishedAt: heartbeatRuns.finishedAt,
    kind: sql<string | null>`${providerKindSql}`,
  }).from(heartbeatRuns).where(and(isRefusal(since), isNotNull(heartbeatRuns.nativeIssueId)))
    .orderBy(heartbeatRuns.companyId, providerKindSql, desc(heartbeatRuns.finishedAt));
  // Read again: a run refused while this sweep was proving owners still counts as locked.
  const stillRefused = refusedSinceRelease(await newestRefusals(db, since));
  for (const companyId of new Set(refusals.map((refusal) => refusal.companyId))) {
    try {
      const locked: { refusal: Refusal; owners: string[] }[] = [];
      for (const refusal of refusals.filter((entry) => entry.companyId === companyId)) {
        const blocking = and(
          possibleOwner(since), eq(heartbeatRuns.companyId, companyId), ne(heartbeatRuns.id, refusal.id),
          lte(heartbeatRuns.createdAt, refusal.finishedAt!),
          refusal.kind === null ? undefined : sql`${providerKindSql} = ${refusal.kind}`,
        );
        const pending = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
          .where(and(blocking, stillRefused)).orderBy(asc(heartbeatRuns.finishedAt)).limit(BATCH);
        const owners = [...pending, ...releasedAgain.filter((run) => run.companyId === companyId &&
          (refusal.kind === null || providerKind(run) === refusal.kind))].map((run) => run.id);
        const known = owners.length > 0 ||
          (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(blocking).limit(1)).length > 0;
        if (owners.length > 0 || !known) locked.push({ refusal, owners });
      }
      locked.sort((a, b) => b.refusal.finishedAt!.getTime() - a.refusal.finishedAt!.getTime());
      if (!locked[0]) await resolveAlarm(db, companyId);
      else if (await raiseAlarm(db, locked[0].refusal, locked[0].owners)) alarmed += 1;
    } catch (error) {
      logger.error({ err: error, companyId }, "native session lock alarm could not be recorded; it will be retried");
    }
  }
  return { scanned: candidates.length, released, alarmed };
}

const providerKindSql = sql`${heartbeatRuns.runnerProfileJson} #>> '{nativeExecutionInput,provider,kind}'`;

const releasedAt = sql`(select max(e.created_at) from heartbeat_run_events e
  where e.company_id = "heartbeat_runs"."company_id" and e.run_id = "heartbeat_runs"."id"
    and e.event_type = ${STOPPED_SESSION_RELEASED_EVENT})`;

function isRefusal(since: Date) {
  return and(
    eq(heartbeatRuns.runtimeMode, "native"),
    eq(heartbeatRuns.errorCode, REFUSED),
    inArray(heartbeatRuns.status, STOPPED_STATUSES),
    gte(heartbeatRuns.finishedAt, since),
  );
}

function possibleOwner(since: Date) {
  return and(
    eq(heartbeatRuns.runtimeMode, "native"),
    inArray(heartbeatRuns.status, STOPPED_STATUSES),
    gte(heartbeatRuns.finishedAt, since),
    isNotNull(heartbeatRuns.nativeSessionId),
    isNotNull(heartbeatRuns.runnerInstanceId),
    // A refused run never launched a process, so it can never be the lock's owner.
    sql`(${heartbeatRuns.processPid} is not null or exists (
      select 1 from heartbeat_run_events e
      where e.company_id = "heartbeat_runs"."company_id" and e.run_id = "heartbeat_runs"."id"
        and e.event_type in (${PROCESS_START_REQUESTED}, ${PROCESS_IDENTITY_RECORDED}, ${LOCAL_PROCESS_STOPPED})))`,
  );
}

/**
 * The newest refusals of each company and provider, keyed by company. Only the
 * newest can matter to an owner, and two are kept because a run never refuses
 * itself. Reading them once keeps a sweep linear in the number of runs.
 */
async function newestRefusals(db: Db, since: Date): Promise<string> {
  const newest = db.select({
    id: sql`${heartbeatRuns.id}`.as("id"),
    companyId: sql`${heartbeatRuns.companyId}`.as("refusal_company"),
    finishedAt: sql`${heartbeatRuns.finishedAt}`.as("refusal_finished_at"),
    kind: sql`${providerKindSql}`.as("kind"),
    position: sql<number>`row_number() over (
      partition by ${heartbeatRuns.companyId}, ${providerKindSql} order by ${heartbeatRuns.finishedAt} desc)`.as("position"),
  }).from(heartbeatRuns).where(isRefusal(since)).as("newest");
  const rows = await db.select({
    companyId: sql<string>`${newest.companyId}`,
    // Built in SQL so timestamps keep their microseconds.
    refusals: sql<unknown[]>`jsonb_agg(jsonb_build_object(
      'id', ${newest.id}, 'finished_at', ${newest.finishedAt}, 'kind', ${newest.kind}))`,
  }).from(newest).where(lte(newest.position, 2)).groupBy(newest.companyId);
  return JSON.stringify(Object.fromEntries(rows.map((row) => [row.companyId, row.refusals])));
}

/**
 * A later run was refused by this run's lock and nothing has released it since.
 * The runner locks a whole company and provider, not one agent or task.
 */
function refusedSinceRelease(refusalsByCompany: string) {
  return sql`exists (
    select 1 from jsonb_to_recordset(${refusalsByCompany}::text::jsonb -> "heartbeat_runs"."company_id"::text)
      as refusal(id uuid, finished_at timestamptz, kind text)
    where refusal.id <> "heartbeat_runs"."id"
      and refusal.finished_at >= "heartbeat_runs"."created_at"
      and refusal.finished_at > coalesce(${releasedAt}, '-infinity'::timestamptz)
      and coalesce(refusal.kind, ${providerKindSql}) is not distinct from ${providerKindSql})`;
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

async function raiseAlarm(db: Db, refusal: Refusal, owners: string[]) {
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
      evidence: { runId: refusal.id, blockingRunIds: owners },
      nextAction: "New runs are refused because an earlier session's process could not be verified as stopped. " +
        "Check that process, then restart the server when no run is active.",
      wakePolicy: null,
      maxAttempts: 3,
      supersedeOnIdentityChange: true,
    });
  });
  logger.error(
    { companyId: refusal.companyId, refusedRunId: refusal.id, blockingRunIds: owners },
    "native session lock needs an operator: new runs are being refused",
  );
  return true;
}
