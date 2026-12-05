/**
 * 镜头尺度判定：把「日常 / 亲密 / 露骨」从模型即兴变成可复现的纯函数。
 *
 * 判定来源优先级：
 * 1. 用户在场景面板手改的 `relationshipAndTone.intimacyLevel`（若已存在）；
 * 2. 本镜头覆盖的句段正文与 `spatialRelations` 等账本文字的关键词计分；
 * 3. 都没有时判为 `daily`，不会悄悄升级到露骨档。
 *
 * 之所以要确定性判定：模板与规划规则按档位切换，如果交给模型即兴决定，
 * 同一段剧情两次重画可能落到不同档位，提示词结构随之变化，问题就不可复现了。
 */
import type { ShotTone } from "../domain/scene-image.js";

/** 直接说明性行为或性器官的强词，命中任意一个即判 `explicit`。 */
const EXPLICIT_TERMS = [
  "做爱", "性交", "交合", "操", "抽插", "抽送", "插入", "体内", "内射", "射精", "精液",
  "高潮", "阴部", "阴道", "小穴", "龟头", "乳尖", "乳头", "下体", "裂缝", "舔", "口交",
  "骑乘", "后入", "顶弄", "夹紧", "淫", "肉棒", "阴茎",
];

/** 亲密但不一定露骨的词，累计两条以上判 `intimate`。 */
const INTIMATE_TERMS = [
  "吻", "亲吻", "拥抱", "抱住", "怀里", "怀内", "抚摸", "摩挲", "蹭", "舔舐",
  "赤裸", "裸", "褪", "脱下", "解开", "呻吟", "喘息", "娇喘", "颤", "情欲",
  "欲望", "发情", "敏感", "耳根", "肌肤", "腿间", "腿心", "腰窝", "锁骨",
  "湿", "濡", "黏", "水光", "热潮", "脸红", "发烫",
];

export interface ShotToneInput {
  /** 本镜头覆盖的句段正文（已拼接或逐条）。 */
  text: readonly string[];
  /** 账本里的空间关系、语气、备注等补充文字。 */
  extra?: readonly string[];
  /** 账本或用户面板给出的显式档位；给了就不再做关键词判定。 */
  declared?: ShotTone | null | undefined;
}

function countHits(text: string, terms: readonly string[]): number {
  let hits = 0;
  for (const term of terms) {
    const index = text.indexOf(term);
    if (index >= 0) {
      hits += 1;
    }
  }
  return hits;
}

/** 关键词计分判定；只读文字，不调用模型，纯函数便于单测与回放。 */
export function classifyShotTone(input: ShotToneInput): ShotTone {
  if (input.declared === "explicit" || input.declared === "intimate" || input.declared === "daily") {
    return input.declared;
  }
  const body = [...input.text, ...(input.extra ?? [])].join("\n");
  if (body.trim().length === 0) {
    return "daily";
  }
  if (countHits(body, EXPLICIT_TERMS) > 0) {
    return "explicit";
  }
  if (countHits(body, INTIMATE_TERMS) >= 2) {
    return "intimate";
  }
  return "daily";
}

/** 两档合并时取更高的一档；用于「规划前预估」与「规划后复核」合并。 */
export function strongerShotTone(a: ShotTone, b: ShotTone): ShotTone {
  const rank: Record<ShotTone, number> = { daily: 0, intimate: 1, explicit: 2 };
  return rank[a] >= rank[b] ? a : b;
}

/** 露骨档才允许出现的解剖措辞；规划规则用它要求模型直述，不用委婉词。 */
export const VAGUE_ANATOMY_TERMS = ["腿心", "腿间", "那里", "私处一带", "下腹一带"];

/** 服装状态里不该出现的布料名词：出现即说明模型在复述整件版式，会挤占焦点。 */
export const GARMENT_NOUN_TERMS = [
  "裙摆", "下摆", "系带", "交叉系带", "衣领", "领口", "袖口", "罗纹", "褶皱裙", "裙长",
];
