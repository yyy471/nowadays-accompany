import type { PrivateJudgement } from "../../domain/room-knowledge.js";
import { publishedForHistory } from "../../domain/room-observation.js";
import type { MessageChannel } from "../../domain/conversation-records.js";
import { roomOwnSpeech } from "../../domain/room-interaction.js";
import type { RoomAdvance, RoomScenePreparation, RoomTurn } from "../../domain/room-turn.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import { storyPacing, storyStayDirection } from "../../domain/story-pacing.js";
import { excerptWithStance, projectStoryProgress, type StoryLine } from "../../domain/story-progress.js";
import { playerAddress, playerSpeech } from "./room-address.js";
import { invitesAnyone } from "./room-actions.js";
import { roomInteractionSignals } from "./room-interactions.js";
import { resolveInteractionParts } from "../../domain/room-exchange.js";

interface StoryInput extends Pick<RoomScenePreparation, "sceneScope"> {
  channel?: MessageChannel;
  departedSinceTurn?: readonly string[];
  advance?: RoomAdvance;
  premise?: string;
  before?: RoomScenePreparation & { zoneId?: string };
  spatialState?: { focusZoneId: string };
}

export interface RoomStoryBeat {
  environment?: ReturnType<typeof import("../../domain/room-environment-anchor.js").publicEnvironment>;
  channel: MessageChannel;
  premise: string;
  action: "reply" | "opening" | "continue";
  first: boolean;
  narrated?: boolean;
  stay: boolean;
  invitePeer: boolean;
  peersTalking: boolean;
  returningFromPhone: boolean;
  sceneEntry: boolean;
  declaredPlace: boolean;
  appeared?: string[];
  /** 成员动过在场开关、尚未写入新棒时，最近的历史场记仍可能带有离席前的位置。 */
  departedSinceTurn?: readonly string[];
  multipleQuestions: boolean;
  oneRespondent: boolean;
  askingEach: boolean;
  changeSubject: boolean;
  parallelReplies: boolean;
  pendingPlayerQuestion: boolean;
  openInvitation: boolean;
  followingReply: boolean;
  quiet: boolean;
  /** 只作回看，不增加可接续发言编号。 */
  recollections?: readonly string[];
}

/** 只把明确问玩家的事留给玩家。同伴间的邀请、旁白和转述各自由原来的说话人承接。 */
function asksPlayer(turn: RoomTurn) {
  if (turn.kind !== "role" || !turn.addressedTo?.includes("player")) return false;
  const speech = roomOwnSpeech(turn);
  return /[?？]/u.test(speech) && !playerAddress(speech, turn.before?.cast ?? []).targets.length;
}

/** 一句里先讲感受，后来又说想换话题。首位接话和按下继续都要尊重后半句。 */
function wantsNewSubject(line: string) {
  return line.split(/[，,。!?\n]/u).some(part => {
    const request = part.trim().replace(/^(?:(?:我们|咱们|你们|大家|我)(?:还是|想|先)?|请|还是|要不|那|先){1,3}/u, "");
    return /^(?:换(?:一?[个下])?话题|聊点别的|说点别的)/u.test(request) ||
      /^(?:(?:别|不要|不用)再?(?:提|聊|说)|不想再?聊)(?:这件事|这个|那件事|这事|那个|[他她]了|下去|了|吧|$)/u.test(request);
  });
}

/** 仅把明确交还给同伴的请求用于本地接话候选。普通聊天的意图由导演结合原话判断。 */
function invitesPeers(line: string) {
  return line.split(/[,。!;\n]|(?<=\?)/u).some(part => {
    const clause = part.trim();
    if (/\?|[吗呢]$|不|别(?!人|的)|禁止|如果|假如|要是|转告|曾经|说过/u.test(clause)) return false;
    const request = /^(?:请|那|让)?(?:你们|大家|你俩|两位|各位|咱们)(.+)$/u.exec(clause)?.[1];
    if (!request) return false;
    return /^[\p{L}\s]{0,6}?(?:互相|彼此|商量|讨论|聊|配合|合作)(?!过|了|的|得|好|完|到|吗|没)/u.test(request);
  });
}

function severalQuestions(speech: string) {
  if (!speech.includes("?")) return false;
  if (/\?[^?]+\?/u.test(speech)) return true;
  return speech.split(/[,。!;?\n]/u).filter(part =>
    /谁|哪|什么|怎么|多久|多少|几|是否|有没有|是不是|[吗呢]\s*$/u.test(part)).length > 1;
}

/** 只传入当前所有人共同见证的已提交原件。按玩家接管和交还的次数计节奏，群中多人接话仍算一次。 */
export function roomStoryBeat(input: StoryInput, history: readonly RoomTurn[],
    actor?: { roleId: string; activePlayerTurnId: string | undefined }): RoomStoryBeat {
  const { advance } = input;
  const channel = input.channel ?? "scene";
  const earlier = advance ? history.filter(t => t.seq <= advance.afterSequence) : history;
  let pacing = { dwell: 0, handback: 0, stay: false };
  for (const t of earlier.slice(-16)) {
    if ((t.channel ?? "scene") !== channel || t.boundary || t.advance) pacing = { dwell: 0, handback: 0, stay: false };
    if ((t.channel ?? "scene") !== channel) continue;
    if (t.kind === "user") pacing = storyPacing(pacing, "balanced", true);
  }
  const last = history.at(-1);
  // 玩家写明了新一天的地点时立即使用，否则旧地点仅作上次见面记录，等有人承接当前一幕。
  const newest = history.slice().reverse();
  const latestPlayer = newest.find(t => t.kind === "user");
  const lastEvent = newest.find(t => t.channel === "phone" || t.kind === "role");
  const returningFromPhone = channel === "scene" && lastEvent?.channel === "phone";
  const cut = channel === "scene" && newest.find(t => t.channel === "phone" || t.boundary);
  const paused = channel === "scene" && (input.sceneScope ?? input.before?.sceneScope)?.paused;
  const appeared = paused ? [] : cut ? [...new Set(history.flatMap(t =>
    t.seq > cut.seq && t.kind === "role" && t.speakerRoleId ? [t.speakerRoleId] : []))] : undefined;
  const focus = input.before?.zoneId ?? input.spatialState?.focusZoneId;
  const changedZone = !!focus && !!lastEvent?.before?.zoneId && lastEvent.before.zoneId !== focus;
  const sceneEntry = appeared?.length === 0 || changedZone;
  const declaredPlace = !!(sceneEntry && cut && cut.boundary?.declaredPlace);
  const current = latestPlayer && (latestPlayer.channel ?? "scene") === channel &&
    !newest.some(t => t.seq > latestPlayer.seq && (t.channel ?? "scene") !== channel) ? latestPlayer : undefined;
  // 玩家交还后可另点一位接续同伴。旧问句仍在历史中，不能把另一席的问题重新派给他。
  const reply = !advance && current && (!actor || (actor.activePlayerTurnId === current.turnId &&
    (!current.addressedTo?.length || current.addressedTo.includes(actor.roleId)))) ? current : undefined;
  const line = playerSpeech(current?.content ?? "");
  const multipleQuestions = !!reply && severalQuestions(line);
  const oneRespondent = reply?.addressedTo?.length === 1;
  const askingEach = !!reply && !oneRespondent && /各自|分别|逐个|每个人|每人|一人一|(?:你们|大家|各位|你俩|两位)都[^。!\n]*[?吗呢]/u.test(line);
  const quiet = /(?:我|让我)[^。!?\n]{0,8}(?:(?<!不)想(?:歇|静|安静|休息|慢一点)|不想再?(?:说话|聊|做决定|回话|回消息|开口)|只想听|旁听|歇会儿)|让我(?:自己|一个人)?静/u.test(line);
  const changeSubject = wantsNewSubject(line);
  const linger = /再待一会|多待会|别急着走|先别走|先别换地方|慢一点/u.test(line);
  const peersTalking = !!reply && !reply.addressedTo?.length && !changeSubject && invitesPeers(line);
  const after = advance?.afterSequence ?? (peersTalking ? reply?.seq : undefined);
  const oneReply = after !== undefined && history.filter(t => t.seq > after && t.kind === "role").length === 1;
  // 按下继续没有回答上一人的邀请。只有紧跟在同渠道问句后面的第一棒需要区分这两位受话人。
  const pendingPlayerQuestion = advance?.kind === "continue" && last?.seq === advance.afterSequence &&
    (last.channel ?? "scene") === channel && asksPlayer(last);
  // 共同行动时第二个人常只复述第一个人的动作。看实际受话人，不把对话接力或逐人回答误判成排队汇报。
  const prior = history.at(-2);
  const parallelReplies = !!reply && !!last && !!prior && !oneRespondent && !multipleQuestions && !askingEach &&
    prior.seq > reply.seq && prior.seq + 1 === last.seq && prior.speakerRoleId !== last.speakerRoleId &&
    [prior, last].every(t => t.kind === "role" && t.addressedTo?.length === 1 &&
      t.addressedTo[0] === "player" && !asksPlayer(t));
  return {
    channel, premise: input.premise ?? "", action: advance?.kind ?? "reply",
    first: !advance || !last || last.seq <= advance.afterSequence,
    narrated: !!advance && history.some(t => t.seq > advance.afterSequence && t.kind === "narrator" && !t.deleted && t.status === "completed"),
    stay: !changeSubject && (linger || (advance ? storyPacing(pacing, "balanced", false).stay : pacing.stay)),
    invitePeer: oneReply && last?.kind === "role" && !asksPlayer(last),
    peersTalking, changeSubject, parallelReplies, pendingPlayerQuestion,
    openInvitation: !!reply && reply === last && !reply.addressedTo?.length &&
      !quiet && !changeSubject && !multipleQuestions && invitesAnyone(line),
    returningFromPhone, sceneEntry, declaredPlace, ...(appeared && { appeared }),
    ...(input.departedSinceTurn?.length && { departedSinceTurn: input.departedSinceTurn }),
    multipleQuestions, oneRespondent, askingEach,
    followingReply: !!reply && !!last && last.seq > reply.seq, quiet,
  };
}

/** 同伴间的动作和约定可以延续情节，但不进入“玩家已选择”的判定。保持说话人、渠道和原话。 */
export function roomStoryChanges(history: readonly RoomTurn[], limit = 4) {
  return history.filter(t => publishedForHistory(t) && t.content.trim()).slice(-limit).map(t => {
    const name = t.kind === "user" ? "玩家" : t.name;
    const recipients = t.addressedTo?.flatMap(id => id === "player" ? ["玩家"] :
      t.before?.cast?.find(seat => seat.roleId === id)?.name ?? []).join("、");
    const excerpt = excerptWithStance(t.content.trim(), 150);
    return (t.channel === "phone" ? "[短信]" : "[现场]") + (t.publicationKind ? "[中断]" : "") + (t.historicalAgreement ? "[历史约定，当前有效性待核实]" : "") + name + (recipients ? "对" + recipients : "") +
      (excerpt.truncated ? "（节选）" : "") + "：" + excerpt.text;
  });
}

/** 输入已按当下共同见证范围筛选。只比较同一次接力的表达，跨幕、跨渠道或玩家重新接话就重置。 */
export function recentPeerReplies(turn: RoomTurn, witnessed: readonly RoomTurn[]): string[] {
  const replies: string[] = [];
  for (let i = witnessed.length - 1; i >= 0 && replies.length < 2; i--) {
    const t = witnessed[i]!;
    if (t.kind === "user" || t.boundary || t.seq <= (turn.advance?.afterSequence ?? 0) ||
        (t.channel ?? "scene") !== (turn.channel ?? "scene") ||
        t.before?.boundary?.generation !== turn.before?.boundary?.generation) break;
    if (t.kind !== "role" || t.speakerRoleId === turn.speakerRoleId) continue;
    const text = t.segments.some(s => s.otherSpeaker)
      ? t.segments.filter(s => !s.otherSpeaker).map(s => s.text).join("\n") : t.content;
    if (text.trim()) replies.unshift(text);
  }
  return replies;
}

/** 只在组装本席提示时核对本人提议。新成员不能借旧目标读到缺席的原话，接话也不等于答应或完成。 */
export function roomProposalView(goals: WindowSceneState["goals"], roleId: string, witnessed: readonly RoomTurn[],
    readProposals?: (sequences: readonly number[]) => readonly RoomTurn[], constraints: readonly PrivateJudgement[] = [],
    canUsePlan?: (sourceId: string) => boolean) {
  const responses: { title: string; response: string }[] = [];
  if (!goals.length) return { goals, responses };
  // 摘要游标会越过仍待回答的提议。只按缺失的原棒编号补读，不把私有目标或补读结果加入普通历史。
  const missing = new Set(goals.flatMap(({ status, lastStep }) =>
    status === "active" && lastStep?.step === "proposal" && lastStep.source === "self" &&
    !witnessed.some(t => t.seq === lastStep.sequence) ? [lastStep.sequence] : []));
  const earlier = missing.size ? readProposals?.([...missing]) : undefined;
  const newest = earlier?.length ? [...witnessed, ...earlier].sort((a, b) => b.seq - a.seq) : witnessed.slice().reverse();
  const current = goals.filter(goal => {
    const step = goal.lastStep;
    if (goal.status !== "active" || step?.step !== "proposal" || step.source !== "self") return true;
    const source = newest.find(t => t.status === "completed" && t.seq === step.sequence && t.kind === "role" && t.speakerRoleId === roleId);
    // 原件不可见时只暂时不展示，角色自己的存档仍在。
    if (!source || source.historicalAgreement || (canUsePlan ? !canUsePlan(source.turnId) :
        constraints.includes("do_not_reoffer") || constraints.includes("do_not_reaffirm"))) return false;
    const parts = roomInteractionSignals(source).parts;
    const specific = (t: RoomTurn) => {
      const speech = roomOwnSpeech(t).trim();
      if (!speech || /^(?:嗯+|哦+|知道了|听见了|收到|明白了)[。！!…\s]*$/u.test(speech)) return false;
      if (/^(?:先留着|先等|等.{0,12}通知|暂缓|先别|再考虑|回头再决定|明确(?:答应|拒绝))/u.test(speech)) return true;
      return parts.length ? resolveInteractionParts(parts, t, source).length > 0 : /答复|同意|答应|可以|拒绝|不同意|不行|不了/u.test(speech);
    };
    const answer = newest.find(t => t.status === "completed" && t.seq > source.seq && t.kind === "role" && t.speakerRoleId &&
      t.speakerRoleId !== roleId && t.replyToTurnId === source.turnId && (t.replyToRevision ?? 1) === source.revision &&
      source.addressedTo?.includes(t.speakerRoleId) && t.addressedTo?.includes(roleId) && specific(t));
    if (!answer) return true;
    responses.push({ title: goal.title, response: roomStoryChanges([answer])[0]! });
    return false;
  });
  return { goals: current, responses: responses.slice(-3) };
}

/** 取同一份故事进度算法，在当前可见范围内重建未决问题。旧版、撤回与未交付的草稿均不会累进。 */
export function roomStoryProgress(roomId: string, history: readonly RoomTurn[], generation: number) {
  const lines = history.slice(-16).flatMap((turn): StoryLine[] => {
    if (turn.kind === "narrator") return [];
    const user = turn.kind === "user";
    const speech = roomOwnSpeech(turn);
    // 同伴的问题不消耗等玩家回答的轮数，也不能冒充玩家自己的决定。
    if (!user && (!speech || !turn.addressedTo?.includes("player") ||
        (/[?？]/u.test(speech) && !asksPlayer(turn)))) return [];
    return [{ sender: user ? "user" : "assistant", sequence: turn.seq, createdAt: turn.createdAt,
      status: turn.status, content: user ? turn.content : turn.name + "：" + speech }];
  });
  const progress = projectStoryProgress(roomId, lines, generation, [], []);
  return { ...progress, recentChanges: roomStoryChanges(history), sourceSequence: history.at(-1)?.seq ?? 0 };
}

/** 只描述本棒的控制权和接续关系。话题、心情、日常活动和人物反应由原话及本人的设定决定。 */
export function roomStoryDirection(beat: RoomStoryBeat) {
  const phone = beat.channel === "phone";
  const lines: string[] = [];
  if (beat.action === "opening" && beat.first) {
    lines.push(phone
      ? "从自己此刻有理由发到群里的具体消息开场，给另一个人留出接话的由头。"
      : "从共同处境里一件正在发生的小事开场，给同伴一个能接住的细节。别逐人介绍或预告剧情。");
  } else if (beat.pendingPlayerQuestion) {
    lines.push("刚才的问题留给玩家答。接一件不依赖这个答案的事，转向同伴时让人听出你在叫谁。");
  } else if (beat.action !== "reply" && !beat.changeSubject) {
    if (phone) lines.push(beat.first
      ? "玩家没有发新消息。接着群里的话题，发一条有来由的新进展或回应同伴。"
      : "直接回群里刚说话的人，顺着对方的意思接下去，不另起一轮。");
    else if (beat.narrated) lines.push("眼前刚有了变化。留在这一步，自己能决定的小事可以当场办好，别替其他人决定。");
    else lines.push(beat.first
      ? "沿玩家最近的兴趣往前演一点。可以写自己动手后的变化，需要别人决定时留给本人。"
      : "回应对方刚说或做的事，接着演自己的下一步，不另起一幕。");
  }
  if (beat.changeSubject) lines.push("玩家想换话题，先放下之前的事，不追问原因。");
  if (beat.quiet) lines.push("给玩家留出安静旁听的空间，不催回应。");
  if (beat.openInvitation) lines.push("玩家向大家发出邀请。可以接受、问清或婉拒，只替自己回答。");
  if (beat.multipleQuestions) lines.push(beat.oneRespondent
    ? "玩家只点了你一个人，能确定的几件事一起简短答全。"
    : beat.followingReply ? "优先回答还没人接住的那一问。" : "玩家问了几件事，自己能确定的尽量一起答。");
  if (beat.peersTalking) lines.push("玩家把话头交给了同伴。直接和对方聊，不用轮流向玩家汇报。");
  else if (beat.askingEach && beat.followingReply) lines.push("玩家逐个问到了。说自己的看法，不必复述前一人的回答。");
  else if (beat.parallelReplies) lines.push("已有两人接连回应玩家。有话能接就直接找那位同伴，不必再答一遍。");
  if (beat.stay) lines.push(phone ? "顺着刚才的心情聊，先别催促或转移话题。" : storyStayDirection);
  return lines.join("");
}
