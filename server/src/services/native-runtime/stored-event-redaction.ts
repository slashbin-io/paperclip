import { validatePrpEvent, type PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { REDACTED_EVENT_VALUE } from "../../redaction.js";

/**
 * Event families that carry what an agent wrote or read: tool arguments and
 * results, document bodies, completion summaries, verification. This includes
 * the accepted result, which the control plane emits. Other control-plane
 * receipts, session identity and diagnostics are left alone because recovery
 * re-hashes their stored bytes.
 */
const CONTENT_EVENT = /^(?:item\.|tool\.execution\.|semantic_tool\.|run\.result\.)/;

/**
 * Assistant prose is the reply shown to the requester, read back from this
 * row. The runner has already masked it.
 */
const ASSISTANT_KINDS = new Set(["agentMessage", "assistant_message"]);

/**
 * Nothing here tries to find where a credential starts or ends. Text that
 * mentions one is dropped whole, so an unforeseen quoting, separator or
 * encoding costs a readable log line, never a stored credential.
 *
 * This is the only list of credential names. Field names, argument labels,
 * descriptor labels and prose are all tested against it, so a name that counts
 * in one place counts in every place. `auth` excludes `author` and `authority`.
 */
const CREDENTIAL_WORD = /auth(?!or(?!i[sz]))|bearer|passw(?:or)?d|passphrase|pwd|secret|credential|cookie|jwt|token|ticket|(?:api|private|access|signing|encryption)[\s_\-.\\"']*key|connection[\s_\-.\\"']*string|browser[\s_\-.\\"']*code|login[\s_\-.\\"']*url|\bbasic\s+[a-z0-9+/=_-]{6}/i;
const CREDENTIAL_SHAPE = new RegExp([
  String.raw`(?<![a-z0-9])(?:sk[-_]|pk_|rk_|pcgw_|gh[opusr]_|github_pat_|glpat-|xox[a-z]-|whsec_|shp[a-z]{2}_)[a-z0-9_-]`,
  String.raw`(?<![a-z0-9])akia[a-z0-9]{12}`,
  String.raw`eyJ[a-z0-9_-]{5}`,
  String.raw`(?<![a-z0-9_-])[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}`,
  String.raw`-----\s*BEGIN`,
  String.raw`(?:[?&#;]|%3f|%26|u0026|u003f)(?:code|key|state|sig|signature)(?:=|%3d|\\*u003d)`,
  String.raw`:\/\/[^\s/@:]*:[^\s/@]*@`,
].join("|"), "i");

/** A whole value shaped `a.b.c` may be a signed token of any length. */
const DOTTED_VALUE = /^[\w-]+(?:\.[\w-]+){2,3}$/;
const SHORT_DOTTED_NAME = /^[\w-]{1,15}(?:\.[\w-]{1,15}){2,3}$/;
/** Fields that name what a sibling `value` holds: `{ name: "password", value }`. */
const DESCRIPTOR_KEY = /^(?:name|key|field|header|label|id|type|variable|option|flag)$/i;
const IDENTIFIER_KEY = /^(?:id|name|path|file|filename)$|[a-z]Id$/;

/**
 * Model usage counters, spelled only from usage words. A credential field
 * cannot earn the exemption by ending in `tokens` or `tokenCount`.
 */
const USAGE_COUNTER = /^(?:max|total|raw|input|output|cached?|read|write|creation|reasoning|thoughts?|prompt|completion|candidates|content|pre|post|used)*(?:tokens(?:used|count)?|tokencount)$/;

/** The one protocol field whose own name reads as a credential. */
const BOUNDARY_PATH = "semantic_tool/authorizationBoundary";
const BOUNDARIES = new Set(["company", "actor", "active_task", "grant", "governed_action", "lock", "revision"]);

const SEMANTIC_TOOL_FIELDS = [
  /^semantic_tool\/(?:schema|phase|outcome|content\/(?:digest|redactionDisposition))$/,
  /^semantic_tool\/(?:operationId|callId|code|operationReceiptId|auditReceiptId|duplicateOfReceiptId|currentRevision)$/,
  /^semantic_tool\/correlation\/(?:runId|normalizedSessionId|turnId|itemId|requestId)$/,
  /^semantic_tool\/(?:content\/references|artifactRefs|targets|causalRefs)\/\d+\/kind$/,
  /^semantic_tool\/(?:content\/references|artifactRefs|targets|causalRefs)\/\d+\/(?:id|revisionId|decisionId)$/,
];

/**
 * Structural fields a replay reader matches on, by exact position in the
 * payload. The same field name inside agent content gets no exemption.
 */
const PROTOCOL_FIELDS: Array<[RegExp, RegExp[]]> = [
  [/^item\./, [
    /^(?:kind|status|phase|name|namespace|id|[A-Za-z]+Id)$/,
  ]],
  [/^tool\.execution\./, [
    /^(?:schema|executionId|transport|operation|name|namespace|status|outputDigest)$/,
  ]],
  [/^semantic_tool\./, SEMANTIC_TOOL_FIELDS],
  [/^run\.result\./, [
    /^(?:result\/)?(?:schema|reportedWorkDisposition|completionClaim\/criteria\/\d+\/status|verification\/\d+\/(?:status|reasonCode)|blocker\/scope|blocker\/owner\/kind|attentionRequests\/\d+\/ownerClass|continuation\/kind)$/,
    /^(?:result\/)?(?:completionClaim\/contractRevision|completionClaim\/criteria\/\d+\/criterionId|blocker\/reasonCode|attentionRequests\/\d+\/(?:kind|targetAgentId)|artifacts\/\d+\/kind)$/,
  ]],
];

/** Valid in every schema position that restricts an id's characters. */
const REDACTED_IDENTIFIER = "redacted";

type Walk = { fields: RegExp[]; marker: string };

function mentionsCredential(text: string): boolean {
  return CREDENTIAL_WORD.test(text) || CREDENTIAL_SHAPE.test(text);
}

/** A tool may be called `rotate_token`; an id may not carry `token:abc`. */
function isPlainIdentifier(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/.test(value)
    && !CREDENTIAL_SHAPE.test(value)
    && !(value.includes(":") && CREDENTIAL_WORD.test(value));
}

function isCredentialText(key: string, text: string): boolean {
  if (mentionsCredential(text)) return true;
  // Short dotted values in a field that holds an id or a file name are ordinary.
  return DOTTED_VALUE.test(text) && !(IDENTIFIER_KEY.test(key) && SHORT_DOTTED_NAME.test(text));
}

function isProtocolField(walk: Walk, path: string): boolean {
  return walk.fields.some((pattern) => pattern.test(path));
}

function maskNode(walk: Walk, value: unknown, key: string, path: string): unknown {
  if (typeof value === "string") {
    if (isProtocolField(walk, path)) return isPlainIdentifier(value) ? value : REDACTED_IDENTIFIER;
    return isCredentialText(key, value) ? walk.marker : value;
  }
  if (Array.isArray(value)) {
    // `["--password", 48151623]`: one mention drops everything beside it,
    // whatever its type.
    if (value.some((entry) => typeof entry === "string" && isCredentialText(key, entry))) {
      return value.map(() => walk.marker);
    }
    return value.map((entry, index) => maskNode(walk, entry, key, `${path}/${index}`));
  }
  if (!isObject(value)) return value;
  const tainted = Object.entries(value).some(([childKey, child]) => typeof child === "string"
    && ("value" in value || DESCRIPTOR_KEY.test(childKey))
    // A tool may itself be named after a credential; only a paired value is one.
    && ("value" in value || !isProtocolField(walk, childPath(path, childKey)))
    && mentionsCredential(child));
  return Object.fromEntries(Object.entries(value).map(([childKey, child], index) => {
    const at = childPath(path, childKey);
    const boundary = at === BOUNDARY_PATH && walk.fields === SEMANTIC_TOOL_FIELDS;
    if (boundary && BOUNDARIES.has(String(child))) return [childKey, child];
    const credentialKey = mentionsCredential(childKey);
    if (!credentialKey && isProtocolField(walk, at)) return [childKey, maskNode(walk, child, childKey, at)];
    // A key is normally a field name; one that is itself content is dropped.
    const storedKey = credentialKey && (/[^\w-]/.test(childKey) || CREDENTIAL_SHAPE.test(childKey))
      ? `${walk.marker}${index}`
      : childKey;
    if (tainted || credentialKey) return [storedKey, dropValue(walk, childKey, child)];
    return [storedKey, maskNode(walk, child, childKey, at)];
  }));
}

function dropValue(walk: Walk, key: string, value: unknown): unknown {
  const counter = typeof value === "number" && USAGE_COUNTER.test(key.replace(/[_-]/g, "").toLowerCase());
  return counter ? value : walk.marker;
}

function childPath(path: string, key: string): string {
  // A key holding the separator must not be able to spell a protocol position.
  const segment = key.replaceAll("/", "~");
  return path ? `${path}/${segment}` : segment;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The copy of an event kept in the audit log. Only the stored copy is masked:
 * the caller hashes, deduplicates and forwards the original.
 */
export function redactStoredRunnerEvent(event: PrpEvent): Record<string, unknown> {
  const stored = event as unknown as Record<string, unknown>;
  const payload = stored.payload;
  if (!CONTENT_EVENT.test(event.eventType) || !isObject(payload)) return stored;
  if (event.eventType.startsWith("item.") && ASSISTANT_KINDS.has(String(payload.kind))) return stored;
  const fields = PROTOCOL_FIELDS.find(([family]) => family.test(event.eventType))?.[1] ?? [];
  const mask = (marker: string) => ({ ...stored, payload: maskNode({ fields, marker }, payload, "", "") });
  const masked = mask(REDACTED_EVENT_VALUE);
  // The marker can break a length or character limit, which would hide the row
  // from replay. The plain word fits those; either way nothing raw is stored.
  return validatePrpEvent(masked).ok ? masked : mask(REDACTED_IDENTIFIER);
}
