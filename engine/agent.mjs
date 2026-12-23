import { randomUUID } from "node:crypto";
import { applyPatch } from "diff";
import { snapshot, digest, sample, projectKey } from "./workspace.mjs";
import { index } from "./index.mjs";
import { plan, verify, verifyV1, stale } from "./proposal.mjs";
import { propose, provider, modelFor, requireConsent } from "./model.mjs";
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
  promptPolicy,
  modelName,
  applyMemoryGuardrail,
  fork,
  forkedFromTrace = "",
  forkedFromStep = null,
  trajectDir,
  emit = () => {},
  env = process.env,
}) {
  const store = await openTrajectStore(trajectDir);
  const project = projectKey(root);
  const promoted =
    !promptPolicy && branch === "main" && store.mainPolicy(project);
  const effectivePolicy = promptPolicy || promoted?.prompt_policy || "baseline";
  if (!PROMPT_POLICIES.includes(effectivePolicy)) throw Error("Unknown policy");
  const effectiveProvider = provider(env);
  const effectiveModel = modelFor(
    env,
    modelName ||
      (effectivePolicy === "alt-model" ? promoted?.model_policy : undefined),
  );
  const useMemoryGuard =
    applyMemoryGuardrail ?? effectivePolicy === "memory-guarded";
  requireConsent({ env, model, key, version, id });
  const t = startRun(emit);
  const { traceId, spanId, spans } = t;
  const prefix = fork?.prefix || [];
  const values = [];
  async function step(name, input, execute, describe) {
    const saved = prefix[spans.length];
    if (saved) {
      if (saved.name !== name) throw Error("Checkpoint step mismatch");
      values.push(saved.value);
      spans.push({
        name,
        spanId: saved.span_id,
        startNs: saved.start_ns,
        endNs: saved.end_ns,
        start:
          Number(BigInt(saved.start_ns) - BigInt(prefix[0].start_ns)) / 1e6,
        ms: saved.duration_ms,
        verdict: saved.citation_verdict,
        attributes: JSON.parse(saved.attributes),
        sharedFrom: saved.trace_id,
      });
      if (name === "Git snapshot") return fork.workspace;
      if (name === "Plan repair") {
        const source = fork.workspace.files
          .get(saved.value.item.file)
          .toString();
        const next = applyPatch(source, saved.value.expected.diff);
        if (next === false) throw Error("Checkpoint patch mismatch");
        return { ...saved.value, source, next };
      }
      return saved.value;
    }
    const value = await t.step(name, input, execute, describe);
    if (name === "Git snapshot") values.push({ version: value.version });
    else if (name === "AST index") values.push({ findings: value.findings });
    else if (name === "Plan repair") {
      const { item, policy, declaration, expected } = value;
      values.push({ item, policy, declaration, expected });
    } else values.push(value);
    return value;
  }
  const report = {
    traceId,
    projectKey: project,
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
  let completed = false;
  try {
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
    const recall = () =>
      store.recallGuardrails({
        projectKey: project,
        rule: item.rule,
        file: item.file,
        symbol: item.symbol,
        mode,
        topK: 5,
      });
    const recalled = await step(
      "Recall memory",
      { rule: item.rule, symbol: item.symbol, guardrailActive: useMemoryGuard },
      () => (useMemoryGuard ? recall() : []),
      (list) => ({
        recalled: list.length,
        matchedMode: list.filter((m) => m.mode_match).length,
        patterns: list.slice(0, 3).map((m) => m.pattern_key),
        verdict: "pass",
      }),
    );
    report.memoryGuardrails = useMemoryGuard ? recalled : [];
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
    // A newly enabled policy can consult current memory at the proposal boundary.
    if (useMemoryGuard && prefix.length > 2 && prefix.length <= 4)
      report.memoryGuardrails = recall();
    const matchedMemories = report.memoryGuardrails.filter(
      (m) =>
        m.rule_id === item.rule &&
        (m.failure_mode === mode || m.failure_mode === "citation"),
    );
    let feedback;
    for (let n = 1; n <= 2; n++) {
      const inheritedClaim = prefix[spans.length];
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
          memoryCount: report.memoryGuardrails.length,
        },
        async () => {
          const context = p;
          const candidate = await propose(context, feedback, {
            env,
            model,
            key,
            version,
            promptPolicy: effectivePolicy,
            memoryGuardrails: report.memoryGuardrails,
            useMemoryGuard,
            modelName: effectiveModel,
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
          memoryConsulted: Boolean(interceptedByMemory),
          memoryPattern: interceptedByMemory?.pattern_key || "",
        }),
      );
      if (inheritedClaim) {
        const guard = prefix[spans.length + 1];
        const pattern = JSON.parse(inheritedClaim.tool_result).memoryPattern;
        if (guard?.name === "Memory guardrail")
          interceptedByMemory = guard.value;
        else if (pattern && useMemoryGuard)
          interceptedByMemory = recall().find((m) => m.pattern_key === pattern);
      }
      const verifiedAt = spans.length;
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
      report.attempts.push({ claim, result, verifiedAt });
      if (
        interceptedByMemory &&
        result.valid &&
        (effectivePolicy !== "baseline-v1" || verify(p, claim).valid)
      ) {
        const inheritedGuard = prefix[spans.length];
        if (inheritedGuard || useMemoryGuard) {
          const memory = await step(
            "Memory guardrail",
            {
              memoryId: interceptedByMemory.memory_id,
              pattern: interceptedByMemory.pattern_key,
            },
            () => interceptedByMemory,
            (m) => ({
              verdict: "pass",
              memoryIntercepted: true,
              memoryPattern: m.pattern_key,
              reason: `Verified first proposal with ${m.pattern_key}`,
            }),
          );
          if (!inheritedGuard) {
            report.memoryIntercepted = true;
            report.memoryInterceptedPattern = memory.pattern_key;
            report.memoryHitId = memory.memory_id;
          }
        }
      }
      if (result.valid) break;
      feedback = {
        reason: result.reason,
        anchor: p.expected,
        signature: p.declaration?.signature,
      };
    }
    if (!report.attempts.at(-1).result.valid) {
      completed = true;
      return { report };
    }
    const allowed = await step(
      "Team policy",
      { limit: ws.maxChangedLines },
      () => p.policy,
      (ok) => ({ verdict: ok ? "pass" : "blocked", humanRequired: true }),
    );
    if (!allowed) {
      completed = true;
      return { report };
    }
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
    completed = true;
    return { report, patch: ready ? p : undefined, step: t.step, trajectDir };
  } finally {
    if (report.status === "blocked") report.memoryIntercepted = false;
    t.end(report.status);
    if (completed && env.VP_SKIP_TRAJECTDB !== "1") {
      report.trajectdb = store.recordRun(report, { prefix, values, fork });
    }
  }
}

export async function forkAndReplay({
  traceId,
  fromStep,
  promptPolicy = "strict-citation",
  modelPolicy,
  currentIndex,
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
  const src = detail.trace;
  const chosenStep =
    fromStep === undefined
      ? detail.spans.findIndex((s) => s.name === "Propose diff")
      : fromStep;
  if (
    !Number.isSafeInteger(chosenStep) ||
    chosenStep < 0 ||
    chosenStep >= detail.spans.length
  )
    throw Object.assign(Error("Invalid fork step"), { status: 400 });
  if (!PROMPT_POLICIES.includes(promptPolicy)) throw Error("Unknown policy");
  if (detail.spans[chosenStep].name === "Human decision")
    throw Object.assign(Error("Human decisions require a fresh gate."), {
      status: 409,
    });
  const targetRoot = root || sample;
  if (projectKey(targetRoot) !== src.project_key)
    throw Object.assign(
      Error("Source project does not match this workspace."),
      { status: 409 },
    );
  const ws = snapshot(targetRoot);
  if (
    ws.version !== src.version ||
    (version !== undefined && version !== ws.version)
  )
    throw Object.assign(
      Error("Source version changed. Reindex and review again."),
      { status: 409 },
    );
  const item = (currentIndex || index(ws).findings).find(
    (f) =>
      f.id === src.finding_id &&
      f.rule === src.rule_id &&
      f.file === src.file_path,
  );
  if (!item)
    throw Object.assign(Error("Source finding not found"), { status: 404 });
  const prefix = store.restorePrefix(traceId, chosenStep);
  const id = "br_" + randomUUID().replaceAll("-", "").slice(0, 12);
  const branch = `fork/${item.rule.toLowerCase()}-s${chosenStep}-${promptPolicy}-${id.slice(3, 9)}`;
  const effectiveModel = modelFor(env, modelPolicy);
  if (
    promptPolicy === "alt-model" &&
    provider(env) !== "local-deterministic" &&
    !modelPolicy
  )
    throw Error("Choose the alternate model before replay.");
  const forked = await run({
    root: targetRoot || sample,
    key,
    model,
    id: item.id,
    version: ws.version,
    commerce: commerce || ws.bundled,
    mode: src.mode,
    branch,
    fork: {
      id,
      traceId,
      parent: src.branch,
      fromStep: chosenStep,
      workspace: ws,
      prefix,
    },
    promptPolicy,
    modelName: effectiveModel,
    applyMemoryGuardrail: promptPolicy === "memory-guarded",
    forkedFromTrace: traceId,
    forkedFromStep: chosenStep,
    trajectDir,
    emit,
    env,
  });

  const diff = store.diffBranch(id);
  const updatedBranch = diff.branch;
  return { branch: updatedBranch, review: forked, diff };
}
