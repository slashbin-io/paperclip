import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// Migration 0298: activity.forIssue filters activity_log on (entity_type = $ AND entity_id = $) OR
// ((action = $ OR action = $) AND details->>'sourceIssueId' = $ AND company_id = (...)). With only the first arm
// indexed, the OR forced a parallel sequential scan of the whole table on every issue activity read
// (2026-11-29 prod EXPLAIN: 254k rows, 25k buffers per call). Both arms indexed lets Postgres use a BitmapOr.
// Drizzle binds every value, the action literals included, so the generic plan must also use the index.
const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const FOR_ISSUE = `SELECT * FROM activity_log
  WHERE ((entity_type = $1 AND entity_id = $2)
     OR ((action = $3 OR action = $4) AND details ->> 'sourceIssueId' = $5
         AND company_id = (SELECT company_id FROM issues WHERE id = $6)))
  ORDER BY created_at DESC`;

describePostgres("activity_log sourceIssueId index (0298)", () => {
  it("answers forIssue without a sequential scan, custom and generic plans", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-al-src-issue-idx-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const companyId = randomUUID();
      await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Index test', 'IDX')`;
      const [issue] = await sql`INSERT INTO issues (company_id, title) VALUES (${companyId}, 'Index issue') RETURNING id`;
      const issueId = String(issue!.id);
      await sql`
        INSERT INTO activity_log (company_id, actor_id, action, entity_type, entity_id, details)
        SELECT ${companyId}, 'agent', 'issue.updated', 'issue', gen_random_uuid()::text,
          CASE WHEN g % 500 = 0
            THEN jsonb_build_object('sourceIssueId', gen_random_uuid()::text, 'pad', repeat('x', 200))
            ELSE jsonb_build_object('pad', repeat('x', 200))
          END
        FROM generate_series(1, 20000) g`;
      await sql`INSERT INTO activity_log (company_id, actor_id, action, entity_type, entity_id, details)
        VALUES (${companyId}, 'agent', 'project.created', 'project', ${randomUUID()}, ${sql.json({ sourceIssueId: issueId })})`;
      await sql`ANALYZE activity_log`;
      const params = ["issue", issueId, "project.created", "company.skill_created", issueId, issueId];

      const custom = (await sql.unsafe(`EXPLAIN ${FOR_ISSUE}`, params))
        .map((row) => String(row["QUERY PLAN"])).join("\n");
      expect(custom).not.toMatch(/Seq Scan on activity_log/);
      expect(custom).toMatch(/activity_log_entity_type_id_idx/);
      expect(custom).toMatch(/activity_log_source_issue_idx/);

      await sql.unsafe(`PREPARE for_issue(text, text, text, text, text, uuid) AS ${FOR_ISSUE}`);
      await sql`SET plan_cache_mode = force_generic_plan`;
      const generic = (await sql.unsafe(
        `EXPLAIN EXECUTE for_issue('issue', '${issueId}', 'project.created', 'company.skill_created', '${issueId}', '${issueId}')`,
      )).map((row) => String(row["QUERY PLAN"])).join("\n");
      expect(generic).not.toMatch(/Seq Scan on activity_log/);
      expect(generic).toMatch(/activity_log_source_issue_idx/);

      const rows = await sql.unsafe(`EXECUTE for_issue('issue', '${issueId}', 'project.created', 'company.skill_created', '${issueId}', '${issueId}')`);
      expect(rows.map((r) => r.action)).toEqual(["project.created"]);
    } finally {
      await sql.end();
    }
  }, 60_000);
});
