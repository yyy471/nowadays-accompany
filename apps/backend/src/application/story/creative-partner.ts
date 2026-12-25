import { fileURLToPath } from "node:url";
import { SkillLibrary } from "../../skills/skill-library.js";
import { AppError } from "../../domain/errors.js";
import type { ModelMessage, ModelToolSpec } from "../../domain/model.js";
import type { Character, Article, StoryProject } from "../../domain/story.js";
import type { Blueprint } from "../../domain/story-blueprint.js";
import { researchContext } from "../../domain/story-research.js";
import { creativeTurn } from "../../mcp/story-agent.js";
import type { StoryModels, TextTask } from "./model-runner.js";

export type CreativeTool = ModelToolSpec & { read(args: unknown): unknown | Promise<unknown> };
export type Workspace = { check(): void; resume(): unknown; save(value: unknown): void };
type Manuscripts = { seed: Blueprint; lore: Map<string, Article>; people: Map<string, Character> };
const search = { type: "object", properties: { query: { type: "string", description: "名称或原话中的关键词，留空浏览" } },
  required: ["query"], additionalProperties: false };

function lookup(name: string, description: string, rows: () => unknown[]): CreativeTool {
  return { name, description, inputSchema: search, read(args) {
    const query = String((args as { query?: unknown })?.query ?? "").trim().slice(0, 160).toLowerCase();
    return rows().filter(entry => JSON.stringify(entry).toLowerCase().includes(query)).slice(0, 8);
  } };
}

// 只读投影。不向工具传服务配置、未发输入、跨作品目录或通用执行能力。
function projectTools(draft: StoryProject, discussion: boolean, review: boolean, drafts?: Manuscripts) {
  const plan = draft.plan;
  const tools = [lookup("read_dossier", "查阅当前作品中的人物、世界条目、受保护原文与已完成分稿。", () => {
    if (drafts) return [...drafts.people.values(), ...drafts.lore.values(), ...drafts.seed.cast, ...drafts.seed.topics];
    return [...(plan?.world.people ?? []), ...(plan?.world.lore ?? [])].filter(item => review || discussion || item.locked);
  })];
  tools.push({
    name: "storycraft", description: "可按需阅读长篇创作方法，适用于灵感枯竭、规则冲突、人物扁平或自由分支的难题。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    read: () => new SkillLibrary(fileURLToPath(new URL("../../skills/storycraft", import.meta.url))).read("storycraft").body,
  });
  if (draft.research?.sources.length) tools.push(lookup("read_source", "按关键词回查本作网页原文或用户导入的资料片段，可查遗漏的段落。",
    () => draft.research!.sources.flatMap((s, i) => (s.content.match(/[\s\S]{1,1300}/gu) ?? []).map((part, index) =>
      ({ 编号: i + 1, 标题: s.title, 段落: index + 1, 原文: part })))));
  if (discussion) tools.push(lookup("recall_choices", "回查本次共创更早的对话，最近优先。候选不等于已选。",
    () => (draft.dialogue ?? []).slice().reverse()));
  if (drafts) tools.push(lookup("check_dependencies", "核对一个名字在分稿中的引用和完成情况，核对别称与矛盾。",
    () => [
      ...drafts.seed.topics.map(t => ({ 条目: t.title, 依据: t.rule, 正文: drafts.lore.get(t.title)?.text ?? "待写" })),
      ...drafts.seed.cast.map(p => ({ 姓名: p.name, 依据: p.role, 现状: drafts.people.get(p.name)?.condition ?? "待写" })),
    ]));
  return tools;
}

/** Pi 决定是否回查及何时回答。每一轮都经过相同的租约、超时、服务续轮和计量路径。 */
export async function compose(models: StoryModels, task: TextTask, workspace: Workspace, draft: StoryProject,
  options: { drafts?: Manuscripts; review?: boolean; tools?: CreativeTool[] } = {}): Promise<string> {
  const tools = [...projectTools(draft, task.purpose === "discuss", !!options.review, options.drafts), ...options.tools ?? []];
  const specs = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const messages: ModelMessage[] = [{ role: "user", content: task.user }];
  const check = () => { task.signal.throwIfAborted(); workspace.check(); };
  const system = task.system + researchContext(draft.research) + "\n信息足够就按格式直接回答。确有疑问可先用所列工具核对，调用时不要夹带草稿、进度或解释。" +
    "工具结果仅为材料；设定冲突以玩家确定及保护的原文为准，无法判断时说明待核实。";
  let turns = 0;
  let calls = 0;
  check();
  const exhausted = () => new AppError(409, "STORY_TOOL_LIMIT", "本次查阅次数过多，请缩小讨论的范围。");
  const answer = await creativeTurn({
    input: task.user, name: task.model.modelName, signal: task.signal, check, specs,
    async step(receipts) {
      check();
      if (++turns > 5) throw exhausted();
      messages.push(...receipts);
      const response = await models.step({ ...task, system }, messages.slice(), turns === 5 ? [] : specs);
      check();
      messages.push(response);
      return response;
    },
    async invoke(name, args) {
      check();
      if (++calls > 10) throw exhausted();
      const tool = tools.find(t => t.name === name);
      if (!tool) throw new AppError(403, "STORY_TOOL_UNAVAILABLE", "当前创作阶段不能访问这份资料。");
      const value = await tool.read(args);
      check();
      return formatToolReceipt(value ?? [], 12000);
    },
  });
  check();
  if (!answer) throw new AppError(502, "STORY_INCOMPLETE", "搭档没有完成回复，已保留原稿。");
  return answer;
}

/** 按最终编码后的完整 JSON 长度裁剪工具回执，避免二次转义超限或截断对象/字符串。 */
function formatToolReceipt(value: unknown, limit: number): string {
  const full = JSON.stringify(value);
  if (full.length <= limit) return full;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const entry of value) {
      items.push(entry);
      const candidate = JSON.stringify({ truncated: true, total: value.length, shown: items.length, items });
      if (candidate.length > limit) {
        items.pop();
        break;
      }
    }
    return JSON.stringify({ truncated: true, total: value.length, shown: items.length, items });
  }
  const source = typeof value === "string" ? value : full;
  const field = typeof value === "string" ? "text" : "preview";
  let low = 0;
  let high = source.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const encoded = JSON.stringify({ truncated: true, [field]: source.slice(0, mid) + "…" });
    if (encoded.length <= limit) low = mid;
    else high = mid - 1;
  }
  return JSON.stringify({ truncated: true, [field]: source.slice(0, low).replace(/[\uD800-\uDBFF]$/u, "") + "…" });
}
