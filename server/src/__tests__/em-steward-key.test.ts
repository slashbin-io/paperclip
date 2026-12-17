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

  const uuid = "33333333-3333-4333-8333-333333333333";

  it.each([
    [{ status: "done" }],
    [{ assigneeAgentId: uuid }],
    [{ assigneeUserId: "44444444-4444-4444-8444-444444444444" }],
    [{ status: "todo", assigneeAgentId: null, assigneeUserId: null }],
    [{ labelIds: [] }],
    [{ labelIds: [uuid] }],
    [{ labelIds: [uuid], status: "blocked" }],
    [{ labelIds: [], assigneeAgentId: uuid }],
    [{ labelIds: [uuid], assigneeUserId: "44444444-4444-4444-8444-444444444444" }],
    [{ blockedByIssueIds: [] }],
    [{ blockedByIssueIds: [issueId] }],
    [{ unblockDescriptor: { kind: "agent", agentId: uuid } }],
    [{ blockedByIssueIds: [issueId], unblockDescriptor: { kind: "agent", agentId: uuid } }],
    [{ status: "blocked", blockedByIssueIds: [issueId], unblockDescriptor: null }],
  ])("allows PATCH of an issue with %j and no run", (body) => {
    expect(emStewardKeyDenial(req("PATCH", `/api/issues/${issueId}`, body), scope)).toBeNull();
    expect(emStewardKeyDenial(req("PATCH", `/api/issues/SLA-7471/?x=1`, body), scope)).toBeNull();
  });

  // Every updateIssueSchema field outside status, assigneeAgentId, assigneeUserId and labelIds.
  const refusedPatchFields = [
    "projectId", "projectWorkspaceId", "goalId", "parentId",
    "inheritExecutionWorkspaceFromIssueId", "title", "description", "workMode", "harnessKind", "priority",
    "reviewPolicy", "requestDepth", "billingCode", "assigneeAdapterOverrides", "executionPolicy",
    "executionWorkspaceId", "executionWorkspacePreference", "executionWorkspaceSettings", "watchdogDiscovery",
    "comment", "commentClientRequestId", "attachmentIds", "onBehalfOfUserId", "reviewInteractionId",
    "reviewRequest", "reopen", "resume", "interrupt", "deferWakeForGoal", "hiddenAt",
  ];

  it.each(refusedPatchFields)("refuses PATCH carrying %s, alone or mixed with allowed fields", (field) => {
    for (const body of [
      { [field]: "x" },
      { [field]: null },
      { [field]: [] },
      { status: "done", [field]: "x" },
      { labelIds: [uuid], [field]: "x" },
    ]) {
      expect(emStewardKeyDenial(req("PATCH", `/api/issues/${issueId}`, body), scope)).toMatch(/may only/);
    }
  });

  it.each([
    [{ description: "new text" }],
    [{ description: "" }],
    [{ description: null }],
    [{ description: "x", status: "todo" }],
    [{ title: "new title" }],
    [{ title: "x", blockedByIssueIds: [issueId] }],
    [{ description: "x", blockedByIssueIds: [issueId], unblockDescriptor: null }],
    [["status"]],
    ["status"],
  ])("refuses PATCH of an issue with %j", (body) => {
    expect(emStewardKeyDenial(req("PATCH", `/api/issues/${issueId}`, body), scope)).toMatch(/may only/);
  });

  it("allows create and comment with no run", () => {
    expect(
      emStewardKeyDenial(req("POST", `/api/companies/${companyId}/issues`, { title: "t", description: "d" }), scope),
    ).toBeNull();
    expect(emStewardKeyDenial(req("POST", `/api/issues/${issueId}/comments`, { body: "hi" }), scope)).toBeNull();
    expect(emStewardKeyDenial(req("POST", `/api/issues/${issueId}/comments/`), scope)).toBeNull();
  });

  const readPaths = [
    "/api/agents/me",
    `/api/issues/${issueId}`,
    "/api/issues/SLA-7471",
    `/api/issues/${issueId}/comments`,
    "/api/issues/SLA-7471/comments",
    `/api/issues/${issueId}/interactions`,
    "/api/issues/SLA-7471/interactions",
    `/api/companies/${companyId}/issues`,
    `/api/companies/${companyId}/labels`,
  ];

  it.each(readPaths)("allows GET %s in plain, query-string and trailing-slash forms", (path) => {
    for (const url of [path, `${path}?limit=5&x=1`, `${path}/`, `${path}/?limit=5`]) {
      expect(emStewardKeyDenial(req("GET", url), scope)).toBeNull();
    }
  });

  it.each([
    "/api/agents",
    "/api/agents/abc",
    "/api/agents/me/keys",
    `/api/issues`,
    `/api/issues/${issueId}/documents`,
    `/api/issues/${issueId}/activity`,
    `/api/issues/${issueId}/interactions/abc`,
    `/api/issues/${issueId}/comments/abc`,
    `/api/companies/${companyId}`,
    `/api/companies/${companyId}/agents`,
    `/api/companies/${companyId}/issues/extra`,
    `/api/companies/${companyId}/labels/abc`,
    "/api/companies",
  ])("refuses GET %s", (path) => {
    expect(emStewardKeyDenial(req("GET", path), scope)).toMatch(/may only/);
  });

  it("allows opening a request_confirmation and withdrawing an interaction with no run", () => {
    for (const url of [
      `/api/issues/${issueId}/interactions`,
      `/api/issues/SLA-7471/interactions/`,
      `/api/issues/${issueId}/interactions?x=1`,
    ]) {
      expect(emStewardKeyDenial(req("POST", url, { kind: "request_confirmation", payload: {} }), scope)).toBeNull();
    }
    expect(
      emStewardKeyDenial(req("POST", `/api/issues/${issueId}/interactions/abc/withdraw`, { reason: "r" }), scope),
    ).toBeNull();
    expect(emStewardKeyDenial(req("POST", `/api/issues/${issueId}/interactions/abc/withdraw/`), scope)).toBeNull();
  });

  it.each([
    ["suggest_tasks"],
    ["ask_user_questions"],
    ["request_checkbox_confirmation"],
    ["request_item_verdicts"],
    ["connection_intent"],
    ["unknown_kind"],
    [""],
    ["REQUEST_CONFIRMATION"],
    [null],
    [undefined],
    [1],
    [true],
    [["request_confirmation"]],
    [{ kind: "request_confirmation" }],
  ])("refuses interaction create with kind %j", (kind) => {
    expect(emStewardKeyDenial(req("POST", `/api/issues/${issueId}/interactions`, { kind }), scope)).toMatch(/may only/);
  });

  it.each([[undefined], [null], [[]], [[{ kind: "request_confirmation" }]], ["request_confirmation"], [7], [true], [{}]])(
    "refuses interaction create with body %j",
    (body) => {
      expect(emStewardKeyDenial(req("POST", `/api/issues/${issueId}/interactions`, body), scope)).toMatch(/may only/);
    },
  );

  it.each([
    ["DELETE", `/api/issues/${issueId}`],
    ["PUT", `/api/issues/${issueId}`],
    ["POST", `/api/issues/${issueId}`],
    ["POST", `/api/issues/${issueId}/checkout`],
    ["POST", `/api/issues/${issueId}/release`],
    ["POST", `/api/issues/${issueId}/recovery-actions/resolve`],
    ["POST", `/api/issues/${issueId}/documents/plan/annotations/t/comments`],
    ["POST", `/api/issues/${issueId}/comments/abc`],
    ["POST", `/api/issues/${issueId}/interactions/abc`],
    ["POST", `/api/issues/${issueId}/interactions/abc/accept`],
    ["POST", `/api/issues/${issueId}/interactions/abc/reject`],
    ["POST", `/api/issues/${issueId}/interactions/abc/respond`],
    ["POST", `/api/issues/${issueId}/interactions/abc/withdraw/extra`],
    ["DELETE", `/api/issues/${issueId}/interactions/abc`],
    ["DELETE", `/api/issues/${issueId}/interactions/abc/withdraw`],
    ["DELETE", `/api/issues/${issueId}/comments/abc`],
    ["DELETE", `/api/companies/${companyId}/labels/abc`],
    ["PATCH", `/api/issues/${issueId}/comments/abc`],
    ["POST", `/api/companies/${companyId}/agents`],
    ["POST", `/api/companies/${companyId}/labels`],
    ["POST", `/api/companies/${companyId}/issues/extra`],
    ["POST", `/api/agents/a/keys`],
    ["PATCH", `/api/agents/a`],
    ["PATCH", `/api/companies/${companyId}/issues`],
    ["POST", `/api/cases/c/documents/k/publish`],
  ])("refuses %s %s", (method, url) => {
    expect(emStewardKeyDenial(req(method, url, { status: "done", kind: "request_confirmation" }), scope)).toMatch(
      /may only/,
    );
  });

  it("leaves every other key scope alone", () => {
    for (const other of [undefined, null, { kind: "standard" } as const]) {
      expect(emStewardKeyDenial(req("PATCH", `/api/issues/${issueId}`, { title: "x" }), other)).toBeNull();
    }
  });
});
