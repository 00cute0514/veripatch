import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

export const base = fileURLToPath(new URL("../", import.meta.url));
export const sample = path.join(base, "sample-enterprise-repo");
export const state = process.env.VP_STATE_DIR || path.join(base, ".veripatch");
export function projectKey(root = sample) {
  const canonical = fs.realpathSync(root);
  return canonical === fs.realpathSync(sample) ? "sample" : digest(canonical);
}
export const python = path.join(
  base,
  process.platform === "win32"
    ? ".venv/Scripts/python.exe"
    : ".venv/bin/python",
);
export const interpreter = fs.existsSync(python)
  ? python
  : process.platform === "win32"
    ? "python"
    : "python3";
export const safeEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|SystemRoot|WINDIR|PATHEXT|TEMP|TMP|HOME|USERPROFILE|LANG|COMSPEC|LOCALAPPDATA|APPDATA)$/i.test(
      name,
    ),
  ),
);
export const digest = (text) => createHash("sha256").update(text).digest("hex");
export function git(root, ...args) {
  return execFileSync(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=NUL",
      "-c",
      "core.quotepath=false",
      ...args,
    ],
    {
      cwd: root,
      env: safeEnv,
      encoding: "utf8",
      timeout: 12000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8e6,
    },
  );
}
const excluded =
  /(^|\/)(node_modules|\.git|\.venv|\.veripatch|__pycache__|dist|coverage|\.env[^/]*|\.npmrc|\.pypirc|\.ssh)(\/|$)|\.(pem|key|p12|pfx)$/i;
export function snapshot(directory) {
  if (typeof directory !== "string" || !path.isAbsolute(directory))
    throw Error("Enter an absolute Git directory.");
  const root = fs.realpathSync(directory);
  const bundled = root === fs.realpathSync(sample);
  const top = fs.realpathSync(git(root, "rev-parse", "--show-toplevel").trim());
  if (!bundled && root !== top)
    throw Error("Select the root of the Git working tree.");
  const prefix = git(root, "rev-parse", "--show-prefix").trim();
  const names = git(
    root,
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ".",
  )
    .split("\0")
    .filter((f) => f && !excluded.test(f))
    .sort();
  const files = new Map();
  let bytes = 0;
  const hash = createHash("sha256");
  for (const file of new Set(names)) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue;
    const info = fs.lstatSync(full);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      fs.realpathSync(full) !== full ||
      /[\r\n\t]/.test(file)
    )
      throw Error(
        "Only regular files are supported. Check links and submodules.",
      );
    if (files.size >= 5000 || (bytes += info.size) > 64 * 1024 ** 2)
      throw Error("Review limit reached (5,000 files or 64 MiB).");
    const buf = fs.readFileSync(full);
    hash.update(JSON.stringify([file, digest(buf), info.mode]));
    files.set(file, buf);
  }
  const head = git(root, "rev-parse", "HEAD").trim();
  const changes = git(
    root,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--relative",
    "--name-only",
    "-z",
    "HEAD",
    "--",
    ".",
  )
    .split("\0")
    .filter(Boolean);
  const policy = YAML.parse(
    files.get(".veripatch.policy.yaml")?.toString() || "{}",
    { maxAliasCount: 10 },
  );
  if (!policy || typeof policy !== "object") throw Error("Invalid policy.");
  const {
    rules = [],
    issues = [],
    deprecated = [],
    protected: extra = [],
    maxChangedLines = 8,
  } = policy;
  if (
    ![rules, issues, deprecated, extra].every(Array.isArray) ||
    !issues.every(
      (i) =>
        i &&
        typeof i.symbol === "string" &&
        typeof i.before === "string" &&
        typeof i.id === "string",
    ) ||
    ![...extra, ...deprecated].every((v) => typeof v === "string") ||
    !Number.isSafeInteger(maxChangedLines) ||
    maxChangedLines < 1 ||
    !rules.every(
      (r) =>
        ["symbol", "title", "id", "before", "after"].every(
          (k) =>
            typeof r[k] === "string" && r[k].length > 0 && !/[\r\n]/.test(r[k]),
        ) && r.before !== r.after,
    )
  )
    throw Error("Check the policy schema and rule fields.");
  return {
    root,
    bundled,
    commerce: bundled,
    head,
    prefix,
    changes,
    files,
    version: hash.update(bundled ? "sample" : head).digest("hex"),
    rules,
    issues,
    deprecated,
    maxChangedLines,
    protected: ["auth", "billing", "migrations", ...extra],
  };
}
export function materialize(ws, directory) {
  for (const [file, buffer] of ws.files) {
    const dest = path.join(directory, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buffer, { flag: "wx" });
  }
}
export function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "veripatch-"));
}
export function dispose(dir) {
  if (
    path.dirname(dir) !== os.tmpdir() ||
    !path.basename(dir).startsWith("veripatch-")
  )
    throw Error("Unexpected scratch directory");
  if (process.platform !== "win32")
    return fs.rmSync(dir, { recursive: true, force: true });
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:VP_SCRATCH,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')",
    ],
    { env: { ...safeEnv, VP_SCRATCH: dir }, windowsHide: true, timeout: 20000 },
  );
}
