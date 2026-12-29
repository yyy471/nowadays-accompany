import { PLAYER_ID, type ExperienceReference, type ExperienceScope } from "./experience-reference.js";
import { atOrBeforeStory } from "./experience-clock.js";

export interface ExperiencePermission {
  mayKnow: boolean;
  mayUsePrivately: boolean;
  mayDisclose: boolean;
  disclosure: "none" | "abstract" | "verbatim";
}

export interface ExperienceAudience {
  actorId: string;
  scope: ExperienceScope;
  presentIds: readonly string[];
  recipientIds: readonly string[];
  /** 宿主冻结的剧情坐标。空串表示启用了剧情时钟但尚无可定位的时刻。 */
  storyTime?: string;
}

export function directAudience(actorId: string, windowId: string, channel: "scene" | "phone"): ExperienceAudience {
  return { actorId, scope: { kind: "direct", windowId, channel }, presentIds: [actorId, PLAYER_ID], recipientIds: [PLAYER_ID] };
}

/** 现场的点名只决定接话，不改变全场可听见的事实。缺失的见证名单不能用现在的席位补齐。 */
export function sharedWith(witnesses: readonly string[], present: readonly string[], addressed: readonly string[] = []): boolean {
  return present.length > 0 && [...present, ...addressed].every(id => witnesses.includes(id));
}

export function experiencePermission(ref: ExperienceReference, audience: ExperienceAudience): ExperiencePermission {
  const actor = audience.actorId;
  const participants = [...ref.witnessIds, ...ref.recipientIds, ...(ref.actorId ? [ref.actorId] : [])];
  const mayKnow = ref.status !== "revoked" && ref.roleId === actor &&
    (ref.scope.kind === "room" ? ref.witnessIds.includes(actor) : participants.includes(actor));
  const scope = audience.scope;
  const listeners = scope.kind === "direct" ? [...audience.presentIds, PLAYER_ID] : audience.presentIds;
  const allowed = ref.scope.kind === "room" ? ref.witnessIds : participants;
  // 单聊在剧情时钟下回看群聊时，摘录、整理后的经历和工具回查都不能越过本轮时刻。
  const timeAllowed = atOrBeforeStory(ref.storyTime, audience.storyTime) ||
    scope.kind==="room" && ref.scope.kind==="room" && scope.roomId===ref.scope.roomId &&
    ref.storyTime==="" && audience.storyTime==="";
  // 角色本人的独处自主经历不涉及第三方秘密，在仅含本角色与用户的直聊中可直接回忆分享，但对未授权群聊仍保持隔离。
  const soloToDirect = ref.scope.kind === "autonomy" && scope.kind === "direct" &&
    listeners.every(id => id === actor || id === PLAYER_ID) &&
    audience.recipientIds.every(id => id === actor || id === PLAYER_ID);
  // 私人判断与对外输出分开。没有单独获准的摘要时隔离整段，不从原话生成“脱敏”摘录。
  const mayDisclose = mayKnow && scope.kind !== "autonomy" && timeAllowed &&
    (ref.scope.kind !== "exchange" || scope.kind === "exchange") &&
    (scope.kind !== "room" || (ref.scope.kind === "room" && ref.scope.roomId === scope.roomId)) &&
    (scope.kind !== "exchange" || ref.scope.kind === "exchange" && listeners.some(id => id !== actor)) &&
    (soloToDirect || sharedWith(allowed, listeners, audience.recipientIds));
  return { mayKnow, mayUsePrivately: mayKnow, mayDisclose, disclosure: mayDisclose ? "verbatim" : "none" };
}
