// Slashbin patch (slashbin/PATCHES.md): an `em_steward` agent key lets the
// Engineering Manager write the board with no heartbeat run, as itself and not as
// a board user. It is confined here rather than in each route's own authorization,
// which treats an unknown scope as a standard key. It may do exactly these things:
//   GET   /api/agents/me, /api/issues/:id, /api/issues/:id/comments,
//         /api/issues/:id/interactions, /api/companies/:companyId/issues,
//         /api/companies/:companyId/labels
//   PATCH /api/issues/:id                changing only status / assigneeAgentId /
//                                        assigneeUserId / labelIds /
//                                        blockedByIssueIds / unblockDescriptor
//   POST  /api/companies/:companyId/issues
//   POST  /api/issues/:id/comments
//   POST  /api/issues/:id/interactions   only with kind "request_confirmation"
//   POST  /api/issues/:id/interactions/:interactionId/withdraw
import type { Request } from "express";
import type { AgentApiKeyScope } from "@paperclipai/shared";

export const EM_STEWARD_KEY_ROUTE_DENIED = "em_steward_key_route_denied";

/** The only issue fields an em_steward PATCH may carry. */
export const EM_STEWARD_PATCH_FIELDS: readonly string[] = [
  "status",
  "assigneeAgentId",
  "assigneeUserId",
  "labelIds",
  "blockedByIssueIds",
  "unblockDescriptor",
];

type StewardRequest = Pick<Request, "method" | "originalUrl" | "url"> & { body?: unknown };

function requestPath(req: Pick<Request, "originalUrl" | "url">): string {
  const raw = req.originalUrl || req.url || "";
  const path = raw.split("?")[0]!.split("#")[0]!;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

const SEGMENT = "[^/]+";
const ISSUE_PATH = new RegExp(`^/api/issues/${SEGMENT}$`, "i");
const ISSUE_COMMENTS_PATH = new RegExp(`^/api/issues/${SEGMENT}/comments$`, "i");
const ISSUE_INTERACTIONS_PATH = new RegExp(`^/api/issues/${SEGMENT}/interactions$`, "i");
const ISSUE_INTERACTION_WITHDRAW_PATH = new RegExp(
  `^/api/issues/${SEGMENT}/interactions/${SEGMENT}/withdraw$`,
  "i",
);
const COMPANY_ISSUES_PATH = new RegExp(`^/api/companies/${SEGMENT}/issues$`, "i");
const COMPANY_LABELS_PATH = new RegExp(`^/api/companies/${SEGMENT}/labels$`, "i");
const AGENTS_ME_PATH = /^\/api\/agents\/me$/i;

function interactionBodyIsRequestConfirmation(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  return (body as Record<string, unknown>).kind === "request_confirmation";
}

function patchBodyIsStatusOrAssigneeOnly(body: unknown): boolean {
  if (body === undefined || body === null) return true;
  if (typeof body !== "object" || Array.isArray(body)) return false;
  return Object.keys(body as Record<string, unknown>).every((key) => EM_STEWARD_PATCH_FIELDS.includes(key));
}

/** True for an em_steward key acting with no run (the key's designed shape). */
export function isRunlessEmSteward(actor: {
  runId?: string | null;
  keyScope?: { kind?: string } | null;
}): boolean {
  return !actor.runId && actor.keyScope?.kind === "em_steward";
}

/** True when this request is one of the things an em_steward key may do. */
export function emStewardKeyAllows(req: StewardRequest): boolean {
  const path = requestPath(req);
  if (req.method === "GET") {
    return (
      AGENTS_ME_PATH.test(path) ||
      ISSUE_PATH.test(path) ||
      ISSUE_COMMENTS_PATH.test(path) ||
      ISSUE_INTERACTIONS_PATH.test(path) ||
      COMPANY_ISSUES_PATH.test(path) ||
      COMPANY_LABELS_PATH.test(path)
    );
  }
  if (req.method === "PATCH") {
    return ISSUE_PATH.test(path) && patchBodyIsStatusOrAssigneeOnly(req.body);
  }
  if (req.method === "POST") {
    return (
      COMPANY_ISSUES_PATH.test(path) ||
      ISSUE_COMMENTS_PATH.test(path) ||
      (ISSUE_INTERACTIONS_PATH.test(path) && interactionBodyIsRequestConfirmation(req.body)) ||
      ISSUE_INTERACTION_WITHDRAW_PATH.test(path)
    );
  }
  return false;
}

/** The refusal for an em_steward key on any other request, or null. */
export function emStewardKeyDenial(
  req: StewardRequest,
  scope: AgentApiKeyScope | null | undefined,
): string | null {
  if (scope?.kind !== "em_steward") return null;
  if (emStewardKeyAllows(req)) return null;
  return "This agent key may only read the issue board routes it needs, change an issue's status, assignee, labels or blockers, create issues, post comments and open or withdraw confirmation interactions";
}
