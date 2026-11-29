import { readFileSync, statfsSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// Opt-in measurement of migration 0298 at production scale (PAPERCLIP_INDEX_BENCH=1).
// Production activity_log on 2026-11-29: 267.5k live rows, 299 MB total, 207 MB heap (~815 B per row), 356 rows
// carrying details.sourceIssueId. This seeds the same population, then applies the migration statement the way the
// Drizzle migrator does (inside a transaction, so CONCURRENTLY is unavailable), while a second connection inserts
// activity rows (the write CREATE INDEX blocks). It reports build duration, the write stall, peak RSS and index size.
//
// Resource limits: production Postgres (Railway, slashbin-ai) runs with a 32 GB memory limit and Railway's default
// 64 MB /dev/shm (https://docs.railway.com/databases/postgresql#increasing-the-shm-size). Run it inside the same shm
// and a tighter memory cap, so a pass here implies a pass there:
//   systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0 unshare -rm sh -c \
//     'mount -t tmpfs -o size=64m tmpfs /dev/shm && exec unshare -U --map-user=1000 --map-group=1000 \
//      env TMPDIR=$HOME/.cache/pc-bench PAPERCLIP_INDEX_BENCH=1 pnpm exec vitest run src/activity-log-source-issue-index-build.bench.test.ts'
// TMPDIR must be on disk: on a tmpfs /tmp the data dir counts against the memory cap.
// PAPERCLIP_INDEX_BENCH_PARALLEL=N allows up to N parallel build workers (the /dev/shm worst case); the report
// records that ceiling, not how many workers Postgres launched.
const migrationSql = readFileSync(
  new URL("./migrations/0298_activity_log_source_issue_index.sql", import.meta.url),
  "utf8",
);
const ROWS = Number(process.env.PAPERCLIP_INDEX_BENCH_ROWS ?? 267_500);
const SOURCE_EVERY = Number(process.env.PAPERCLIP_INDEX_BENCH_SOURCE_EVERY ?? 750); // ~357 of 267.5k
const DETAIL_MD5S = Number(process.env.PAPERCLIP_INDEX_BENCH_MD5S ?? 18); // 18 x 32 hex = ~580 B, ~815 B rows
const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const run = support.supported && process.env.PAPERCLIP_INDEX_BENCH === "1";
const describeBench = run ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function cgroupFile(name: string): string | null {
  try {
    const path = readFileSync("/proc/self/cgroup", "utf8").trim().split(":").pop();
    return readFileSync(`/sys/fs/cgroup${path}/${name}`, "utf8").trim();
  } catch {
    return null;
  }
}

function shmMb(): number | null {
  try {
    const s = statfsSync("/dev/shm");
    return Math.round((s.blocks * s.bsize) / 1048576);
  } catch {
    return null;
  }
}

function peakRssKb(pid: number): number | null {
  try {
    const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

describeBench("migration 0298 build at production scale", () => {
  it("builds within budget and stalls activity writes only for the build", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-al-idx-bench-");
    cleanups.push(database.cleanup);
    const ddl = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const writer = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      // The fresh database already has 0298 applied; drop it to measure the build itself.
      await ddl`DROP INDEX IF EXISTS activity_log_source_issue_idx`;
      const companyId = randomUUID();
      await ddl`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Bench', 'BEN')`;
      const seedStart = Date.now();
      await ddl.unsafe(`
        INSERT INTO activity_log (company_id, actor_id, action, entity_type, entity_id, details)
        SELECT $1, 'agent',
          CASE WHEN g % ${SOURCE_EVERY} = 0 THEN 'project.created' ELSE 'issue.updated' END,
          'issue', gen_random_uuid()::text,
          jsonb_build_object(
            'sourceIssueId', CASE WHEN g % ${SOURCE_EVERY} = 0 THEN gen_random_uuid()::text END,
            'blob', (SELECT string_agg(md5(g::text || ':' || i::text), '') FROM generate_series(1, ${DETAIL_MD5S}) i))
        FROM generate_series(1, ${ROWS}) g`, [companyId]);
      // jsonb_build_object keeps a JSON null; production rows without the key have no sourceIssueId at all.
      await ddl`UPDATE activity_log SET details = details - 'sourceIssueId' WHERE details ->> 'sourceIssueId' IS NULL`;
      await ddl`VACUUM FULL activity_log`;
      await ddl`ANALYZE activity_log`;
      const [stats] = await ddl`
        SELECT (SELECT count(*) FROM activity_log)::int AS row_count,
               (SELECT count(*) FROM activity_log WHERE details ? 'sourceIssueId')::int AS source_rows,
               pg_total_relation_size('activity_log')::bigint AS total_bytes,
               pg_relation_size('activity_log')::bigint AS heap_bytes,
               current_setting('maintenance_work_mem') AS maintenance_work_mem,
               current_setting('shared_buffers') AS shared_buffers,
               pg_backend_pid() AS pid`;
      const seedMs = Date.now() - seedStart;

      const parallel = process.env.PAPERCLIP_INDEX_BENCH_PARALLEL;
      if (parallel) {
        await ddl.unsafe(`SET max_parallel_maintenance_workers = ${Number(parallel)}`);
        await ddl`SET min_parallel_table_scan_size = 0`;
      }
      const pid = Number(stats!.pid);
      const rssBefore = peakRssKb(pid);
      const writes: number[] = [];
      let building = true;
      const buildStart = Date.now();
      const build = ddl.begin(async (tx) => {
        await tx.unsafe(migrationSql);
      }).finally(() => { building = false; });
      // The build finishes in tens of milliseconds, so start the writer almost at once and always issue one insert.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const insertWork = (async () => {
        do {
          const t = Date.now();
          await writer`INSERT INTO activity_log (company_id, actor_id, action, entity_type, entity_id, details)
            VALUES (${companyId}, 'agent', 'issue.updated', 'issue', ${randomUUID()}, ${writer.json({ k: 1 })})`;
          writes.push(Date.now() - t);
        } while (building);
      })();
      await build;
      const buildMs = Date.now() - buildStart;
      await insertWork;
      const rssAfter = peakRssKb(pid);
      const [idx] = await ddl`SELECT pg_relation_size('activity_log_source_issue_idx')::bigint AS bytes`;

      const maxStall = Math.max(0, ...writes);
      const report = {
        rows: stats!.row_count,
        source_issue_rows: stats!.source_rows,
        table_mb: Math.round(Number(stats!.total_bytes) / 1048576),
        heap_mb: Math.round(Number(stats!.heap_bytes) / 1048576),
        maintenance_work_mem: stats!.maintenance_work_mem,
        shared_buffers: stats!.shared_buffers,
        seed_ms: seedMs,
        build_ms: buildMs,
        max_parallel_maintenance_workers_set: parallel ? Number(parallel) : null,
        inserts: writes.length,
        max_insert_stall_ms: maxStall,
        cgroup_memory_max: cgroupFile("memory.max"),
        cgroup_memory_peak_mb: (() => { const v = cgroupFile("memory.peak"); return v ? Math.round(Number(v) / 1048576) : null; })(),
        cgroup_oom_kill: (() => { const m = /oom_kill (\d+)/.exec(cgroupFile("memory.events") ?? ""); return m ? Number(m[1]) : null; })(),
        cgroup_anon_mb: (() => { const m = /^anon (\d+)/m.exec(cgroupFile("memory.stat") ?? ""); return m ? Math.round(Number(m[1]) / 1048576) : null; })(),
        dev_shm_mb: shmMb(),
        backend_peak_rss_kb_before: rssBefore,
        backend_peak_rss_kb_after: rssAfter,
        index_kb: Math.round(Number(idx!.bytes) / 1024),
      };
      console.log(`INDEX_BENCH ${JSON.stringify(report)}`);
      if (process.env.PAPERCLIP_INDEX_BENCH_OUT) writeFileSync(process.env.PAPERCLIP_INDEX_BENCH_OUT, JSON.stringify(report, null, 2));
      // Budget: the build and any write stall finish well inside a 30 s request timeout.
      expect(buildMs).toBeLessThan(30_000);
      expect(maxStall).toBeLessThan(30_000);
      expect(writes.length).toBeGreaterThan(0);
    } finally {
      await writer.end();
      await ddl.end();
    }
  }, 900_000);
});
