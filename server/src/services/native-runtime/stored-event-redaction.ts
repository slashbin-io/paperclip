import { validatePrpEvent, type PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { redactSensitiveText, sanitizeRecord } from "../../redaction.js";

/**
 * Runner event families that carry what an agent wrote or read: tool
 * arguments and results, document bodies, completion summaries, verification.
 * Control-plane receipts, session identity and diagnostics are left alone
 * because recovery re-hashes their stored bytes.
 */
const CONTENT_EVENT = /^(?:item\.|tool\.execution\.|semantic_tool\.|run\.result\.)/;

/**
 * Assistant prose is the reply shown to the requester, read back from this
 * row. The runner has already masked it.
 */
const ASSISTANT_KINDS = new Set(["agentMessage", "assistant_message"]);

/**
 * Structural fields a replay reader matches on. The shared sanitizer blanks
 * any dotted `a.b.c` value and any key containing "auth", so these are put
 * back, but only when the value itself holds nothing credential-shaped.
 */
const PROTOCOL_KEYS = new Set([
  "schema", "eventType", "kind", "status", "phase", "outcome", "code", "name",
  "namespace", "transport", "operation", "target", "classification",
  "evidenceOutcome", "requestKind", "authorizationBoundary",
  "contractRevision", "revision", "currentRevision", "reasonCode", "digest",
  "outputDigest", "idempotencyKey", "id",
]);

function isProtocolKey(key: string): boolean {
  return PROTOCOL_KEYS.has(key)
    || (/[a-z]Id$/.test(key) && !/auth|token|secret|credential|passw|key|cookie|jwt|bearer/i.test(key));
}

function restoreProtocol(original: unknown, masked: unknown, key: string, fit: boolean): unknown {
  if (typeof original === "string" && typeof masked === "string") {
    if (original === masked) return original;
    if (isProtocolKey(key) && redactSensitiveText(original) === original) return original;
    return fit ? masked.slice(0, original.length) : masked;
  }
  if (Array.isArray(original) && Array.isArray(masked)) {
    return masked.map((value, index) => restoreProtocol(original[index], value, key, fit));
  }
  if (isObject(original) && isObject(masked)) {
    return Object.fromEntries(Object.entries(masked).map(([childKey, value]) => [
      childKey, restoreProtocol(original[childKey], value, childKey, fit),
    ]));
  }
  return masked;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The copy of a runner event kept in the audit log. Only the stored copy is
 * masked: the caller hashes, deduplicates and forwards the original.
 */
export function redactStoredRunnerEvent(event: PrpEvent): Record<string, unknown> {
  const stored = event as unknown as Record<string, unknown>;
  const payload = stored.payload;
  if (event.sourceKind !== "runner" || !CONTENT_EVENT.test(event.eventType) || !isObject(payload)) return stored;
  if (event.eventType.startsWith("item.") && ASSISTANT_KINDS.has(String(payload.kind))) return stored;
  const sanitized = sanitizeRecord(payload);
  const masked = { ...stored, payload: restoreProtocol(payload, sanitized, "", false) };
  if (validatePrpEvent(masked).ok) return masked;
  // A marker can be longer than the value it replaced and push a field past
  // its schema limit, which would hide the row from replay. Keep the length.
  return { ...stored, payload: restoreProtocol(payload, sanitized, "", true) };
}
