import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import { once } from "node:events";
import { newCommerce } from "../engine/approval.mjs";
import { state, projectKey } from "../engine/workspace.mjs";
import { count, points, branchesFor, diffFor } from "../web/format.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  base,
  sample,
  snapshot,
  scratch,
  dispose,
  safeEnv,
} from "../engine/workspace.mjs";
import { index } from "../engine/index.mjs";
import { run, forkAndReplay } from "../engine/agent.mjs";
import {
  openTrajectStore,
  closeAllTrajectStores,
} from "../engine/trajectdb.mjs";
import { withWorkbench } from "./workbench.mjs";

test("TrajectDB persists spans, Merkle-DAG .tdb snapshot, SQLite schema, and survives reopen", async (t) => {
  const dir = scratch();
  t.after(async () => {
    await closeAllTrajectStores();
    dispose(dir);
  });
  const ws = snapshot(sample);
  const db = index(ws);
  const item = db.findings[0];

  const { report } = await run({
    root: sample,
    id: item.id,
    version: db.version,
    mode: "line",
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });

  assert.equal(report.status, "pending");
  assert.ok(report.trajectdb?.merkleHead);
  assert.ok(fs.existsSync(path.join(dir, "trajectdb.sqlite")));
  assert.ok(fs.existsSync(path.join(dir, "trajectdb.tdb")));

  const store1 = await openTrajectStore(dir);
  const overview1 = store1.getOverview();
  assert.equal(overview1.counts.traces, 1);
  assert.ok(overview1.counts.spans >= 9);
  assert.equal(overview1.counts.hallucinations, 1);
  assert.equal(overview1.counts.memories, 1);
  assert.ok(overview1.storage.merkleNodes >= 2);
  assert.ok(overview1.storage.tdbBytes > 0);
  store1.close();

  // Reopen from disk and confirm persistence
  const store2 = await openTrajectStore(dir);
  t.after(() => store2.close());
  const overview2 = store2.getOverview();
  assert.equal(overview2.counts.traces, 1);
  assert.equal(overview2.counts.memories, 1);
  assert.ok(overview2.storage.wasmSpans >= 9);

  // Confirm no Windows absolute paths leaked into span storage
  const rawSpans = store2.executeQuery(
    "SELECT file_path, tool_args, tool_result FROM spans",
  );
  for (const row of rawSpans.rows) {
    assert.doesNotMatch(JSON.stringify(row), /[a-z]:\\|node\.exe/i);
  }
});

test("TrajectDB SQL & ATQL console supports analytical queries, TRAJECTORY match, and blocks writes", async (t) => {
  const dir = scratch();
  t.after(async () => {
    await closeAllTrajectStores();
    dispose(dir);
  });
  const ws = snapshot(sample);
  const db = index(ws);

  const r1 = await run({
    root: sample,
    id: db.findings[0].id,
    version: db.version,
    mode: "line",
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });
  await run({
    root: sample,
    id: db.findings[1].id,
    version: db.version,
    mode: "clean",
    promptPolicy: "strict-citation",
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });

  const store = await openTrajectStore(dir);
  t.after(() => store.close());

  const failedSteps = store.executeQuery(
    "SELECT trace_id, step_index, rule_id, citation_verdict, duration_ms FROM spans WHERE citation_verdict = 'HALLUCINATION_DETECTED'",
  );
  assert.equal(failedSteps.row_count, 1);
  assert.equal(failedSteps.rows[0].rule_id, "MER-210");

  const byPolicy = store.executeQuery(
    "SELECT prompt_version, COUNT(*) AS runs, SUM(hallucination_count) AS hallucinations, ROUND(AVG(fi_eval_score), 3) AS avg_eval FROM traces GROUP BY prompt_version ORDER BY prompt_version",
  );
  assert.equal(byPolicy.row_count, 2);

  // ATQL native statements
  const tables = store.executeQuery("SHOW TABLES");
  assert.ok(tables.rows.some((r) => r.table_name === "spans"));
  assert.ok(tables.rows.some((r) => r.table_name === "memories"));

  const desc = store.executeQuery("DESCRIBE spans");
  assert.ok(desc.rows.some((r) => r.column === "citation_verdict"));
  assert.ok(desc.rows.some((r) => r.column === "fi_eval_score"));

  const tree = store.executeQuery(`SHOW TREE '${r1.report.traceId}'`);
  assert.ok(tree.row_count >= 9);

  const replay = store.executeQuery(
    `REPLAY '${r1.report.traceId}' FROM STEP 3`,
  );
  assert.equal(replay.row_count, tree.row_count - 3);
  assert.match(replay.engine, /read-only/);
  assert.equal(replay.rows[0].step, 3);

  const recall = store.executeQuery("RECALL MEMORY 'MER-210' LIMIT 5");
  assert.equal(recall.row_count, 1);
  assert.equal(recall.rows[0].rule_id, "MER-210");

  const trajMatch = store.executeQuery(
    "SELECT trace_id, rule_id FROM traces WHERE TRAJECTORY 'LLM -> GUARDRAIL(ERROR) >> LLM'",
  );
  assert.equal(trajMatch.row_count, 1);
  assert.equal(trajMatch.rows[0].trace_id, r1.report.traceId);

  // Write / destructive queries must be rejected
  for (const dangerous of [
    "DROP TABLE spans",
    "DELETE FROM spans",
    "INSERT INTO memories VALUES ('x')",
    "SELECT 1; DROP TABLE spans",
    "PRAGMA table_info(spans)",
  ]) {
    assert.throws(() => store.executeQuery(dangerous));
  }
});

test("Checkpoint branching replays from a chosen step, removes hallucinations, and diffs against baseline-v1", async (t) => {
  const dir = scratch();
  t.after(async () => {
    await closeAllTrajectStores();
    dispose(dir);
  });
  const ws = snapshot(sample);
  const db = index(ws);
  const item = db.findings[0];

  const orig = await run({
    root: sample,
    id: item.id,
    version: db.version,
    mode: "line",
    promptPolicy: "baseline",
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });
  const proposeIdx = orig.report.spans.findIndex(
    (s) => s.name === "Propose diff",
  );
  assert.ok(proposeIdx >= 3);

  const forkedStrict = await forkAndReplay({
    traceId: orig.report.traceId,
    fromStep: proposeIdx,
    promptPolicy: "strict-citation",
    root: sample,
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });

  assert.equal(forkedStrict.branch.segment_bytes_copied, null);
  assert.ok(
    forkedStrict.review.report.trajectdb.merkleStats.reusedPrefixTurns >=
      proposeIdx,
  );
  assert.equal(forkedStrict.diff.reuse.sharedPrefixSteps, proposeIdx);
  assert.deepEqual(
    forkedStrict.review.report.spans.slice(0, 4).map((s) => s.spanId),
    orig.report.spans.slice(0, 4).map((s) => s.spanId),
  );
  assert.equal(forkedStrict.branch.shared_prefix_steps, proposeIdx);
  assert.equal(forkedStrict.diff.summary.hallucinations.base, 1);
  assert.equal(forkedStrict.diff.summary.hallucinations.target, 0);
  assert.equal(forkedStrict.diff.summary.hallucinations.delta, -1);
  assert.equal(forkedStrict.diff.summary.firstPassCitation.base, 0);
  assert.equal(forkedStrict.diff.summary.firstPassCitation.target, 1);
  assert.equal(forkedStrict.diff.summary.attempts.base, 2);
  assert.equal(forkedStrict.diff.summary.attempts.target, 1);
  assert.equal(forkedStrict.diff.summary.fiEvalScore.target, 1);
  assert.equal(forkedStrict.diff.steps[0].diffStatus, "shared_prefix");
  assert.equal(forkedStrict.diff.steps[0].shared, true);

  // Compare against quote-only baseline-v1 branch to prove eval score regression
  const forkedV1 = await forkAndReplay({
    traceId: orig.report.traceId,
    fromStep: proposeIdx,
    promptPolicy: "baseline-v1",
    root: sample,
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });
  assert.equal(forkedV1.diff.summary.metrics.faithfulness.target, 0);
  assert.ok(
    forkedV1.diff.summary.fiEvalScore.target <
      forkedStrict.diff.summary.fiEvalScore.target,
  );

  const store = await openTrajectStore(dir);
  t.after(() => store.close());

  const atqlDiff = store.executeQuery(
    `DIFF TRAJECTORIES '${orig.report.traceId}' VS '${forkedStrict.review.report.traceId}'`,
  );
  assert.ok(atqlDiff.row_count >= proposeIdx);
  assert.equal(atqlDiff.rows[0].op, "shared_prefix");

  const merged = store.mergeBranch(forkedStrict.branch.branch_id);
  assert.equal(merged.merged_into, "main");
});

test("Failure-to-Memory guardrail learns from past hallucinations and intercepts repeat failures", async (t) => {
  const dir = scratch();
  t.after(async () => {
    await closeAllTrajectStores();
    dispose(dir);
  });
  const ws = snapshot(sample);
  const db = index(ws);
  const item = db.findings[0];

  const store = await openTrajectStore(dir);
  t.after(() => store.close());
  assert.equal(store.listMemories().length, 0);

  // Run 1: No prior memory, stale line hallucination triggers verifier and writes procedural memory
  const run1 = await run({
    root: sample,
    id: item.id,
    version: db.version,
    mode: "line",
    applyMemoryGuardrail: false,
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });
  assert.equal(run1.report.attempts.length, 2);
  assert.equal(run1.report.attempts[0].result.valid, false);
  assert.equal(run1.report.memoryIntercepted, false);

  const learned = store.listMemories();
  assert.equal(learned.length, 1);
  assert.equal(learned[0].pattern_key, "MER-210::line");
  assert.equal(learned[0].hit_count, 0);

  // Run 2: Same failure mode with Learned Memory Guardrail enabled intercepts before hallucination
  const run2 = await run({
    root: sample,
    id: item.id,
    version: db.version,
    mode: "line",
    applyMemoryGuardrail: true,
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });
  assert.equal(run2.report.memoryIntercepted, true);
  assert.equal(run2.report.memoryInterceptedPattern, "MER-210::line");
  assert.equal(run2.report.attempts.length, 1);
  assert.equal(run2.report.attempts[0].result.valid, true);
  assert.ok(
    !run2.report.spans.some((s) => s.verdict === "HALLUCINATION_DETECTED"),
  );
  assert.ok(run2.report.spans.some((s) => s.name === "Memory guardrail"));

  const afterHits = store.listMemories();
  assert.equal(afterHits[0].hit_count, 1);

  // Run 3: Branching from Run 1 with memory-guarded policy reproduces zero hallucinations
  const proposeIdx = run1.report.spans.findIndex(
    (s) => s.name === "Propose diff",
  );
  const branchMem = await forkAndReplay({
    traceId: run1.report.traceId,
    fromStep: proposeIdx,
    promptPolicy: "memory-guarded",
    root: sample,
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });
  assert.equal(branchMem.diff.summary.hallucinations.target, 0);
  assert.ok(branchMem.diff.summary.memoryGuardHits.target >= 1);
  assert.equal(store.listMemories()[0].hit_count, 2);
});

test("TrajectDB CLI and Workbench HTTP API serve SQL, branching, diff, and memory endpoints", async (t) => {
  const dir = scratch();
  t.after(async () => {
    await closeAllTrajectStores();
    dispose(dir);
  });
  const ws = snapshot(sample);
  const db = index(ws);

  const orig = await run({
    root: sample,
    id: db.findings[0].id,
    version: db.version,
    mode: "api",
    commerce: true,
    trajectDir: dir,
    env: { VP_OFFLINE: "1" },
  });

  // CLI verification
  const statsOut = execFileSync(
    process.execPath,
    ["cli/traject.mjs", "stats", "--dir", dir, "--json"],
    {
      cwd: base,
      env: { ...safeEnv, VP_STATE_DIR: dir },
      timeout: 120000,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  const stats = JSON.parse(statsOut);
  assert.equal(stats.counts.traces, 1);
  assert.equal(stats.counts.hallucinations, 1);

  const sqlOut = execFileSync(
    process.execPath,
    [
      "cli/traject.mjs",
      "sql",
      "SELECT rule_id, citation_verdict FROM spans WHERE citation_verdict = 'HALLUCINATION_DETECTED'",
      "--dir",
      dir,
      "--json",
    ],
    {
      cwd: base,
      env: { ...safeEnv, VP_STATE_DIR: dir },
      timeout: 120000,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(JSON.parse(sqlOut).row_count, 1);

  const branchOut = execFileSync(
    process.execPath,
    [
      "cli/traject.mjs",
      "branch",
      orig.report.traceId,
      "--step",
      "4",
      "--policy",
      "strict-citation",
      "--dir",
      dir,
      "--json",
    ],
    {
      cwd: base,
      env: { ...safeEnv, VP_STATE_DIR: dir },
      timeout: 120000,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  const branchJson = JSON.parse(branchOut);
  assert.equal(branchJson.diff.summary.hallucinations.target, 0);

  // Workbench API verification on isolated TRAJECTDB_DIR
  await withWorkbench(
    "/",
    { VP_OFFLINE: "1", TRAJECTDB_DIR: dir },
    async (url) => {
      const post = async (payload) => {
        const res = await fetch(new URL("api", url), {
          method: "POST",
          signal: AbortSignal.timeout(120000),
          headers: {
            "content-type": "application/json",
            "x-veripatch": "review",
            origin: url.origin,
          },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 200);
        const lines = (await res.text())
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const last = lines.at(-1);
        assert.equal(last.error, undefined, last.error);
        return last;
      };

      const ov = await post({ op: "traject_overview" });
      assert.equal(ov.overview.counts.traces, 2);
      assert.equal(ov.overview.counts.branches, 1);

      const q = await post({
        op: "traject_sql",
        sql: "SHOW BRANCHES",
      });
      assert.equal(q.query.row_count, 1);

      const mem = await post({
        op: "traject_memory",
        query: "MER-210",
      });
      assert.equal(mem.memories.length, 1);

      const br = await post({
        op: "traject_branch",
        trust: true,
        traceId: orig.report.traceId,
        fromStep: 4,
        promptPolicy: "memory-guarded",
      });
      assert.equal(br.diff.summary.hallucinations.target, 0);
      assert.ok(br.diff.summary.memoryGuardHits.target >= 1);
    },
  );
});

function isolated(t) {
  const dir = scratch();
  t.after(async () => {
    await closeAllTrajectStores();
    dispose(dir);
  });
  return dir;
}
function client(url) {
  return async (op, input = {}, status = 200) => {
    const response = await fetch(new URL("api", url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-veripatch": "review",
        origin: url.origin,
      },
      signal: AbortSignal.timeout(120000),
      body: JSON.stringify({ op, ...input }),
    });
    const parts = (await response.text())
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
    const last = parts.at(-1);
    assert.equal(response.status, status, op + " " + (last.error || ""));
    if (status === 200) assert.equal(last.error, undefined, last.error);
    else {
      assert.ok(last.error);
      assert.equal(parts.length, 1);
    }
    return last;
  };
}
const offline = { VP_OFFLINE: "1" };
function sampleRequest(dir) {
  const db = index(snapshot(sample));
  return {
    root: sample,
    id: db.findings[0].id,
    version: db.version,
    mode: "line",
    trajectDir: dir,
    env: offline,
  };
}

test("P0-01 P1-02 P1-04 P2-04: late resume preserves failed verification, real heads and exact OTLP times", async (t) => {
  const dir = isolated(t),
    request = sampleRequest(dir);
  const { report } = await run(request);
  const store = await openTrajectStore(dir);
  const id = report.traceId;
  const original = store.getTraceDetail(id);
  const events = [];
  const late = await forkAndReplay({
    ...request,
    traceId: id,
    fromStep: 11,
    emit: (e) => events.push(e.spans.at(-1).name),
  });
  assert.deepEqual(events, ["Human gate"]);
  assert.equal(late.diff.reuse.sharedPrefixSteps, 11);
  assert.equal(late.diff.steps[5].target.verdict, "HALLUCINATION_DETECTED");
  assert.equal(late.review.report.attempts.length, 2);
  assert.deepEqual(late.review.report.after, report.after);
  assert.ok(late.review.report.trajectdb.merkleStats.reusedPrefixTurns >= 11);
  const replay = store.executeQuery(`REPLAY '${id}' FROM STEP 2`);
  assert.equal(replay.rows[0].name, "Recall memory");
  assert.equal(replay.rows[2].name, "Propose diff");
  for (const { step, head_after_step } of replay.rows) {
    const messages = store.wasm.reconstructConversation(head_after_step);
    assert.equal(messages.length, step + 1);
    if (step < 4)
      assert.equal(
        messages.some((m) => m.role === "assistant"),
        false,
      );
  }
  const guarded = await forkAndReplay({
    ...request,
    traceId: id,
    fromStep: 4,
    promptPolicy: "memory-guarded",
  });
  assert.equal(guarded.diff.summary.memoryGuardHits.target, 1);
  assert.equal(store.getOverview().counts.memory_guard_hits, 1);
  assert.equal(store.listMemories()[0].hit_count, 1);
  assert.equal(
    store.executeQuery("SELECT SUM(memory_guard_hits) AS n FROM traces").rows[0]
      .n,
    1,
  );
  assert.equal(
    store.executeQuery(
      "SELECT COUNT(*) AS n FROM spans WHERE guardrail_triggered=1 AND guardrail_policy LIKE 'memory:%'",
    ).rows[0].n,
    1,
  );
  const strict = await forkAndReplay({ ...request, traceId: id, fromStep: 4 });
  assert.equal(strict.diff.steps[5].diffStatus, "modified");
  store.mergeBranch(strict.branch.branch_id);
  store.mergeBranch(strict.branch.branch_id);
  assert.equal(
    store.executeQuery("SELECT trace_id FROM promotions").rows[0].trace_id,
    strict.review.report.traceId,
  );
  assert.equal(store.executeQuery("SELECT * FROM promotions").row_count, 1);
  const next = await run(request);
  assert.equal(next.report.promptPolicy, "strict-citation");
  assert.equal(next.report.attempts.length, 1);
  const exported = fs
    .readFileSync(path.join(state, "traces.jsonl"), "utf8")
    .trim()
    .split("\n")
    .flatMap((l) => JSON.parse(l).resourceSpans[0].scopeSpans[0].spans);
  for (const span of original.spans) {
    const raw = exported.find(
      (s) => s.traceId === id && s.spanId === span.span_id,
    );
    assert.equal(span.start_ns, raw.startTimeUnixNano);
    assert.equal(span.end_ns, raw.endTimeUnixNano);
  }
  const ordered = store.executeQuery(
    "SELECT start_ns,end_ns FROM traces ORDER BY start_ns",
  ).rows;
  for (let i = 1; i < ordered.length; i++)
    assert.ok(BigInt(ordered[i].start_ns) >= BigInt(ordered[i - 1].end_ns));
  store.sql
    .prepare(
      "UPDATE spans SET tool_result='{}' WHERE trace_id=? AND step_index=1",
    )
    .run(strict.review.report.traceId);
  assert.equal(
    store.diffBranch(strict.branch.branch_id).reuse.sharedPrefixSteps,
    1,
  );
});

test("P0-03: exact integer migration preserves keys and rolls back a failed conversion", async (t) => {
  const dir = isolated(t);
  const { report } = await run(sampleRequest(dir));
  const store = await openTrajectStore(dir);
  const sql = store.sql;
  const tables = [
    "scores",
    "memories",
    "memory_edges",
    "checkpoints",
    "branches",
    "spans",
  ];
  const rows = (db) =>
    tables.map((name) =>
      JSON.stringify(
        db.prepare("SELECT * FROM " + name + " ORDER BY rowid").all(),
      ),
    );
  const expected = rows(sql);
  const ddl = sql
    .prepare("SELECT sql FROM sqlite_schema WHERE name='spans'")
    .get().sql;
  sql.exec(
    "DROP VIEW traces; ALTER TABLE spans RENAME TO current_spans;" +
      ddl.replace(/(start_ns|end_ns) TEXT/g, "$1 INTEGER") +
      "; INSERT INTO spans SELECT * FROM current_spans; DROP TABLE current_spans; CREATE TABLE spans_migrating(marker TEXT)",
  );
  store.close();
  await assert.rejects(openTrajectStore(dir), /already exists/);
  const probe = new DatabaseSync(path.join(dir, "trajectdb.sqlite"));
  assert.equal(
    probe.prepare("SELECT typeof(start_ns) AS kind FROM spans").get().kind,
    "integer",
  );
  assert.equal(
    probe.prepare("SELECT COUNT(*) n FROM spans").get().n,
    report.spans.length,
  );
  probe.exec("DROP TABLE spans_migrating");
  probe.close();
  const reopened = await openTrajectStore(dir);
  assert.deepEqual(rows(reopened.sql), expected);
  assert.equal(
    reopened.sql.prepare("PRAGMA integrity_check").get().integrity_check,
    "ok",
  );
});

test("P0-02 P3-01: server and CLI retain all heads, stale close is inert and corrupt bytes survive", async (t) => {
  const dir = isolated(t);
  const { report } = await run(sampleRequest(dir));
  const stale = await openTrajectStore(dir);
  const file = stale.tdbPath;
  await withWorkbench(
    "/",
    { ...offline, TRAJECTDB_DIR: dir, VP_STATE_DIR: dir },
    async (url) => {
      const post = client(url);
      await post("traject_overview");
      const out = execFileSync(
        process.execPath,
        [
          "cli/traject.mjs",
          "branch",
          report.traceId,
          "--step",
          "4",
          "--dir",
          dir,
          "--json",
        ],
        {
          env: { ...safeEnv, ...offline, VP_STATE_DIR: dir },
          cwd: base,
          windowsHide: true,
          encoding: "utf8",
          timeout: 120000,
        },
      );
      const cli = JSON.parse(out);
      assert.ok(cli.diff.reuse.reusedPrefixTurns >= 4);
      const before = fs.readFileSync(file);
      const modified = fs.statSync(file, { bigint: true }).mtimeNs;
      stale.close();
      assert.deepEqual(fs.readFileSync(file), before);
      assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, modified);
      const { db } = await post("index", { fresh: true });
      await post("run", {
        key: db.key,
        version: db.version,
        id: db.findings[1].id,
        mode: "api",
      });
      const reader = await openTrajectStore(dir);
      const all = reader.sql
        .prepare("SELECT trace_id,merkle_head_hash FROM traces")
        .all();
      assert.equal(all.length, 3);
      assert.ok(all.some((row) => row.trace_id === cli.branch.fork_trace_id));
      for (const row of all)
        assert.ok(
          reader.wasm.reconstructConversation(row.merkle_head_hash).length,
        );
      reader.close();
    },
  );
  const damaged = fs.readFileSync(file).subarray(0, -20);
  fs.writeFileSync(file, damaged);
  await assert.rejects(openTrajectStore(dir), /corrupt/i);
  assert.deepEqual(fs.readFileSync(file), damaged);
  const bak = fs
    .readdirSync(dir)
    .find((f) => /\.tdb\.corrupt\.\d+\.bak$/.test(f));
  assert.deepEqual(fs.readFileSync(path.join(dir, bak)), damaged);
});

test("P0-05 P1-01 P1-05 P1-06 P2-01/02: invalid input and missing trust fail before streaming or executing", async (t) => {
  const dir = isolated(t);
  await withWorkbench(
    "/audit/",
    { ...offline, TRAJECTDB_DIR: dir, VP_STATE_DIR: dir },
    async (url) => {
      const post = client(url);
      const { db } = await post("index", { fresh: true });
      const args = {
        key: db.key,
        version: db.version,
        id: db.findings[0].id,
        mode: "line",
      };
      const { report } = await post("run", args);
      const traceId = report.traceId,
        fork = { ...args, traceId, fromStep: 4, trust: true };
      const store = await openTrajectStore(dir);
      const start = fs.readFileSync(store.tdbPath);
      const testCount = () =>
        fs
          .readFileSync(path.join(dir, "traces.jsonl"), "utf8")
          .split("\n")
          .filter((l) => /Baseline suite|Patched suite/.test(l)).length;
      const calls = testCount();
      assert.equal(calls, 2);
      for (const trust of [undefined, false, 1, "true"])
        await post("traject_branch", { ...fork, trust }, 403);
      assert.equal(testCount(), calls);
      for (const fromStep of [-1, 2.5, 12, 9999, null, "4"])
        await post("traject_branch", { ...fork, fromStep }, 400);
      const query = (sql, status) =>
        post("traject_sql", { key: db.key, sql }, status);
      for (const sql of [
        "DROP TABLE spans;",
        "DELETE FROM memories;",
        "ATTACH DATABASE ':memory:' AS tmp;",
        "PRAGMA table_info(spans);",
        "SELECT 1;;",
        "SELECT 1; SELECT 2;",
        "SHOW NOTATABLE",
        `REPLAY '${traceId}' FROM STEP 9999`,
        `REPLAY '${traceId}' FROM STEP -1`,
        "RECALL MEMORY 'x",
        "",
      ])
        await query(sql, 400);
      for (const sql of [
        "REPLAY 'unknown' FROM STEP 1",
        "DESCRIBE missing",
        "DIFF TRAJECTORIES 'x' VS 'y'",
      ])
        await query(sql, 404);
      for (const op of [
        "traject_branch",
        "traject_trace",
        "traject_merge",
        "traject_diff",
      ])
        await post(
          op,
          { key: db.key, traceId: "missing", branchId: "missing", trust: true },
          404,
        );
      const other = (await post("index", { fresh: true })).db;
      await post(
        "traject_branch",
        { ...fork, key: other.key, version: other.version },
        404,
      );
      await assert.rejects(
        forkAndReplay({ traceId, trajectDir: dir, env: offline }),
        { status: 409 },
      );
      assert.deepEqual(fs.readFileSync(store.tdbPath), start);
      assert.equal(testCount(), calls);
      assert.equal(
        store.sql.prepare("SELECT count(*) n FROM branches").get().n,
        0,
      );
      const alt = await post("traject_branch", {
        ...fork,
        promptPolicy: "alt-model",
        modelPolicy: "unused",
      });
      assert.equal(alt.report.modelName, "local-deterministic");
      assert.equal(alt.branch.model_policy, alt.report.provider);
      await post("traject_merge", {
        key: db.key,
        branchId: alt.branch.branch_id,
      });
      const next = await post("run", args);
      assert.equal(next.report.promptPolicy, "alt-model");
      for (const [id, action, verdict] of [
        [alt.report.traceId, "reject", "rejected"],
        [traceId, "approve", "applied"],
      ]) {
        const prior = (await post("traject_overview", { key: db.key })).overview
          .storage.wasmSpans;
        const decision = await post("decide", {
          key: db.key,
          traceId: id,
          action,
          reason: "fixture",
        });
        const detail = store.getTraceDetail(id);
        assert.equal(detail.trace.gate_status, verdict);
        assert.equal(detail.checkpoints.at(-1).span_name, "Human decision");
        assert.equal(detail.spans.length, detail.checkpoints.length);
        assert.equal(
          store.getOverview(projectKey(db.root)).storage.wasmSpans,
          prior + 1,
        );
        const head = detail.trace.merkle_head_hash;
        assert.equal(head, decision.report.trajectdb.merkleHead);
        const turns = store.wasm.reconstructConversation(head);
        assert.equal(turns.length, detail.spans.length);
        const end = JSON.parse(turns.at(-1).content);
        assert.equal(end.name, "Human decision");
        assert.equal(end.verdict, verdict);
        assert.equal(
          store.sql
            .prepare(
              "SELECT merkle_head_hash FROM checkpoints WHERE trace_id=? ORDER BY step_index DESC LIMIT 1",
            )
            .get(id).merkle_head_hash,
          head,
        );
      }
    },
  );
});

test("P0-04 P1-03/04/05/06: project isolation, consent, real model choice and blocked guardrail", async (t) => {
  const dir = isolated(t),
    received = [];
  const responder = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, messages } = JSON.parse(body);
    if (model === "fixture-unavailable") {
      res.writeHead(503).end();
      return;
    }
    const p = JSON.parse(messages[0].content);
    received.push({ model, p });
    const answer = {
      file: p.location.file,
      line: 10007,
      quote: p.code,
      symbol: "rebate",
      apis: p.permittedCalls,
      diff: p.proposedDiff,
    };
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(answer) } }],
      }),
    );
  });
  responder.listen(0, "127.0.0.1");
  await once(responder, "listening");
  t.after(() => {
    responder.closeAllConnections();
    responder.close();
  });
  const env = {
    VP_LOCAL_URL: "http://127.0.0.1:" + responder.address().port + "/v1",
    TRAJECTDB_DIR: dir,
    VP_STATE_DIR: dir,
  };
  await withWorkbench("/", env, async (url) => {
    const post = client(url);
    const { db } = await post("index", { fresh: true });
    function request(db, f = db.findings[0]) {
      const a = { key: db.key, version: db.version, id: f.id };
      return {
        ...a,
        trust: true,
        mode: "line",
        model: { ...a, provider: "local-openai" },
      };
    }
    const args = request(db);
    const first = await post("run", args);
    const second = await post("run", { ...args, applyMemoryGuardrail: true });
    assert.equal(second.report.memoryIntercepted, false);
    assert.equal(second.report.status, "blocked");
    assert.equal(second.report.attempts[0].claim.line, 10007);
    assert.ok(received.at(-1).p.learnedGuardrails.length);
    const { detail } = await post("traject_trace", {
      key: db.key,
      traceId: second.report.traceId,
    });
    assert.equal(detail.trace.status, "ERROR");
    assert.equal(detail.trace.gate_status, "blocked");
    assert.equal(detail.trace.memory_guard_hits, 0);
    assert.equal(detail.trace.hallucination_count, 2);
    const foreign = await post("index", { fresh: true });
    await post(
      "traject_branch",
      {
        ...args,
        key: foreign.db.key,
        version: foreign.db.version,
        traceId: first.report.traceId,
        fromStep: 4,
      },
      404,
    );
    const fork = {
      ...args,
      traceId: first.report.traceId,
      fromStep: 4,
      promptPolicy: "alt-model",
      modelPolicy: "fixture-alternate",
    };
    const before = received.length;
    await post("traject_branch", { ...fork, model: null }, 403);
    assert.equal(received.length, before);
    await post("traject_branch", fork);
    assert.equal(received.at(-1).model, fork.modelPolicy);
    assert.ok(received.slice(before).every((r) => !r.p.learnedGuardrails));
    const failed = await fetch(new URL("api", url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-veripatch": "review",
        origin: url.origin,
      },
      signal: AbortSignal.timeout(120000),
      body: JSON.stringify({
        op: "traject_branch",
        ...fork,
        modelPolicy: "fixture-unavailable",
      }),
    });
    assert.match(await failed.text(), /Provider returned 503/);
    const { query } = await post("traject_sql", {
      key: db.key,
      sql: "SELECT * FROM branches WHERE fork_trace_id=''",
    });
    assert.equal(query.row_count, 0);
    assert.equal(
      (await post("traject_overview", { key: db.key })).overview.counts
        .branches,
      1,
    );
    const store = await openTrajectStore(dir);
    for (const label of ["alpha", "beta"]) {
      const root = newCommerce(path.join(dir, label));
      fs.writeFileSync(
        path.join(root, label + "-fixture.js"),
        "export const " + label + "=(a,b)=>a == b",
      );
      const { db } = await post("index", { directory: root });
      const lang = {
        ...request(
          db,
          db.findings.find((f) => f.rule === "LANG"),
        ),
        mode: "clean",
      };
      await post("run", { ...lang, applyMemoryGuardrail: true });
      assert.equal(received.at(-1).p.learnedGuardrails, undefined);
      await post("run", { ...lang, applyMemoryGuardrail: false });
      assert.equal(received.at(-1).p.learnedGuardrails, undefined);
      const { memories } = await post("traject_memory", {
        key: db.key,
        query: "LANG",
      });
      assert.deepEqual(
        memories.map((m) => m.file_path),
        [label + "-fixture.js"],
      );
      const scope = projectKey(root);
      assert.equal(
        store.executeQuery("SELECT * FROM memories", scope).row_count,
        1,
      );
      assert.throws(() =>
        store.executeQuery("SELECT * FROM main.memories", scope),
      );
      const fresh = store.wasmRt.openBytes(fs.readFileSync(store.tdbPath));
      const hits = fresh.recall(scope, "LANG", { topK: 20 });
      fresh.close();
      assert.ok(hits.length);
      assert.ok(hits.every((m) => m.id === memories[0].memory_id));
    }
  });
});

test("P1-07/08 P2-03/05/06: provenance, scoped diff, literal preservation, English units", async (t) => {
  const dir = isolated(t),
    store = await openTrajectStore(dir);
  const { report } = await run(sampleRequest(dir));
  for (const literal of [
    "a/*b*/c",
    "A--B",
    "update",
    "A;B",
    "it's; safe",
    "TRAJECTORY 'LLM'",
  ]) {
    assert.equal(
      store.executeQuery(
        "SELECT '" + literal.replaceAll("'", "''") + "' AS action;",
      ).rows[0].action,
      literal,
    );
  }
  for (const bad of [
    "SELECT 1 -- x",
    "SELECT 1 /*x*/",
    "WITH x AS (SELECT 1) DELETE FROM scores",
    "ATTACH 'db' AS d",
    "PRAGMA query_only=0",
  ])
    assert.throws(() => store.executeQuery(bad));
  assert.equal(
    store
      .executeQuery("SHOW TABLES")
      .rows.find((r) => r.table_name === "scores").engine,
    "SQLite",
  );
  const q = store.executeQuery(
    "SELECT trace_id FROM traces WHERE TRAJECTORY 'LLM -> GUARDRAIL(ERROR) >> LLM'",
  );
  assert.deepEqual(q.sources.sequence, [report.traceId]);
  assert.match(q.engine, /SQLite sequence.*WASM/);
  const metrics = report.trajectdb.evalBreakdown;
  store.recordEvalScores(report.traceId, "main", metrics, "fixture-evaluator");
  const { scores } = store.getTraceDetail(report.traceId);
  assert.equal(
    scores.filter((s) => s.evaluator_version === "veripatch-local-v2").length,
    7,
  );
  assert.deepEqual(
    scores
      .filter((s) => s.evaluator_version === "fixture-evaluator")
      .map((s) => s.name),
    ["compliance", "faithfulness", "groundedness", "passRate"],
  );
  const a = { source_trace_id: "a", fork_trace_id: "x" },
    b = { source_trace_id: "b", fork_trace_id: "y" };
  assert.deepEqual(branchesFor([a, b], "a"), [a]);
  assert.equal(diffFor({ baseTraceId: "a" }, "b"), null);
  for (const noun of ["row", "step", "hallucination"]) {
    assert.equal(count(1, noun), "1 " + noun);
    assert.equal(count(2, noun), "2 " + noun + "s");
  }
  assert.equal(points(1), "+100 percentage points");
});

test("P2-07/08: screenshots, OTLP and branch share one run and submission links resolve", () => {
  const dir = path.join(base, "evidence");
  const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");
  const data = JSON.parse(read("trajectdb.json"));
  const spans = read("review.otlp.jsonl")
    .trim()
    .split(/\r?\n/)
    .flatMap((line) =>
      JSON.parse(line).resourceSpans.flatMap((r) =>
        r.scopeSpans.flatMap((s) => s.spans),
      ),
    );
  assert.equal(data.review, data.browser["/"].id);
  assert.equal(data.review, data.branch.source_trace_id);
  assert.equal(spans.length, data.trajectories[0].span_count + 1);
  assert.ok(spans.every((s) => s.traceId === data.review));
  assert.equal(data.shared.length, data.branch.reused_prefix_turns);
  for (const step of data.shared)
    assert.ok(
      spans.some((s) => s.spanId === step.span_id && s.name === step.name),
    );
  for (const route of ["/", "/audit/"]) {
    const { checks, http, failures, diffReset } = data.browser[route];
    assert.ok(diffReset);
    assert.equal(checks.length, 27);
    assert.ok(
      checks.every((c) => c.x === 0 && c.y === 0 && !c.overflow.length),
    );
    assert.ok(http.length && http.every((code) => code === 200));
    assert.deepEqual(failures, []);
  }
  const files = Object.keys(data.screenshots).sort();
  assert.equal(files.length, 18);
  assert.deepEqual(
    fs
      .readdirSync(path.join(dir, "screenshots"))
      .filter((f) => f.endsWith(".png"))
      .sort(),
    files,
  );
  assert.equal(
    Object.values(data.screenshots).reduce((n, s) => n + s.tiles, 0),
    31,
  );
  const pack = path.resolve(base, "../제출");
  for (const name of files) {
    const bytes = fs.readFileSync(path.join(dir, "screenshots", name));
    const { width, height, sha256 } = data.screenshots[name];
    assert.equal(bytes.readUInt32BE(16), width);
    assert.equal(bytes.readUInt32BE(20), height);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
    if (fs.existsSync(pack))
      assert.ok(
        bytes.equals(fs.readFileSync(path.join(pack, "screenshots", name))),
      );
  }
  if (fs.existsSync(pack)) {
    const summary = fs.readFileSync(
      path.join(pack, "TrajectDB_업그레이드_요약.md"),
      "utf8",
    );
    assert.doesNotMatch(summary, /file:\x2f{3}|[A-Za-z]:[\\/]/i);
    const links = [...summary.matchAll(/\]\((\.\.\/repo\/[^)]+)\)/g)];
    assert.equal(links.length, 15);
    for (const [, link] of links)
      assert.ok(fs.statSync(path.resolve(pack, link)).isFile(), link);
  }
});
