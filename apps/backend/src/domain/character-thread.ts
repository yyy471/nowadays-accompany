import { z } from "zod";
import { adjacentTopicAnchors } from "./memory-query-tokens.js";

export const threadProposalSchema = z.object({
  kind: z.enum(["promise", "open_loop", "personal_wish", "concern"]),
  subjectIds: z.array(z.string().trim().min(1).max(96)).min(1).max(8),
  description: z.string().trim().min(2).max(240),
  sourceEvidenceIds: z.array(z.uuid()).min(1).max(12),
  salience: z.number().min(0).max(1),
  storyDeadline: z.string().trim().min(1).max(80).optional(),
  transient: z.boolean().optional(),
}).strict();

export const threadChangeSchema = z.object({
  threadId: z.uuid(), expectedRevision: z.number().int().positive(),
  status: z.enum(["resolved", "drifted", "abandoned"]),
  evidenceId: z.uuid(), reason: z.string().trim().min(2).max(240),
}).strict();

export type ThreadProposal = z.infer<typeof threadProposalSchema>;
export type ThreadChange = z.infer<typeof threadChangeSchema>;
export type CharacterThreadKind = ThreadProposal["kind"];
export type CharacterThreadStatus = "candidate" | "active" | "resolved" | "drifted" | "cooled_off" | "abandoned" | "revoked";

export interface CharacterThread {
  threadId: string;
  roleId: string;
  kind: CharacterThreadKind;
  scopeKey: string;
  topicKey?: string;
  timeDomain?: "real_utc" | "story";
  timelineKey?: string;
  eventAt?: string;
  lastConfirmedAt?: string;
  subjectIds: readonly string[];
  description: string;
  sourceEvidenceIds: readonly string[];
  status: CharacterThreadStatus;
  salience: number;
  occurredAt: string;
  storyDeadline?: string;
  nextEligibleAt?: string;
  expiresAt?: string;
  halfLifeHours?: number;
  lastRaisedAt?: string;
  ignoredCount: number;
  revision: number;
}

// 内容、主体与叙事期限相同的再次表态只补原件，不因标点或主体顺序不同创建第二条催促。
export function threadIdentity(value: ThreadProposal | CharacterThread) {
  const description = value.description.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").replace(/[。.!！]+$/u, "");
  return JSON.stringify([value.kind, [...new Set(value.subjectIds)].sort(), description, value.storyDeadline ?? null]);
}

const hour = 3_600_000;

/** 有效期从原件的现实发生时间算，剧情期限只作为叙事信息展示。 */
export function threadLifetime(proposal: ThreadProposal, occurredAt: string, sources: readonly string[] = []) {
  if (proposal.kind === "promise") return {};
  const short = proposal.transient || proposal.kind === "concern" ||
    [proposal.description, ...sources].some(text =>
      /头疼|头痛|胃痛|生病|不舒服|难受|发烧|感冒|肚子疼|难过|生气|情绪|疲惫|失眠|焦虑|心烦|低落/u.test(text));
  return short ? { expiresAt: new Date(Date.parse(occurredAt) + 24 * hour).toISOString(), halfLifeHours: 8 }
    : { halfLifeHours: proposal.kind === "personal_wish" ? 336 : 168 };
}

export function threadWeight(thread: CharacterThread, now: string): number {
  const time = Date.parse(now);
  if (!["active", "cooled_off"].includes(thread.status) ||
    thread.nextEligibleAt && Date.parse(thread.nextEligibleAt) > time ||
    thread.expiresAt && Date.parse(thread.expiresAt) <= time) return 0;
  const age = Math.max(0, time - Date.parse(thread.occurredAt)) / hour;
  const decay = thread.halfLifeHours ? 2 ** (-age / thread.halfLifeHours) : 1;
  return thread.salience * decay * 0.35 ** Math.min(thread.ignoredCount, 4);
}

export function nextThreadReview(now: string, ignored: number) {
  return new Date(Date.parse(now) + hour * Math.min(168, 6 * 2 ** Math.min(ignored, 5))).toISOString();
}

// 只有人称、日程、常见寒暄/时段/节日词或承诺动词重合时，不足以认领具体话题，更不能核销另一件约定或绕过寒暄冷却（Codex M10-2）。
const genericWords = new Set([
  "喜欢", "想要", "答应", "承诺", "约定", "说好", "约好", "兑现", "一起", "完成", "取消", "记得",
  "自己", "对方", "本人", "大家", "提醒", "myself", "yourself",
  "回来", "回家", "到家", "下班", "放学", "早安", "晚安", "起床", "睡醒",
  "早上", "上午", "中午", "下午", "晚上", "今晚", "明早", "你好", "您好", "哈喽",
  "周末", "假期", "新年", "春节", "元旦", "中秋", "国庆", "圣诞", "节日", "过年", "愉快", "快乐",
]);

/** 话题匹配与事件关联都不能凭一个通用动词、称呼或时段认领旧事。 */
export function specificTopicAnchors(text: string) {
  return [...adjacentTopicAnchors(text)].filter(term => !genericWords.has(term));
}

export function threadMatches(description: string, query: string): boolean {
  const canonical = (text:string) => text.normalize("NFKC").toLowerCase().replaceAll("头痛","头疼")
    .replaceAll("胃痛","胃疼").replaceAll("发热","发烧").replaceAll("不舒服","身体不适");
  const text = canonical(description);
  return specificTopicAnchors(canonical(query)).some(token => text.includes(token));
}

/** 疑问、否定和假设均不足以核销承诺。要求同一句原话同时点明对象和变化。 */
export function confirmsPromiseChange(description: string, content: string, status: ThreadChange["status"]) {
  if (status === "drifted") return false;
  const explicit = status === "abandoned" ? /取消|作废|不必|不用|算了|放弃|做不到|不再|撤销|解除/u
    : /完成了|已(?:经)?.{0,10}(?:完成|交付|带来|送到|做好|办妥|归还|兑现)|做好了|兑现了|办妥了|交了|收到了|还了|带来了/u;
  return content.split(/[。！；\n.!;]+/u).some(sentence =>
    !/[?？]|吗|是否|如果|要是|假如|的话|我不是说|还没|没能|未能|尚未|没有|没做|不曾|并未|不能取消|不要取消|没取消|别取消/u.test(sentence)
    && explicit.test(sentence) && threadMatches(description, sentence));
}
