import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "../../src");
const engineering = path.resolve(root, "../../pi-mcp/src");
const relative = (file: string) => path.relative(root, file).split(path.sep).join("/")
  .replace(/^\.\.\/\.\.\/pi-mcp\/src\//, "pi-mcp/");

// 现有创作材料复用导入器，场景规划复用模型维护租约。逐项迁出时同步删除，不接受目录级豁免。
const legacy = new Set([
  "scene/model-planner.ts → application/resources/model-maintenance.ts",
  "skills/author-checks.ts → application/role/role-card-importer.ts",
  "skills/authoring.ts → application/role/role-card-importer.ts",
  "skills/authoring.ts → application/transfer/role-module-import-format.ts",
  "skills/export-files.ts → application/transfer/publish-files.ts",
  "skills/material-store.ts → application/media/worldbook-images.ts",
  "skills/material-store.ts → application/transfer/role-module-author-reader.ts",
  "skills/material-store.ts → application/transfer/role-module-import-format.ts",
  "skills/materials-cli.ts → application/transfer/role-module-author-reader.ts",
]);

function checkEdge(id: string, target: string, runtime: boolean) {
  const edge = id + " → " + target;
  if (id.startsWith("domain/")) assert.ok(target.startsWith("domain/"), edge);
  if (/^(application|infra|storage|model|mcp|scene|tts|skills)\//.test(id))
    assert.doesNotMatch(target, /^(bootstrap|cli|http)\//, edge);
  if (id.startsWith("infra/")) assert.match(target, /^(infra|domain)\//, edge);
  if (id.startsWith("storage/")) assert.doesNotMatch(target, /^(application|mcp|scene|skills|tts|model)\//, edge);
  if (/^application\/conversation\/(agent-graph|turn-engine)\.ts$/.test(id))
    assert.doesNotMatch(target, /^(storage\/|application\/conversation\/turn-host\.ts$)/, edge);
  if (id.startsWith("pi-mcp/")) assert.ok(target.startsWith("pi-mcp/"), edge);
  if (runtime && /^(mcp|model|tts|scene|skills)\//.test(id) && target.startsWith("application/"))
    assert.ok(legacy.has(edge), edge);
}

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

test("新增反向依赖会触发架构检查，类型导入也不能绕过宿主边界", () => {
  for (const [id, dependency] of [
    ["application/demo.ts", "bootstrap/app.ts"], ["storage/demo.ts", "application/demo.ts"],
    ["mcp/demo.ts", "http/body.ts"], ["skills/new.ts", "application/role/role-card-importer.ts"],
    ["application/conversation/turn-engine.ts", "storage/role/role-store.ts"],
  ] as const) assert.throws(() => checkEdge(id, dependency, true), assert.AssertionError);
  assert.throws(() => checkEdge("application/conversation/agent-graph.ts", "storage/model.ts", false), assert.AssertionError);
});

test("后端和工程服务保持依赖方向，源码静态值依赖无环", () => {
  const graph = new Map<string, string[]>();
  const files = [root, engineering].flatMap(base =>
    fs.readdirSync(base, { recursive: true, encoding: "utf8" })
      .filter(file => /\.(ts|mjs|js)$/.test(file) && !file.endsWith(".d.ts"))
      .map(file => path.join(base, file)));
  for (const absolute of files) {
    const id = relative(absolute);
    const refs: string[] = [];
    graph.set(id, refs);
    const source = ts.createSourceFile(id, fs.readFileSync(absolute, "utf8"), ts.ScriptTarget.ESNext);
    function edge(name: string, runtime: boolean) {
      if (!name.startsWith(".")) {
        if (id.startsWith("domain/")) assert.doesNotMatch(name, /^(better-sqlite3|node:(sqlite|fs|http|child_process)|@modelcontextprotocol\/|@mariozechner\/|@earendil-works\/)/, id);
        if (name.startsWith("@earendil-works/")) assert.ok(id.startsWith("pi-mcp/adapters/pi/"), id);
        return;
      }
      const resolved = path.resolve(path.dirname(absolute), name);
      const dependency = relative(fs.existsSync(resolved) ? resolved : resolved.replace(/\.js$/, ".ts"));
      checkEdge(id, dependency, runtime);
      if (runtime) refs.push(dependency);
    }
    function inspect(node: ts.Node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) edge(node.moduleSpecifier.text, runtimeEdge(node));
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) edge(arg.text, true);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        edge(node.argument.literal.text, false);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  assert.ok(graph.has("application/conversation/turn-engine.ts"));
  assert.ok(graph.has("pi-mcp/worker.mjs"));
  for (const [id, dependencies] of graph) {
    for (const target of dependencies) assert.ok(graph.has(target), id + " → " + target);
  }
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
