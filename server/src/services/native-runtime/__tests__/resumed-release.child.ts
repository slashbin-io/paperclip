// First server process: launches one real native codex run and stays up until killed.
import { createServer } from "node:http";
import { createDb } from "@paperclipai/db";
import { setupRunnerPrpWebSocketServer } from "../../../realtime/runner-prp-ws.js";
import { persistHeartbeatRunProcessMetadata } from "../../heartbeat.js";
import { executePaperclipNativeSession } from "../native-session-executor.js";

const input = JSON.parse(process.env.RESUMED_RELEASE_CHILD!);
const db = createDb(input.connectionString);
const server = createServer();
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
setupRunnerPrpWebSocketServer(server, { apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
await executePaperclipNativeSession({
  db, execution: input.execution, runnerInstanceId: input.runnerInstanceId, useRunnerd: true,
  runnerEnvironment: process.env,
  onSpawn: async (meta) => { await persistHeartbeatRunProcessMetadata(db, input.execution.binding.runId, meta); },
});
