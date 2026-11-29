import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "@paperclipai/db";
import { createDb, type Db } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { activityService } from "../services/activity.ts";

// activityService.runsForIssue used `issueId = $ OR EXISTS (activity_log ... run_id = heartbeat_runs.id)`. Postgres
// cannot index an OR whose arm is a correlated subquery, so it walked every run of the company and detoasted each
// context_snapshot to test it (2026-11-29 prod EXPLAIN: 2,065 ms, 183k buffers for a 2-run issue). The rewrite is
// `id IN (indexed branch UNION indexed branch)`. This test pins both halves: the rows are exactly the OR form's rows,
// and the plan reaches them through the two indexes with no per-row subplan.
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

// The pre-rewrite predicate, verbatim in meaning, as the oracle.
const OR_FORM = `SELECT hr.id::text AS id FROM heartbeat_runs hr
  INNER JOIN agents a ON a.id = hr.agent_id AND a.company_id = hr.company_id
  WHERE hr.company_id = $1 AND (hr.context_snapshot ->> 'issueId' = $2 OR EXISTS (
    SELECT 1 FROM activity_log al WHERE al.company_id = $1 AND al.entity_type = 'issue'
      AND al.entity_id = $2 AND al.run_id = hr.id))
  ORDER BY hr.created_at DESC, hr.id`;

describePostgres("runsForIssue as an indexed UNION", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  // The raw postgres.js client under createDb: server does not depend on the driver directly.
  let sql: any;
  let owner: ReturnType<typeof createDb>;
  let db: Db;
  const captured: Array<{ query: string; params: unknown[] }> = [];
  const companyA = randomUUID();
  const companyB = randomUUID();
  const agentA = randomUUID();
  const agentB = randomUUID();
  const issue = randomUUID();
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-issue-runs-union-");
    owner = createDb(database.connectionString);
    sql = (owner as unknown as { $client: unknown }).$client;
    db = drizzle(sql, {
      schema,
      logger: { logQuery: (query, params) => { if (/from "heartbeat_runs"/i.test(query)) captured.push({ query, params }); } },
    }) as unknown as Db;

    await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyA}, 'A', 'UNA'), (${companyB}, 'B', 'UNB')`;
    await sql`INSERT INTO agents (id, company_id, name, role, status, adapter_type)
      VALUES (${agentA}, ${companyA}, 'Coder A', 'engineer', 'idle', 'codex_local'),
             (${agentB}, ${companyB}, 'Coder B', 'engineer', 'idle', 'codex_local')`;
    // 4,000 unrelated runs in company A, each with a padded context like production's (~31 kB there).
    await sql`INSERT INTO heartbeat_runs (company_id, agent_id, status, context_snapshot, created_at)
      SELECT ${companyA}, ${agentA}, 'succeeded',
        jsonb_build_object('issueId', gen_random_uuid()::text, 'pad', repeat(md5(g::text), 64)),
        now() - (g || ' minutes')::interval
      FROM generate_series(1, 4000) g`;
    // 20,000 activity rows on other issues, half of them carrying a run.
    await sql`INSERT INTO activity_log (company_id, actor_id, action, entity_type, entity_id, run_id)
      SELECT ${companyA}, 'agent', 'issue.updated', 'issue', gen_random_uuid()::text,
        CASE WHEN g % 2 = 0 THEN (SELECT id FROM heartbeat_runs ORDER BY id OFFSET (g % 4000) LIMIT 1) END
      FROM generate_series(1, 20000) g`;

    const run = async (key: string, company: string, agent: string, context: Record<string, unknown>, minutesAgo: number) => {
      ids[key] = randomUUID();
      await sql`INSERT INTO heartbeat_runs (id, company_id, agent_id, status, context_snapshot, created_at)
        VALUES (${ids[key]}, ${company}, ${agent}, 'succeeded', ${JSON.stringify(context)}::jsonb, now() - make_interval(mins => ${minutesAgo}::int))`;
    };
    const activity = async (company: string, runId: string | null, entityId = issue) => {
      await sql`INSERT INTO activity_log (company_id, actor_id, action, entity_type, entity_id, run_id)
        VALUES (${company}, 'agent', 'issue.updated', 'issue', ${entityId}, ${runId})`;
    };
    await run("contextOnly", companyA, agentA, { issueId: issue }, 1);
    await run("activityOnly", companyA, agentA, { issueId: randomUUID() }, 2);
    await run("both", companyA, agentA, { issueId: issue }, 3);
    await run("otherIssueActivity", companyA, agentA, { issueId: randomUUID() }, 4);
    await run("otherCompanyContext", companyB, agentB, { issueId: issue }, 5);
    await run("otherCompanyActivity", companyB, agentB, {}, 6);
    await run("noIssueKey", companyA, agentA, { taskId: issue }, 7);
    await activity(companyA, ids.activityOnly!);
    await activity(companyA, ids.activityOnly!); // two activity rows for one run: still one result row
    await activity(companyA, ids.both!);
    await activity(companyA, ids.otherIssueActivity!, randomUUID());
    await activity(companyA, null); // issue activity without a run
    await activity(companyB, ids.otherCompanyActivity!);
    await activity(companyA, ids.otherCompanyActivity!); // A's log naming B's run: the run's company still rules
    await sql`ANALYZE heartbeat_runs`;
    await sql`ANALYZE activity_log`;
  }, 120_000);

  afterAll(async () => {
    await sql?.end();
    await database?.cleanup();
  });

  it("returns exactly the rows the OR form returned", async () => {
    const oracle = (await sql.unsafe(OR_FORM, [companyA, issue])).map((r: { id: unknown }) => String(r.id));
    expect(oracle).toEqual([ids.contextOnly, ids.activityOnly, ids.both]);
    const runs = await activityService(db).runsForIssue(companyA, issue);
    expect(runs.map((r) => r.runId)).toEqual(oracle);

    const oracleB = (await sql.unsafe(OR_FORM, [companyB, issue])).map((r: { id: unknown }) => String(r.id));
    expect(oracleB).toEqual([ids.otherCompanyContext, ids.otherCompanyActivity]);
    expect((await activityService(db).runsForIssue(companyB, issue)).map((r) => r.runId)).toEqual(oracleB);

    const none = randomUUID();
    expect(await activityService(db).runsForIssue(companyA, none)).toEqual([]);
  }, 60_000);

  it("plans both branches on their indexes, with no per-run subplan", async () => {
    captured.length = 0;
    await activityService(db).runsForIssue(companyA, issue);
    const listQuery = captured.find((c) => /order by "heartbeat_runs"."created_at" desc/i.test(c.query));
    expect(listQuery, "runsForIssue's list query was not captured").toBeTruthy();
    const plan = (await sql.unsafe(`EXPLAIN ${listQuery!.query}`, listQuery!.params as never[]))
      .map((row: Record<string, unknown>) => String(row["QUERY PLAN"])).join("\n");
    expect(plan).toMatch(/heartbeat_runs_company_ctx_issue_created_idx/);
    expect(plan).toMatch(/activity_log_entity_type_id_idx/);
    expect(plan).not.toMatch(/SubPlan/);
  }, 60_000);
});
