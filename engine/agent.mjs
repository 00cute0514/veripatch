import { snapshot, digest } from "./workspace.mjs";
import { index } from "./index.mjs";
import { plan, verify, stale } from "./proposal.mjs";
import { propose, provider } from "./model.mjs";
import { suite } from "./runner.mjs";
import { startRun } from "./trace.mjs";

export async function run({
  root,
  key,
  model,
  id,
  version,
  commerce = false,
  mode = "clean",
  emit = () => {},
  env = process.env,
}) {
  const t = startRun(emit);
  const { traceId, spanId, spans, step } = t;
  const report = {
    traceId,
    spanId,
    spans,
    mode,
    provider: provider(env),
    attempts: [],
    status: "blocked",
  };
  try {
    const ws = await step(
      "Git snapshot",
      { scope: "working tree" },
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
          (key) =>
            /^MER-\d+$/.test(key) && !db.findings.some((i) => i.rule === key),
        );
    const p = await step(
      "Plan repair",
      { finding: id },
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
    let feedback;
    for (let n = 1; n <= 2; n++) {
      const claim = await step(
        n === 1 ? "Propose diff" : "Correct citation",
        {
          provider: report.provider,
          mode,
          attempt: n,
          feedback: Boolean(feedback),
        },
        async () => {
          const context = feedback ? plan(ws, item) : p;
          const candidate = await propose(context, feedback, {
            env,
            model,
            key,
            version,
          });
          return n === 1 && mode !== "clean"
            ? stale(candidate, mode)
            : candidate;
        },
        (c) => ({
          line: Number.isSafeInteger(c?.line) ? c.line : -1,
          patch: digest(String(c?.diff)).slice(0, 12),
        }),
      );
      const result = await step(
        "Verify evidence",
        { attempt: n, anchor: item.line },
        () => verify(p, claim),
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
  }
}
