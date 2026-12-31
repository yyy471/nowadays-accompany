import { conditionalSentences, directPlayerClauses } from "./direct-player-clauses.js";
import { isPhoneStageParenthetical } from "./dialogue-markup.js";
import type { ExperienceReference } from "./experience-reference.js";
import { containsReportedSpeech, ROOM_SPEECH_MARKER, segmentMessage } from "./message-segments.js";
import { actionSpeechSource, scanPlayerInput } from "./player-input.js";

export const episodeKinds = ["shared_ritual", "communication_pattern", "boundary_adjustment", "trust_change",
  "misunderstanding", "repair", "shared_meaning"] as const;
export type EpisodeKind = typeof episodeKinds[number];
export type EpisodeStatus = "candidate" | "active" | "superseded" | "disputed" | "revoked";
export interface RelationshipEpisode {
  id: string; episodeId: string; revision: number; theme: string; kind: EpisodeKind; status: EpisodeStatus;
  before: string; change: string; guidance: string; scope: string; timeline: string; validFrom: string;
}

// 只用双方共同参与的模式作软提示，不推断亲密程度，也不替玩家表态。
export const patterns: Record<EpisodeKind, { match: RegExp; guidance: string }> = {
  // 只回顾双方说过的用语，不为今天的相处方式预设建议。
  shared_ritual: { match: /晚安|早安|睡前故事|照老规矩/u, guidance: "" },
  communication_pattern: { match: /慢慢说|先听我说|先听你说|听你说完|先听再说|先安静|缓一缓|别急着问|慢慢聊/u, guidance: "给对方把话说完的时间，再看是否需要回应。" },
  boundary_adjustment: { match: /别再问|不想谈|不再追问|不追问|不想说|先不提/u, guidance: "尊重对方选择不展开的部分，等对方愿意再听。" },
  trust_change: { match: /愿意相信|谢谢你信任|愿意告诉你|信任你/u, guidance: "珍惜对方主动说出的部分，不推断额外授权。" },
  misunderstanding: { match: /误会|理解错|会错意/u, guidance: "先确认彼此理解，别替对方断定心意。" },
  repair: { match: /说开|和好|原谅|谅解|没关系|道歉|对不起|抱歉|澄清/u, guidance: "各自的表态只代表当时，别替对方认定现在的心意。" },
  shared_meaning: { match: /我们的暗号|我们俩的暗号|共同的记号|对我们来说/u, guidance: "只有在双方说过的语境里才沿用这个特殊含义。" },
};

// “提到了”和“本人确认了”分开。只有能独立成立的本人陈述才作正证，不能从长句里截出一句同意。
const admitted = /^(?:这次|那次|当时)?是?我(?:当时|刚才|之前|确实)?(?:误会|理解错|会错意)(?:了你|你了|了|你)$/u;
const clarified = /^(?:这(?:场|个|次)?)?误会(?:也|已经|终于)?(?:解开|澄清|说开)了$/u;
const reconciled = /^(?:我们俩?|咱俩|咱们|你我)(?:也|都|已经|终于)?(?:说开|和好)了$/u;
const accepted = /^我(?:也|已经)?(?:(?:原谅|谅解)了?你|接受了?你的道歉)了?$/u;
const resolutionMention = /原谅|谅解|和好|说开|误会.{0,8}解开|澄清|接受.{0,3}道歉/u;
const withdrawal = /^(?:我收回(?:我)?刚(?:才|刚)(?:说的|的)?(?:那句)?话|(?:我)?刚(?:才|刚)(?:说的|的)?那?句?话不算了?)$/u;
type Channel = "scene" | "phone";

/** 多人旁听不证明彼此在对话。点名取自原件当时封存的 addressedTo，不能拿现在的在场者推测。 */
export function addressedToPartner(ref: ExperienceReference, roleId: string) {
  if (ref.scope.kind !== "room") return true;
  const partner = ref.actorId === "player" ? roleId : "player";
  return ref.recipientIds.length ? ref.recipientIds.length === 1 && ref.recipientIds[0] === partner :
    ref.witnessIds.every(id => id === "player" || id === roleId);
}

/** 动作保留为引语归属的上下文，不能剥掉“转述、假设”再把里面的话当表态。 */
export function repairSpeech(text: string, channel: Channel = "scene") {
  if (/除非|倘若|若是|假使|倘使|(?:^|[，,、\s])若|假装|演练|排练|模仿|朗读/u.test(text)) return "";
  const parts = scanPlayerInput(text);
  // 手机仅剥离确定的舞台动作。含语义括注的短信可保留明确的否认或撤回，不能截取肯定的半句。
  const note = (p: typeof parts[number]) => channel === "phone" && p.kind === "action" &&
    p.marked && !isPhoneStageParenthetical(p.text);
  if (channel === "phone" && parts.some(p => p.kind === "thought" || p.kind === "scene")) return "";
  if (parts.some(p => p.kind === "action" && (actionSpeechSource(p.text) === "uncertain" ||
    /转述|复述|代读|念出|如果|假如/u.test(p.text) ||
    !note(p) && /玩笑|反话|收回.*(?:话|句|承诺)|不算/u.test(p.text)))) return "";
  if (containsReportedSpeech(text) && !parts.some(p => p.kind === "speech" && p.marked)) return "";
  const normalized = parts.map(p => note(p) ? "，" + p.text + "，" : p.kind !== "speech" ? "*" + p.text + "*" :
    p.marked ? "“" + p.text + "”" : p.text).join("");
  const spoken = segmentMessage(text, channel === "phone" ? "phone" : ROOM_SPEECH_MARKER.test(text) ? "story" : "chat")
    .filter(p => p.kind === "speech" && !p.otherSpeaker).map(p => p.text).join("\n");
  const direct = directPlayerClauses(normalized);
  const qualified = conditionalSentences(direct.speech);
  // 不从带条件的同一句提取肯定表态。先前明确说出的拒绝和撤回仍能阻止旧结论复活。
  const clauses = direct.clauses.flatMap(s => s.split(/(?<=[?？])/u))
    .filter(s => spoken.includes(s) && (!qualified.some(line => line.includes(s)) || disputesClause(s) || withdrawal.test(s)));
  return (parts.some(note) ? clauses.filter(s => withdrawal.test(s) || resolutionMention.test(s) && disputesClause(s)) : clauses).join("。");
}

export function withdrawsPreviousSpeech(text: string, channel?: Channel) {
  return /收回|不算/u.test(text) && repairSpeech(text, channel).split("。").some(s => withdrawal.test(s.trim()));
}

function disputesClause(s: string) {
  if (/[他她“”「」『』"：:？?]/u.test(s)) return false;
  if (/^(?:我|刚才|之前|这句话)/u.test(s) && /收回|不算/u.test(s)) return true;
  if (/^我(?:和|跟)(?!你)/u.test(s) || /(?:原谅|谅解)(?!了?你|了?$)./u.test(s)) return false;
  if (!resolutionMention.test(s)) return false;
  return /^(?:但|可是|其实)?(?:(?:[这那]件事)?(?:我们?|咱俩|咱们|这(?:场|个|次)?误会).{0,6}|(?:还|仍|并)?)(?:不|没|未|无法)|^(?:你)?(?:别|不要)以为(?:.{0,8})我(?:已经)?(?:原谅|谅解|接受)/u.test(s);
}

export function disputesRepair(text: string, channel?: Channel) {
  if (!resolutionMention.test(text)) return false;
  const speech = repairSpeech(text, channel);
  return resolutionMention.test(speech) && speech.split("。").some(s => disputesClause(s.trim()));
}

/** 承认自己误解过对方，与接受对方的解释是两份证据。单纯道歉或一句“没关系”都不足以定论。 */
export function repairStatement(content: string, factual: readonly string[]) {
  if (disputesRepair(content) || withdrawsPreviousSpeech(content) ||
    /[“”「」『』"：:]|(?:说|讲|转述|表示)(?:过|了)?[，,]/u.test(repairSpeech(content))) return;
  const direct = factual.flatMap(s => s.split(/[，,。！!；;\n]/u)).map(s => s.trim());
  const resolved = new Set(direct.filter(s => clarified.test(s) || reconciled.test(s) || accepted.test(s)));
  // 若同条消息还有无法归属的修复说法，不从前半句挑出肯定、丢掉后面的限定或改口。
  const spoken = repairSpeech(content).split("。");
  if (spoken.some(s => resolutionMention.test(s) && !resolved.has(s.trim()))) return;
  const misunderstanding = direct.some(s => admitted.test(s) || clarified.test(s));
  const reply = [...resolved].at(-1);
  if (!misunderstanding && !reply) return;
  let position = !reply ? "承认自己理解有误" : accepted.test(reply) ?
    (reply.includes("道歉") ? "表示接受道歉" : "表示谅解") : (reply.includes("和好") ? "认为已经和好" : "认为已经说开");
  // 同一人接受道歉后还可能补充自己的保留。只引本人核验过的完整分句，放不下时不截取前半句作结论。
  if (reply && spoken.length > 1) {
    const words = spoken.map(s => JSON.stringify(s)).join("、");
    position = words.length <= 60 ? "说过" + words : "谈过这件事，具体态度以原话为准";
  }
  return { misunderstanding, resolution: !!reply, position };
}
