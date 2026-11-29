import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// Opt-in measurement of migration 0297 at production scale (PAPERCLIP_INDEX_BENCH=1).
// Production heartbeat_runs on 2026-11-28: 21.8k live rows, 854 MB total (mostly TOASTed
// context_snapshot, ~39 KB per row). This seeds the same population with incompressible
// snapshots, then applies the migration statement the way the Drizzle migrator does (inside a
// transaction, so CONCURRENTLY is unavailable), while a second connection inserts and updates
// heartbeat runs. It reports build duration, the write stall, backend peak RSS and index size.
const migrationSql = readFileSync(
  new URL("./migrations/0297_heartbeat_context_paperclip_issue_index.sql", import.meta.url),
  "utf8",
);
const ROWS = Number(process.env.PAPERCLIP_INDEX_BENCH_ROWS ?? 21_800);
const SNAPSHOT_MD5S = Number(process.env.PAPERCLIP_INDEX_BENCH_MD5S ?? 1_220); // 1220 x 32 hex = ~39 KB
const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const run = support.supported && process.env.PAPERCLIP_INDEX_BENCH === "1";
const describeBench = run ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function peakRssKb(pid: number): number | null {
  try {
    const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

describeBench("migration 0297 build at production scale", () => {
  it("builds within budget and stalls heartbeat writes only for the build", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-hb-idx-bench-");
    cleanups.push(database.cleanup);
    const ddl = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const writer = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      // The fresh database already has 0297 applied; drop it to measure the build itself.
      await ddl`DROP INDEX IF EXISTS heartbeat_runs_company_ctx_pc_issue_created_idx`;
      const companyId = randomUUID();
      const agentId = randomUUID();
      await ddl`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Bench', 'BEN')`;
      await ddl`INSERT INTO agents (id, company_id, name, role, adapter_type) VALUES (${agentId}, ${companyId}, 'Bench agent', 'engineer', 'process')`;
      const seedStart = Date.now();
      await ddl.unsafe(`
        INSERT INTO heartbeat_runs (company_id, agent_id, context_snapshot)
        SELECT $1, $2,
          jsonb_build_object(
            CASE WHEN g % 2 = 0 THEN 'issueId' ELSE 'taskId' END, gen_random_uuid()::text,
            'paperclipIssue', CASE WHEN g % 3 = 0 THEN jsonb_build_object('id', gen_random_uuid()::text) END,
            'blob', (SELECT string_agg(md5(g::text || ':' || i::text), '') FROM generate_series(1, ${SNAPSHOT_MD5S}) i))
        FROM generate_series(1, ${ROWS}) g`, [companyId, agentId]);
      await ddl`ANALYZE heartbeat_runs`;
      const [stats] = await ddl`
        SELECT (SELECT count(*) FROM heartbeat_runs)::int AS row_count, (SELECT reltuples::bigint FROM pg_class WHERE relname = 'heartbeat_runs') AS reltuples, pg_total_relation_size('heartbeat_runs')::bigint AS total_bytes,
               current_setting('maintenance_work_mem') AS maintenance_work_mem,
               current_setting('shared_buffers') AS shared_buffers,
               pg_backend_pid() AS pid`;
      const seedMs = Date.now() - seedStart;

      const pid = Number(stats!.pid);
      const rssBefore = peakRssKb(pid);
      const writes: Array<{ kind: string; ms: number }> = [];
      let building = true;
      const buildStart = Date.now();
      const build = ddl.begin(async (tx) => {
        await tx.unsafe(migrationSql);
      }).finally(() => { building = false; });
      // A heartbeat insert and a progress update issued while the build runs.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const writerWork = (async () => {
        while (building) {
          let t = Date.now();
          const [row] = await writer`INSERT INTO heartbeat_runs (company_id, agent_id, context_snapshot)
            VALUES (${companyId}, ${agentId}, ${writer.json({ issueId: randomUUID() })}) RETURNING id`;
          writes.push({ kind: "insert", ms: Date.now() - t });
          t = Date.now();
          await writer`UPDATE heartbeat_runs SET updated_at = now() WHERE id = ${row!.id}`;
          writes.push({ kind: "update", ms: Date.now() - t });
        }
      })();
      await build;
      const buildMs = Date.now() - buildStart;
      await writerWork;
      const rssAfter = peakRssKb(pid);
      const [idx] = await ddl`SELECT pg_relation_size('heartbeat_runs_company_ctx_pc_issue_created_idx')::bigint AS bytes`;

      const maxStall = Math.max(...writes.map((w) => w.ms));
      const report = {
        rows: stats!.row_count,
        reltuples: Number(stats!.reltuples),
        table_mb: Math.round(Number(stats!.total_bytes) / 1048576),
        maintenance_work_mem: stats!.maintenance_work_mem,
        shared_buffers: stats!.shared_buffers,
        seed_ms: seedMs,
        build_ms: buildMs,
        writes_during_build: writes.length,
        max_write_stall_ms: maxStall,
        backend_peak_rss_kb_before: rssBefore,
        backend_peak_rss_kb_after: rssAfter,
        index_kb: Math.round(Number(idx!.bytes) / 1024),
      };
      console.log(`INDEX_BENCH ${JSON.stringify(report)}`);
      if (process.env.PAPERCLIP_INDEX_BENCH_OUT) writeFileSync(process.env.PAPERCLIP_INDEX_BENCH_OUT, JSON.stringify(report, null, 2));
      // Budget: the build and any write stall finish well inside a 30 s request timeout.
      expect(buildMs).toBeLessThan(30_000);
      expect(maxStall).toBeLessThan(30_000);
    } finally {
      await writer.end();
      await ddl.end();
    }
  }, 900_000);
});
