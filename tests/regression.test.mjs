import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";
import fs from "node:fs";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { withWorkbench } from "./workbench.mjs";
import { applyPatch } from "diff";
import { index } from "../engine/index.mjs";
import { plan, verify } from "../engine/proposal.mjs";
import { run } from "../engine/agent.mjs";
import {
  snapshot,
  sample,
  materialize,
  scratch,
  dispose,
  safeEnv,
} from "../engine/workspace.mjs";
import { summarize } from "../engine/runner.mjs";

for (const prefix of ["/", "/audit/"]) {
  test("built favicon resolves at " + prefix, () =>
    withWorkbench(prefix, { VP_OFFLINE: "1" }, async (url) => {
      const html = await (await fetch(url)).text();
      const href = html.match(/<link rel="icon"[^>]*href="([^"]+)"/)?.[1];
      assert.ok(href, "Build the UI before running tests");
      const icon = new URL(href, url);
      assert.equal(icon.pathname, prefix + "favicon.svg");
      for (const target of [icon, new URL("/favicon.ico", url)]) {
        const response = await fetch(target);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type"), /^image\/svg\+xml/);
        assert.match(await response.text(), /<svg\b/);
      }
    }),
  );
}

test("the complete set of independently planned changes passes all contracts together", (t) => {
  const dir = scratch();
  t.after(() => dispose(dir));
  const ws = snapshot(sample);
  materialize(ws, dir);
  for (const item of index(ws).findings) {
    const p = plan(ws, item);
    assert.ok(p.policy && verify(p, p.expected).valid);
    const next = applyPatch(p.source, p.expected.diff);
    assert.equal(next, p.next);
    ws.files.set(item.file, Buffer.from(next));
    fs.writeFileSync(path.join(dir, item.file), next);
  }
  assert.equal(index(ws).findings.length, 0);
  const names = [...ws.files.keys()].filter((f) =>
    /^(contracts|tests)\/.*\.ts$/.test(f),
  );
  const output = execFileSync(
    process.execPath,
    ["--test", "--test-reporter=tap", ...names],
    {
      cwd: dir,
      encoding: "utf8",
      env: safeEnv,
      timeout: 45000,
      windowsHide: true,
    },
  );
  assert.equal(summarize(output, 0, 0).pass, 25);
});

test("a provider that ignores corrective feedback never reaches the runner", async (t) => {
  let calls = 0;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const prompt = JSON.parse(request.messages[0].content);
    assert.equal(req.url, "/v1/chat/completions");
    if (++calls === 2) assert.equal(prompt.feedback.anchor.line, 7);
    res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const db = index(snapshot(sample));
  const request = {
    root: sample,
    key: "workspace",
    version: db.version,
    id: db.findings[0].id,
    env: { VP_LOCAL_URL: "http://127.0.0.1:" + server.address().port + "/v1" },
  };
  const model = {
    key: request.key,
    version: request.version,
    id: request.id,
    provider: "local-openai",
  };
  const { report, patch } = await run({ ...request, model });
  assert.equal(calls, 2);
  assert.equal(report.status, "blocked");
  assert.equal(report.before, undefined);
  assert.equal(patch, undefined);
  for (const change of [
    { id: db.findings[1].id },
    { key: "another workspace" },
    { model: { ...model, version: "old" } },
    { model: { ...model, provider: "openai" } },
    { model: true },
    { model: null },
  ]) {
    await assert.rejects(run({ ...request, model, ...change }), /consent/i);
    assert.equal(calls, 2);
  }
});

test("unknown and deprecated new APIs fail team policy", () => {
  const ws = snapshot(sample);
  const item = index(ws).findings[0];
  assert.equal(
    plan(ws, { ...item, after: "Math.roundLegacy(raw / 10000)" }).policy,
    false,
  );
  assert.equal(
    plan(ws, { ...item, after: "inventedRound(raw / 10000)" }).policy,
    false,
  );
});
