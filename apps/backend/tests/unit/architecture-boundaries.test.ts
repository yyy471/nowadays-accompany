import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "../../src");
const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");

function runtimeEdge(item: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isImportDeclaration(item)) {
    const clause = item.importClause;
    if (!clause) return true;
    if (clause.isTypeOnly) return false;
    if (clause.name || !clause.namedBindings || ts.isNamespaceImport(clause.namedBindings)) return true;
    return !clause.namedBindings.elements.length || clause.namedBindings.elements.some(e => !e.isTypeOnly);
  }
  return !item.isTypeOnly && (!item.exportClause || !ts.isNamedExports(item.exportClause) ||
    item.exportClause.elements.some(e => !e.isTypeOnly));
}

test("后端领域层独立于存储和适配器，源码静态值依赖无环", () => {
  const graph = new Map<string, string[]>();
  for (const file of fs.readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
    const absolute = path.join(root, file);
    const id = relative(absolute);
    const refs: string[] = [];
    graph.set(id, refs);
    const source = ts.createSourceFile(file, fs.readFileSync(absolute, "utf8"), ts.ScriptTarget.ESNext);
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
      const specifier = node.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      const name = specifier.text;
      if (!name.startsWith(".")) {
        if (id.startsWith("domain/")) assert.doesNotMatch(name, /^(better-sqlite3|node:sqlite|@modelcontextprotocol\/|@mariozechner\/)/, id);
        continue;
      }
      const dependency = relative(path.resolve(path.dirname(absolute), name.replace(/\.js$/, ".ts")));
      if (id.startsWith("domain/")) assert.ok(dependency.startsWith("domain/"), id + " → " + dependency);
      if (runtimeEdge(node)) refs.push(dependency);
    }
  }
  assert.ok(graph.has("application/conversation/turn-engine.ts"));
  const done = new Set<string>();
  const stack: string[] = [];
  function visit(id: string) {
    if (done.has(id)) return;
    const start = stack.indexOf(id);
    if (start >= 0) assert.fail("检测到循环依赖 " + [...stack.slice(start), id].join(" → "));
    stack.push(id);
    for (const dep of graph.get(id) ?? []) visit(dep);
    stack.pop();
    done.add(id);
  }
  for (const id of graph.keys()) visit(id);
});
