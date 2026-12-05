import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Structural guard: heartbeat_runs.context_snapshot is a ~39 KB-per-row jsonb column, so a predicate on a key with no
// expression index scans and detoasts the company's runs (0297 and 0301 each fixed one such key after it became the
// top query in production). Every key the server reads out of context_snapshot must either be declared as an
// expression index in schema/heartbeat_runs.ts or be allowlisted below with the reason it is safe un-indexed.
// An allowlist entry that is now indexed or no longer used fails too, so the list cannot rot.

const KEY_ACCESS = /(?:contextSnapshot\}?|context_snapshot)\s*(?:->>?|#>>?)\s*'([A-Za-z0-9_]+)'/g;

// A key read here but never the leading filter of a heartbeat_runs scan. Add a key only with a reason that holds
// for every use site; a new key that filters runs on its own needs an index (and a migration) instead.
const UNINDEXED_KEY_ALLOWLIST: Record<string, string> = {
  wakeCommentId: "Join/secondary predicate on a run set already narrowed by issueId (indexed) or a run id; also projected.",
  commentId: "Same as wakeCommentId: secondary predicate beside the indexed issueId, or projected.",
  wakeCommentIds: "Containment test beside the indexed issueId, or projected.",
  interactionId: "Secondary predicate beside the indexed issueId and company/agent/status filters, or joined from a single interaction row.",
  sourceRunId: "Joined from a single interaction row inside a run set narrowed by issueId (indexed).",
  conversationSessionGeneration: "Secondary predicate beside company, agent and the indexed issueId.",
  previousRunId: "ANDed with the indexed recoveryActionId in the same predicate.",
  source: "Only filters inside a statement already restricted by status and company; the remaining uses are projections.",
  wakeReason: "Secondary predicate beside company, agent and retryOfRunId (indexed by retry lineage); the other use is a projection.",
  wakeSource: "Projection only.",
  wakeTriggerDetail: "Projection only.",
  projectId: "Projection only (coalesced with the issue's project).",
  paperclipSecretRedactions: "Projection only, in the redaction lookup that is itself driven by the indexed issueId arms.",
  failureRetriesBeforeAiConnectionWait: "Projection only.",
  failureRetriesBeforeWorkspaceWait: "Projection only.",
  nativeQuestionCancellation: "Filters only cancellable (queued/running) runs, a handful of rows the status indexes bound; read once per recovery tick.",
  aiConnection: "Filters only queued/running runs of one company (the status indexes bound that set to a handful of rows).",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === "dist" || name === "__tests__") continue;
      walk(full, out);
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

// A key passed as a ${CONSTANT} bind: resolved through `const CONSTANT = "key"` in the same file. An unresolved
// constant is reported under its own name, so it fails the guard instead of slipping past it.
const PARAM_KEY_ACCESS = /(?:contextSnapshot\}?|context_snapshot)\s*(?:->>?|#>>?)\s*\$\{([A-Za-z0-9_.]+)\}/g;

function keysIn(text: string): Set<string> {
  const keys = new Set([...text.matchAll(KEY_ACCESS)].map((match) => match[1]!));
  for (const match of text.matchAll(PARAM_KEY_ACCESS)) {
    const name = match[1]!;
    const literal = new RegExp(`const\\s+${name.replace(/\./g, "\\.")}\\s*=\\s*["']([A-Za-z0-9_]+)["']`).exec(text);
    keys.add(literal ? literal[1]! : `\${${name}}`);
  }
  return keys;
}

const serverSrc = new URL("../../../server/src", import.meta.url).pathname;
const schemaText = readFileSync(new URL("./schema/heartbeat_runs.ts", import.meta.url), "utf8");
const indexBlock = schemaText.slice(schemaText.indexOf("(table) => ({"));
const indexedKeys = keysIn(indexBlock);

const usedKeys = new Map<string, string[]>();
for (const file of walk(serverSrc)) {
  for (const key of keysIn(readFileSync(file, "utf8"))) {
    usedKeys.set(key, [...(usedKeys.get(key) ?? []), relative(serverSrc, file)]);
  }
}

describe("heartbeat_runs context_snapshot key indexes", () => {
  it("finds the keys the schema indexes and the keys the server reads", () => {
    expect([...indexedKeys]).toEqual(expect.arrayContaining(["issueId", "taskId", "taskKey", "paperclipIssue", "recoveryActionId"]));
    expect(usedKeys.size).toBeGreaterThan(10);
  });

  it("indexes every context_snapshot key the server reads, unless allowlisted with a reason", () => {
    const unindexed = [...usedKeys.keys()]
      .filter((key) => !indexedKeys.has(key) && !(key in UNINDEXED_KEY_ALLOWLIST))
      .map((key) => `${key} (${usedKeys.get(key)!.slice(0, 3).join(", ")})`);
    expect(
      unindexed,
      "Add an expression index on (company_id, (context_snapshot ->> '<key>'), created_at DESC) in schema/heartbeat_runs.ts with a migration, or allowlist the key with a reason.",
    ).toEqual([]);
  });

  it("keeps the allowlist honest", () => {
    const stale = Object.keys(UNINDEXED_KEY_ALLOWLIST).filter((key) => indexedKeys.has(key) || !usedKeys.has(key));
    expect(stale, "Remove allowlist entries that are now indexed or no longer read.").toEqual([]);
    for (const reason of Object.values(UNINDEXED_KEY_ALLOWLIST)) expect(reason.length).toBeGreaterThan(10);
  });
});
