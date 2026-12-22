import ast
import copy
import json
import sys

def identity_replacement(node):
    if not (isinstance(node, ast.Compare) and len(node.ops) == 1
            and isinstance(node.ops[0], (ast.Eq, ast.NotEq))
            and isinstance(node.comparators[0], ast.Constant)
            and node.comparators[0].value is None):
        return None
    target = copy.deepcopy(node)
    target.ops[0] = ast.Is() if isinstance(node.ops[0], ast.Eq) else ast.IsNot()
    text = ast.unparse(target)
    parsed = ast.parse(text, mode="eval").body
    return text if ast.dump(parsed) == ast.dump(target) else None


def parse(source):
    tree = ast.parse(source)
    symbols, imports, exports, calls, nodes = [], [], [], [], []
    class Visitor(ast.NodeVisitor):
        parent = "<module>"

        def visit_FunctionDef(self, node):
            name = node.name
            signature = name + "(" + ast.unparse(node.args) + ")"
            if node.returns:
                signature += " -> " + ast.unparse(node.returns)
            symbols.append(dict(name=name, signature=signature, line=node.lineno, end=node.end_lineno))
            if self.parent == "<module>" and not name.startswith("_"):
                exports.append(name)
            prev, self.parent = self.parent, name
            self.generic_visit(node)
            self.parent = prev

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_Import(self, node):
            for entry in node.names:
                imports.append(dict(name=entry.asname or entry.name, module=getattr(node, "module", None) or entry.name, line=node.lineno))

        visit_ImportFrom = visit_Import

        def generic_visit(self, node):
            if isinstance(node, ast.Call):
                calls.append(dict(caller=self.parent, name=ast.unparse(node.func), line=node.lineno))
            if isinstance(node, (ast.Call, ast.Compare, ast.BinOp, ast.BoolOp)) and node.lineno == node.end_lineno:
                line = lines[node.lineno-1].encode()
                text = line[node.col_offset:node.end_col_offset].decode()
                col = len(line[:node.col_offset].decode().encode("utf-16-le"))//2
                nodes.append(dict(symbol=self.parent, line=node.lineno, col=col, text=text,
                                  replacement=identity_replacement(node)))
            super().generic_visit(node)
    lines=source.splitlines()
    Visitor().visit(tree)
    return dict(symbols=symbols,imports=imports,exports=exports,calls=calls,nodes=nodes)

if __name__ == "__main__":
    result={}
    for file,source in json.load(sys.stdin).items():
        try:
            result[file]=parse(source)
        except (SyntaxError, ValueError, RecursionError):
            result[file]=None
    print(json.dumps(result))
