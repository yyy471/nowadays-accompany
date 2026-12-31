import { z } from "zod";
import { directPlayerClauses } from "./direct-player-clauses.js";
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
const denial = /不(?:太|怎么)?(?:喜欢|爱)|不喝|不想|不接受|反对|戒掉|不要|不得|不会|不能|不愿|不吃|不再|禁止|拒绝|反感|讨厌|避免|从不|害怕|忌讳|过敏|忌口|禁忌|不能碰|厌恶|never|dislike|hate/iu;
const sugarFree = /无糖|不加糖|糖.{0,8}(?:省了|省掉|免了|去掉)|不放糖/u;
const lessSugar = /少糖|半糖/u;
const choice = /加糖|照旧|改成|换成|喜欢|爱喝|爱吃|爱听|偏爱|偏好|想要|想喝|最爱|更爱|更想|更愿意|倾向|习惯|好感|希望|宁愿|愿意|还是选|选了|我(?:也|还)?(?:要|选|爱|想(?![你他她]))|来一|like|prefer|enjoy/iu;
const occurrence = /每次|总是|一直|经常|通常|一般都|我会|一起|always|usually/iu;
const waning = /(?<!不)腻[了啦]|没(?:有)?兴趣/u;
// 愿意为别人做某事，或希望别人去做，都不能单独证明自己对这件事的好恶。
const otherDirected = /(?:[替帮陪给让劝请带送为]|希望|建议)(?:你|他|她|对方|玩家|用户)/u;

// 仅仅问起或提到对象不算选择。反向表态仍可作为反证，让已有的偏好退出有效视图。
// 在非假设句内进一步按分句对齐主题，防止「我喜欢红茶，但我不喜欢咖啡」互相污染。
export function* preferenceStatements(content: string, topic: string, shared = false): Generator<string, undefined> {
  if (!preferenceKey(content).includes(topic)) return;
  const speech = shared ? directPlayerClauses(content) : undefined;
  const sentences = (speech?.speech ?? content).match(/[^。！？；\n.!?;]+[?？]?/gu) ?? [];
  for (const sentence of [...sentences].reverse()) {
    if (/[?？]|[吗么呢]\s*$|是否|是不是|听说|据说|如果|要是|假如|的话/u.test(sentence)) continue;
    const clauses = sentence.split(/[，,、]/u).map(c => c.trim()).filter(Boolean);
    for (let i = clauses.length - 1; i >= 0; i--) {
      const line = clauses[i]!;
      if (!preferenceKey(line).includes(topic)) continue;
      if (!speech) {
        if (choice.test(line) || occurrence.test(line) || denial.test(line) || sugarFree.test(line) || lessSugar.test(line)) yield line;
        continue;
      }
      // 共同经历还要分别有本人的选择。说起对方的喜好、转述或一道做过，都不足以代替它。
      if (!speech.clauses.includes(line) || /[：:]/u.test(line)) continue;
      const next = clauses[i + 1];
      // 话题前置时只接受紧邻、没有新宾语的表态，不能把下一件事的好恶串过来。
      if (next && speech.clauses.includes(next) &&
          /^(?:但|可是|不过)?我?(?:现在|最近|实在|已经|都|也|快|有点)*(?:不(?:太|怎么)?(?:爱|喜欢)|[^不]?腻|没(?:有)?兴趣)[了啦]?$/u.test(next)) {
        yield line + "，" + next;
        continue;
      }
      const cue = waning.exec(line) ?? denial.exec(line) ?? choice.exec(line) ?? sugarFree.exec(line) ?? lessSugar.exec(line);
      if (!cue || otherDirected.test(line)) continue;
      const speaker = line.slice(0, cue.index).match(/[你他她我咱]|对方|用户|玩家/gu)?.at(-1);
      if (!speaker || speaker === "我" || speaker === "咱") yield line;
    }
  }
}

export function preferenceSentence(content: string, topic: string, shared = false) {
  return preferenceStatements(content, topic, shared).next().value;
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
  if (waning.test(text)) return "waning";
  // 明确拒绝的是这款东西，不能把名称里的口味限定反当作继续偏爱的证据。
  if (denial.test(text)) return "avoid";
  if (sugarFree.test(text)) return "sugar_free";
  if (lessSugar.test(text)) return "less_sugar";
  return "prefer";
}

/** 当次选择可以影响本轮提示，只有明确改口才撤下以后的提示。 */
export function lastingPreferenceChange(line: string, shared: boolean) {
  return /以后|往后|改成|改为|不再|从今|从现在|现在|我(?:更|最|不)?(?:喜欢|爱|讨厌|偏好)|戒掉|省了/u.test(line) ||
    shared && (waning.test(line) || /不(?:太|怎么)?(?:爱|喜欢)/u.test(line));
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
