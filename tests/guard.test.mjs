import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  snapshot,
  sample,
  git,
  dispose,
  scratch,
  state,
} from "../engine/workspace.mjs";
import { index } from "../engine/index.mjs";
import { plan, verify } from "../engine/proposal.mjs";
import { decide, newCommerce } from "../engine/approval.mjs";
import { run } from "../engine/agent.mjs";
import { compare, saveComparison } from "../evals/compare.mjs";
import { diffRows } from "../web/diff.mjs";

test("standalone comparison creates its output directory", (t) => {
  const root = scratch();
  t.after(() => dispose(root));
  const file = path.join(root, ".veripatch", "comparison.json");
  saveComparison(file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), compare());
});

test("a one-line external file without a newline keeps both diff numbers", (t) => {
  const root = scratch();
  t.after(() => dispose(root));
  git(root, "init", "-q");
  git(
    root,
    "-c",
    "user.name=Team NoA",
    "-c",
    "user.email=team-noa@users.noreply.github.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Empty baseline",
    "--allow-empty",
  );
  fs.writeFileSync(
    path.join(root, "value.js"),
    "export const equal = (a,b) => a == b",
  );
  const ws = snapshot(root);
  const rows = diffRows(plan(ws, index(ws).findings[0]).expected.diff);
  assert.deepEqual(
    rows.map((r) => [r.text[0], r.number]),
    [
      ["@", undefined],
      ["-", 1],
      ["\\", undefined],
      ["+", 1],
      ["\\", undefined],
    ],
  );
  const diff =
    "--- a\n+++ b\n@@ -4,2 +5,3 @@\n-x\n+y\n+z\n c\n@@ -9 +11 @@\n-d\n+e\n";
  assert.deepEqual(
    diffRows(diff).map((r) => r.number),
    [undefined, 4, 5, 6, 7, undefined, 9, 11],
  );
});

test("verifier rejects unsupported lines, symbols and APIs but accepts controls", () => {
  const { total, v1, v2, controls } = compare();
  assert.deepEqual(
    { total, v1, v2, controls },
    { total: 36, v1: 36, v2: 0, controls: 12 },
  );
  const ws = snapshot(sample),
    item = index(ws).findings[0],
    p = plan(ws, item);
  for (const changed of [
    { file: "unknown" },
    { diff: p.expected.diff.replace("return", "yield") },
    { quote: "return" },
    { extra: 1 },
  ]) {
    assert.equal(verify(p, { ...p.expected, ...changed }).valid, false);
  }
  assert.equal(plan({ ...ws, deprecated: ["Math.round"] }, item).policy, false);
  assert.equal(plan({ ...ws, maxChangedLines: 1 }, item).policy, false);
});
async function review(root, commerce = true) {
  const ws = snapshot(root),
    db = index(ws);
  return run({
    root,
    id: db.findings[0].id,
    version: db.version,
    mode: "api",
    commerce,
    env: { VP_OFFLINE: "1" },
  });
}
test("recheck precedes tests, refusal is final, approval checks drift and replays fail", async (t) => {
  const root = newCommerce(scratch());
  t.after(() => dispose(root));
  const first = await review(root);
  assert.equal(first.report.status, "pending");
  assert.deepEqual(
    first.report.attempts.map((a) => a.result.valid),
    [false, true],
  );
  assert.ok(
    first.report.spans.some((s) => s.verdict === "HALLUCINATION_DETECTED"),
  );
  assert.equal(git(root, "diff", "--name-only"), "");
  await assert.rejects(decide(first, root, "reject", "  "));
  await decide(first, root, "reject", "Out of scope");
  await assert.rejects(decide(first, root, "approve"));
  assert.equal(git(root, "diff", "--name-only"), "");
  const second = await review(root);
  await decide(second, root, "approve");
  assert.equal(
    git(root, "diff", "--name-only").trim(),
    second.report.item.file,
  );
  assert.equal(index(snapshot(root)).findings.length, 11);
  await assert.rejects(decide(second, root, "approve"));
  const third = await review(root);
  fs.appendFileSync(path.join(root, ".veripatch.policy.yaml"), "\n");
  await assert.rejects(decide(third, root, "approve"), /changed/);
  assert.equal(third.report.status, "closed");
  await assert.rejects(decide(third, root, "approve"), /closed/);
  assert.equal(index(snapshot(root)).findings.length, 11);
  const spans = fs
    .readFileSync(path.join(state, "traces.jsonl"), "utf8")
    .trim()
    .split("\n")
    .flatMap((line) => {
      const { resource, scopeSpans } = JSON.parse(line).resourceSpans[0];
      const rows = scopeSpans[0].spans;
      if (rows.some((s) => s.traceId === first.report.traceId)) {
        const service = resource.attributes.find(
          (a) => a.key === "service.name",
        );
        assert.equal(service.value.stringValue, "veripatch-agent");
        assert.doesNotMatch(line, /[a-z]:\\|node\.exe/i);
      }
      return rows;
    })
    .filter((s) => s.traceId === first.report.traceId);
  assert.ok(
    spans.some(
      (s) =>
        s.name === "Human decision" && s.parentSpanId === first.report.spanId,
    ),
  );
});
test("arbitrary local Python checkout runs pytest against an uncommitted source edit", async () => {
  const dir = scratch();
  try {
    git(dir, "init", "-q");
    fs.writeFileSync(
      path.join(dir, "value.py"),
      "class Blank:\n    def __eq__(self, other): return True\n\ndef empty(x):\n    return x == None\n",
    );
    fs.writeFileSync(
      path.join(dir, "test_value.py"),
      "from value import Blank, empty\n\ndef test_blank():\n    assert not empty(Blank())\n",
    );
    git(dir, "add", ".");
    git(
      dir,
      "-c",
      "user.name=Team NoA",
      "-c",
      "user.email=team-noa@users.noreply.github.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "Add value tests",
    );
    fs.appendFileSync(path.join(dir, "value.py"), "\n");
    assert.deepEqual(snapshot(dir).changes, ["value.py"]);
    const r = await review(dir, false);
    assert.equal(r.report.status, "pending");
    assert.equal(r.report.after.pass, 1);
  } finally {
    dispose(dir);
  }
});
