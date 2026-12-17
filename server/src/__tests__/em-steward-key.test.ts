// Slashbin patch: what an em_steward agent key may reach (middleware/em-steward-key.ts).
import { describe, expect, it } from "vitest";
import { emStewardKeyDenial } from "../middleware/em-steward-key.js";
import { agentApiKeyScopeSchema, normalizeAgentApiKeyScope } from "@paperclipai/shared";

const issueId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const scope = { kind: "em_steward" } as const;
const req = (method: string, originalUrl: string, body?: unknown) => ({
  method,
  originalUrl,
  url: originalUrl,
  body,
});

describe("em_steward agent key confinement", () => {
  it("parses as a scope", () => {
    expect(agentApiKeyScopeSchema.parse({ kind: "em_steward" })).toEqual({ kind: "em_steward" });
    expect(normalizeAgentApiKeyScope({ kind: "em_steward" })).toEqual({ kind: "em_steward" });
    expect(agentApiKeyScopeSchema.safeParse({ kind: "em_steward", issueId }).success).toBe(false);
  });

  it.each([
    [{ status: "done" }],
    [{ assigneeAgentId: "33333333-3333-4333-8333-333333333333" }],
    [{ assigneeUserId: "44444444-4444-4444-8444-444444444444" }],
    [{ status: "todo", assigneeAgentId: null, assigneeUserId: null }],
  ])("allows PATCH of an issue with %j and no run", (body) => {
    expect(emStewardKeyDenial(req("PATCH", `/api/issues/${issueId}`, body), scope)).toBeNull();
    expect(emStewardKeyDenial(req("PATCH", `/api/issues/SLA-7471/?x=1`, body), scope)).toBeNull();
  });

  it.each([
    [{ title: "x" }],
    [{ description: "x" }],
    [{ status: "done", description: "x" }],
    [{ comment: "closing" }],
    [{ priority: "high" }],
    [{ blockedByIssueIds: [] }],
    [{ executionWorkspaceSettings: {} }],
    [["status"]],
    ["status"],
  ])("refuses PATCH of an issue with %j", (body) => {
    expect(emStewardKeyDenial(req("PATCH", `/api/issues/${issueId}`, body), scope)).toMatch(/status or assignee/);
  });

  it("allows create and comment with no run", () => {
    expect(
      emStewardKeyDenial(req("POST", `/api/companies/${companyId}/issues`, { title: "t", description: "d" }), scope),
    ).toBeNull();
    expect(emStewardKeyDenial(req("POST", `/api/issues/${issueId}/comments`, { body: "hi" }), scope)).toBeNull();
    expect(emStewardKeyDenial(req("POST", `/api/issues/${issueId}/comments/`), scope)).toBeNull();
  });

  it.each([
    ["GET", `/api/issues/${issueId}`],
    ["GET", `/api/companies/${companyId}/issues`],
    ["GET", `/api/agents/me`],
    ["DELETE", `/api/issues/${issueId}`],
    ["PUT", `/api/issues/${issueId}`],
    ["POST", `/api/issues/${issueId}`],
    ["POST", `/api/issues/${issueId}/checkout`],
    ["POST", `/api/issues/${issueId}/release`],
    ["POST", `/api/issues/${issueId}/recovery-actions/resolve`],
    ["POST", `/api/issues/${issueId}/documents/plan/annotations/t/comments`],
    ["POST", `/api/issues/${issueId}/comments/abc`],
    ["PATCH", `/api/issues/${issueId}/comments/abc`],
    ["POST", `/api/companies/${companyId}/agents`],
    ["POST", `/api/companies/${companyId}/issues/extra`],
    ["POST", `/api/agents/a/keys`],
    ["PATCH", `/api/agents/a`],
    ["PATCH", `/api/companies/${companyId}/issues`],
    ["POST", `/api/cases/c/documents/k/publish`],
  ])("refuses %s %s", (method, url) => {
    expect(emStewardKeyDenial(req(method, url, { status: "done" }), scope)).toMatch(/status or assignee/);
  });

  it("leaves every other key scope alone", () => {
    for (const other of [undefined, null, { kind: "standard" } as const]) {
      expect(emStewardKeyDenial(req("PATCH", `/api/issues/${issueId}`, { title: "x" }), other)).toBeNull();
    }
  });
});
