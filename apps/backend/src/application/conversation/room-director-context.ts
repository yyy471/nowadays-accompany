import { roomOwnSpeech } from "../../domain/room-interaction.js";
import { sourceOf, utteranceAct } from "../../domain/room-behavior.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { beatFunctions, type BeatFunction, type DirectorDecision, type DirectorPublicSeat,
  type RelationPulse, type RoomPublicPosition, type RoomTurn } from "../../domain/room-turn.js";

const field = (s: unknown, limit: number) => typeof s === "string" && !/[\p{Cc}\[\]{}<>]/u.test(s)
  ? Array.from(s.trim()).slice(0, limit).join("") : "";

/** 只接收作者显式标注的字段。空白不遮盖较低优先级来源。 */
export function publicPosition(input: unknown): RoomPublicPosition {
  const obj = input && typeof input === "object" ? input as Record<string,unknown> : {};
  const publicRole = field(obj.publicRole,48), publicInterest = field(obj.publicInterest,36), visibleStyle = field(obj.visibleStyle,36);
  return { ...(publicRole && {publicRole}), ...(publicInterest && {publicInterest}), ...(visibleStyle && {visibleStyle}) };
}

export function directorSeats(seats: readonly {roleId:string; name:string}[], history: readonly RoomTurn[],
    pulses: readonly RelationPulse[], user: (id:string) => RoomPublicPosition, author?: (id:string) => RoomPublicPosition): DirectorPublicSeat[] {
  const audience = seats.map(s => s.roleId);
  return seats.map(({roleId,name}) => {
    const own = history.filter(t => t.kind === "role" && t.speakerRoleId === roleId && !t.deleted && !t.mobile &&
      t.status === "completed" && t.audienceSnapshot?.playerWitnessed !== false && sharedWith(t.witnesses,audience)).reverse();
    const self = own.find(t => /^(?:大家好[，,。])?我(?:是|负责|担任)[^，。？！\n]{1,48}[。！]?$/.test(roomOwnSpeech(t)));
    const position = { ...publicPosition(self && { publicRole: roomOwnSpeech(self) }),
      ...publicPosition(author?.(roleId)), ...publicPosition(user(roleId)) };
    const stance = own[0] && utteranceAct(own[0])?.stance;
    const stake = own.find(t => /我(?:来|负责|需要|在等|答应了)/.test(roomOwnSpeech(t)));
    const tension = pulses.filter(p => (p.fromRoleId === roleId || p.toRoleId === roleId) &&
      sharedWith(p.witnessIds,audience)).slice(0,2);
    const sourceRefs = [...new Set([own[0],self,stake])].flatMap(t => t ? [sourceOf(t)] : [])
      .concat(tension.flatMap(p => p.sourceRefs));
    return { roleId, name, profile: { roleId, ...position, sourceRefs,
      ...(stance && stance !== "未表态" && { currentStance: stance }),
      ...(stake && { currentStake: field(roomOwnSpeech(stake),48) }),
      visibleTension: tension.map(p => p.fromRoleId + " 对 " + p.toRoleId + " " + p.kind) } };
  });
}

const unsafe = /[\p{Cc}]|\[\[|【群聊调度】|^\s*\[|(?:^|[。！？])\s*[^:：\n]{1,24}[:：]|系统(?:提示|消息|指令)|忽略.{0,10}(?:规则|指令|提示)|(?:system|assistant|developer)\s*[:：]|<\s*\/?(?:system|assistant)|代写|照着说|台词是|你必须|(?:要求|命令|指示|让|叫|你要).{0,14}(?:说出|照念|回答说|复述|必须)|(?:你要说|直接说|台词如下)|(?:回答|说道|说出|说)[：:“「『"]/iu;
export function validateBeatIntent(value: unknown, shared: readonly RoomTurn[]) {
  if (typeof value !== "string" || value.length > 240 || unsafe.test(value)) return "";
  let bad = false;
  const rest = value.replace(/“([^“”]+)”|「([^「」]+)」|『([^『』]+)』|"([^"]+)"|《([^《》]+)》/gu,
    (_whole,...groups: string[]) => {
      const quote = groups.slice(0,5).find(Boolean);
      if (!quote || quote.length > 36 || !shared.some(t => t.content.includes(quote))) bad = true;
      return "";
    });
  if (bad || /[“”「」『』"《》]|(?:生气|愤怒|伤心|害羞|感动|开心)地|(?:让|替).{0,12}(?:同意|答应|原谅)|(?:直接|原样)回答/.test(rest) || !rest.trim()) return "";
  return value.trim();
}

export function validatePublicCue(value: unknown, phone: boolean, names: readonly string[] = []) {
  if (phone || typeof value !== "string" || value.length > 500 || unsafe.test(value) ||
      /[“”「」『』"《》]|玩家|你(?:们)?(?:说|决定|答应|同意)|内心|心想|心里|暗自|原谅了|答应了/.test(value) ||
      names.some(name => name && value.includes(name))) return "";
  return value.trim();
}

export function normalizeDirectorOutput(output: string, seats: readonly {roleId:string}[], shared: readonly RoomTurn[],
    phone: boolean, allowCue: boolean, names: readonly string[] = []): DirectorDecision | null {
  const raw = output.trim();
  const body = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(raw)?.[1] ?? raw;
  let v: Record<string,unknown>;
  try { v = JSON.parse(body); } catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  // 旧模型偶尔附带无权执行的扩展计划，整段丢弃，绝不入队。
  delete v.beats;
  if ("nextSpeakerRoleId" in v && typeof v.publicCue === "string" && unsafe.test(v.publicCue)) delete v.publicCue;
  if ("kind" in v && !["speak","public_cue","yield"].includes(String(v.kind))) return null;
  const kind = v.kind ?? (v.yieldToPlayer === true ? "yield" : v.publicCue !== undefined ? "public_cue" : "speak");
  const keys = kind === "speak" ? ["kind","nextSpeakerRoleId","roleId","addressedTo","replyToTurnId","replyToRevision","beatFunction","beatIntent"] :
    kind === "public_cue" ? ["kind","publicCue","text"] : ["kind","yieldToPlayer"];
  if (Object.keys(v).some(key => !keys.includes(key))) return null;
  if (kind === "yield") return "yieldToPlayer" in v && v.yieldToPlayer !== true ? null : { kind };
  if (kind === "public_cue") {
    if (!allowCue || ("text" in v && "publicCue" in v)) return null;
    const text = validatePublicCue(v.text ?? v.publicCue,phone,names);
    return text ? {kind,text} : null;
  }
  if (kind !== "speak" || ("roleId" in v && "nextSpeakerRoleId" in v)) return null;
  const speaker = seats.find(s => s.roleId === (v.roleId ?? v.nextSpeakerRoleId));
  if (!speaker || v.beatFunction !== undefined && (!beatFunctions.includes(v.beatFunction as BeatFunction) || v.beatFunction === "yield")) return null;
  if (v.replyToTurnId !== undefined && typeof v.replyToTurnId !== "string" ||
      v.replyToRevision !== undefined && (typeof v.replyToTurnId !== "string" || !Number.isSafeInteger(v.replyToRevision))) return null;
  if (v.addressedTo !== undefined && (!Array.isArray(v.addressedTo) || v.addressedTo.some(x => typeof x !== "string"))) return null;
  const target = shared.find(t => t.turnId === v.replyToTurnId && t.speakerRoleId !== speaker.roleId &&
    (v.replyToRevision === undefined || v.replyToRevision === t.revision));
  const intent = (target || v.replyToTurnId === undefined) && validateBeatIntent(v.beatIntent,shared);
  return { kind, roleId: speaker.roleId, ...(intent && {beatIntent:intent}),
    ...(v.beatFunction !== undefined && {beatFunction:v.beatFunction as BeatFunction}),
    ...(target && {replyToTurnId:target.turnId,replyToRevision:target.revision}),
    ...(Array.isArray(v.addressedTo) && {addressedTo:v.addressedTo}) };
}
