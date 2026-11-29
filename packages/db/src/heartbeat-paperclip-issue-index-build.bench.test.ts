import { readFileSync, statfsSync, writeFileSync } from "node:fs";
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
//
// Resource limits: production Postgres (Railway, slashbin-ai) runs with a 32 GB memory limit (4-6 GB used,
// 2026-11-28) and Railway's default 64 MB /dev/shm (no RAILWAY_SHM_SIZE_BYTES override;
// https://docs.railway.com/databases/postgresql#increasing-the-shm-size). Run it inside the same shm and a
// tighter memory cap, so a pass here implies a pass there:
//   systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0 unshare -rm sh -c \
//     'mount -t tmpfs -o size=64m tmpfs /dev/shm && exec unshare -U --map-user=1000 --map-group=1000 \
//      env TMPDIR=$HOME/.cache/pc-bench PAPERCLIP_INDEX_BENCH=1 pnpm exec vitest run src/heartbeat-paperclip-issue-index-build.bench.test.ts'
// TMPDIR must be on disk: on a tmpfs /tmp the data dir counts against the memory cap.
// The report records the limits it actually ran under (cgroup memory.max and memory.peak, /dev/shm size).
// PAPERCLIP_INDEX_BENCH_PARALLEL=N allows up to N parallel build workers (the /dev/shm worst case); the
// report records that ceiling, not how many workers Postgres launched.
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

describeBench("migration 0297 build at production scale", () => {
  it("builds within budget and stalls heartbeat writes only for the build", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-hb-idx-bench-");
    cleanups.push(database.cleanup);
    const ddl = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const writer = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const updater = postgres(database.connectionString, { max: 1, onnotice: () => {} });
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

      const parallel = process.env.PAPERCLIP_INDEX_BENCH_PARALLEL;
      if (parallel) {
        await ddl.unsafe(`SET max_parallel_maintenance_workers = ${Number(parallel)}`);
        await ddl`SET min_parallel_table_scan_size = 0`;
      }
      const [existing] = await updater`SELECT id FROM heartbeat_runs LIMIT 1`;
      const pid = Number(stats!.pid);
      const rssBefore = peakRssKb(pid);
      const writes: Array<{ kind: string; ms: number }> = [];
      let building = true;
      const buildStart = Date.now();
      const build = ddl.begin(async (tx) => {
        await tx.unsafe(migrationSql);
      }).finally(() => { building = false; });
      // A heartbeat insert and a progress update on an existing run, each on its own connection, issued while
      // the build runs, so neither waits behind the other.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const timed = async (kind: string, q: () => Promise<unknown>) => {
        const t = Date.now();
        await q();
        writes.push({ kind, ms: Date.now() - t });
      };
      const insertWork = (async () => {
        while (building) {
          await timed("insert", () => writer`INSERT INTO heartbeat_runs (company_id, agent_id, context_snapshot)
            VALUES (${companyId}, ${agentId}, ${writer.json({ issueId: randomUUID() })})`);
        }
      })();
      const updateWork = (async () => {
        while (building) {
          await timed("update", () => updater`UPDATE heartbeat_runs SET updated_at = now() WHERE id = ${existing!.id}`);
        }
      })();
      await build;
      const buildMs = Date.now() - buildStart;
      await Promise.all([insertWork, updateWork]);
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
        // The configured ceiling, not measured participation: Postgres may launch fewer workers.
        max_parallel_maintenance_workers_set: parallel ? Number(parallel) : null,
        inserts: writes.filter((w) => w.kind === "insert").length,
        updates: writes.filter((w) => w.kind === "update").length,
        max_insert_stall_ms: Math.max(0, ...writes.filter((w) => w.kind === "insert").map((w) => w.ms)),
        max_update_stall_ms: Math.max(0, ...writes.filter((w) => w.kind === "update").map((w) => w.ms)),
        max_write_stall_ms: maxStall,
        cgroup_memory_max: cgroupFile("memory.max"),
        cgroup_memory_peak_mb: (() => { const v = cgroupFile("memory.peak"); return v ? Math.round(Number(v) / 1048576) : null; })(),
        // memory.peak includes reclaimable page cache from the seed; oom_kill and anon are the pressure signals.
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
      expect(writes.some((w) => w.kind === "insert")).toBe(true);
      expect(writes.some((w) => w.kind === "update")).toBe(true);
    } finally {
      await writer.end();
      await updater.end();
      await ddl.end();
    }
  }, 900_000);
});
