import { z } from "zod";
import { PLAYER_ID } from "./experience-reference.js";

export const preferenceProposalSchema = z.object({
  subjectId: z.string().trim().min(1).max(96),
  canonicalKey: z.string().trim().min(1).max(120),
  description: z.string().trim().min(2).max(240),
  confidence: z.number().min(0).max(1),
  sourceEvidenceIds: z.array(z.uuid()).min(1).max(24),
}).strict();

export type PreferenceProposal = z.infer<typeof preferenceProposalSchema>;
export interface LearnedPreference {
  preferenceId: string;
  roleId: string;
  subjectId: string;
  canonicalKey: string;
  description: string;
  scopeKey: string;
  sourceEvidenceIds: readonly string[];
  confidence: number;
  status: "candidate" | "active" | "locked" | "deleted";
  revision: number;
  updatedAt: string;
}
export interface PreferenceSuppression {
  suppressionId: string;
  roleId: string;
  canonicalKey: string;
  scopeKey: string;
  evidenceFingerprint: string;
  createdAt: string;
}

export function preferenceSubject(subject: string, roleId: string) {
  if (subject === roleId) return roleId;
  switch (subject.normalize("NFKC").trim().toLowerCase()) {
    case "self": case "role": case "角色": return roleId;
    case "player": case "user": case "用户": return PLAYER_ID;
    case "shared": case "both": case "双方": return "shared";
    default: return undefined;
  }
}

/** 只使用稳定的属性与对象，不将显示文案、置信度或模型任务号纳入身份。 */
export function preferenceKey(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}\p{Cf}]+/gu, "");
}
export function preferenceTopic(key: string) {
  return preferenceKey(key.split(/[:：/]/u).at(-1)!);
}

export function suppressionKey(subjectId: string, canonicalKey: string) {
  return JSON.stringify([subjectId, preferenceKey(canonicalKey)]);
}

export interface InteractionSource {
  evidenceId: string;
  sourceId: string;
  content: string;
  actorId: string;
  occurredAt: string;
  storyTime?: string;
  localDate: string;
  eventId: string | null;
  scopeKey: string;
}

export function independentSources(sources: readonly InteractionSource[]) {
  const originals = new Set(sources.map(item => item.sourceId));
  const days = new Set(sources.map(item => item.localDate));
  const events = new Set(sources.map(item => item.eventId).filter(Boolean));
  return originals.size >= 3 && (days.size >= 2 || events.size >= 3);
}

// 原稿是一道只读否决门。按句核对同一对象的肯否，不能凭模型给出的“无冲突”跳过。
const denial = /不喜欢|不爱|不喝|不想|不接受|反对|戒掉|不要|不得|不会|不能|不愿|不吃|不再|禁止|拒绝|反感|讨厌|避免|从不|害怕|忌讳|厌恶|never|dislike|hate/iu;

// 仅仅问起或提到对象不算选择。反向表态仍可作为反证，让已有的偏好退出有效视图。
export function expressesPreference(content: string, topic: string) {
  const choice = /喜欢|爱喝|爱吃|爱听|偏爱|偏好|想要|想喝|最爱|更爱|更想|更愿意|倾向|习惯|每次|总是|一直|经常|通常|一般都|好感|希望|宁愿|愿意|还是选|选了|我要|我选|来一|我爱|我想|我会|一起|like|prefer|enjoy|always|usually/iu;
  return content.split(/[。！；\n.!;]/u).some(sentence =>
    preferenceKey(sentence).includes(topic) && !/[?？]|[吗么呢]\s*$|是否|是不是|听说|据说|如果/u.test(sentence)
    && (choice.test(sentence) || denial.test(sentence)));
}

export function preferenceConflicts(description: string, topic: string, text: string) {
  const negative = denial.test(description);
  return text.split(/[。！？；\n.!?;]/u).some(sentence =>
    preferenceKey(sentence).includes(topic) && denial.test(sentence) !== negative);
}
