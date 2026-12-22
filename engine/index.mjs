import ts from "typescript";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { base, interpreter, safeEnv, digest } from "./workspace.mjs";

export function parseJS(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (tree.parseDiagnostics.length) return null;
  const symbols = [],
    imports = [],
    exports = [],
    calls = [],
    nodes = [];
  const at = (n) => tree.getLineAndCharacterOfPosition(n.getStart(tree));
  function visit(n, caller) {
    const { line: row, character: col } = at(n),
      line = row + 1;
    if (ts.isImportDeclaration(n)) {
      const clause = n.importClause,
        bindings = clause?.namedBindings;
      const names = [
        clause?.name,
        ...(bindings && ts.isNamedImports(bindings)
          ? bindings.elements.map((e) => e.name)
          : [bindings?.name]),
      ];
      for (const id of names.filter(Boolean))
        imports.push({ name: id.text, module: n.moduleSpecifier.text, line });
    }
    if (
      ts.isExportDeclaration(n) &&
      n.exportClause &&
      ts.isNamedExports(n.exportClause)
    )
      exports.push(...n.exportClause.elements.map((e) => e.name.text));
    if (n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(n))
        exports.push(
          ...n.declarationList.declarations.map((d) => d.name.getText(tree)),
        );
      else if (n.name) exports.push(n.name.getText(tree));
    }
    if (ts.isFunctionLike(n) && n.body) {
      caller =
        n.name?.getText(tree) || n.parent?.name?.getText(tree) || "<anonymous>";
      const signature = source
        .slice(n.getStart(tree), n.body.getStart(tree))
        .trim();
      symbols.push({
        name: caller,
        signature,
        line,
        end: tree.getLineAndCharacterOfPosition(n.end).line + 1,
      });
    }
    if (ts.isCallExpression(n))
      calls.push({ name: n.expression.getText(tree), caller, line });
    if (ts.isCallExpression(n) || ts.isBinaryExpression(n)) {
      const text = n.getText(tree);
      if (!/[\r\n]/.test(text)) {
        let replacement;
        if (
          ts.isBinaryExpression(n) &&
          ["==", "!="].includes(n.operatorToken.getText(tree)) &&
          ![n.left, n.right].some((x) => x.kind === ts.SyntaxKind.NullKeyword)
        ) {
          const offset = n.operatorToken.end - n.getStart(tree);
          replacement = text.slice(0, offset) + "=" + text.slice(offset);
        }
        nodes.push({ symbol: caller, line, col, text, replacement });
      }
    }
    ts.forEachChild(n, (child) => visit(child, caller));
  }
  visit(tree, "<module>");
  return { symbols, imports, exports, calls, nodes };
}
export function parsePython(sources) {
  return JSON.parse(
    execFileSync(
      interpreter,
      ["-I", "-X", "utf8", path.join(base, "engine/python_ast.py")],
      {
        input: JSON.stringify(sources),
        encoding: "utf8",
        env: safeEnv,
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 32e6,
      },
    ),
  );
}
function canonical(text) {
  const scan = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    text,
  );
  const tokens = [];
  for (let k = scan.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = scan.scan())
    tokens.push([
      k,
      k === ts.SyntaxKind.StringLiteral
        ? scan.getTokenValue()
        : scan.getTokenText(),
    ]);
  return JSON.stringify(tokens);
}
export function index(ws) {
  const records = {},
    py = Object.create(null),
    excluded = [],
    skipped = [];
  for (const [file, buf] of ws.files) {
    const declaration = /\.d\.[cm]?ts$/i.test(file);
    if (declaration || !/\.(?:[cm]?[jt]sx?|py)$/i.test(file)) {
      excluded.push({
        file,
        reason: declaration ? "Type declaration" : "Unsupported extension",
      });
      continue;
    }
    const oversized = buf.length > 1e6;
    if (oversized || !buf.equals(Buffer.from(buf.toString()))) {
      skipped.push({ file, reason: oversized ? "Over 1 MB" : "Invalid UTF-8" });
      continue;
    }
    if (/\.py$/i.test(file)) py[file] = buf.toString();
    else records[file] = parseJS(file, buf.toString());
  }
  if (Object.keys(py).length) Object.assign(records, parsePython(py));
  const findings = [],
    catalog = [];
  for (const [file, record] of Object.entries(records)) {
    if (!record) {
      skipped.push({ file, reason: "Invalid syntax" });
      continue;
    }
    const { nodes, ...meta } = record;
    catalog.push({ file, ...meta });
    for (const { symbol, line, col, text: before, replacement } of nodes) {
      const matches = (text, other = before) =>
        text === other ||
        (!/\.py$/i.test(file) && canonical(text) === canonical(other));
      const alreadyApplied = (after) =>
        nodes.some(
          (parent) =>
            parent.symbol === symbol &&
            parent.line === line &&
            parent.col <= col &&
            parent.col + parent.text.length >= col + before.length &&
            matches(after, parent.text),
        );
      const rules = ws.rules.filter(
        (r) =>
          r.symbol === symbol &&
          matches(r.before) &&
          !alreadyApplied(r.after) &&
          (!r.file || r.file === file),
      );
      const builtin = !rules.length && Boolean(replacement);
      if (builtin)
        rules.push({
          title: /\.py$/i.test(file)
            ? "Use identity for None"
            : "Use strict equality",
          after: replacement,
          id: "LANG",
        });
      if (!rules.length) continue;
      const { title, id: rule, after } = rules[0];
      const duplicates = [
        ...rules.slice(1),
        ...ws.issues.filter(
          (i) =>
            i.symbol === symbol &&
            matches(i.before) &&
            (!i.file || i.file === file),
        ),
      ].map((i) => i.id);
      findings.push({
        id: digest(JSON.stringify([file, line, col, before, after])).slice(
          0,
          16,
        ),
        rule,
        builtin,
        title,
        file,
        line,
        col,
        before,
        after,
        symbol,
        duplicates,
        conflict: rules.some((r) => r.after !== after),
        risk: file
          .toLowerCase()
          .split("/")
          .some((p) => ws.protected.includes(p)),
        changed: ws.changes.includes(file),
      });
    }
  }
  findings.sort(
    (a, b) =>
      Number(b.changed) - Number(a.changed) || a.rule.localeCompare(b.rule),
  );
  return {
    findings,
    catalog,
    excluded,
    skipped,
    changes: ws.changes,
    head: ws.head,
    version: ws.version,
  };
}
