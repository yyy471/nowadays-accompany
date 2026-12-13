import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "../../src");
const engineering = path.resolve(root, "../../pi-mcp/src");
const relative = (file: string) => path.relative(root, file).split(path.sep).join("/")
  .replace(/^\.\.\/\.\.\/pi-mcp\/src\//, "pi-mcp/");

// 仅登记尚需从应用层取类型的文件对。禁止值导入，移除最后一个类型引用时必须同步删除本条。
const applicationTypeImports = new Set([
  "mcp/engineering-pool.ts → application/resources/resource-service.ts",
  "mcp/engineering-pool.ts → application/role/role-access.ts",
  "mcp/managed-engineering.ts → application/extensions/extension-files.ts",
  "mcp/managed-engineering.ts → application/role/role-access.ts",
  "mcp/model-proxy.ts → application/resources/credential-resolver.ts",
  "mcp/model-proxy.ts → application/resources/resource-service.ts",
  "mcp/model-proxy.ts → application/resources/token-usage-service.ts",
  "mcp/tool-proxy.ts → application/conversation/engineering-tool-host.ts",
  "skills/official-skill.ts → application/role/role-access.ts",
]);

function checkEdge(id: string, target: string, runtime: boolean, matched = new Set<string>()) {
  const edge = id + " → " + target;
  if (id.startsWith("domain/")) assert.ok(target.startsWith("domain/"), edge);
  if (/^(application|infra|storage|model|mcp|scene|tts|skills)\//.test(id))
    assert.doesNotMatch(target, /^(bootstrap|cli|http)\//, edge);
  if (id.startsWith("infra/")) assert.match(target, /^(infra|domain)\//, edge);
  if (id.startsWith("storage/")) assert.doesNotMatch(target, /^(application|mcp|scene|skills|tts|model)\//, edge);
  if (id.startsWith("scene/") || (runtime && id.startsWith("skills/")))
    assert.doesNotMatch(target, /^storage\//, edge);
  if (id === "application/transfer/import-material.ts")
    assert.ok(!runtime && (target.startsWith("domain/") || target === "application/transfer/role-module-export-catalog.ts"), edge);
  if (/^application\/conversation\/(agent-graph|turn-engine)\.ts$/.test(id))
    assert.doesNotMatch(target, /^(storage\/|application\/conversation\/turn-host\.ts$)/, edge);
  if (id.startsWith("pi-mcp/")) assert.ok(target.startsWith("pi-mcp/"), edge);
  if (/^(mcp|model|tts|scene|skills)\//.test(id) && target.startsWith("application/")) {
    assert.ok(!runtime, "适配层和 Skill 不能加载应用层 " + edge);
    assert.ok(applicationTypeImports.has(edge), "新增反向类型引用 " + edge);
    matched.add(edge);
  }
}

function checkExternal(id: string, name: string) {
  if (id.startsWith("domain/")) {
    const specifier = name.replace(/^node:/, "");
    assert.doesNotMatch(specifier, /^(?:better-sqlite3|sharp|sqlite|fs|https?|child_process)(?:$|\/)/, id + " → " + name);
    assert.doesNotMatch(specifier, /^@(modelcontextprotocol|mariozechner|earendil-works)\//, id + " → " + name);
  }
  if (name.startsWith("@earendil-works/")) assert.ok(id.startsWith("pi-mcp/adapters/pi/"), id + " → " + name);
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
    !item.exportClause.elements.length || item.exportClause.elements.some(e => !e.isTypeOnly));
}

test("新增反向依赖会触发架构检查，类型导入也不能绕过宿主边界", () => {
  for (const [id, dependency] of [
    ["application/demo.ts", "bootstrap/app.ts"], ["storage/demo.ts", "application/demo.ts"],
    ["mcp/demo.ts", "http/body.ts"], ["skills/new.ts", "application/role/role-card-importer.ts"],
    ["application/conversation/turn-engine.ts", "storage/role/role-store.ts"],
    ["scene/model-planner.ts", "storage/conversation/conversation-store.ts"],
    ["skills/material-store.ts", "storage/role/worldbook-store.ts"],
    ["application/transfer/import-material.ts", "domain/worldbook.ts"],
    ["application/transfer/import-material.ts", "application/transfer/role-module-export-catalog.ts"],
  ] as const) assert.throws(() => checkEdge(id, dependency, true), assert.AssertionError);
  assert.throws(() => checkEdge("application/conversation/agent-graph.ts", "storage/model.ts", false), assert.AssertionError);
  assert.throws(() => checkEdge("application/transfer/import-material.ts", "application/transfer/role-module-import-source.ts", false), assert.AssertionError);
  for (const name of ["node:fs/promises", "fs", "https", "better-sqlite3", "sharp"])
    assert.throws(() => checkExternal("domain/materials.ts", name), assert.AssertionError);
  assert.throws(() => checkExternal("pi-mcp/worker.mjs", "@earendil-works/pi-ai"), assert.AssertionError);
  checkExternal("domain/worldbook-image-id.ts", "node:crypto");
});

function inspectImports(id: string, text: string, edge: (name: string, runtime: boolean) => void) {
  function inspect(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) edge(node.moduleSpecifier.text, runtimeEdge(node));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const arg = node.moduleReference.expression;
      if (ts.isStringLiteralLike(arg)) edge(arg.text, !node.isTypeOnly);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) edge(arg.text, true);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      edge(node.argument.literal.text, false);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(ts.createSourceFile(id, text, ts.ScriptTarget.ESNext));
}

type Graph = Map<string, string[]>;

function checkCycles(graph: Graph, label: string) {
  // Kosaraju 算法按正图完成时间倒序遍历反图，避免只检查某一条回边漏掉同组成员。
  const reverse: Graph = new Map();
  for (const id of graph.keys()) reverse.set(id, []);
  for (const [id, targets] of graph) {
    for (const target of targets) {
      const sources = reverse.get(target);
      assert.ok(sources, id + " → " + target);
      assert.notEqual(id, target, "模块引用自身 " + id);
      sources.push(id);
    }
  }
  const seen = new Set<string>();
  function visit(edges: Graph, id: string, result: string[]) {
    if (seen.has(id)) return;
    seen.add(id);
    for (const target of edges.get(id)!) visit(edges, target, result);
    result.push(id);
  }
  const order: string[] = [];
  for (const id of graph.keys()) visit(graph, id, order);
  seen.clear();
  for (const id of order.reverse()) {
    if (seen.has(id)) continue;
    const group: string[] = [];
    visit(reverse, id, group);
    assert.ok(group.length === 1, label + "检测到循环依赖组 " + group.sort().join(", "));
  }
}

function checkTypeImports(matched: Set<string>) {
  assert.deepEqual(matched, applicationTypeImports, "请清除已迁出的反向类型引用登记");
}

test("后端和工程服务保持依赖方向，值依赖与包含类型的依赖均无环", () => {
  const graph: Graph = new Map();
  const combined: Graph = new Map();
  const matched = new Set<string>();
  const files = [root, engineering].flatMap(base =>
    fs.readdirSync(base, { recursive: true, encoding: "utf8" })
      .filter(file => /\.(ts|mjs|js)$/.test(file) && !file.endsWith(".d.ts"))
      .map(file => path.join(base, file)));
  for (const absolute of files) {
    const id = relative(absolute);
    const refs: string[] = [];
    graph.set(id, refs);
    const all: string[] = [];
    combined.set(id, all);
    inspectImports(id, fs.readFileSync(absolute, "utf8"), (name, runtime) => {
      if (!name.startsWith(".")) {
        checkExternal(id, name);
        return;
      }
      const resolved = path.resolve(path.dirname(absolute), name);
      const dependency = relative(fs.existsSync(resolved) ? resolved : resolved.replace(/\.js$/, ".ts"));
      checkEdge(id, dependency, runtime, matched);
      all.push(dependency);
      if (runtime) refs.push(dependency);
    });
  }
  assert.ok(graph.has("application/conversation/turn-engine.ts"));
  assert.ok(graph.has("pi-mcp/worker.mjs"));
  checkTypeImports(matched);
  checkCycles(graph, "运行时依赖");
  checkCycles(combined, "含类型依赖");
});

test("类型、再导出、混合导入和字面量动态请求按源码语法分流", () => {
  const refs: [string, boolean][] = [];
  inspectImports("demo.ts", `
    import type { A } from "./a";
    import { type B } from "./b";
    type C = import("./c").C;
    export type * from "./d";
    export { type E } from "./e";
    import { type F, value } from "./f";
    export * from "./g";
    export { type H, value } from "./h";
    import("./i");
    require("./j");
    import K = require("./k");
    import(variable);
  `, (name, runtime) => refs.push([name, runtime]));
  assert.deepEqual(refs, [
    ["./a", false], ["./b", false], ["./c", false], ["./d", false], ["./e", false],
    ["./f", true], ["./g", true], ["./h", true], ["./i", true], ["./j", true], ["./k", true],
  ]);
});

test("已登记的类型引用不能加载实现，未登记或失效的引用也会被发现", () => {
  const matched = new Set<string>();
  for (const edge of applicationTypeImports) {
    const [id, target] = edge.split(" → ");
    assert.ok(id && target);
    checkEdge(id, target, false, matched);
    assert.throws(() => checkEdge(id, target, true), /不能加载应用层/);
  }
  checkTypeImports(matched);
  assert.throws(() => checkEdge("skills/demo.ts", "application/demo.ts", false), /新增反向类型引用/);
  for (const edge of matched) {
    const stale = new Set(matched);
    stale.delete(edge);
    assert.throws(() => checkTypeImports(stale), /已迁出/);
  }
});

test("运行时图无环时，仍会发现类型闭合的整组依赖、纯类型环和自引用", () => {
  const runtime: Graph = new Map([["a", ["b", "c"]], ["b", ["c"]], ["c", []]]);
  checkCycles(runtime, "运行时依赖");
  const combined = new Map(runtime).set("c", ["a"]);
  assert.throws(() => checkCycles(combined, "含类型依赖"), /含类型依赖检测到循环依赖组 a, b, c/);
  const cycle: Graph = new Map([["x", ["y"]], ["y", ["x"]]]);
  for (const label of ["运行时依赖", "含类型依赖"]) {
    assert.throws(() => checkCycles(cycle, label), /循环依赖组 x, y/);
    assert.throws(() => checkCycles(new Map([["a", ["a"]]]), label), /引用自身/);
    assert.throws(() => checkCycles(new Map([["a", ["missing"]]]), label), /a → missing/);
  }
});
