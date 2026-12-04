import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { agents } from "./agents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

export const activityLog = pgTable(
  "activity_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    actorType: text("actor_type").notNull().default("system"),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    agentId: uuid("agent_id").references(() => agents.id),
    runId: uuid("run_id").references(() => heartbeatRuns.id),
    responsibleUserId: text("responsible_user_id"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyCreatedIdx: index("activity_log_company_created_idx").on(table.companyId, table.createdAt),
    companyAgentCreatedIdx: index("activity_log_company_agent_created_idx").on(
      table.companyId,
      table.agentId,
      table.createdAt,
    ),
    companyResponsibleUserCreatedIdx: index("activity_log_company_responsible_user_created_idx").on(
      table.companyId,
      table.responsibleUserId,
      table.createdAt,
    ),
    runIdIdx: index("activity_log_run_id_idx").on(table.runId),
    entityIdx: index("activity_log_entity_type_id_idx").on(table.entityType, table.entityId),
    // The issue list sorts by last activity, a per-issue MAX(created_at) over this table scoped by company.
    // On entityIdx alone that MAX reads every activity row of every listed issue; ending the key in created_at
    // lets Postgres answer it with one backward index probe per issue (migration 0300).
    companyEntityCreatedIdx: index("activity_log_company_entity_created_idx").on(
      table.companyId,
      table.entityType,
      table.entityId,
      table.createdAt,
    ),
    // The second arm of activity.forIssue's OR (project/skill rows created from an issue). Without it the OR
    // cannot use entityIdx and every issue activity read seq-scans the whole table (2026-11-29 prod EXPLAIN).
    // Partial on IS NOT NULL, not on action: drizzle binds the action values as parameters, and a generic plan
    // cannot prove `action = $n` matches an action predicate, while a strict `=` always implies IS NOT NULL.
    sourceIssueIdx: index("activity_log_source_issue_idx")
      .on(sql`(${table.details} ->> 'sourceIssueId')`)
      .where(sql`(${table.details} ->> 'sourceIssueId') IS NOT NULL`),
  }),
);
