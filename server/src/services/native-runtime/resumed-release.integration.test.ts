import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { agents, companies, completionContracts, createDb, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { runnerPrpWebSocketInternals, setupRunnerPrpWebSocketServer } from "../../realtime/runner-prp-ws.js";
import { recordNativeLocalProcessStop } from "../native-local-process-stop.js";
import { persistHeartbeatRunProcessMetadata } from "../heartbeat.js";
import { buildNativeCompletionContract } from "./completion-contracts.js";
import { claimNativeRestartRecoveries, currentNativeControllerIdentity } from "./native-restart-recovery.js";
import { executePaperclipNativeSession, verifyStoppedNativeSessionForContinuation } from "./native-session-executor.js";
import { nativeToolContractFingerprintForTarget } from "./native-session-resume.js";
import { prepareNativeHeartbeatRun } from "./prepare-native-run.js";

const bin = resolve(import.meta.dirname, "../../../../packages/paperclip-runner/runner/target/debug");
const binariesAvailable = ["paperclip-runnerd", "fake-codex-app-server"].every(name => existsSync(resolve(bin, name)));

describe("release of a run resumed across a server restart", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let root: string;
  let server: Server;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const previous = { PAPERCLIP_HOME: process.env.PAPERCLIP_HOME, PATH: process.env.PATH,
    PAPERCLIP_RUNNER_BINARY: process.env.PAPERCLIP_RUNNER_BINARY };

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("resumed-release-");
    db = createDb(temporary.connectionString);
    root = await mkdtemp(resolve(tmpdir(), "resumed-release-"));
    process.env.PAPERCLIP_HOME = resolve(root, "home");
    process.env.PAPERCLIP_RUNNER_BINARY = resolve(bin, "paperclip-runnerd");
    await mkdir(resolve(root, "bin"), { recursive: true });
    const shim = resolve(root, "bin/codex");
    writeFileSync(shim, `#!/bin/sh\nexec '${bin}/fake-codex-app-server' --state-file '${root}/fake-state.json' --call-log '${root}/calls.log' --linger-after-turn-start "$@"\n`);
    chmodSync(shim, 0o755);
    process.env.PATH = `${resolve(root, "bin")}:${previous.PATH}`;
    server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    setupRunnerPrpWebSocketServer(server, { apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    await db.insert(companies).values({ id: companyId, name: "Resumed release", issuePrefix: "RRL" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Resumed", status: "active",
      adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } });
  });

  afterAll(async () => {
    runnerPrpWebSocketInternals.resetForTests();
    server.closeAllConnections();
    server.close();
    process.env.PATH = previous.PATH;
    if (previous.PAPERCLIP_RUNNER_BINARY === undefined) delete process.env.PAPERCLIP_RUNNER_BINARY;
    else process.env.PAPERCLIP_RUNNER_BINARY = previous.PAPERCLIP_RUNNER_BINARY;
    if (previous.PAPERCLIP_HOME === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previous.PAPERCLIP_HOME;
    await temporary.cleanup();
    await rm(root, { recursive: true, force: true });
  });

  const events = (runId: string) => db.select().from(heartbeatRunEvents)
    .where(eq(heartbeatRunEvents.runId, runId)).orderBy(heartbeatRunEvents.seq);
  const until = async (what: string, check: () => Promise<boolean>, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) {
      if (await check()) return;
    }
    throw new Error(`timed out: ${what}`);
  };
  const killGroup = (pid: number) => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } };

  (binariesAvailable ? it : it.skip)("proves the stopped run and releases its lock", async () => {
    const issueId = randomUUID();
    const runId = randomUUID();
    const [issue] = await db.insert(issues).values({ id: issueId, companyId, title: "Resume me", status: "in_progress",
      workMode: "standard", assigneeAgentId: agentId }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running",
      runtimeMode: "native", nativeIssueId: issueId, invocationSource: "assignment", triggerDetail: "system",
      contextSnapshot: { issueId } }).returning();
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const native = await prepareNativeHeartbeatRun({ db, run: run!, issue: issue!, environmentLeaseId: randomUUID() });
    const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.issueId, issueId));
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "observed" });
    const execution = {
      schema: "paperclip.native-execution-input.v1" as const,
      binding: { companyId, runId, issueId, agentId, executionWorkspaceId: runId },
      provider: { kind: "codex" as const, model: "gpt-5.6-luna" },
      task: { identifier: issueId, title: issue!.title, description: null, prompt: "Hold.", workMode: "standard" as const },
      workspace: { cwd: root, repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: native.normalizedSessionId, driverKind: "codex_app_server" as const,
        protocolVersion: 1 as const, lifecyclePolicy: { mode: "per_turn" as const, idleTimeoutMs: null } },
      completionContract: { id: contract!.id, sha256: contract!.canonicalSha256,
        schemaVersion: "paperclip.completion-contract.v1" as const,
        contract: buildNativeCompletionContract(issue!, { revision: contract!.revision }) },
      interactionResponses: [],
      credentialBindings: [],
    };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution,
      nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("local") } }).where(eq(heartbeatRuns.id, runId));

    // Server process 1.
    let childLog = "";
    const child = spawn(resolve(import.meta.dirname, "../../../node_modules/.bin/tsx"),
      [resolve(import.meta.dirname, "__tests__/resumed-release.child.ts")], {
        cwd: resolve(import.meta.dirname, "../../.."), detached: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, RESUMED_RELEASE_CHILD: JSON.stringify({ connectionString: temporary.connectionString,
          execution, runnerInstanceId: native.runnerInstanceId }) },
      });
    child.stdout!.on("data", d => { childLog += d; });
    child.stderr!.on("data", d => { childLog += d; });
    let runnerPid = 0;
    try {
      await until("first turn", async () => {
        if (child.exitCode !== null) throw new Error(`child exited: ${childLog.slice(-6000)}`);
        return (await events(runId)).some(e => e.eventType === "turn.started");
      }).catch(error => { throw new Error(`${error.message}\n${childLog.slice(-6000)}`); });
      await new Promise(r => setTimeout(r, 1000));
      const [live] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      runnerPid = live!.processPid!;
      expect(runnerPid).toBeGreaterThan(1);
    } finally {
      // The restart: server and its runner both die.
      killGroup(child.pid!);
      if (runnerPid) killGroup(runnerPid);
    }
    const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
    await until("processes gone", async () => gone(runnerPid) && gone(child.pid!));

    // The provider lost its turn while the server was down.
    const fake = JSON.parse(readFileSync(resolve(root, "fake-state.json"), "utf8"));
    writeFileSync(resolve(root, "fake-state.json"), JSON.stringify({ ...fake, activeTurnId: null }));

    // Server process 2.
    const [claim] = await claimNativeRestartRecoveries({ db, restartKind: "hard", runIds: [runId],
      now: new Date(),
      controller: await currentNativeControllerIdentity() });
    if (claim?.kind !== "resume_dead_runner") throw new Error(`unexpected claim: ${claim?.kind}`);
    await executePaperclipNativeSession({ db, execution, runnerInstanceId: native.runnerInstanceId, useRunnerd: true,
      restartRecovery: claim, leaseOwner: claim.leaseOwner, runnerEnvironment: process.env,
      onSpawn: async (meta) => { await persistHeartbeatRunProcessMetadata(db, runId, meta); },
    }).catch(() => { /* The resumed turn fails: its provider lost it. */ });

    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    await new Promise(r => setTimeout(r, 2000));
    await recordNativeLocalProcessStop(db, finished!);

    // The run really was launched twice, so the proof below meets the drifted numbering.
    const launches = (await events(runId)).map(e => e.eventType).filter(t => t === "session.started" || t === "session.resumed");
    expect(launches).toEqual(["session.started", "session.resumed"]);

    const reasons: string[] = [];
    const stopped = await verifyStoppedNativeSessionForContinuation(db, finished!, (reason) => reasons.push(reason));
    expect(reasons).toEqual([]);
    expect(stopped!.retire()).toBe(true);
  }, 180_000);
});
