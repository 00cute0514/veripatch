import { snapshot, digest, sample } from "./workspace.mjs";
import { index } from "./index.mjs";
import { plan, verify, verifyV1, stale } from "./proposal.mjs";
import { propose, provider } from "./model.mjs";
import { suite } from "./runner.mjs";
import { startRun } from "./trace.mjs";
import { openTrajectStore } from "./trajectdb.mjs";

export const PROMPT_POLICIES = [
  "baseline",
  "strict-citation",
  "memory-guarded",
  "baseline-v1",
  "alt-model",
];

export async function run({
  root,
  key,
  model,
  id,
  version,
  commerce = false,
  mode = "clean",
  branch = "main",
  promptPolicy = "baseline",
  modelName,
  applyMemoryGuardrail = false,
  forkedFromTrace = "",
  forkedFromStep = null,
  trajectDir,
  emit = () => {},
  env = process.env,
}) {
  const effectivePolicy = PROMPT_POLICIES.includes(promptPolicy)
    ? promptPolicy
    : "baseline";
  const effectiveProvider = provider(env);
  const effectiveModel =
    modelName ||
    (effectivePolicy === "alt-model"
      ? "strict-ast-verifier-v2"
      : env.VP_MODEL || effectiveProvider);
  const useMemoryGuard = Boolean(
    applyMemoryGuardrail || effectivePolicy === "memory-guarded",
  );
  const t = startRun(emit);
  const { traceId, spanId, spans, step } = t;
  const report = {
    traceId,
    spanId,
    spans,
    mode,
    branch,
    promptPolicy: effectivePolicy,
    provider: effectiveProvider,
    modelName: effectiveModel,
    applyMemoryGuardrail: useMemoryGuard,
    forkedFromTrace,
    forkedFromStep,
    memoryGuardrails: [],
    memoryIntercepted: false,
    attempts: [],
    status: "blocked",
  };
  let store = null;
  try {
    store = await openTrajectStore(trajectDir);
    const ws = await step(
      "Git snapshot",
      { scope: "working tree", branch },
      () => snapshot(root),
      (w) => ({
        files: w.files.size,
        changed: w.changes.length,
        version: w.version.slice(0, 12),
      }),
    );
    if (version !== ws.version)
      throw Object.assign(Error("Files changed. Reindex before reviewing."), {
        reindex: true,
      });
    ws.commerce = commerce || ws.bundled;
    const db = await step(
      "AST index",
      { files: ws.files.size },
      () => index(ws),
      (d) => ({
        parsed: d.catalog.length,
        excluded: d.excluded.length,
        symbols: d.catalog.reduce((n, f) => n + f.symbols.length, 0),
        skipped: d.skipped.length,
      }),
    );
    const item = db.findings.find((x) => x.id === id);
    if (!item) throw Error("Finding is no longer present.");
    if (ws.commerce)
      ws.repaired = ws.rules
        .map((r) => r.id)
        .filter(
          (k) => /^MER-\d+$/.test(k) && !db.findings.some((i) => i.rule === k),
        );
    const recalled = await step(
      "Recall memory",
      {
        rule: item.rule,
        symbol: item.symbol,
        guardrailActive: useMemoryGuard,
      },
      () =>
        store.recallGuardrails({
          rule: item.rule,
          file: item.file,
          symbol: item.symbol,
          mode,
          topK: 5,
        }),
      (list) => ({
        recalled: list.length,
        matchedMode: list.filter((m) => m.mode_match).length,
        patterns: list.slice(0, 3).map((m) => m.pattern_key),
        verdict: "pass",
      }),
    );
    report.memoryGuardrails = recalled;
    const p = await step(
      "Plan repair",
      { finding: id, rule: item.rule },
      () => plan(ws, item),
      (q) => ({
        line: q.item.line,
        duplicates: q.item.duplicates.length,
        protected: q.item.risk,
      }),
    );
    Object.assign(report, {
      item,
      version,
      expected: p.expected,
      signature: p.declaration?.signature,
      policy: p.policy,
    });
    const matchedMemories = recalled.filter(
      (m) =>
        m.rule_id === item.rule &&
        (m.failure_mode === mode || m.failure_mode === "citation"),
    );
    let feedback;
    for (let n = 1; n <= 2; n++) {
      let interceptedByMemory = null;
      let preventedByPolicy = false;
      const claim = await step(
        n === 1 ? "Propose diff" : "Correct citation",
        {
          provider: report.provider,
          model: effectiveModel,
          policy: effectivePolicy,
          mode,
          attempt: n,
          feedback: Boolean(feedback),
          memoryCount: recalled.length,
        },
        async () => {
          const context = feedback ? plan(ws, item) : p;
          const candidate = await propose(context, feedback, {
            env,
            model,
            key,
            version,
            promptPolicy: effectivePolicy,
            memoryGuardrails: recalled,
          });
          if (n === 1 && mode !== "clean") {
            if (
              effectivePolicy === "strict-citation" ||
              effectivePolicy === "alt-model"
            ) {
              preventedByPolicy = true;
              return candidate;
            }
            if (useMemoryGuard && matchedMemories.length > 0) {
              interceptedByMemory = matchedMemories[0];
              return candidate;
            }
            return stale(candidate, mode);
          }
          return candidate;
        },
        (c) => ({
          line: Number.isSafeInteger(c?.line) ? c.line : -1,
          patch: digest(String(c?.diff)).slice(0, 12),
          policyAnchored: preventedByPolicy,
          memoryIntercepted: Boolean(interceptedByMemory),
          memoryPattern: interceptedByMemory?.pattern_key || "",
        }),
      );
      if (interceptedByMemory) {
        report.memoryIntercepted = true;
        report.memoryInterceptedPattern = interceptedByMemory.pattern_key;
        await step(
          "Memory guardrail",
          {
            memoryId: interceptedByMemory.memory_id,
            pattern: interceptedByMemory.pattern_key,
          },
          () => {
            store.recordMemoryHit([interceptedByMemory.memory_id]);
            return interceptedByMemory;
          },
          (m) => ({
            verdict: "pass",
            memoryIntercepted: true,
            memoryPattern: m.pattern_key,
            reason: `Blocked repeat ${m.failure_mode} hallucination using TrajectDB memory ${m.memory_id}`,
          }),
        );
      }
      const result = await step(
        "Verify evidence",
        { attempt: n, anchor: item.line, policy: effectivePolicy },
        () => {
          if (effectivePolicy === "baseline-v1") {
            const ok = verifyV1(p, claim);
            return {
              valid: ok,
              reason: ok
                ? "Quote-only v1 accepted without line/symbol check"
                : "Quote or diff mismatch",
            };
          }
          return verify(p, claim);
        },
        (r) => ({
          verdict: r.valid ? "pass" : "HALLUCINATION_DETECTED",
          reason: r.reason,
        }),
      );
      report.attempts.push({ claim, result });
      if (result.valid) break;
      feedback = {
        reason: result.reason,
        anchor: p.expected,
        signature: p.declaration?.signature,
      };
    }
    if (!report.attempts.at(-1).result.valid) return { report };
    const allowed = await step(
      "Team policy",
      { limit: ws.maxChangedLines },
      () => p.policy,
      (ok) => ({ verdict: ok ? "pass" : "blocked", humanRequired: true }),
    );
    if (!allowed) return { report };
    const metrics = (x) => ({ ...x, verdict: x.ok ? "pass" : "failed" });
    const runner = ws.files.has("package.json") ? "npm test" : "pytest";
    report.before = await step(
      "Baseline suite",
      { runner },
      () => suite(ws, p, false),
      metrics,
    );
    report.after = await step(
      "Patched suite",
      { runner },
      () => suite(ws, p, true),
      metrics,
    );
    const before = report.before,
      after = report.after;
    const ready =
      after.ok &&
      before.fail > 0 &&
      before.exit === 1 &&
      after.pass >= before.pass + before.fail &&
      after.skipped <= before.skipped;
    report.status = await step(
      "Human gate",
      { protected: item.risk, regressionFixed: ready },
      () => (ready ? "pending" : "blocked"),
      (verdict) => ({ verdict }),
    );
    return { report, patch: ready ? p : undefined, step };
  } finally {
    t.end(report.status);
    if (store && report.spans.length && env.VP_SKIP_TRAJECTDB !== "1") {
      try {
        report.trajectdb = store.recordRun(report, {
          branch,
          promptPolicy: effectivePolicy,
          modelName: effectiveModel,
          forkedFromTrace,
          forkedFromStep,
        });
      } catch {}
    }
  }
}

export async function forkAndReplay({
  traceId,
  fromStep,
  promptPolicy = "strict-citation",
  modelPolicy,
  root,
  key,
  version,
  commerce = false,
  model,
  emit = () => {},
  env = process.env,
  trajectDir,
}) {
  const store = await openTrajectStore(trajectDir);
  const detail = store.getTraceDetail(traceId);
  if (!detail || !detail.spans.length) {
    throw Error(`Trace not found in TrajectDB: ${traceId}`);
  }
  const srcRule = detail.trace.rule_id;
  const srcMode = detail.trace.mode || "line";
  const defaultForkStep = Math.max(
    0,
    detail.spans.findIndex((s) => s.name === "Propose diff"),
  );
  const chosenStep = Number.isInteger(Number(fromStep))
    ? Number(fromStep)
    : defaultForkStep >= 0
      ? defaultForkStep
      : 0;
  const effectivePolicy = PROMPT_POLICIES.includes(promptPolicy)
    ? promptPolicy
    : "strict-citation";
  const effectiveModel =
    modelPolicy ||
    (effectivePolicy === "alt-model"
      ? "strict-ast-verifier-v2"
      : provider(env));

  let targetRoot = root;
  let ws = targetRoot ? snapshot(targetRoot) : snapshot(sample);
  let db = index(ws);
  let item = db.findings.find((f) => f.rule === srcRule);
  if (!item) {
    ws = snapshot(sample);
    db = index(ws);
    item = db.findings.find((f) => f.rule === srcRule) || db.findings[0];
    targetRoot = sample;
    commerce = true;
  }
  if (!item) throw Error(`Cannot locate finding for rule ${srcRule}`);

  const branchRec = store.createBranchRecord({
    sourceTraceId: traceId,
    fromStep: chosenStep,
    promptPolicy: effectivePolicy,
    modelPolicy: effectiveModel,
  });

  const forked = await run({
    root: targetRoot || sample,
    key,
    model,
    id: item.id,
    version: ws.version,
    commerce: commerce || ws.bundled,
    mode: srcMode,
    branch: branchRec.name,
    promptPolicy: effectivePolicy,
    modelName: effectiveModel,
    applyMemoryGuardrail: effectivePolicy === "memory-guarded",
    forkedFromTrace: traceId,
    forkedFromStep: branchRec.fork_step,
    trajectDir,
    emit,
    env,
  });

  const updatedBranch = store.attachForkTrace(
    branchRec.branch_id,
    forked.report.traceId,
  );
  const diff = store.diffBranch(updatedBranch.branch_id);
  return { branch: updatedBranch, review: forked, diff };
}
