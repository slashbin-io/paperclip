import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// Migration 0297: run-secret-redaction's valuesForIssue filters heartbeat_runs on
// company_id AND (ctx->>'issueId' = $ OR ctx->'paperclipIssue'->>'id' = $). With only the first arm
// indexed, the OR forced a sequential scan of the whole table on every issue read (2026-11-28 prod
// probe: 314 of 503 active samples). Both arms indexed lets Postgres answer it with a BitmapOr.
const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

describePostgres("heartbeat_runs paperclipIssue context index (0297)", () => {
  it("answers the redaction lookup by issue without a sequential scan", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-hb-pc-issue-idx-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const companyId = randomUUID();
      const agentId = randomUUID();
      await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Index test', 'IDX')`;
      await sql`INSERT INTO agents (id, company_id, name, role, adapter_type) VALUES (${agentId}, ${companyId}, 'Index agent', 'engineer', 'process')`;
      await sql`
        INSERT INTO heartbeat_runs (company_id, agent_id, context_snapshot)
        SELECT ${companyId}, ${agentId},
          CASE WHEN g % 2 = 0
            THEN jsonb_build_object('issueId', gen_random_uuid()::text, 'pad', repeat('x', 200))
            ELSE jsonb_build_object('paperclipIssue', jsonb_build_object('id', gen_random_uuid()::text), 'pad', repeat('x', 200))
          END
        FROM generate_series(1, 20000) g`;
      await sql`ANALYZE heartbeat_runs`;

      const issueId = randomUUID();
      const plan = (await sql.unsafe(
        `EXPLAIN SELECT jsonb_build_object('paperclipSecretRedactions', context_snapshot -> 'paperclipSecretRedactions')
           FROM heartbeat_runs
          WHERE company_id = $1
            AND (context_snapshot ->> 'issueId' = $2 OR context_snapshot -> 'paperclipIssue' ->> 'id' = $2)`,
        [companyId, issueId],
      )).map((row) => String(row["QUERY PLAN"])).join("\n");

      expect(plan).not.toMatch(/Seq Scan on heartbeat_runs/);
      expect(plan).toMatch(/heartbeat_runs_company_ctx_issue_created_idx/);
      expect(plan).toMatch(/heartbeat_runs_company_ctx_pc_issue_created_idx/);
    } finally {
      await sql.end();
    }
  }, 60_000);
});
