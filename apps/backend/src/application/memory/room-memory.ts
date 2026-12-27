import type Database from "better-sqlite3";
import { boundedDialogueExcerpt, projectDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { PLAYER_ID, roomExperienceLabel } from "../../domain/experience-reference.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { recallTopics } from "../../domain/memory-query-tokens.js";
import { directRapport, directRoomNames, directRoomQuotes } from "../../storage/memory/room-memory-store.js";

/** 只给这位演员的语气参考。没有私聊原话、偏好文案或基于当前话题探测私聊的入口。 */
export function roomRapportHint(db: Database.Database, roleId: string, audience: ExperienceAudience, channel: "scene" | "phone") {
  if (audience.scope.kind !== "room" || audience.actorId !== roleId ||
      !audience.presentIds.includes(roleId) || !audience.presentIds.includes(PLAYER_ID)) return;
  const rapport = directRapport(db, roleId, channel);
  if (!rapport) return;
  const opening = rapport.repeated ? "和玩家接话可以沿用惯常的节奏。" : "和玩家已有过交流，不必重新自我介绍。";
  const pace = rapport.brief ? "你平时回应简短，这次也可以几句接住。" : "";
  return opening + pace + "依当前关系和在场的人把握分寸，独处时的私称留给两个人。";
}

const roomMarker = /手机群|群聊|群里|群中|群消息|群内|群组|群(?=[，,。！？?!\s])|线下聚会/u;
const sceneMarker = /同场|见面时|当面|线下/u;
const recall = /记不记得|记得|还记|回想|那次|当时|上回|上次|刚才|刚刚|之前|方才|那天|原话|说过|聊过|提过|约好|说好|怎么说|说了什么|说了啥|聊了什么|聊了啥|发了什么|发了啥/u;
const openQuestion = /(?:说|讲|发|聊|提|问|答|回|商量|约|定|发生)[过了的些到是着都点那一几句条]{0,5}(?:什么|哪|啥)|(?:怎么|如何)(?:说|答|回|商量|约|定)|(?:最后|刚才|上次)的?(?:那|一)?(?:条|句|消息|发言)/u;
const generic = /^(?:刚才|方才|手机|群里|群中|群内|群聊|消息|原话|大家|发言|有没有|同场|当面|我们|咱们|几个|说了|上回|上次|最后|说什么|怎么说)$/u;
const speaker = { self: "你", player: "玩家", peer: "同伴", narrator: "旁白" };

function conversationalLead(text: string) {
  return !text.replace(/还记得|记不记得|记得|请问|刚才|刚刚|方才|最近|上回|上次|那次|那天|当时|之前|今天|昨天|昨晚|大家|那个|这个|我们几个|咱们几个|[你我咱们在的还和呀啊呢\p{P}\s]/gu, "");
}

// 只用群聊标记相邻的称呼定位。“围巾，刚才在群里……”不点名，“纸飞机的手机群里，围巾……”点名。
function roomLead(query: string, marker: RegExpExecArray) {
  const prefix = query.slice(0, marker.index).split(/[，,。！？?!;；\n]/u).at(-1)!.trim();
  if (marker[0] === "群聊" || marker[0] === "群组") {
    const quoted = /^\s*[「『《“"]([^」』》”"]+)[」』》”"]/u.exec(query.slice(marker.index + marker[0].length));
    if (quoted) return quoted[1]!.trim();
  }
  const lead = prefix.replace(/(?:的|这个|那个|这间|那间)?\s*$/u, "").replace(/[「『《“"」』》”]/gu, "").trim();
  // 话题可以出现在时间或介词之前，例如“围巾是谁在群里说的”。
  if (conversationalLead(lead) || /(?:在|刚才|之前|当时|上次|的事|的事情)$/u.test(lead)) return;
  return lead;
}

/** 已指定群聊但没有匹配记录时，同样不能用另一房间的待谈事项填空。 */
export function mentionsRoom(userLine: string) {
  const query = userLine.trim().slice(-500).normalize("NFKC").toLowerCase();
  const marker = sceneMarker.exec(query);
  return roomMarker.test(query) || !!(marker && roomLead(query, marker));
}

/** 用户在问单独谈过的事时，不拿群里的摘录或同伴近况填空。 */
export function mentionsPrivateChat(userLine: string) {
  return /私聊|单聊|私下/u.test(userLine);
}

/** 整理前也能接住用户当面追问。仅在本人直聊启用，按原件而非房间现状识别渠道和见证者。 */
export function recentRoomMemories(db: Database.Database, roleId: string, audience: ExperienceAudience, userLine: string, now: string) {
  const query = userLine.trim().slice(-500).normalize("NFKC").toLowerCase();
  if (audience.scope.kind !== "direct" || !query || mentionsPrivateChat(query)) return [];
  // 当面也是单聊渠道。它能限定已有的群聊线索，单独出现时不能触发泛问回看。
  const group = roomMarker.exec(query);
  const marker = group ?? sceneMarker.exec(query);
  const together = !!group || /大家一起|我们几个|咱们几个/u.test(query);
  const lead = marker && roomLead(query, marker);
  if (!recall.test(query) && !((together || lead) && /[?吗呢]|谁|哪|什么|啥/u.test(query))) return [];
  const recent = directRoomQuotes(db, roleId, audience);
  if (!recent.length) return [];
  // 房名可改、可重复。先用本人见证过的历史名称定位唯一房间，再在最近的完整原件中匹配话题。
  // 名称不存在、歧义、超出近况或该渠道没有见证时，任何主题词都不能降级成跨房检索。
  let roomId: string | undefined;
  if (lead || !marker) {
    const matched = directRoomNames(db, roleId, audience).filter(t => {
      const name = t.roomName.trim().normalize("NFKC").toLowerCase();
      if (!lead) return name.length >= 2 && query.includes(name);
      if (!name || !lead.endsWith(name)) return false;
      const prefix = lead.slice(0, -name.length);
      return conversationalLead(prefix) || prefix.endsWith("在");
    });
    const ids = new Set(matched.map(t => t.roomId));
    if (ids.size > 1 || lead && !ids.size) return [];
    roomId = matched[0]?.roomId;
  }
  const phone = /手机群|群消息|群里发|群中发|群里.{0,10}发的消息/u.test(query);
  const explicit = together || !!(marker && roomId);
  const scene = sceneMarker.test(query);
  const channel = phone === scene ? undefined : phone ? "phone" : "scene";
  const { tokens, extra } = recallTopics(query);
  const terms = [...tokens, ...extra].filter(term => term.length >= 2 && !generic.test(term));
  const open = explicit && openQuestion.test(query);
  const turns = recent.filter(t => {
    if (roomId && t.roomId !== roomId) return false;
    if (channel && t.channel !== channel) return false;
    const age = Date.parse(now) - Date.parse(t.occurredAt);
    if (!(age >= 0) || /刚才|刚刚|方才/u.test(query) && age > 24 * 3_600_000) return false;
    return true;
  });
  const candidates = turns.flatMap((t, index) => {
    const excerpt = projectDialogueExcerpt(t.content, 240);
    const body = excerpt.source.normalize("NFKC").toLowerCase();
    const hits = terms.filter(term => body.includes(term));
    // 分词结果可能既有长词又有子串。同一个弱线索不能靠重复计算变成强匹配。
    const words = hits.filter(term => !hits.some(other => other !== term && other.includes(term)));
    const strong = words.length >= 2 || words.some(w => w.length >= 4);
    if (!strong && !(explicit && words.length) && !open) return [];
    const score = (strong ? 2 : 0) + words.length;
    return [{ t, score, excerpt, index }];
  }).sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return [];
  // 同话题同时指向多个房间时，不以投递先后替用户决定来源。
  if (best.score && candidates.some(c => c.score === best.score && c.t.roomId !== best.t.roomId)) return [];
  // 一次只取同一房间中用户正在追问的几句。无关键词的明确追问按最近一次往来回看。
  return candidates.filter(c => c.t.roomId === best.t.roomId && (!best.score || c.score))
    .slice(0, 3).sort((a, b) => b.index - a.index).map(({ t, excerpt }) => ({
      roomId: t.roomId, turnId: t.turnId, complete: excerpt.display === t.content,
      text: JSON.stringify({
        来源: roomExperienceLabel(t.channel), 房间: boundedDialogueExcerpt(t.roomName, 50),
        身份: speaker[t.speaker], 发言人: boundedDialogueExcerpt(t.speakerName, 72),
        ...(t.storyTime && { 剧情时间: boundedDialogueExcerpt(t.storyTime, 50) }),
        当时原话: excerpt.display,
      }),
    }));
}
