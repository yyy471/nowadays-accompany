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
    ["scene/model-planner.ts", "storage/conversation/conversation-store.ts"],
    ["skills/material-store.ts", "storage/role/worldbook-store.ts"],
  ] as const) assert.throws(() => checkEdge(id, dependency, true), assert.AssertionError);
  for (const name of ["node:fs/promises", "fs", "https", "better-sqlite3", "sharp"])
    assert.throws(() => checkExternal("domain/materials.ts", name), assert.AssertionError);
  assert.throws(() => checkExternal("pi-mcp/worker.mjs", "@earendil-works/pi-ai"), assert.AssertionError);
  checkExternal("domain/worldbook-image-id.ts", "node:crypto");
});

function inspectImports(id: string, text: string, edge: (name: string, runtime: boolean) => void,
    entry?: (name: string) => void) {
  const source = ts.createSourceFile(id, text, ts.ScriptTarget.ESNext);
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
    } else if (entry && ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") {
      // 工程子进程有独立模块图。核对相对脚本入口已被扫描，不把启动操作记作本进程模块导入。
      const [file, base] = node.arguments ?? [];
      if (file && ts.isStringLiteralLike(file) && /^\.\.?\/.*\.[cm]?[jt]s$/.test(file.text) &&
          base?.getText(source) === "import.meta.url") entry(file.text);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  return source;
}

type Graph = Map<string, string[]>;

// 按端口声明与实现定位职责，文件移动、改名或增加第二个执行器时沿用同一检查。
function portModules() {
  return {
    contract: new Set<string>(), engine: new Set<string>(), host: new Set<string>(),
    material: new Set<string>(), catalog: new Set<string>(),
  };
}

type Ports = ReturnType<typeof portModules>;

function collectPorts(ports: Ports, source: ts.SourceFile) {
  const id = source.fileName;
  const names = new Set(["TurnEngine"]);
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const spec of bindings.elements) {
          if (spec.propertyName?.text === "TurnEngine") names.add(spec.name.text);
        }
      }
    } else if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      if (node.name.text === "TurnEngine" || node.name.text === "TurnEngineDeps") ports.contract.add(id);
      if (node.name.text === "RoleModuleImportMaterial") ports.material.add(id);
      if (node.name.text === "RoleExportModuleKey") ports.catalog.add(id);
    } else if (ts.isFunctionDeclaration(node) && node.name?.text === "turnHost") ports.host.add(id);
  }
  for (const node of source.statements) {
    if (!ts.isClassDeclaration(node)) continue;
    for (const clause of node.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ImplementsKeyword) continue;
      for (const { expression } of clause.types) {
        if ((ts.isIdentifier(expression) && names.has(expression.text)) ||
            (ts.isPropertyAccessExpression(expression) && expression.name.text === "TurnEngine")) ports.engine.add(id);
      }
    }
  }
}

function checkPorts(ports: Ports, runtime: Graph, combined: Graph) {
  for (const [role, files] of Object.entries(ports)) assert.ok(files.size, "未识别架构职责 " + role);
  for (const id of [...ports.contract, ...ports.engine]) {
    for (const target of combined.get(id)!) {
      assert.ok(!target.startsWith("storage/") && !ports.host.has(target), "执行器越过宿主边界 " + id + " → " + target);
    }
  }
  for (const id of ports.material) {
    for (const target of combined.get(id)!) {
      assert.ok(!runtime.get(id)!.includes(target) && (target.startsWith("domain/") || ports.catalog.has(target)),
        "材料定义只依赖领域和导出目录的类型 " + id + " → " + target);
    }
  }
}

test("移动端口、执行器和材料定义后仍检查宿主边界与纯类型依赖", () => {
  const files = {
    "contract.ts": "export interface TurnEngine {}",
    "host.ts": "export function turnHost() {}",
    "runner.ts": "import type { TurnEngine as Engine } from './contract'; class A implements Engine {}",
    "another.ts": "class B implements api.TurnEngine {}",
    "material.ts": "export type RoleModuleImportMaterial = {};",
    "catalog.ts": "export type RoleExportModuleKey = string;",
  };
  const ports = portModules();
  const graph: Graph = new Map();
  for (const [id, text] of Object.entries(files)) {
    collectPorts(ports, ts.createSourceFile(id, text, ts.ScriptTarget.ESNext));
    graph.set(id, []);
  }
  const combined = new Map(graph).set("material.ts", ["domain/worldbook.ts", "catalog.ts"]);
  checkPorts(ports, graph, combined);
  for (const id of ["contract.ts", "runner.ts", "another.ts"]) {
    for (const target of ["storage/model.ts", "host.ts"]) {
      assert.throws(() => checkPorts(ports, graph, new Map(combined).set(id, [target])), /宿主边界/);
    }
  }
  for (const target of combined.get("material.ts")!) {
    assert.throws(() => checkPorts(ports, new Map(graph).set("material.ts", [target]), combined), /材料定义/);
  }
  assert.throws(() => checkPorts(ports, graph, new Map(combined).set("material.ts", ["application/reader.ts"])), /材料定义/);
  assert.throws(() => checkPorts({ ...ports, engine: new Set() }, graph, combined), /未识别架构职责 engine/);
});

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
  const ports = portModules();
  const entries = new Set<string>();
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
    const source = inspectImports(id, fs.readFileSync(absolute, "utf8"), (name, runtime) => {
      if (!name.startsWith(".")) {
        checkExternal(id, name);
        return;
      }
      const resolved = path.resolve(path.dirname(absolute), name);
      const dependency = relative(fs.existsSync(resolved) ? resolved : resolved.replace(/\.js$/, ".ts"));
      checkEdge(id, dependency, runtime, matched);
      all.push(dependency);
      if (runtime) refs.push(dependency);
    }, id.startsWith("pi-mcp/") ? name => entries.add(relative(path.resolve(path.dirname(absolute), name))) : undefined);
    collectPorts(ports, source);
  }
  assert.ok(entries.size, "未识别工程服务的本地脚本入口");
  for (const entry of entries) assert.ok(graph.has(entry), "未扫描工程服务脚本 " + entry);
  checkPorts(ports, graph, combined);
  checkTypeImports(matched);
  checkCycles(graph, "运行时依赖");
  checkCycles(combined, "含类型依赖");
});

test("类型、再导出、混合导入和字面量动态请求按源码语法分流", () => {
  const refs: [string, boolean][] = [];
  const entries: string[] = [];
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
    fork(new URL("../jobs/renamed.mjs", import.meta.url));
    new URL("./config.json", import.meta.url);
    new URL("./remote.js", server);
  `, (name, runtime) => refs.push([name, runtime]), name => entries.push(name));
  assert.deepEqual(entries, ["../jobs/renamed.mjs"]);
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

test("启动、场记和会话提交入口不保留闲置导入，内联演出只使用一个来源", () => {
  const runner = path.join(root, "application/conversation/conversation-execution-runner.ts");
  const files = [path.join(root, "bootstrap/app.ts"), path.join(root, "application/conversation/roleplay/scene-output.ts"), runner];
  // 只检查这三个模块的局部绑定，不加载应用、适配器和数据库依赖。类型导入也必须有实际引用。
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, noUnusedLocals: true,
    noResolve: true, noLib: true, types: [],
  });
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const unused = program.getSemanticDiagnostics(source)
      .filter(diagnostic => [6133, 6192, 6196, 6198].includes(diagnostic.code))
      .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    assert.deepEqual(unused, [], relative(file));
  }
  function check(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.initializer)) {
      assert.notEqual(node.initializer.text, "inlinePerformance", "提交和服装解析直接使用同一份内联演出");
    }
    ts.forEachChild(node, check);
  }
  check(program.getSourceFile(runner)!);
});
