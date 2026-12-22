import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { snapshot, sample, interpreter } from "../engine/workspace.mjs";
import { index, parseJS, parsePython } from "../engine/index.mjs";
import { plan, verifyV1, stale } from "../engine/proposal.mjs";
import { suite, summarize } from "../engine/runner.mjs";

const ws = snapshot(sample),
  db = index(ws);
test("each contract maps to one distinct edit and three support tickets fold into it", () => {
  assert.equal(db.findings.length, 12);
  assert.equal(new Set(db.findings.map((i) => i.rule)).size, 12);
  assert.equal(db.findings.flatMap((i) => i.duplicates).length, 3);
  for (const item of db.findings) {
    const p = plan(ws, item);
    assert.ok(p.policy, item.rule);
    assert.ok(verifyV1(p, p.expected));
    assert.ok(!verifyV1(p, { ...p.expected, diff: p.expected.diff + "extra" }));
  }
});
test("baseline accepts an unsupported line when the same quote exists elsewhere", () => {
  const p = plan(ws, db.findings[0]);
  assert.ok(verifyV1(p, stale(p.expected, "line")));
});
test("real JS and Python call sites retain line and caller", () => {
  const js = parseJS(
    "calc.js",
    'import {sum} from "./lib.js";\nexport const total = x=>sum(x);',
  );
  assert.deepEqual(js.exports, ["total"]);
  assert.equal(js.imports[0].name, "sum");
  assert.deepEqual(js.calls, [{ caller: "total", name: "sum", line: 2 }]);
  const py = parsePython({
    "tax.py":
      "from decimal import Decimal\ndef tax(x):\n    return Decimal(x) == None\n",
  })["tax.py"];
  assert.equal(py.nodes[0].replacement, "Decimal(x) is None");
  assert.equal(py.calls[0].caller, "tax");
  assert.equal(py.imports[0].module, "decimal");
});
test("no test evidence, timeout and failures cannot pass", () => {
  assert.equal(summarize("", 0, 1).ok, false);
  assert.equal(summarize("3 passed", 124, 3).ok, false);
  assert.equal(summarize("3 passed, 1 failed", 0, 3).ok, false);
});
test("Vitest file totals cannot count as tests", () => {
  const files = " Test Files  1 failed | 2 passed (3)\n";
  const tests = "      Tests  1 failed | 29 passed (30)\n";
  assert.deepEqual(summarize(files + tests, 1, 10), {
    pass: 29,
    fail: 1,
    skipped: 0,
    exit: 1,
    ms: 10,
    ok: false,
  });
  assert.equal(summarize("Test Files  3 passed (3)", 0, 0).ok, false);
  assert.equal(
    summarize("Test Files  3 passed\n Tests  30 passed", 0, 0).pass,
    30,
  );
});

for (const op of ["==", "!="]) {
  test("None comparison preserves boolean results for " + op, () => {
    const code =
      "class Blank:\n    def __eq__(self, other): return True\n" +
      "def absent(value, fallback):\n    return (value or fallback) " +
      op +
      " None\n";
    const repo = { ...ws, files: new Map([["value.py", Buffer.from(code)]]) };
    const item = index(repo).findings[0];
    const p = plan(repo, item);
    const expected = op === "==" ? "False" : "True";
    execFileSync(
      interpreter,
      [
        "-I",
        "-c",
        p.next +
          'assert absent("present", None) is ' +
          expected +
          "\n" +
          "assert absent(None, Blank()) is " +
          expected +
          "\n" +
          "assert absent(None, None) is " +
          (op === "==" ? "True" : "False"),
      ],
      { windowsHide: true },
    );
    assert.throws(() =>
      plan(repo, { ...item, after: item.after.replace(/[()]/g, "") }),
    );
  });
}

test("the index distinguishes unsupported files from analysis failures", () => {
  const files = new Map(
    ["ok.js", "types.d.ts", "notes.md", "package.json", "bad.py"].map(
      (file) => [file, Buffer.from(file === "bad.py" ? "def -" : "")],
    ),
  );
  const db = index({ ...ws, files });
  assert.equal(db.catalog.length, 1);
  assert.deepEqual(
    db.excluded.map((x) => x.file),
    ["types.d.ts", "notes.md", "package.json"],
  );
  assert.deepEqual(db.skipped, [{ file: "bad.py", reason: "Invalid syntax" }]);
});
test("checkout regression is red before the edit and green only in the copy", async () => {
  const p = plan(ws, db.findings[0]);
  const first = await suite(ws, p, false),
    last = await suite(ws, p, true);
  assert.equal(first.fail, 1);
  assert.ok(last.ok, JSON.stringify(last));
  assert.equal(last.pass, 14);
  assert.equal(ws.version, snapshot(sample).version);
});
