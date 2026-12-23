import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { backendDir, rendererDir, repoRoot } from "./repo-paths.mjs";

// 只对已梳理的执行入口定向。公共装配、共享写入和恢复实现仍走全量。
const turnCore = /^application\/conversation\/(agent-graph|agent-tools|agent-context|conversation-execution-runner|turn-engine)\.ts$/;
const areas = [
  ["对话执行", turnCore,
    /^(agent-graph|conversation-|dialogue-action-agreement|checkpoint-|internal-(startup|recovery)|execution-output|task-lifecycle|background-tools|autonomy-(runtime|boundaries)|memory-delivery|group-rooms|phone-conversation|rp-phase7-gates|token-usage)/],
  ["模型轮次", /^application\/conversation\/(agent-graph|turn-engine)\.ts$/,
    /^(model-(stream|continuation|protocols)|inline-|dialogue-phase1|scene-output-|task-plan-|tool-images|reconcile-unknown)/],
  ["上下文选取", /^application\/conversation\/(agent-context|turn-engine)\.ts$/,
    /^(agent-context|prompt-budget|dialogue-|roleplay-|room-prefix-|autonomy-context|worldbook|story-continue|user-profile)/],
  ["工具派发", /^application\/conversation\/(agent-tools|conversation-execution-runner)\.ts$/,
    /^(task-|resource-task|mcp-|skill-|official-skill|engineering-|pi-shared-tools|tool-images|reconcile-unknown|web-reading|behavior-context|proactive-shares|worldbook-lookup|memory-query|diary-write-|sec-04-security)/],
  ["单轮提交", /^application\/conversation\/conversation-execution-runner\.ts$/,
    /^(autonomy-|turn-preparation|stage-|scene-(output-|extraction|field-overlay|relocation)|deferred-scene-|roleplay-runtime|story-continue|role-exchanges|feed-actions|daily-outfit|assisted-goal-|dialogue-fact|recall-cancellation)/],
  ["互动故事", /^(domain\/story[.-]|storage\/story\/|application\/story\/|http\/story-routes)/,
    /^(interactive-story-|story-continue|group-rooms)/],
  ["用户资料", /^(domain\/(user-profile|prompt-macros)\.|storage\/role\/user-profile-store\.|application\/conversation\/roleplay\/context\/identity\.)/,
    /^(user-profile|roleplay-runtime|staged-card-and-progression|dialogue-preset-stage3)/],
  ["工具图片", /^(application\/conversation\/tool-image-|infra\/tool-image-|application\/media\/image-inspect\.|mcp\/tool-proxy\.)/,
    /^(tool-images|conversation-attachments|background-tools|group-rooms|autonomy-runtime|pi-shared-tools)/],
  ["角色外置运行时", /^application\/role\/role-external-runtimes\./,
    /^(role-external-runtimes|role-activity|role-deletion|role-transfer)/],
  ["角色浏览器", /^(mcp\/browser\/|application\/resources\/managed-browser\.|http\/extension-import-routes\.)/,
    /^(managed-browser|web-reading|tool-images|role-external-runtimes|pi-shared-tools)/],
  ["工程与 MCP", /^mcp\/|^application\/conversation\/engineering-tool-host\./,
    /^(mcp-|engineering-|managed-|pi-|background-tools|resource-task)/],
  ["Skill", /^skills\/|^application\/conversation\/material-/,
    /^(skill-|official-skill|preset-assistant-)/],
  ["语音", /^(tts\/|application\/media\/(global-voice|voice-|audio-)|domain\/voice|http\/voice)/,
    /^(voice-|tts-|streaming-speech|rp-phase7-gates|media-maintenance|provider-catalog)/],
  ["场景与生图", /^(scene\/|application\/media\/(scene-|image-|room-scenes)|domain\/(scene-|image-service)|http\/(scene-image|image-service))/,
    /^(comfyui-|scene-|window-scene-|provider-catalog|media-maintenance)/],
  ["模型", /^(model\/|domain\/model-|application\/resources\/(model-|auxiliary-model|token-usage))/,
    /^(model-|google-gemini|provider-catalog|token-usage|pi-wire-protocols)/],
  ["出站网络", /^(model\/outbound-|application\/settings\/network-proxy-)/,
    /^(outbound-|network-proxy-|http-adapter-outbound)/],
  ["角色材料", /^(application\/transfer\/|domain\/(appearance-import|portable-|role-module-)|http\/role-transfer-workspace-|cli\/role-transfer\.)/,
    /^(role-module-|role-transfer|workspace-and-transfer-|appearance-management|worldbooks)/],
  ["角色卡与阶段", /^(application\/role\/role-(card-|stage-)|application\/conversation\/(stage-|room-stage-|roleplay\/stages\/)|domain\/(stage-card|stage-evidence-|room-stage-)|storage\/conversation\/main-stage-)/,
    /^(role-card-|role-settings|stage-|staged-card-|role-module-|dialogue-preset|room-stage-evidence)/],
  ["故事与世界书", /^(domain\/(story-progress|worldbook\.)|application\/conversation\/(story-progress|turn-worldbook)|storage\/(conversation\/story-|role\/worldbook-activation))/,
    /^(story-and-autonomy|story-continue|worldbooks|worldbook-lookup|room-prefix-cache|prompt-budget)/],
  ["自主反思与分享", /^(domain\/(reflection-opportunity|proactive-share)|storage\/conversation\/(reflection-opportunity|proactive-share)|application\/conversation\/(autonomy-reflection|role-exchanges))/,
    /^(story-and-autonomy|proactive-shares|autonomy-|role-exchanges|memory-rethink|threads-and-preferences)/],
  ["记忆", /^(application\/memory\/|domain\/memory|application\/conversation\/(recall-history|dialogue-recall))/,
    /^(story-and-autonomy|memory-|diary-|recall-history-|dialogue-history-|autonomy-reflection)/],
  ["附件", /^(application\/conversation\/(attachment-|message-attachment)|domain\/message-attachment|http\/message-attachment)/,
    /^(conversation-attachments|conversation-api-cli|phone-conversation)/],
  ["群聊", /^(application\/conversation\/(group-rooms|room-)|http\/room-routes)/,
    /^(group-rooms|room-|role-exchanges|rp-phase7-gates)/],
  ["扩展", /^(application\/extensions\/|domain\/extension-|http\/extension-)/,
    /^(extension-|resource-task|managed-shutdown)/],
  ["动态", /^application\/conversation\/feed-events\./, /^feed-/],
  ["对话标记", /^domain\/(inline-|dialogue-markup|sprite-performance|segment-performance)/,
    /^(inline-|agent-graph-inline|conversation-(inline-|performance)|dialogue-phase1|scene-image-ledger|rp-phase7-gates)/],
];

// 只在确实需要定向选测时加载后端已安装的 TypeScript。文档巡检不依赖子包安装。
export function indexBackendImports(tests, indirect = false) {
  const ts = createRequire(path.join(backendDir, "package.json"))("typescript");
  const index = new Map();
  const pending = new Set(tests);
  for (const importer of pending) {
    const source = fs.readFileSync(path.join(backendDir, importer), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const file = path.posix.join(path.posix.dirname(importer), fileName).replace(/\.js$/, ".ts");
      if (!index.has(file)) index.set(file, new Set());
      index.get(file).add(importer);
      // 测试夹具和间接引用一起跟踪。共用 bootstrap 创建整套应用，入口行为由业务清单覆盖。
      if (indirect && !pending.has(file) && /^(src\/(?!bootstrap\/)|tests\/).*\.ts$/.test(file) &&
          fs.statSync(path.join(backendDir, file), { throwIfNoEntry: false })?.isFile()) pending.add(file);
    }
  }
  return index;
}

// 生产代码和渲染器测试都可以直接消费后端的纯模块。沿这些入口继续追踪
// 类型引用、转导出和间接依赖。保留已删除的候选路径，让下游类型检查能发现断链。
export function rendererDependency(files) {
  const changed = new Set(files.filter(file => file.startsWith("apps/backend/src/")));
  if (!changed.size) return;
  const ts = createRequire(path.join(backendDir, "package.json"))("typescript");
  const pending = new Set();
  for (const subdir of ["src", "tests"]) {
    for (const file of fs.readdirSync(path.join(rendererDir, subdir), { recursive: true })) {
      if (/\.[cm]?[jt]sx?$/.test(file)) pending.add("apps/desktop/renderer/" + subdir + "/" + file.replaceAll("\\", "/"));
    }
  }
  for (const source of pending) {
    const text = fs.readFileSync(path.join(repoRoot, source), "utf8");
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const target = path.posix.join(path.posix.dirname(source), fileName);
      if (!target.startsWith("apps/backend/src/")) continue;
      const base = target.replace(/\.[jt]sx?$/, "");
      const paths = [base + ".ts", base + ".tsx", base + "/index.ts", base + "/index.tsx", target];
      for (const file of paths) {
        if (changed.has(file)) return file;
        if (fs.statSync(path.join(repoRoot, file), { throwIfNoEntry: false })?.isFile()) {
          pending.add(file);
          break;
        }
      }
    }
  }
}

export function selectBackend(files, tests, getImports = indexBackendImports) {
  const selected = new Set();
  const reasons = new Set();
  const sources = [];
  const full = reason => ({ tests, reason: "后端全量，" + reason });
  for (const file of files) {
    if (tests.includes(file)) {
      selected.add(file);
      reasons.add("测试文件改动");
      continue;
    }
    if (!file.startsWith("src/")) return full("公共输入或测试清单变化 " + file);
    const source = file.slice(4);
    // 共享写入、身份、恢复及未知路径从严处理。删除或改名也不能只查新文件的引用。
    if (!fs.existsSync(path.join(backendDir, file)) || /credential|permission|security|migration|write-guard|role-access/.test(source)) {
      return full("关键边界或文件移除 " + source);
    }
    const matches = areas.filter(([, pattern]) => pattern.test(source));
    if (!matches.length) return full("共享层或未归类路径 " + source);
    for (const [name, , pattern] of matches) {
      if (reasons.has(name)) continue;
      const related = tests.filter(test => pattern.test(path.posix.basename(test)));
      if (!related.length) return full("缺少专项 " + name);
      for (const test of related) selected.add(test);
      reasons.add(name);
    }
    sources.push(file);
  }
  if (sources.length) {
    const core = new Set(sources.filter(file => turnCore.test(file.slice(4))));
    const index = getImports(tests, core.size > 0);
    const suites = new Set(tests);
    for (const file of sources) {
      const pending = new Set([file]);
      for (const source of pending) {
        for (const importer of index.get(source) ?? []) {
          if (suites.has(importer)) selected.add(importer);
          else if (core.has(file)) pending.add(importer);
        }
      }
    }
    reasons.add(core.size ? "直接导入及对话间接引用" : "直接导入");
    selected.add("tests/unit/architecture-boundaries.test.ts");
  }
  if (!selected.size) return full("无法确定影响范围");
  return { tests: [...selected].sort(), reason: [...reasons].join("、") };
}
