import { spawn } from "node:child_process";
import { once } from "node:events";
import { base, safeEnv } from "../engine/workspace.mjs";

export async function withWorkbench(prefix, provider, check) {
  const server = spawn("node", ["server.mjs"], {
    cwd: base,
    env: {
      ...safeEnv,
      PORT: "0",
      VP_PREFIX: prefix,
      VP_STATE_DIR: provider.TRAJECTDB_DIR || process.env.VP_STATE_DIR,
      ...provider,
    },
    windowsHide: true,
  });
  const closed = once(server, "close");
  server.stderr.resume();
  try {
    const [line] = await once(server.stdout, "data", {
      signal: AbortSignal.timeout(10000),
    });
    const url = new URL(line.toString().trim().split(" ")[1]);
    url.pathname = prefix;
    server.stdout.resume();
    await check(url);
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;
  }
}
