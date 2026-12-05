import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// Migration 0301: latestRecoveryActionRun asks for the newest heartbeat run of one recovery action,
//   WHERE company_id = $1 AND context_snapshot ->> 'recoveryActionId' = $2 ORDER BY created_at DESC NULLS LAST, id DESC LIMIT 1.
// With no index on the key every call filtered the company's whole run set (prod: median 2.4 s, ~24.8k rows removed,
// ~220k buffers, 8 calls a minute). The (company_id, key, created_at DESC) index turns it into one probe.
// The ORDER BY latestRecoveryActionRun sends, read from its source so this test fails if the two drift apart.
const serviceSource = readFileSync(
  fileURLToPath(new URL("../../../server/src/services/recovery/service.ts", import.meta.url)),
  "utf8",
);
const LATEST_RECOVERY_ACTION_RUN_ORDER = (() => {
  const body = serviceSource.slice(serviceSource.indexOf("async function latestRecoveryActionRun"));
  const order = body.match(/\.orderBy\(sql`\$\{heartbeatRuns\.createdAt\} (desc nulls last)`, desc\(heartbeatRuns\.id\)\)/);
  if (!order) throw new Error("latestRecoveryActionRun must order by created_at desc nulls last, id desc (the index order)");
  return "created_at DESC NULLS LAST, id DESC";
})();

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

describePostgres("heartbeat_runs recoveryActionId context index (0301)", () => {
  it("answers the latest-run-for-a-recovery-action lookup from the index", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-hb-recovery-action-idx-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const actionId = randomUUID();
      await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Index test', 'IDX')`;
      await sql`INSERT INTO agents (id, company_id, name, role, adapter_type) VALUES (${agentId}, ${companyId}, 'Index agent', 'engineer', 'process')`;
      await sql`
        INSERT INTO heartbeat_runs (company_id, agent_id, context_snapshot, created_at)
        SELECT ${companyId}, ${agentId},
          CASE WHEN g % 500 = 0
            THEN jsonb_build_object('recoveryActionId', ${actionId}::text, 'pad', repeat('x', 200))
            ELSE jsonb_build_object('issueId', gen_random_uuid()::text, 'pad', repeat('x', 200))
          END,
          now() - (g || ' seconds')::interval
        FROM generate_series(1, 20000) g`;
      await sql`ANALYZE heartbeat_runs`;

      const explain = async (orderBy: string) => (await sql.unsafe(
        `EXPLAIN SELECT * FROM heartbeat_runs
          WHERE company_id = $1 AND context_snapshot ->> 'recoveryActionId' = $2
          ORDER BY ${orderBy} LIMIT 1`,
        [companyId, actionId],
      )).map((row) => String(row["QUERY PLAN"])).join("\n");
      const fullSort = /->\s+Sort\b/;

      // The index is DESC NULLS LAST (drizzle's .desc()). A plain DESC (NULLS FIRST) order cannot be read from it, so
      // the plan sorts every matching row; under LIMIT 1 prod then chose the broad company index instead and stayed
      // at 2.3 s a call (2026-12-05, after 0301 shipped). The query must ask for the order the index holds.
      expect(await explain("created_at DESC, id DESC")).toMatch(fullSort);

      const plan = await explain(LATEST_RECOVERY_ACTION_RUN_ORDER);
      expect(plan).not.toMatch(/Seq Scan on heartbeat_runs/);
      expect(plan).not.toMatch(fullSort);
      expect(plan).toMatch(/heartbeat_runs_company_ctx_recovery_action_created_idx/);
    } finally {
      await sql.end();
    }
  }, 60_000);
});
