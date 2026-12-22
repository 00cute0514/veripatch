import { snapshot, sample, state } from "../engine/workspace.mjs";
import { index } from "../engine/index.mjs";
import { plan, verifyV1, verify, stale } from "../engine/proposal.mjs";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";

export function compare() {
  const ws = snapshot(sample);
  const rows = index(ws).findings.flatMap((item) => {
    const p = plan(ws, item);
    return ["line", "api", "symbol", "clean"].map((mode) => {
      const claim = stale(p.expected, mode);
      return {
        rule: item.rule,
        mode,
        v1: verifyV1(p, claim),
        v2: verify(p, claim).valid,
      };
    });
  });
  const bad = rows.filter((r) => r.mode !== "clean");
  return {
    total: bad.length,
    v1: bad.filter((r) => r.v1).length,
    v2: bad.filter((r) => r.v2).length,
    controls: rows.filter((r) => r.mode === "clean" && r.v2).length,
    rows,
  };
}
export function saveComparison(file) {
  const comparison = compare();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(comparison, null, 2));
  return comparison;
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { rows, ...result } = saveComparison(
    path.join(state, "comparison.json"),
  );
  console.table(result);
  if (result.v2 !== 0 || result.controls !== 12 || result.total !== 36)
    process.exitCode = 1;
}
