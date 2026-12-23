import { compare } from "./evals/compare.mjs";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  base,
  state,
  snapshot,
  sample,
  projectKey,
} from "./engine/workspace.mjs";
import { index } from "./engine/index.mjs";
import { decide, newCommerce } from "./engine/approval.mjs";
import { run, forkAndReplay, PROMPT_POLICIES } from "./engine/agent.mjs";
import { remote, telemetry } from "./engine/trace.mjs";
import { provider } from "./engine/model.mjs";
import { benchmark } from "./evals/run_benchmark.mjs";
import {
  openTrajectStore,
  closeAllTrajectStores,
} from "./engine/trajectdb.mjs";

const port = Number(process.env.PORT || 4173);
const prefix =
  "/" +
  (process.env.VP_PREFIX || "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
const dist = path.join(base, "web/dist");
const workspaces = new Map(),
  reviews = new Map();
let busy = false;
const last = path.join(state, "benchmark.json");
function open(root, commerce = false) {
  const ws = snapshot(root);
  if (!commerce && ws.bundled) throw Error("Use a fresh commerce copy.");
  const key = randomUUID();
  const db = index(ws);
  workspaces.set(key, {
    root: ws.root,
    commerce,
    version: ws.version,
    findings: db.findings,
  });
  if (workspaces.size > 32) workspaces.delete(workspaces.keys().next().value);
  return {
    ...db,
    key,
    commerce,
    name: commerce ? "meridian-commerce" : path.basename(ws.root),
    provider: provider(),
    remote,
    root: ws.root,
  };
}
async function dispatch(input, send) {
  const { op, key, id, mode, version } = input;
  const space = workspaces.get(key);
  if (key && !space)
    throw Object.assign(Error("Workspace expired."), { status: 409 });
  const project = projectKey(space?.root);
  const scoped = async () => {
    const store = await openTrajectStore();
    if (input.traceId) store.checkProject(input.traceId, project);
    return store;
  };
  if (op === "index") {
    if (input.fresh === true) return send({ db: open(newCommerce(), true) });
    if (space) return send({ db: open(space.root, space.commerce) });
    return send({ db: open(input.directory) });
  }
  if (op === "results") {
    const result = fs.existsSync(last)
      ? JSON.parse(fs.readFileSync(last, "utf8"))
      : null;
    return send({
      result,
      comparison: compare(),
      stale: result && result.version !== snapshot(sample).version,
    });
  }
  if (op === "traject_overview") {
    const store = await openTrajectStore();
    return send({ overview: store.getOverview(project) });
  }
  if (op === "traject_trace") {
    const store = await scoped();
    const detail = store.getTraceDetail(String(input.traceId || ""));
    if (!detail) throw Error("Trace not found in TrajectDB.");
    return send({ detail });
  }
  if (op === "traject_sql") {
    const store = await openTrajectStore();
    return send({
      query: store.executeQuery(String(input.sql || ""), project),
    });
  }
  if (op === "traject_memory") {
    const store = await openTrajectStore();
    return send({
      memories: store.recallGuardrails({
        projectKey: project,
        query: String(input.query || ""),
        rule: String(input.rule || ""),
        topK: Number(input.topK) || 15,
      }),
    });
  }
  if (op === "traject_diff") {
    const store = await openTrajectStore();
    const diff = input.branchId
      ? store.diffBranch(String(input.branchId))
      : store.diffTrajectories(
          String(input.baseTraceId || ""),
          String(input.targetTraceId || ""),
        );
    store.checkProject(diff.baseTraceId, project);
    store.checkProject(diff.targetTraceId, project);
    return send({ diff });
  }
  if (op === "traject_merge") {
    const store = await openTrajectStore();
    const branch = store.mergeBranch(String(input.branchId || ""), project);
    return send({ branch, overview: store.getOverview(project) });
  }
  if (op === "decide") {
    const review = reviews.get(input.traceId);
    if (!space || !review || review.key !== key)
      throw Object.assign(Error("Review expired. Reindex files."), {
        reindex: true,
      });
    try {
      return send({
        report: await decide(review, space.root, input.action, input.reason),
      });
    } catch (error) {
      if (review.report.status !== "pending") error.reindex = true;
      throw error;
    }
  }
  if (busy) throw Error("Another review is running.");
  busy = true;
  try {
    if (op === "benchmark") {
      const result = await benchmark((done) => send({ done }));
      return send({ result, comparison: compare() });
    }
    if (op === "traject_branch") {
      const store = await scoped();
      const source = store.getTraceDetail(String(input.traceId || ""));
      if (!source)
        throw Object.assign(Error("Trace not found."), { status: 404 });
      if (
        input.fromStep !== undefined &&
        (!Number.isSafeInteger(input.fromStep) ||
          input.fromStep < 0 ||
          input.fromStep >= source.spans.length)
      )
        throw Object.assign(Error("Invalid fork step"), { status: 400 });
      if (input.trust !== true)
        throw Object.assign(
          Error("Confirm repository trust before replaying tests."),
          { status: 403 },
        );
      if (
        input.modelPolicy !== undefined &&
        (typeof input.modelPolicy !== "string" ||
          !input.modelPolicy.trim() ||
          input.modelPolicy.length > 64)
      )
        throw Error("Invalid model name.");
      const policy = input.promptPolicy ?? "strict-citation";
      if (!PROMPT_POLICIES.includes(policy)) throw Error("Unknown policy");
      if (space && space.version !== version)
        throw Object.assign(Error("Workspace version changed."), {
          status: 409,
        });
      const result = await forkAndReplay({
        traceId: String(input.traceId || ""),
        fromStep: input.fromStep,
        promptPolicy: policy,
        model: input.model,
        currentIndex: space?.findings,
        modelPolicy: input.modelPolicy?.trim(),
        root: space?.root,
        key,
        version,
        commerce: space?.commerce ?? true,
        emit: (event) => {
          if (event.spans.some((s) => s.name === "Plan repair"))
            send({ event });
        },
      });
      if (space && result.review?.report?.traceId) {
        result.review.key = key;
        reviews.set(result.review.report.traceId, result.review);
        if (reviews.size > 32) reviews.delete(reviews.keys().next().value);
      }
      return send({
        branch: result.branch,
        report: result.review.report,
        diff: result.diff,
        overview: store.getOverview(project),
      });
    }
    if (
      op === "run" &&
      space &&
      ["line", "api", "symbol", "clean"].includes(mode)
    ) {
      if (!space.commerce && input.trust !== true)
        throw Error("Confirm the repository is trusted before running tests.");
      if (version !== space.version)
        throw Object.assign(Error("Workspace version changed."), {
          status: 409,
        });
      if (!space.findings.some((x) => x.id === id))
        throw Object.assign(Error("Finding not found."), { status: 404 });
      if (
        input.promptPolicy !== undefined &&
        !PROMPT_POLICIES.includes(input.promptPolicy)
      )
        throw Error("Unknown policy");
      const review = await run({
        ...space,
        key,
        model: input.model,
        id,
        mode,
        version,
        promptPolicy: input.promptPolicy,
        applyMemoryGuardrail:
          input.applyMemoryGuardrail === undefined
            ? undefined
            : input.applyMemoryGuardrail === true,
        emit: (event) => {
          if (event.spans.some((s) => s.name === "Plan repair"))
            send({ event });
        },
      });
      review.key = key;
      reviews.set(review.report.traceId, review);
      if (reviews.size > 32) reviews.delete(reviews.keys().next().value);
      return send({ report: review.report });
    }
    throw Error("Unknown request or expired workspace. Refresh the page.");
  } finally {
    busy = false;
  }
}
const server = http.createServer(async (req, res) => {
  const host = "127.0.0.1:" + req.socket.localPort;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  );
  if (req.headers.host !== host) {
    res.writeHead(403).end();
    return;
  }
  const url = req.url.split("?")[0];
  if (prefix !== "/" && url === prefix) {
    res.writeHead(302, { location: prefix + "/" }).end();
    return;
  }
  const mount = prefix === "/" ? prefix : prefix + "/";
  const icon = url === "/favicon.ico" || url === mount + "favicon.ico";
  if (!icon && !url.startsWith(mount)) {
    res.writeHead(404).end();
    return;
  }
  const file = icon ? "favicon.svg" : url.slice(mount.length) || "index.html";
  if (
    req.method === "GET" &&
    /^(index\.html|favicon\.svg|assets\/[\w.-]+)$/.test(file)
  ) {
    const type = {
      ".js": "application/javascript",
      ".css": "text/css",
      ".html": "text/html",
      ".svg": "image/svg+xml",
      ".woff2": "font/woff2",
    }[path.extname(file)];
    const full = path.join(dist, file);
    if (!type || !fs.existsSync(full)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
    fs.createReadStream(full).pipe(res);
    return;
  }
  if (
    file !== "api" ||
    req.method !== "POST" ||
    req.headers.origin !== "http://" + host ||
    req.headers["x-veripatch"] !== "review" ||
    req.headers["content-type"] !== "application/json"
  ) {
    res
      .writeHead(403, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Invalid request origin or headers" }));
    return;
  }
  res.setHeader("Content-Type", "application/x-ndjson");
  const send = (data) =>
    !res.writableEnded &&
    !res.destroyed &&
    res.write(JSON.stringify(data) + "\n");
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 32768) throw Error("Request too large.");
    }
    await dispatch(JSON.parse(body), send);
  } catch (e) {
    if (!res.headersSent)
      res.statusCode =
        e.status ||
        (/not found|unknown trajectdb table/i.test(e.message)
          ? 404
          : /trust|consent/i.test(e.message)
            ? 403
            : e.reindex || /already|expired|another review/i.test(e.message)
              ? 409
              : /corrupt|database is locked/i.test(e.message)
                ? 500
                : 400);
    send({
      reindex: e.reindex,
      error:
        e.code || e instanceof SyntaxError || e instanceof TypeError
          ? "Invalid request or inaccessible Git repository. Check the path, policy and tools."
          : e.message.slice(0, 180),
    });
  }
  res.end();
});
server.listen(port, "127.0.0.1", () =>
  console.log("VeriPatch http://127.0.0.1:" + server.address().port + prefix),
);
process.on("SIGINT", async () => {
  server.close();
  await closeAllTrajectStores();
  await telemetry.shutdown();
});
