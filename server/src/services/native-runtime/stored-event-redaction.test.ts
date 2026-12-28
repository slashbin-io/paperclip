import { describe, expect, it } from "vitest";
import { validatePrpEvent, type PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT } from "../../vendor/paperclip-runner/testing.js";
import { redactStoredRunnerEvent } from "./stored-event-redaction.js";

const S = "hunter2horse";
const LONG = "Ab3dEf6hIj9kLm2nOp5q";
const digest = `sha256:${"a".repeat(64)}`;

function event(eventType: string, payload: Record<string, unknown>, sourceKind = "runner"): PrpEvent {
  return {
    schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceEventId: "e:1", sourceSeq: 1, sourceInstanceId: "source",
    sourceKind, runId: "run", normalizedSessionId: "session", turnId: "turn", itemId: "item", eventType, priority: 0,
    emittedAt: "2026-09-08T10:30:00.000Z", payload,
  } as unknown as PrpEvent;
}
const semantic = (phase: "input" | "result", content: unknown) => ({
  semantic_tool: {
    schema: "paperclip.prp.semantic_tool.v1", schemaVersion: 1, phase, operationId: "write_document", callId: "call-1",
    correlation: { runId: "run", normalizedSessionId: "session", turnId: "turn", itemId: "item" }, idempotencyKey: null,
    content: { digest, redactionDisposition: "digest_only", references: [] },
    ...(phase === "input" ? { input: content } : {
      output: content, outcome: "succeeded", code: "ok", retryable: false, authorizationBoundary: "active_task",
      operationReceiptId: "receipt-1",
    }),
  },
});
const runResult = (content: unknown) => ({
  ...CONTROL_PLANE_CONFORMANCE_RESULT,
  ...(typeof content === "string" ? { summary: content } : {}),
  evidence: [{ content }],
});

/** Every stored content class, with the content at each place an agent can put it. */
const CLASSES: Array<[string, (content: unknown) => PrpEvent]> = [
  ["tool arguments", (c) => event("item.started", { kind: "dynamicToolCall", name: "write_document", args: c })],
  ["tool result", (c) => event("item.completed", { kind: "dynamicToolCall", status: "completed", result: c })],
  ["streamed text", (c) => event("item.delta", { kind: "commandExecution", text: c })],
  ["semantic input", (c) => event("semantic_tool.input", semantic("input", c))],
  ["semantic result", (c) => event("semantic_tool.result", semantic("result", c))],
  ["completion proposal", (c) => event("run.result.proposed", runResult(c))],
  ["accepted result", (c) => event("run.result.accepted", { result: runResult(c) }, "control_plane")],
  ["command output", (c) => event("tool.execution.completed", {
    schema: "paperclip.tool.execution.v1", executionId: "exec-1", transport: "process", operation: "execute", name: "shell",
    status: "completed", output: typeof c === "string" ? c : JSON.stringify(c), outputBytes: 1, outputTruncated: false, outputDigest: digest,
  })],
];
const POSITIONS: Array<[string, (text: unknown) => unknown]> = [
  ["root", (t) => t],
  ["nested", (t) => ({ document: { body: t } })],
  ["array", (t) => ["first", t, { list: [t] }]],
  ["JSON in a string", (t) => ({ body: JSON.stringify({ inner: JSON.stringify(t) }) })],
];
const casings = (text: string) => [text, text.toUpperCase(), text.replace(/[a-z]/, (c) => c.toUpperCase())];
/** Change the case of the wording around the secret, never of the secret. */
const around = (template: string, secret: string) => casings(template).map((t) => t.replace("\u0000", secret));

const text: Record<string, string[]> = {
  "URL parameters": ["code", "key", "secret", "state", "token", "apikey", "api_key", "api-key", "accesstoken", "access_token", "access-token"]
    .flatMap((p) => [`https://x.test/cb?${p}=\0`, `https://x.test/cb?a=1&${p}=\0&b=2`, `see https://x.test/?${p}=\0#frag then`])
    .flatMap((t) => around(t, S)),
  "URL logins": [`postgres://app:${S}@db.test/x`, `https://:${S}@x.test`],
  "known prefixes": ["sk-", "sk_", "pk_", "pcgw_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"]
    .flatMap((p) => casings(p).flatMap((c) => [S, LONG, `${LONG}_a-b`, "Ab3dEf6h"].flatMap((v) => [`${c}${v}`, `use ${c}${v} now`]))),
  "field and value pairs": ["authorization", "authorization code", "authorization_code", "api key", "api-key", "api_key", "apikey", "browser code",
    "browser_code", "connection string", "connection-string", "connectionstring", "login url", "login_url", "private key", "private-key", "privatekey",
    "cookie", "credential", "jwt", "password", "passwd", "secret", "ticket", "token", "--db-password", "GITHUB_TOKEN", "clientSecret"]
    .flatMap((f) => [" ", "\t", "\n", "\r\n", ": ", "=", ":\n  "].flatMap((sep) => [`${f}${sep}\0`, `${f}${sep}"\0" and more`, `${f}${sep}'\0`, `${f}${sep}\\"\0\\"`]))
    .flatMap((t) => around(t, S)),
  "short, numeric, symbolic and Unicode values": ["x9", "48151623", "!@$%^", "пароль"].flatMap((v) => [`password ${v}`, `token: ${v}`]),
  "authorization headers": [`Bearer ${S}`, `Authorization: Basic ${LONG}==`, `authorization bearer ${S}`, `-H 'Authorization: ${S}'`],
  "private key blocks": ["PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "OPENSSH PRIVATE KEY"]
    .flatMap((k) => ["\n", "\r\n", "\r", "\\n"].flatMap((nl) => [
      `-----BEGIN ${k}-----${nl}${LONG}${nl}-----END ${k}-----`, `-----begin ${k.toLowerCase()}-----  ${nl}${LONG}`,
      `a -----BEGIN ${k}-----${nl}x${nl}-----END ${k}----- -----BEGIN ${k}-----${nl}${LONG}`])),
};
const FIELDS = ["connectionstring", "connectionString", "connection_string", "connection-string", "connection string", "dbConnectionString",
  "ticket", "Ticket", "TICKET", "loginTicket", "password", "apiKey", "authorization", "authorizationBoundary", "AUTHORIZATIONBOUNDARY", "authHeader"];
/** Every name the module treats as a credential. */
const NAMES = ["auth", "authHeader", "x-auth", "oauth", "authentication", "authorization", "authorisation", "bearer", "password", "passwd", "passphrase", "pwd",
  "secret", "credential", "cookie", "jwt", "token", "ticket", "api key", "api_key", "apiKey", "private-key", "accessKey", "signing_key", "encryptionKey",
  "connection string", "connectionString", "browser_code", "login-url"];
const SECRETS = [S, LONG];
const leaked = (value: unknown, secrets = SECRETS) => secrets.some((secret) => JSON.stringify(value).includes(secret));

describe.each(CLASSES)("stored copy of %s", (_name, build) => {
  it.each(Object.entries(text))("drops text carrying %s", (_label, samples) => {
    const failures: string[] = [];
    for (const sample of samples) for (const [position, place] of POSITIONS) {
      const original = build(place(sample));
      const before = JSON.stringify(original);
      const stored = redactStoredRunnerEvent(original);
      // Short values are checked by the whole sample, which must not survive.
      const inner = JSON.stringify(sample).slice(1, -1);
      if (leaked(stored) || JSON.stringify(stored).includes(inner)) failures.push(`${position}: ${sample}`);
      else if (!validatePrpEvent(stored).ok) failures.push(`invalid ${position}: ${sample}`);
      if (JSON.stringify(original) !== before) failures.push(`mutated ${sample}`);
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("drops the whole value of a credential field", () => {
    const failures: string[] = [];
    for (const field of FIELDS) for (const value of [S, { a: S }, [S], [{ a: [S] }]]) for (const [position, place] of POSITIONS) {
      const stored = redactStoredRunnerEvent(build(place({ [field]: value })));
      if (leaked(stored)) failures.push(`${position}: ${field}=${JSON.stringify(value)}`);
      if (!validatePrpEvent(stored).ok) failures.push(`invalid ${field}`);
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("drops a value named by its neighbour", () => {
    for (const content of [["--password", S], { name: "password", value: S }, { key: "API_TOKEN", value: [S] }, { param: "password", value: S }, { [`token ${S}`]: 1 }]) {
      expect(leaked(redactStoredRunnerEvent(build(content))), JSON.stringify(content)).toBe(false);
    }
  });

  it("drops every kind of value listed beside a credential name", () => {
    const kinds: unknown[] = [S, 48151623, true, false, null, { a: S }, { a: { b: [48151623, S, null] } }, [S], [[48151623], { a: [S, true] }]];
    const failures: string[] = [];
    for (const flag of ["--password", "--PASSWORD", "API_KEY", "client secret", "Authorization"]) for (const value of kinds) {
      for (const [position, place] of POSITIONS.slice(0, 3)) for (const pair of [[flag, value], [value, flag], ["run", flag, value, "x"]]) {
        const original = build(place(pair));
        const before = JSON.stringify(original);
        const stored = redactStoredRunnerEvent(original);
        const label = `${position}: ${JSON.stringify(pair)}`;
        const expected = build(place(pair.map(() => "***REDACTED***")));
        const plain = build(place(pair.map(() => "redacted")));
        // Command output is text here, so the whole string goes.
        const whole = original.eventType.startsWith("tool.execution");
        if (!whole && ![JSON.stringify(expected), JSON.stringify(plain)].includes(JSON.stringify(stored))) failures.push(`kept ${label}`);
        if (leaked(stored, [...SECRETS, "48151623"])) failures.push(`leaked ${label}`);
        if (!validatePrpEvent(stored).ok) failures.push(`invalid ${label}`);
        if (JSON.stringify(original) !== before) failures.push(`changed the original ${label}`);
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("drops a number in a credential field whatever the field name ends with", () => {
    const failures: string[] = [];
    const camel = (parts: string[]) => parts.map((p, i) => i ? p[0].toUpperCase() + p.slice(1) : p).join("");
    for (const word of ["password", "passwd", "passphrase", "apiKey", "privateKey", "secret", "clientSecret", "credential", "authorization", "auth", "bearer", "cookie", "jwt", "ticket", "access", "refresh", "session"]) {
      for (const suffix of ["", "token", "tokens", "tokenUsed", "tokensUsed", "tokenCount", "tokensCount"]) {
        if (!suffix && ["access", "refresh", "session"].includes(word)) continue;
        const name = suffix ? camel([word, suffix]) : word;
        const snake = name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
        for (const field of [name, name.toLowerCase(), name.toUpperCase(), snake, snake.toUpperCase()]) for (const [position, place] of POSITIONS.slice(0, 3)) {
          const stored = redactStoredRunnerEvent(build(place({ [field]: 48151623 })));
          if (leaked(stored, ["48151623"])) failures.push(`${position}: ${field}`);
          if (!validatePrpEvent(stored).ok) failures.push(`invalid ${field}`);
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("treats a credential name the same as a field, a label and a descriptor", () => {
    const failures: string[] = [];
    const check = (content: unknown, label: string) => {
      const original = build(content);
      const before = JSON.stringify(original);
      const stored = redactStoredRunnerEvent(original);
      if (leaked(stored, [...SECRETS, "48151623"])) failures.push(`leaked ${label}`);
      if (!validatePrpEvent(stored).ok) failures.push(`invalid ${label}`);
      if (JSON.stringify(original) !== before) failures.push(`changed the original ${label}`);
    };
    for (const name of NAMES.flatMap(casings)) {
      check({ [name]: S }, `field ${name}`);
      for (const label of [name, `-${name}`, `--${name}`]) {
        for (const joined of [`${label} ${S}`, `${label}=${S}`, `${label}: ${S}`]) { check(joined, joined); check(["run", joined], `[${joined}]`); }
        for (const list of [[label, S], [S, label], ["run", label, S, "x"], [label, 48151623], [label, { a: [S] }]]) check(list, JSON.stringify(list));
        check({ args: [{ list: [label, S] }] }, `nested ${label}`);
      }
      for (const key of ["name", "key", "field", "header", "label", "id", "type", "variable", "option", "flag", "param"]) {
        for (const pair of [{ [key]: name, value: S }, { value: S, [key]: `--${name}` }]) check(pair, JSON.stringify(pair));
        if (key !== "param") check({ [key]: name, content: S }, `${key}=${name} without value`);
      }
      for (const value of [48151623, { a: S }, [S], [{ a: [48151623, null, true] }]]) for (const [position, place] of POSITIONS.slice(0, 3)) {
        check(place({ name, value }), `${position}: ${name} ${JSON.stringify(value)}`);
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("keeps ordinary content", () => {
    const content = { title: "Notes", id: "doc.one.two", body: "Move the sign-in page to the new layout.", owner: "Sam", count: 3 };
    const original = build(content);
    expect(redactStoredRunnerEvent(original)).toEqual(original);
  });
});

describe("protocol fields", () => {
  it.each(["company", "actor", "active_task", "grant", "governed_action", "lock", "revision"])("keeps the %s boundary only where the protocol puts it", (boundary) => {
    const payload = semantic("result", { authorizationBoundary: boundary, list: [{ authorizationBoundary: boundary }] });
    (payload.semantic_tool as Record<string, unknown>).authorizationBoundary = boundary;
    const stored = (redactStoredRunnerEvent(event("semantic_tool.result", payload)).payload as typeof payload).semantic_tool as Record<string, unknown>;
    expect(stored.authorizationBoundary).toBe(boundary);
    expect(stored.output).toEqual({ authorizationBoundary: "***REDACTED***", list: [{ authorizationBoundary: "***REDACTED***" }] });
  });

  it("keeps a verification reason that names a credential, and a tool named after one", () => {
    const result = structuredClone(CONTROL_PLANE_CONFORMANCE_RESULT) as unknown as { verification: Array<Record<string, unknown>> };
    result.verification = [{ commandOrCheck: "deploy", status: "not_run", detail: "No login available", reasonCode: "credential_missing" }];
    const proposed = event("run.result.proposed", result as unknown as Record<string, unknown>);
    expect(redactStoredRunnerEvent(proposed)).toEqual(proposed);
    const call = event("item.started", { kind: "dynamicToolCall", name: "rotate_token", args: { n: 1 } });
    expect(redactStoredRunnerEvent(call)).toEqual(call);
  });

  it("keeps model token counts, but not a numeric password", () => {
    const stored = redactStoredRunnerEvent(event("item.completed", { kind: "x", usage: { inputTokens: 12, tokensUsed: 9, password: 481516 } }));
    expect(stored.payload).toEqual({ kind: "x", usage: { inputTokens: 12, tokensUsed: 9, password: "***REDACTED***" } });
  });

  it.each(["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "preTokens", "postTokens", "tokensUsed", "totalTokens", "tokens", "token_count",
    "cachedInputTokens", "cache_read_input_tokens", "cacheCreationInputTokens", "reasoningOutputTokens", "promptTokenCount", "maxOutputTokens"])("keeps the %s counter", (counter) => {
    const original = event("item.completed", { kind: "x", usage: { [counter]: 12 }, list: [{ [counter]: 0 }] });
    expect(redactStoredRunnerEvent(original)).toEqual(original);
  });

  it("does not let a key spell a protocol position", () => {
    const stored = redactStoredRunnerEvent(event("run.result.accepted", { "result/schema": `password ${S}` }, "control_plane"));
    expect(leaked(stored)).toBe(false);
  });

  it("leaves receipts, session identity and the requester's reply alone", () => {
    for (const untouched of [
      event("run.terminal", { stopReason: "token limit" }, "control_plane"),
      event("session.started", { note: "token" }),
      event("item.completed", { kind: "agentMessage", channel: "final", text: "Your token page is live." }),
    ]) expect(redactStoredRunnerEvent(untouched)).toEqual(untouched);
  });

  it("keeps text about authors and authority", () => {
    const original = event("item.completed", { kind: "x", author: "Sam", text: "The author has authority over the page." });
    expect(redactStoredRunnerEvent(original)).toEqual(original);
  });

  it.each(["api ", "key ", "pass ", "private ", "access ", "x.", "sk", "api_", "://", "-----", "basic", "?code"].flatMap((hint) => ["a", "-", "_", " ", "\\", "a.", "a:", "a ", "api "].map((run) => [hint, run])))(
    "takes linear time on %j followed by a long run of %j", (hint, run) => {
      const time = (size: number) => {
        const sample = event("item.completed", { kind: "x", text: hint + run.repeat(size / run.length) });
        return Math.min(...[1, 2, 3].map(() => {
          const started = performance.now();
          redactStoredRunnerEvent(sample);
          return performance.now() - started;
        }));
      };
      // Four times the text may take about four times as long. The floor absorbs timer noise.
      expect(time(32_768)).toBeLessThan(Math.max(8 * time(8_192), 25));
    });

  it("stays linear on hostile text", () => {
    const started = performance.now();
    for (const unit of ["a", "api ", "://", "a.", "-", "token", "sk", "?&"]) {
      redactStoredRunnerEvent(event("item.completed", { kind: "x", text: unit.repeat(200_000 / unit.length) }));
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
