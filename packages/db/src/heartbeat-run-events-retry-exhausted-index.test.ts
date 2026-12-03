import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// Migration 0299: attention-exhausted-runs.ts reads heartbeat_run_events by (company_id, event_type = 'lifecycle',
// message LIKE 'Bounded retry exhausted%') with DISTINCT ON (run_id) ... ORDER BY run_id, id DESC. Every index on the
// table leads with company_id or run_id and the board has one company, so the read was a parallel sequential scan of
// the whole table on every attention-feed build (2026-12-02 prod: 133.6k rows, 1 company). The partial index holds only
// the exhaustion events, in the order the query wants.
const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const migrationSql = readFileSync(
  new URL("./migrations/0299_heartbeat_run_events_retry_exhausted_index.sql", import.meta.url),
  "utf8",
);

const ATTENTION = `SELECT DISTINCT ON (e.run_id) e.run_id, e.id, e.message FROM heartbeat_run_events e
  WHERE e.company_id = $1 AND e.event_type = 'lifecycle' AND e.message LIKE 'Bounded retry exhausted%'
  ORDER BY e.run_id ASC, e.id DESC`;

describePostgres("heartbeat_run_events retry-exhausted index (0299)", () => {
  it("answers the attention read from the partial index, custom and generic plans", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-hre-exhausted-idx-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const companyId = randomUUID();
      await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Index test', 'IDX')`;
      const [agent] = await sql`INSERT INTO agents (company_id, name) VALUES (${companyId}, 'a') RETURNING id`;
      const agentId = String(agent!.id);
      await sql`INSERT INTO heartbeat_runs (company_id, agent_id, status)
        SELECT ${companyId}, ${agentId}, 'failed' FROM generate_series(1, 3000)`;
      // ~133k events over 3000 runs; ~20% lifecycle; 25 exhaustion events (two on some runs).
      await sql`
        INSERT INTO heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, message)
        SELECT ${companyId}, r.id, ${agentId}, g,
          CASE WHEN g % 5 = 0 THEN 'lifecycle' ELSE 'item.completed' END,
          CASE WHEN g % 5 = 0 AND r.rn % 120 = 0 AND g IN (5, 10) THEN 'Bounded retry exhausted after 3 attempts'
               WHEN g % 5 = 0 THEN 'Run started'
               ELSE repeat('x', 40) END
        FROM (SELECT id, row_number() OVER () AS rn FROM heartbeat_runs) r, generate_series(1, 45) g`;
      await sql`ANALYZE heartbeat_run_events`;

      const plan = async (q: string, params: string[]) =>
        (await sql.unsafe(`EXPLAIN ${q}`, params)).map((row) => String(row["QUERY PLAN"])).join("\n");

      await sql`DROP INDEX heartbeat_run_events_retry_exhausted_idx`; // the test database already ran 0299; remove it to measure the "before" plan
      const before = await plan(ATTENTION, [companyId]);
      console.log("BEFORE\n" + before);
      expect(before).toMatch(/Seq Scan on heartbeat_run_events/);

      const t0 = performance.now();
      await sql.unsafe(migrationSql);
      console.log(`index build ms: ${(performance.now() - t0).toFixed(0)}`);
      await sql`ANALYZE heartbeat_run_events`;

      const custom = await plan(ATTENTION, [companyId]);
      console.log("AFTER (custom)\n" + custom);
      expect(custom).not.toMatch(/Seq Scan on heartbeat_run_events/);
      expect(custom).toMatch(/heartbeat_run_events_retry_exhausted_idx/);

      await sql.unsafe(`PREPARE attn(uuid) AS ${ATTENTION}`);
      await sql`SET plan_cache_mode = force_generic_plan`;
      const generic = (await sql.unsafe(`EXPLAIN EXECUTE attn('${companyId}')`))
        .map((row) => String(row["QUERY PLAN"])).join("\n");
      console.log("AFTER (generic)\n" + generic);
      expect(generic).not.toMatch(/Seq Scan on heartbeat_run_events/);
      expect(generic).toMatch(/heartbeat_run_events_retry_exhausted_idx/);

      const rows = await sql.unsafe(`EXECUTE attn('${companyId}')`);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => String(r.message).startsWith("Bounded retry exhausted"))).toBe(true);

      // activity.ts runsForIssue reads exhaustion by an explicit run-id list; that shape already has an index.
      const ids = (await sql`SELECT id FROM heartbeat_runs LIMIT 25`).map((r) => String(r.id));
      const byRuns = await plan(
        `SELECT e.run_id, e.message FROM heartbeat_run_events e
         WHERE e.run_id IN (${ids.map((_, i) => `$${i + 1}`).join(",")}) AND e.event_type = 'lifecycle'
           AND e.message LIKE 'Bounded retry exhausted%' ORDER BY e.run_id ASC, e.id DESC`,
        ids,
      );
      console.log("activity.ts shape\n" + byRuns);
      expect(byRuns).not.toMatch(/Seq Scan/);
    } finally {
      await sql.end();
    }
  }, 120_000);
});
