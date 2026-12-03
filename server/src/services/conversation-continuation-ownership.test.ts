import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { conversationRecoveryActionPredicate, getConversationOwnershipBlocker } from "./conversation-continuation.js";

// The ownership lookup used to match the issue through coalesce(native_issue_id::text, context_snapshot->>'issueId'),
// which no index serves, and read whole rows. These cases pin that the indexable rewrite matches the same runs.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("conversation ownership blocker issue match", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("ownership-blocker-"); db = createDb(database.connectionString); }, 30000);
  afterAll(async () => { await database?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), otherIssueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Ownership", defaultResponsibleUserId: "board", issuePrefix: `O${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Legacy", role: "engineer", adapterType: "claude_local", status: "idle" });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Target", status: "blocked", assigneeAgentId: agentId },
      { id: otherIssueId, companyId, title: "Other", status: "blocked", assigneeAgentId: agentId },
    ]);
    return { companyId, agentId, issueId, otherIssueId };
  }

  // A terminal legacy conversation run whose process is this test process, so it reads as still alive.
  async function liveTerminalRun(f: Awaited<ReturnType<typeof seed>>, link: { nativeIssueId: string | null; snapshotIssueId?: string }) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: f.companyId, agentId: f.agentId, runtimeMode: "legacy", status: "failed",
      processPid: process.pid, nativeIssueId: link.nativeIssueId,
      contextSnapshot: link.snapshotIssueId ? { issueId: link.snapshotIssueId } : {},
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    });
    return runId;
  }

  it("blocks on a live run linked by native_issue_id", async () => {
    const f = await seed();
    const runId = await liveTerminalRun(f, { nativeIssueId: f.issueId });
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toMatchObject({ runId, agentId: f.agentId, cause: "execution_owner_active" });
  });

  it("blocks on a live run linked only by context_snapshot.issueId", async () => {
    const f = await seed();
    const runId = await liveTerminalRun(f, { nativeIssueId: null, snapshotIssueId: f.issueId });
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toMatchObject({ runId });
  });

  it("ignores a snapshot issueId when native_issue_id names another issue, as the coalesce did", async () => {
    const f = await seed();
    await liveTerminalRun(f, { nativeIssueId: f.otherIssueId, snapshotIssueId: f.issueId });
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("answers a non-UUID issue id from the snapshot without a uuid cast error", async () => {
    const f = await seed();
    await liveTerminalRun(f, { nativeIssueId: null, snapshotIssueId: "not-a-uuid" });
    expect(await getConversationOwnershipBlocker(db, f.companyId, "not-a-uuid")).toMatchObject({ cause: "execution_owner_active" });
  });

  it("matches a recovery action to its run by uuid, and a malformed runId matches nothing instead of erroring", async () => {
    const f = await seed();
    const runId = await liveTerminalRun(f, { nativeIssueId: f.issueId });
    await db.update(heartbeatRuns).set({ resultJson: { conversationContinuation: "continue_conversation_v1" } }).where(eq(heartbeatRuns.id, runId));
    const base = { companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation",
      status: "open", nextAction: "Reconcile." } as const;
    const [good] = await db.insert(issueRecoveryActions).values({ ...base, fingerprint: randomUUID(), evidence: { runId } }).returning({ id: issueRecoveryActions.id });
    const [bad] = await db.insert(issueRecoveryActions).values({ ...base, fingerprint: randomUUID(), evidence: { runId: "garbage" } }).returning({ id: issueRecoveryActions.id });
    const hit = async (id: string) => (await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.id, id), conversationRecoveryActionPredicate()))).length;
    expect(await hit(good.id)).toBe(1);
    expect(await hit(bad.id)).toBe(0);
  });
});
