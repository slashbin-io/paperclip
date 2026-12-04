import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// Migration 0300: the issue list orders by canonical last activity, which runs issueLatestLogAtExpr
// (server/src/services/issues.ts) once per listed issue: MAX(activity_log.created_at) for that issue, scoped to the
// company and excluding the local inbox actions. On activity_log_entity_type_id_idx alone, each MAX reads and filters
// every activity row of the issue. Prod 2026-12-03: 303.8k activity_log index scans in 120 s, about 49 evaluations of
// a 6.2k-issue list, and the list statement was the top sampled query. Ending an index in created_at turns each MAX into
// one backward probe. Drizzle binds every value, so the generic plan must use it too.
const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

// Same shape as issueLatestLogAtExpr, correlated to issues the way issueListOrderBy uses it.
const LIST_ORDER = `SELECT i.id,
    (SELECT MAX(a.created_at) FROM activity_log a
      WHERE a.company_id = $1 AND a.entity_type = 'issue' AND a.entity_id = i.id::text
        AND a.action NOT IN ($2, $3, $4, $5)) AS last_log_at
  FROM issues i
  WHERE i.company_id = $1
  ORDER BY last_log_at DESC NULLS LAST, i.id DESC`;
const LOCAL_INBOX_ACTIONS = ["issue.read_marked", "issue.read_unmarked", "issue.inbox_archived", "issue.inbox_unarchived"];

function planText(rows: Array<Record<string, unknown>>) {
  return rows.map((row) => String(row["QUERY PLAN"])).join("\n");
}

describePostgres("activity_log company/entity/created index (0300)", () => {
  it("answers the per-issue last-activity MAX with one backward probe, custom and generic plans", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-al-entity-created-idx-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const companyId = randomUUID();
      await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Index test', 'IDX')`;
      await sql`
        INSERT INTO issues (company_id, title)
        SELECT ${companyId}, 'Issue ' || g FROM generate_series(1, 300) g`;
      await sql`
        INSERT INTO activity_log (company_id, actor_id, action, entity_type, entity_id, created_at, details)
        SELECT ${companyId}, 'agent',
          CASE WHEN g % 4 = 0 THEN 'issue.read_marked' ELSE 'issue.updated' END,
          'issue', i.id::text, now() - (g || ' minutes')::interval, jsonb_build_object('pad', repeat('x', 200))
        FROM issues i, generate_series(1, 40) g
        WHERE i.company_id = ${companyId}`;
      await sql`ANALYZE issues`;
      await sql`ANALYZE activity_log`;
      const params = [companyId, ...LOCAL_INBOX_ACTIONS];

      const custom = planText(await sql.unsafe(`EXPLAIN ${LIST_ORDER}`, params));
      expect(custom).toMatch(/Index Scan Backward using activity_log_company_entity_created_idx/);
      expect(custom).not.toMatch(/activity_log_entity_type_id_idx/);

      await sql.unsafe(`PREPARE list_order(uuid, text, text, text, text) AS ${LIST_ORDER}`);
      await sql`SET plan_cache_mode = force_generic_plan`;
      const execute = `EXECUTE list_order('${companyId}', ${LOCAL_INBOX_ACTIONS.map((a) => `'${a}'`).join(", ")})`;
      const generic = planText(await sql.unsafe(`EXPLAIN ${execute}`));
      expect(generic).toMatch(/Index Scan Backward using activity_log_company_entity_created_idx/);
      expect(generic).not.toMatch(/activity_log_entity_type_id_idx/);

      // The backward probe skips the excluded inbox actions: the newest row (g = 1) is issue.updated, so every
      // issue's last activity is its g = 1 timestamp; a local inbox action never becomes the answer.
      const [newestExcluded] = await sql`
        UPDATE activity_log SET action = 'issue.read_marked', created_at = now() + interval '1 hour'
        WHERE id = (SELECT id FROM activity_log WHERE company_id = ${companyId} ORDER BY created_at DESC LIMIT 1)
        RETURNING entity_id`;
      const rows = await sql.unsafe(execute);
      const row = rows.find((r) => r.id === newestExcluded!.entity_id);
      expect(row).toBeDefined();
      expect(new Date(row!.last_log_at as string).getTime()).toBeLessThan(Date.now());
      expect(rows).toHaveLength(300);
    } finally {
      await sql.end();
    }
  }, 60_000);
});
