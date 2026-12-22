import { createTwoFilesPatch, applyPatch } from "diff";
import { parseJS, parsePython } from "./index.mjs";

export function plan(ws, item) {
  const { file, line, col, before, after, symbol } = item;
  const source = ws.files.get(file).toString();
  const rows = source.split("\n");
  const quote = rows[line - 1].replace(/\r$/, "");
  if (quote.slice(col, col + before.length) !== before)
    throw Error("Expression moved. Reindex.");
  rows[line - 1] =
    rows[line - 1].slice(0, col) +
    after +
    rows[line - 1].slice(col + before.length);
  const next = rows.join("\n");
  const parse = (text) =>
    file.endsWith(".py")
      ? parsePython({ [file]: text })[file]
      : parseJS(file, text);
  const current = parse(source),
    updated = parse(next);
  if (!updated) throw Error("Rule produced invalid syntax.");
  const here = (c) => c.line === line && c.caller === symbol;
  const apis = updated.calls.filter(here).map((c) => c.name);
  const seen = new Set(current.calls.filter(here).map((c) => c.name));
  const allowed = apis.every(
    (name) =>
      !ws.deprecated.includes(name) &&
      (seen.has(name) ||
        [
          "Math.min",
          "Math.max",
          "Math.round",
          "Math.floor",
          "Math.ceil",
        ].includes(name)),
  );
  const diff = createTwoFilesPatch(
    "a/" + file,
    "b/" + file,
    source,
    next,
    undefined,
    undefined,
    { context: 3 },
  ).replace(/^=+\n/, "");
  const edits = diff
    .split("\n")
    .slice(2)
    .filter((r) => /^[+-]/.test(r)).length;
  const policy =
    edits <= ws.maxChangedLines &&
    allowed &&
    !item.conflict &&
    !/(^|\/)(tests?|contracts|__tests__)\//.test(file) &&
    !/\.(?:spec|test)\./.test(file);
  const declaration = current.symbols.find(
    (s) => s.name === symbol && s.line <= line && s.end >= line,
  );
  return {
    source,
    next,
    item,
    policy,
    declaration,
    expected: { file, line, quote, symbol, apis, diff },
  };
}

export function verifyV1(p, claim) {
  return Boolean(
    claim &&
    typeof claim.quote === "string" &&
    claim.quote.trim() &&
    p.source.includes(claim.quote) &&
    claim.diff === p.expected.diff &&
    applyPatch(p.source, claim.diff) === p.next,
  );
}
export function stale(expected, mode) {
  if (mode === "line") return { ...expected, line: expected.line + 10000 };
  if (mode === "api") return { ...expected, apis: ["Math.roundLegacy"] };
  if (mode === "symbol")
    return { ...expected, symbol: expected.symbol + "Legacy" };
  return { ...expected };
}
export function verify(p, claim) {
  const valid = verifyV1(p, claim);
  return { valid, reason: valid ? "Accepted" : "Context mismatch" };
}
