import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { applyPatch } from "diff";
import {
  materialize,
  scratch,
  dispose,
  safeEnv,
  interpreter,
} from "./workspace.mjs";

export function summarize(output, exit, ms) {
  const plain = output.replace(/\x1b\[[\d;]*m/g, "");
  const tests = plain.match(
    /^[ \t]*Tests[ \t]+(\d+[ \t]+(?:passed|failed|skipped|todo)\b.*)$/m,
  );
  const text = tests?.[1] ?? (/^[ \t]*Test Files\b/m.test(plain) ? "" : plain);
  const count = (kind) =>
    Number(
      text.match(new RegExp("(?:# |\\u2139 )" + kind + " (\\d+)\\b"))?.[1] ??
        text.match(new RegExp("(\\d+)\\s+" + kind + "ed\\b", "i"))?.[1] ??
        0,
    );
  const pass = count("pass"),
    fail = count("fail"),
    skipped = count("skipp") || count("skipped");
  return {
    exit,
    pass,
    fail,
    skipped,
    ms,
    ok: exit === 0 && pass > 0 && fail === 0,
  };
}
function execute(cwd, command, args) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      env: {
        ...safeEnv,
        CI: "true",
        NO_COLOR: "1",
        npm_config_offline: "true",
        npm_config_ignore_scripts: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "",
      expired = false;
    const read = (b) => {
      output = (output + b.toString()).slice(-64000);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    const timer = setTimeout(() => {
      expired = true;
      if (process.platform === "win32")
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true,
        });
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    }, 45000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(
        summarize(
          output,
          expired ? 124 : code,
          Math.round(performance.now() - start),
        ),
      );
    });
  });
}
export async function suite(ws, p, patched) {
  const dir = scratch();
  try {
    materialize(ws, dir);
    if (patched) {
      const file = path.join(dir, p.item.file);
      const next = applyPatch(fs.readFileSync(file, "utf8"), p.expected.diff);
      if (next !== p.next) throw Error("Patch does not apply cleanly.");
      fs.writeFileSync(file, next);
    }
    const extra = [];
    if (ws.commerce) {
      const name = "contracts/" + p.item.rule + ".ts";
      if (!/^MER-\d+$/.test(p.item.rule) || !ws.files.has(name))
        throw Error("No contract for this repair.");
      extra.push(
        "--",
        name,
        ...(ws.repaired || []).map((id) => "contracts/" + id + ".ts"),
      );
    }
    if (ws.files.has("package.json")) {
      if (process.env.npm_execpath?.endsWith("npm-cli.js"))
        return await execute(dir, process.execPath, [
          process.env.npm_execpath,
          "test",
          ...extra,
        ]);
      return await (process.platform === "win32"
        ? execute(dir, process.env.ComSpec, ["/d", "/c", "npm test", ...extra])
        : execute(dir, "npm", ["test", ...extra]));
    }
    return await execute(dir, interpreter, ["-m", "pytest", "-q"]);
  } finally {
    dispose(dir);
  }
}
