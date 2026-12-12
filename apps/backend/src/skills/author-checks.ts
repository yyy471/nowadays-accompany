import { parse } from "yaml";
import { z } from "zod";
import { AppError } from "../domain/errors.js";
import { stageTransitionRuleSchema, type StageCardItem } from "../domain/stage-card.js";
import { parseSimpleFrontmatter } from "../application/role/role-card-importer.js";
import { isDeepStrictEqual } from "node:util";

export const types = ["关系发展", "剧情推进", "成长变化", "身份与秘密", "环境与状态", "日常陪伴", "混合发展"] as const;
export type Phase = "early" | "breakthrough" | "settled";
const header = z.strictObject({
  stageId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
  order: z.number().int().positive(),
  title: z.string().trim().min(1),
  pov: z.enum(["auto", "first_person", "third_person"]).optional(),
  transitions: z.array(stageTransitionRuleSchema.strict()),
});

export function issue(code: string, file: string, message: string, line?: number): never {
  throw new AppError(400, code, file + (line ? ":" + line : "") + " " + message, { file, line });
}

/** 与实际导入器交叉检查，拒绝简化文件头不能原样表示的 YAML。 */
export function checkHeader(file: string, text: string) {
  const raw = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
  if (!raw) issue("MATERIAL_HEADER_REQUIRED", file, "需要完整的阶段文件头");
  const declared = header.parse(parse(raw));
  const { body, ...read } = parseSimpleFrontmatter(text);
  if (!isDeepStrictEqual(read, declared)) issue("MATERIAL_HEADER_LOSS", file, "文件头回读不一致，请使用模板中的单行字段");
  if ((body.match(/^#\s/gm) ?? []).length !== 1) issue("MATERIAL_STAGE_TITLE", file, "每份文件仅写一张阶段卡和一个一级标题");
  return { body, ...declared };
}

const headings = ["角色参数与感官锚点", "行为决策树（IF-THEN）", "输出格式、双轨约束与阶段门控", "交互节奏与收束规则", "对话示例"];
const gates = ["物理距离与肢体权限", "模型主动交互抓手", "阶段升级触发器（显式可判定的原子事件）", "阶段防 OOC 护栏"];
// 词表直接来自随包原文，避免维护第二份易漂移的黑名单。
function rules(source: string, name: string) {
  const line = source.split(/\r?\n/).find(item => item.startsWith("- **" + name + "**"));
  if (!line) throw new Error("RELATIONSHIP_SOURCE_INVALID");
  return line.split(String.fromCharCode(96)).filter((_, i) => i % 2 === 1).map(group =>
    group.split("、").map(word => word.replace(/（含.*?）/gu, "")));
}

export function checkRelationship(stage: StageCardItem, text: string, phase: Phase, source: string, group: boolean, offset: number) {
  const file = "stages/" + stage.stageId + ".md";
  const parts = [...text.matchAll(/^##\s+(.+)$/gm)];
  const lineOf = (fragment: string) => offset + text.slice(0, Math.max(0, text.indexOf(fragment))).split("\n").length;
  const findings: { line: number; message: string }[] = [];
  const fail = (message: string, at: string) => findings.push({ line: lineOf(at), message });
  if (parts.length !== 5 || headings.some((h, i) => parts[i]?.[1]?.trim() !== (i + 1) + ". " + h))
    issue("MATERIAL_SECTIONS", file, "请按原稿顺序写齐五节");
  const sections = parts.map((match, i) => text.slice(match.index! + match[0].length, parts[i + 1]?.index).trim());
  for (const [index, part] of sections.entries()) if (!part) fail("章节缺少内容", parts[index]![0]);
  for (const key of gates) {
    const label = "【" + key + "】";
    if (sections[2]!.split(label).length !== 2) {
      fail("第 3 节缺少或重复门控 " + key, parts[2]![0]);
      continue;
    }
    if (key !== gates[2] && !stage.boundary?.includes(label)) fail("门控请使用模板中的加粗列表", label);
    if (!sections[2]!.split(label)[1]?.replace(/^\*{0,2}[：:]\s*/u, "").split(/\n\s*[-*]\s+\*\*/u)[0]?.trim())
      fail("门控缺少内容", label);
  }
  if (stage.style?.includes(gates[2]!) || !stage.boundary || (!stage.terminalNote && !stage.transitions.length))
    fail("请按模板标记第 3 节门控和流转", parts[2]![0]);
  if (group && (!sections[0]!.includes("实名互认") || !["独处", "单聊", "多人同场"].every(k => sections[1]!.includes(k)) ||
      !sections[2]!.includes("代写他人"))) fail("请补齐群聊的实名互认、三态分流与代写边界", parts[0]![0]);
  if (phase !== "early" && !/^(?:[-*#\s]*)【日常与亲密分流规则】/u.test(sections[1]!))
    fail("第 2 节应置顶日常与亲密分流规则", parts[1]![0]);
  for (const line of sections.slice(0, 4).join("\n").split("\n"))
    if (line.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, "").includes("你")) fail("指令区引号外用 {{user}}", line);
  const forbidden = ["禁用“哑”字", "禁用生硬细碎部位词", "禁用 AI 量化虚词与比喻套话", "禁用躯体失能词"]
    .flatMap(name => rules(source, name)[0]!);
  const terms = rules(source, "亲密旁白精准词库");
  if (phase === "early") forbidden.push(...terms[2]!, ...terms[3]!);
  for (const word of forbidden) {
    const found = word.includes("…") ? text.match(/既不[^\n。]*也不/u)?.[0] : text.includes(word) ? word : null;
    if (found) fail("原稿禁词或句式 " + word, found);
  }
  const sample = sections[4]!;
  if (/…|\.{3}/u.test(sample)) fail("示例中不能出现省略号", sample);
  const expected = phase === "early" ? [4, 0] : phase === "breakthrough" ? [3, 3] : [4, 2];
  const daily = stage.examples.filter(ex => /日常|拉扯/u.test(ex.category ?? "")).length;
  const intimate = stage.examples.filter(ex => /亲密/u.test(ex.category ?? "")).length;
  if (daily !== expected[0] || intimate !== expected[1] || daily + intimate !== stage.examples.length)
    fail("示例分组应为日常 " + expected[0] + " 条、亲密 " + expected[1] + " 条", sample);
  let questions = 0;
  for (const [index, ex] of stage.examples.entries()) {
    const answers = ex.turns?.filter(t => t.speaker === "assistant").map(t => t.content) ?? [ex.assistant];
    if (!answers.length) fail("示例缺少角色回复", sample);
    for (const answer of answers) {
      const beats = [...answer.matchAll(/\*([^*]+)\*\s*“([^”]+)”/gu)];
      if (!beats.length || answer.replace(/\*([^*]+)\*\s*“([^”]+)”/gu, "").trim())
        fail("示例 " + (index + 1) + " 请按一段动作一句话成对书写", answer);
      for (const beat of beats) {
        if (/[；;]|——|好不好？|[。！？!?].+/u.test(beat[2]!.trim())) fail("示例台词句数或标点不合规", beat[0]);
        if (phase !== "early" && [...terms[1]!, ...terms[2]!].some(w => beat[1]!.includes(w))) fail("旁白用词不符合本阶段词表", beat[0]);
      }
    }
    if (/？\s*”\s*$/u.test(answers.at(-1)!)) questions++;
  }
  const ratio = questions / stage.examples.length;
  if (ratio < 0.2 || ratio > 0.4) fail("问号结尾比例须为 20%～40%，当前 " + questions + "/" + stage.examples.length, sample);
  if (findings.length) {
    const { line, message } = findings[0]!;
    throw new AppError(400, "MATERIAL_RELATIONSHIP_INVALID", file + ":" + line + " " + message,
      { file, line, issues: findings.slice(0, 40), total: findings.length });
  }
}
