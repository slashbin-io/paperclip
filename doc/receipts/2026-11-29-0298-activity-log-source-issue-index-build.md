# Migration 0298 index build: production-limit receipt

Migration 0298 builds
`activity_log_source_issue_idx` (partial, on `details->>'sourceIssueId'` where it is not null) at boot, inside the migrator's transaction (no CONCURRENTLY).
Measured 2026-11-29 with the fork's opt-in bench
(`packages/db/src/activity-log-source-issue-index-build.bench.test.ts`, slashbin-io/paperclip PR #38),
while a concurrent INSERT connection writes.

## Production, observed 2026-11-29

- Rows: `activity_log` 254k–268k live rows, 299 MB total, 207 MB heap; 356 rows carry `sourceIssueId` (read-only probe, slashbin_paperclip_prod).
- Memory: Railway limit 32 GB (slashbin-ai-postgres-dev, production).
- /dev/shm: 64 MB, Railway's default; no `RAILWAY_SHM_SIZE_BYTES` override
  (https://docs.railway.com/databases/postgresql#increasing-the-shm-size).

## Bench limits, enforced and tighter than production

- Memory: a cgroup with `MemoryMax=2G` and `MemorySwapMax=0`, 16 times below production.
- /dev/shm: a private 64 MB tmpfs.
- Data dir: on disk.
- The report reads both limits back from inside the run (`cgroup_memory_max`, `dev_shm_mb`).

```
systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0 unshare -rm sh -c \
  'mount -t tmpfs -o size=64m tmpfs /dev/shm && exec unshare -U --map-user=1000 --map-group=1000 \
   env TMPDIR=$HOME/.cache/pc-bench PAPERCLIP_INDEX_BENCH=1 PAPERCLIP_INDEX_BENCH_OUT=<out>.json [PAPERCLIP_INDEX_BENCH_PARALLEL=4] \
   pnpm exec vitest run src/activity-log-source-issue-index-build.bench.test.ts'
```

## Results

| Run | Rows / heap | Build | Max insert stall | Backend peak RSS | cgroup anon | OOM kills | /dev/shm |
|---|---|---|---|---|---|---|---|
| default | 267,500 / 209 MB | 23 ms | 31 ms | 183 MB (unchanged by the build) | 406 MB | 0 | 64 MB |
| up to 4 parallel workers (ceiling set; launched count not observed) | 267,500 / 209 MB | 21 ms | 30 ms | 183 MB (unchanged by the build) | 393 MB | 0 | 64 MB |

- **Memory:** the build stayed far inside a 2 GB cap with no OOM kill, and production has 32 GB.
  `cgroup_memory_peak_mb` reads 2048 because the seed fills reclaimable page cache, not because of pressure.
  The evidence of no pressure is `oom_kill 0` and about 400 MB anonymous memory. The index is 40 kB.
- **/dev/shm:** the 4-worker-ceiling build completed inside 64 MB with no "could not resize shared memory segment" error.
- **Locking:** inserts waited at most 31 ms and then succeeded. Reads are never blocked.

Raw reports:

```json
{
  "rows": 267500,
  "source_issue_rows": 356,
  "table_mb": 242,
  "heap_mb": 209,
  "maintenance_work_mem": "64MB",
  "shared_buffers": "128MB",
  "seed_ms": 16162,
  "build_ms": 23,
  "max_parallel_maintenance_workers_set": null,
  "inserts": 1,
  "max_insert_stall_ms": 31,
  "cgroup_memory_max": "2147483648",
  "cgroup_memory_peak_mb": 2048,
  "cgroup_oom_kill": 0,
  "cgroup_anon_mb": 406,
  "dev_shm_mb": 64,
  "backend_peak_rss_kb_before": 187028,
  "backend_peak_rss_kb_after": 187028,
  "index_kb": 40
}
{
  "rows": 267500,
  "source_issue_rows": 356,
  "table_mb": 242,
  "heap_mb": 209,
  "maintenance_work_mem": "64MB",
  "shared_buffers": "128MB",
  "seed_ms": 12933,
  "build_ms": 21,
  "max_parallel_maintenance_workers_set": 4,
  "inserts": 1,
  "max_insert_stall_ms": 30,
  "cgroup_memory_max": "2147483648",
  "cgroup_memory_peak_mb": 2048,
  "cgroup_oom_kill": 0,
  "cgroup_anon_mb": 393,
  "dev_shm_mb": 64,
  "backend_peak_rss_kb_before": 187248,
  "backend_peak_rss_kb_after": 187248,
  "index_kb": 40
}
```
