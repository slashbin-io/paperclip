import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, environmentLeases, environments, heartbeatRunEvents, heartbeatRuns,
  issueRecoveryActions, issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { logger } from "../../middleware/logger.js";
import {
  completeTerminatedLocalNativeSessionCleanup, executeNativeSession,
} from "../../vendor/paperclip-runner/index.js";
import {
  newestRefusals, readRefusals, releaseStoppedNativeSessions, STOPPED_SESSION_ALARM_CAUSE, STOPPED_SESSION_RELEASED_EVENT,
} from "./native-stopped-session-release.js";

const GONE = 99_999_999;
const RUNNER = "40089fc3-30fa-4abc-9639-2caf4535c1f6";
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("stopped native session release", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const now = new Date();
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
  const since = ago(3600);

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-stopped-release-");
    db = createDb(database.connectionString);
  }, 30_000);
  afterEach(async () => { await db.execute(sql`TRUNCATE companies, environments CASCADE`); });
  afterAll(async () => { await database?.cleanup(); });

  async function company() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Release", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", role: "engineer", adapterType: "paperclip_runner" });
    return { companyId, agentId };
  }
  async function run(owner: { companyId: string; agentId: string }, values: Partial<typeof heartbeatRuns.$inferInsert> = {}, kind = "acpx") {
    const id = randomUUID(), issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: owner.companyId, title: "Task", status: "in_progress", assigneeAgentId: owner.agentId });
    await db.insert(heartbeatRuns).values({
      id, ...owner, nativeIssueId: issueId, runtimeMode: "native", status: "failed",
      nativeSessionId: randomUUID(), runnerInstanceId: RUNNER,
      createdAt: ago(400), finishedAt: ago(300),
      runnerProfileJson: { nativeExecutionInput: { provider: { kind } } }, ...values,
    });
    return { id, issueId };
  }
  const stuck = (owner: { companyId: string; agentId: string }, pid = GONE) =>
    run(owner, { processPid: pid, processGroupId: pid, errorCode: "native_provider_terminal_failed" });
  const refused = (owner: { companyId: string; agentId: string }, finishedAt = ago(100)) =>
    run(owner, { errorCode: "native_session_cleanup_quarantined", createdAt: finishedAt, finishedAt });
  const events = async (runId: string, eventType: string) => (await db.select().from(heartbeatRunEvents)
    .where(and(eq(heartbeatRunEvents.runId, runId), eq(heartbeatRunEvents.eventType, eventType)))).length;
  const alarms = () => db.select().from(issueRecoveryActions)
    .where(eq(issueRecoveryActions.cause, STOPPED_SESSION_ALARM_CAUSE));
  const proven = () => {
    const retire = vi.fn(() => true);
    return { retire, verifyStoppedSession: vi.fn(async () => ({ evidence: { schema: "test" }, retire })) };
  };
  const unproven = async () => null;

  it("admits the next run without a restart after a close failure and a verified-gone process", async () => {
    const owner = await company();
    const blocked = await stuck(owner);
    const identity = { runId: blocked.id, sessionId: "release-session", companyId: owner.companyId, issueId: blocked.issueId, agentId: owner.agentId };
    const capabilities = { resume: true, typedEvents: true, steering: false, interruption: false, structuredResult: true };
    const openSession = vi.fn(async () => ({
      identity: () => identity, capabilities: async () => capabilities,
      async *events() { throw new Error("transport stopped"); },
      startTurn: async () => ({ turnId: "turn" }), result: async () => null,
      snapshot: async () => ({ backendKind: "mock", sessionId: "driver", identity, providerSessionId: "provider",
        cursor: null, activeTurnId: null, pendingRuntimeRequests: [], lineage: [] }),
      close: async () => { throw Object.assign(new Error("close exceeded its limit"), { code: "native_session_close_unrecoverable" }); },
    }));
    const options = {
      input: {
        schema: "paperclip.native-execution-input.v1",
        binding: { companyId: owner.companyId, runId: blocked.id, issueId: blocked.issueId, agentId: owner.agentId, executionWorkspaceId: "workspace" },
        task: { identifier: "T-1", title: "Task", description: null, prompt: "Task", workMode: "standard" },
        workspace: { cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
        session: { normalizedSessionId: "release-session", driverKind: "codex_app_server", protocolVersion: 1 },
        provider: { kind: "codex", model: null },
        completionContract: { id: "contract", sha256: "sha", schemaVersion: "paperclip.completion-contract.v1",
          contract: { revision: "1", objective: "Task", criteria: [{ id: "objective", requirement: "Done" }] } },
        interactionResponses: [], credentialBindings: [],
      },
      backend: { descriptor: async () => ({ kind: "local", name: "release-test", version: "1", capabilities }), openSession },
      controlPlane: {
        openRun: async () => {}, checkpointSession: async () => {},
        appendEvent: async () => ({ cursor: 0, highestContiguousSourceSeq: 0, disposition: "committed" }),
        replayEvents: async () => ({ events: [], highestContiguousSourceSeq: 0 }), completeRun: async () => {},
      },
      runnerInstanceId: RUNNER, controlPlaneInstanceId: "control", requireSessionCloseBeforeReturn: true,
    } as unknown as Parameters<typeof executeNativeSession>[0];

    await expect(executeNativeSession(options)).rejects.toThrow("transport stopped");
    await expect(executeNativeSession(options)).rejects.toThrow("native_session_cleanup_quarantined");
    expect(openSession).toHaveBeenCalledTimes(1);

    // Only the physical proof is injected; its own matrix is in native-session-executor.test.ts.
    const retire = () => completeTerminatedLocalNativeSessionCleanup({
      companyId: owner.companyId, runId: blocked.id, runnerInstanceId: RUNNER });
    const result = await releaseStoppedNativeSessions(db, now, { since,
      verifyStoppedSession: async () => ({ evidence: {}, retire }) });
    expect(result).toMatchObject({ released: 1, alarmed: 0 });

    await expect(executeNativeSession(options)).rejects.toThrow("transport stopped");
    expect(openSession).toHaveBeenCalledTimes(2);
    retire();
  }, 30_000);

  it("records the stop, clears the process identity and releases once", async () => {
    const owner = await company();
    const blocked = await stuck(owner);
    const proof = proven();
    await releaseStoppedNativeSessions(db, now, { since, ...proof });
    await releaseStoppedNativeSessions(db, now, { since, ...proof });
    expect(proof.retire).toHaveBeenCalledTimes(1);
    expect(await events(blocked.id, "native.local_process_stopped")).toBe(1);
    expect(await events(blocked.id, STOPPED_SESSION_RELEASED_EVENT)).toBe(1);
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, blocked.id));
    expect(row).toMatchObject({ processPid: null, processGroupId: null, status: "failed" });
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
  });

  it("raises exactly one operator alarm on the first refused run when the stop cannot be verified", async () => {
    const owner = await company();
    const blocked = await stuck(owner, process.pid);
    const options = { since, verifyStoppedSession: async (_run: unknown, onRefusal: (reason: string) => void) => {
      onRefusal("launch_receipt_mismatch");
      return null;
    } };
    expect(await releaseStoppedNativeSessions(db, now, options)).toMatchObject({ alarmed: 0 });
    expect(await alarms()).toHaveLength(0);

    const first = await refused(owner);
    expect(await releaseStoppedNativeSessions(db, now, options)).toMatchObject({ released: 0, alarmed: 1 });
    await refused(owner, ago(50));
    expect(await releaseStoppedNativeSessions(db, now, options)).toMatchObject({ alarmed: 0 });
    const rows = await alarms();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sourceIssueId: first.issueId, ownerType: "board", status: "active",
      evidence: { runId: first.id, blockingRunIds: [blocked.id],
        refusalReasons: { [blocked.id]: "launch_receipt_mismatch" } } });
    // A live process keeps its identity and gets no stop receipt.
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, blocked.id));
    expect(row!.processPid).toBe(process.pid);
    expect(await events(blocked.id, "native.local_process_stopped")).toBe(0);
  });

  it("logs each reason once per run, before any later run is refused", async () => {
    const blocked = await stuck(await company());
    const warn = vi.spyOn(logger, "warn");
    try {
      const logged: number[] = [];
      for (const reason of ["launch_receipt_mismatch", "launch_receipt_mismatch", "reconciliation_unmatched"]) {
        expect(await releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: async (_run, onRefusal) => {
          onRefusal(reason);
          return null;
        } })).toMatchObject({ scanned: 1, released: 0, alarmed: 0 });
        expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ runId: blocked.id, reason }), expect.any(String));
        logged.push(warn.mock.calls.length);
      }
      expect(logged).toEqual([1, 1, 2]);
      expect(await events(blocked.id, STOPPED_SESSION_RELEASED_EVENT)).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("closes the alarm when the process is later verified gone", async () => {
    const owner = await company();
    await stuck(owner);
    await refused(owner);
    await releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: unproven });
    expect(await releaseStoppedNativeSessions(db, now, { since, ...proven() })).toMatchObject({ released: 1, alarmed: 0 });
    expect(await alarms()).toMatchObject([{ status: "resolved", outcome: "restored" }]);
  });

  it("alarms when a run is still refused after an earlier release", async () => {
    const owner = await company();
    await stuck(owner);
    await releaseStoppedNativeSessions(db, now, { since, ...proven() });
    await refused(owner, new Date(Date.now() + 1000));
    expect(await releaseStoppedNativeSessions(db, now, { since, ...proven() })).toMatchObject({ alarmed: 1 });
  });

  it("alarms when no owner of the lock can be found", async () => {
    const owner = await company();
    await refused(owner);
    expect(await releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: unproven })).toMatchObject({ alarmed: 1 });
  });

  it("does not blame another company, another provider or a run from before this server started", async () => {
    const owner = await company(), other = await company();
    await stuck(other);
    await run(owner, { processPid: GONE, processGroupId: GONE }, "codex");
    await run(owner, { processPid: GONE, processGroupId: GONE, createdAt: ago(8000), finishedAt: ago(7200) });
    await refused(owner);
    await releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: unproven });
    expect(await alarms()).toMatchObject([{ evidence: { blockingRunIds: [] } }]);
  });

  it("leaves a just-finished run and an active run alone", async () => {
    const owner = await company();
    await run(owner, { processPid: GONE, processGroupId: GONE, finishedAt: now });
    await run(owner, { processPid: GONE, processGroupId: GONE, status: "running", finishedAt: null });
    const proof = proven();
    expect(await releaseStoppedNativeSessions(db, now, { since, ...proof })).toMatchObject({ released: 0 });
    expect(proof.verifyStoppedSession).not.toHaveBeenCalled();
  });

  it("never records a local stop for a remote process", async () => {
    const owner = await company();
    const blocked = await stuck(owner);
    const environmentId = randomUUID();
    await db.insert(environments).values({ id: environmentId, name: `Remote ${environmentId}`, driver: "sandbox" });
    await db.insert(environmentLeases).values({ companyId: owner.companyId, environmentId, heartbeatRunId: blocked.id,
      provider: "daytona", status: "released", releasedAt: now });
    await releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: unproven });
    expect(await events(blocked.id, "native.local_process_stopped")).toBe(0);
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, blocked.id));
    expect(row!.processPid).toBe(GONE);
  });

  it("reaches the older owner behind more than a page of newer released runs", async () => {
    const owner = await company();
    const older = await run(owner, { processPid: GONE, processGroupId: GONE, createdAt: ago(3000), finishedAt: ago(2900) });
    for (let i = 0; i < 30; i += 1) {
      const newer = await stuck(owner);
      await db.insert(heartbeatRunEvents).values({ companyId: owner.companyId, runId: newer.id, agentId: owner.agentId,
        seq: 1, eventType: STOPPED_SESSION_RELEASED_EVENT, createdAt: ago(50) });
    }
    const first = await refused(owner);
    const verified: string[] = [];
    const sweep = (gone: boolean) => releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: async (candidate) => {
      verified.push(candidate.id);
      return gone ? { evidence: {}, retire: () => true } : null;
    } });
    for (let i = 0; i < 3; i += 1) await sweep(false);
    expect(verified).toEqual([older.id, older.id, older.id]);
    expect(await alarms()).toMatchObject([{ status: "active", sourceIssueId: first.issueId,
      evidence: { runId: first.id, blockingRunIds: [older.id] } }]);
    expect(await sweep(true)).toMatchObject({ released: 1, alarmed: 0 });
    expect(await alarms()).toMatchObject([{ status: "resolved" }]);
  }, 30_000);

  it("reaches every owner over repeated sweeps when more than a page cannot be proven", async () => {
    const owner = await company();
    const older = await run(owner, { processPid: GONE, processGroupId: GONE, createdAt: ago(3000), finishedAt: ago(2900) });
    for (let i = 0; i < 60; i += 1) await stuck(owner);
    await refused(owner);
    const verified = new Set<string>();
    let largest = 0;
    for (let i = 0; i < 3; i += 1) {
      const { scanned } = await releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: async (candidate) => {
        verified.add(candidate.id);
        return candidate.id === older.id ? { evidence: {}, retire: () => true } : null;
      } });
      largest = Math.max(largest, scanned);
      const rows = await alarms();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("active");
    }
    expect(largest).toBe(25);
    expect(verified.size).toBe(61);
    expect(await events(older.id, STOPPED_SESSION_RELEASED_EVENT)).toBe(1);
  }, 30_000);

  it("keeps the alarm while another provider of the company is still locked", async () => {
    const owner = await company();
    const acpx = await stuck(owner);
    const codex = await run(owner, { processPid: GONE, processGroupId: GONE }, "codex");
    await refused(owner, ago(90));
    await run(owner, { errorCode: "native_session_cleanup_quarantined", createdAt: ago(80), finishedAt: ago(80) }, "codex");
    const releasing = (...ids: string[]) => releaseStoppedNativeSessions(db, now, { since, verifyStoppedSession: async (candidate) =>
      ids.includes(candidate.id) ? { evidence: {}, retire: () => true } : null });
    expect(await releasing()).toMatchObject({ released: 0, alarmed: 1 });
    expect(await releasing(codex.id)).toMatchObject({ released: 1 });
    expect(await alarms()).toMatchObject([{ status: "active" }]);
    expect(await releasing(acpx.id)).toMatchObject({ released: 1 });
    expect(await alarms()).toMatchObject([{ status: "resolved" }]);
  });

  it.each([
    ["no refusals", false],
    ["as many refusals as owners", true],
  ])("does work in proportion to the runs, with %s", async (_name, withRefusals) => {
    const rowsRead = async (size: number) => {
      const owner = await company();
      const runs = (values: (index: number) => Partial<typeof heartbeatRuns.$inferInsert>) =>
        Array.from({ length: size }, (_, index) => ({
          id: randomUUID(), ...owner, runtimeMode: "native", status: "failed",
          nativeSessionId: randomUUID(), runnerInstanceId: RUNNER,
          runnerProfileJson: { nativeExecutionInput: { provider: { kind: "acpx" } } }, ...values(index),
        }));
      // Every owner is outside the unprompted window and was released after the last refusal.
      const owners = runs(() => ({ processPid: GONE, processGroupId: GONE, createdAt: ago(3000), finishedAt: ago(2900) }));
      const refusals = withRefusals ? runs((index) => ({
        errorCode: "native_session_cleanup_quarantined",
        createdAt: ago(2800 - index / 10), finishedAt: ago(2800 - index / 10),
      })) : [];
      const rows = [...owners, ...refusals];
      for (let i = 0; i < rows.length; i += 500) await db.insert(heartbeatRuns).values(rows.slice(i, i + 500));
      for (let i = 0; i < owners.length; i += 500) {
        await db.insert(heartbeatRunEvents).values(owners.slice(i, i + 500).map((run) => ({
          companyId: owner.companyId, runId: run.id, agentId: owner.agentId, seq: 1,
          eventType: STOPPED_SESSION_RELEASED_EVENT, createdAt: ago(1000),
        })));
      }
      await db.execute(sql`ANALYZE heartbeat_runs, heartbeat_run_events`);
      const read = await db.transaction(async (tx) => {
        await tx.execute(sql`set local max_parallel_workers_per_gather = 0`);
        // The counter also holds this connection's earlier inserts, so measure the difference.
        const counted = async () => {
          const [stats] = await tx.execute<{ rows: string }>(sql`
            select sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)) as rows from pg_stat_xact_user_tables
            where relname in ('heartbeat_runs', 'heartbeat_run_events')`);
          return Number(stats!.rows);
        };
        const before = await counted();
        expect(await releaseStoppedNativeSessions(tx as unknown as typeof db, now, { since, verifyStoppedSession: unproven }))
          .toEqual({ scanned: 0, released: 0, alarmed: 0 });
        return (await counted()) - before;
      });
      await db.execute(sql`TRUNCATE companies, environments CASCADE`);
      return read;
    };
    const work = [await rowsRead(500), await rowsRead(1000), await rowsRead(2000)];
    console.info(`rows read for 500, 1000 and 2000 owners (${_name}): ${work.join(", ")}`);
    expect(work[0]).toBeGreaterThanOrEqual(500);
    expect(work[1]! / work[0]!).toBeLessThan(2.5);
    expect(work[2]! / work[1]!).toBeLessThan(2.5);
  }, 60_000);

  it("reads the refusals without sorting them", async () => {
    const plan = JSON.stringify(await db.execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${readRefusals(db, since).getSQL()}`));
    expect(plan).toContain("Actual Rows");
    expect(plan).not.toMatch(/Sort|WindowAgg/);
  });

  it("finds the newest refusals with a fixed number of comparisons each", () => {
    const compared = (size: number) => {
      let reads = 0;
      const rows = Array.from({ length: size }, (_, index) => ({
        id: String(index), companyId: "company", agentId: "agent", nativeIssueId: index % 2 ? "task" : null,
        finishedAt: null, kind: "acpx",
        get at() { reads += 1; return String((index * 7919) % size).padStart(9, "0"); },
      }));
      const kept = newestRefusals(rows).get("company")!.get("acpx")!;
      const used = reads;
      const order = rows.map((row) => row.at).sort().reverse();
      expect(kept.two.map((row) => row.at)).toEqual(order.slice(0, 2));
      expect(kept.withTask!.at).toBe(rows.filter((row) => row.nativeIssueId).map((row) => row.at).sort().at(-1));
      return used;
    };
    for (const size of [500, 1000, 2000, 20_000]) expect(compared(size)).toBeLessThanOrEqual(size * 6);
  });
});
