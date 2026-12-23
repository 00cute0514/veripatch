import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  base,
  sample,
  state,
  snapshot,
  python,
  safeEnv,
  interpreter,
} from "../engine/workspace.mjs";
import { index } from "../engine/index.mjs";
import { run } from "../engine/agent.mjs";
import { telemetry } from "../engine/trace.mjs";
import { openTrajectStore, closeAllTrajectStores, computeLocalEvalBreakdown } from "../engine/trajectdb.mjs";
export function pairs(report) {
  const { expected: e, attempts, after, policy, status } = report;
  const c = attempts.at(-1).claim;
  return {
    faithfulness: [
      [c.file, c.line, c.quote],
      [e.file, e.line, e.quote],
    ],
    groundedness: [
      [c.symbol, c.apis],
      [e.symbol, e.apis],
    ],
    compliance: [
      [policy, status],
      [true, "pending"],
    ],
    passRate: [after?.ok && after?.exit === 0, true],
  };
}
async function score(inputs) {
  if (!fs.existsSync(python))
    return {
      engine: "Native exact match",
      scores: inputs.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([id, [out, ref]]) => [
            id,
            Number(JSON.stringify(out) === JSON.stringify(ref)),
          ]),
        ),
      ),
    };
  const scores = await new Promise((resolve, reject) => {
    const child = execFile(
      interpreter,
      ["-I", "-X", "utf8", path.join(base, "evals/score.py")],
      {
        windowsHide: true,
        timeout: 60000,
        env: {
          ...safeEnv,
          LITELLM_LOCAL_MODEL_COST_MAP: "True",
          HF_HUB_OFFLINE: "1",
        },
      },
      (err, text) => {
        if (err)
          return reject(
            Error("Local ai-evaluation failed. Check requirements.txt."),
          );
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(Error("Unexpected evaluator output."));
        }
      },
    );
    child.stdin.end(JSON.stringify(inputs));
  });
  return { engine: "Future AGI / ai-evaluation", scores };
}
export async function benchmark(update = () => {}) {
  const db = index(snapshot(sample));
  const rules = Array.from({ length: 12 }, (_, i) => "MER-" + (210 + i));
  const reports = [];
  for (const [i, rule] of rules.entries()) {
    const item = db.findings.find((f) => f.rule === rule);
    if (!item) throw Error("Missing sample rule " + rule);
    const mode = ["line", "api", "symbol", "clean"][i % 4];
    const { report } = await run({
      root: sample,
      id: item.id,
      mode,
      version: db.version,
      env: { VP_OFFLINE: "1" },
    });
    reports.push(report);
    update(reports.length);
  }
  const { engine, scores } = await score(reports.map(pairs));
  const store = await openTrajectStore();
  const rows = reports.map((r, i) => {
    const s = scores[i];
    const localBreakdown = computeLocalEvalBreakdown(r);
    const finalComposite = Number(
      ((s.faithfulness + s.groundedness + s.compliance + s.passRate) / 4).toFixed(4),
    );
    const trajectoryQuality = Number(
      (
        (s.faithfulness +
          s.groundedness +
          s.compliance +
          s.passRate +
          localBreakdown.firstPassCitation) /
        5
      ).toFixed(4),
    );
    store.recordEvalScores(
      r.traceId,
      r.branch || "main",
      {
        ...s,
        firstPassCitation: localBreakdown.firstPassCitation,
        finalComposite,
        trajectoryQuality,
      },
      engine,
      r.item.rule,
    );
    return {
      rule: r.item.rule,
      title: r.item.title,
      mode: r.mode,
      traceId: r.traceId,
      attempts: r.attempts.length,
      before: r.before,
      after: r.after,
      ...s,
    };
  });
  store.persistWasm();
  const result = {
    verifier: "v2",
    engine,
    version: db.version,
    at: new Date().toISOString(),
    rows,
  };
  fs.writeFileSync(
    path.join(state, "benchmark.json"),
    JSON.stringify(result, null, 2),
  );
  return result;
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await benchmark();
    console.log(result.engine);
    console.table(
      result.rows.map(
        ({
          rule,
          mode,
          attempts,
          faithfulness,
          groundedness,
          compliance,
          passRate,
        }) => ({
          rule,
          mode,
          attempts,
          faithfulness,
          groundedness,
          compliance,
          passRate,
        }),
      ),
    );
    if (
      result.rows.some(
        (r) =>
          !r.faithfulness || !r.groundedness || !r.compliance || !r.passRate,
      )
    )
      process.exitCode = 1;
  } finally {
    await closeAllTrajectStores();
    await telemetry.shutdown();
  }
}
