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
import { openTrajectStore, closeAllTrajectStores } from "../engine/trajectdb.mjs";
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
  const rawSpans = store2.executeQuery("SELECT file_path, tool_args, tool_result FROM spans");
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

  const replay = store.executeQuery(`REPLAY '${r1.report.traceId}' FROM STEP 3`);
  assert.equal(replay.row_count, 1);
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

test("Step-level CoW branching replays from a chosen step, removes hallucinations, and diffs against baseline-v1", async (t) => {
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
  const proposeIdx = orig.report.spans.findIndex((s) => s.name === "Propose diff");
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

  assert.equal(forkedStrict.branch.segment_bytes_copied, 0);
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
  assert.equal(forkedStrict.diff.steps[0].zeroCopyShared, true);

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
  const proposeIdx = run1.report.spans.findIndex((s) => s.name === "Propose diff");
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
    { cwd: base, env: safeEnv, encoding: "utf8", windowsHide: true },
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
    { cwd: base, env: safeEnv, encoding: "utf8", windowsHide: true },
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
    { cwd: base, env: safeEnv, encoding: "utf8", windowsHide: true },
  );
  const branchJson = JSON.parse(branchOut);
  assert.equal(branchJson.diff.summary.hallucinations.target, 0);

  // Workbench API verification on isolated TRAJECTDB_DIR
  await withWorkbench("/", { VP_OFFLINE: "1", TRAJECTDB_DIR: dir }, async (url) => {
    const post = async (payload) => {
      const res = await fetch(new URL("api", url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-veripatch": "review",
          origin: url.origin,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 200);
      const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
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
      traceId: orig.report.traceId,
      fromStep: 4,
      promptPolicy: "memory-guarded",
    });
    assert.equal(br.diff.summary.hallucinations.target, 0);
    assert.ok(br.diff.summary.memoryGuardHits.target >= 1);
  });
});
