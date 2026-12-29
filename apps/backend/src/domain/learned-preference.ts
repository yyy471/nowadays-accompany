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
const denial = /无糖|不加糖|少糖|糖.{0,8}(?:省了|省掉|免了|去掉)|不放糖|不喜欢|不爱|不喝|不想|不接受|反对|戒掉|不要|不得|不会|不能|不愿|不吃|不再|禁止|拒绝|反感|讨厌|避免|从不|害怕|忌讳|过敏|忌口|禁忌|不能碰|厌恶|never|dislike|hate/iu;

// 仅仅问起或提到对象不算选择。反向表态仍可作为反证，让已有的偏好退出有效视图。
// 在非假设句内进一步按分句对齐主题，防止「我喜欢红茶，但我不喜欢咖啡」互相污染。
export function preferenceSentence(content: string, topic: string) {
  const choice = /加糖|照旧|改成|换成|喜欢|爱喝|爱吃|爱听|偏爱|偏好|想要|想喝|最爱|更爱|更想|更愿意|倾向|习惯|每次|总是|一直|经常|通常|一般都|好感|希望|宁愿|愿意|还是选|选了|我要|我选|来一|我爱|我想|我会|一起|like|prefer|enjoy|always|usually/iu;
  const sentences = content.match(/[^。！？；\n.!?;]+[?？]?/gu) ?? [];
  for (const sentence of [...sentences].reverse()) {
    if (/[?？]|[吗么呢]\s*$|是否|是不是|听说|据说|如果|要是|假如|的话/u.test(sentence)) continue;
    const clauses = sentence.split(/[，,、]/u).map(c => c.trim()).filter(Boolean);
    const clause = [...clauses].reverse().find(c => preferenceKey(c).includes(topic) && (choice.test(c) || denial.test(c)));
    if (clause) return clause;
    if (preferenceKey(sentence).includes(topic) && clauses.length === 1 && (choice.test(sentence) || denial.test(sentence))) return sentence;
  }
  return undefined;
}

export function expressesPreference(content: string, topic: string) {
  return preferenceSentence(content, topic) !== undefined;
}

export function preferenceConflicts(description: string, topic: string, text: string) {
  const negative = preferenceValue(preferenceSentence(description, topic) ?? description);
  return text.split(/[。！？；，、\n.!?;,]/u).some(clause =>
    preferenceKey(clause).includes(topic) && preferenceValue(clause) !== negative);
}

export function preferenceValue(text:string) {
  if (/无糖|不加糖|糖.{0,8}(?:省了|省掉|免了|去掉)|不放糖/u.test(text)) return "sugar_free";
  if (/少糖|半糖/u.test(text)) return "less_sugar";
  return denial.test(text) ? "avoid" : "prefer";
}

/** 角色卡只能限定本人。只读作者明确写下的稳定约束，忽略示例对白、用户资料与附带世界书。 */
export class PreferenceAuthorityProjection {
  private readonly constraints:string;
  constructor(text:string,payload:Record<string,unknown>) {
    const core=(payload.data ?? payload) as Record<string,unknown>;
    const parts=[text,core.personality,core.description,core.profile].filter((v):v is string=>typeof v==="string");
    this.constraints=parts.flatMap(part=>part.split(/示例|例句|对白|世界书|用户资料|<START>|mes_example/iu,1)[0]!
      .split(/[。！？；\n]/u)).flatMap(sentence=>
        /听说|据说|可能|假如|如果|要是|的话/u.test(sentence) ? [] : sentence.split(/[，,、]/u)
      ).filter(c=>!/[“”：:]|用户|玩家|对方|别人|别人家|朋友|同伴|同事|家人|父母|哥哥|姐姐|妹妹|弟弟/u.test(c) &&
        /从不|绝不|禁止|拒绝|过敏|忌口|禁忌|一向|只喝|只吃|必须|不能|固定|永远|坚决|始终/u.test(c)).join("\n");
  }
  veto(p: Pick<LearnedPreference,"subjectId"|"canonicalKey"|"description"|"roleId">) {
    return (p.subjectId===p.roleId || p.subjectId==="shared") &&
      preferenceConflicts(p.description,preferenceTopic(p.canonicalKey),this.constraints);
  }
}
