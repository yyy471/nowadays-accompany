import {
  createEmptyWindowSceneState, mergeSceneLedgerPatch, prepareSceneForNextTurn,
  type SceneLedgerPatch, type ScenePatchMergeOptions, type WindowSceneState,
} from "../../domain/scene-ledger.js";
import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { roomDateJump } from "../../domain/player-input.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import type { RoomBackground, RoomLedger, RoomSceneBoundary, RoomSeat, RoomTurn } from "../../domain/room-turn.js";
import { asksAboutOutcome } from "./dialogue-continuity.js";
export type { RoomLedger } from "../../domain/room-turn.js";

type Actor = Pick<RoomSeat, "roleId" | "name" | "attire" | "subtext" | "mood" | "privateScene">;
type Cast = ReadonlyArray<Pick<RoomSeat, "roleId" | "name">>;

function plainNpcName(name: string) {
  return name.replace(/^npc:/u, "");
}

function presentNpcNames(state: WindowSceneState) {
  return new Set(state.present.filter(person => person.kind === "npc").map(person => plainNpcName(person.name)));
}

export function castName(cast: Cast, roleId: string): string | undefined {
  if (roleId === "player") return "玩家";
  const member = cast.find(s => s.roleId === roleId);
  if (!member) return undefined;
  const ambiguous = cast.some(s => s.roleId !== roleId && s.name === member.name);
  return ambiguous ? member.name + "（席位 " + roleId + "）" : member.name;
}

/** 只按现场参与者清理。手机名单独立，历史快照和其他人的随身物不跟着改变。 */
export function withoutDepartedRoomSeats(ledger: RoomLedger | undefined, present: readonly string[]): RoomLedger | undefined {
  if (!ledger) return;
  const positions = ledger.positions.filter(p => !p.name.startsWith("role:") || present.includes(p.name.slice(5)));
  // 空间关系是整段自由文字，可能用姓名、代词或相对位置指代离开的人。
  return positions.length === ledger.positions.length ? ledger : { ...ledger, positions, spatialRelations: "" };
}

// 站位是模型自由文本。跨听众只重建独立的空间词，未知描述宁可置空。
function spatialPosition(text: string) {
  const phrase = text.split(/[，,。；;、！!？?\s]/u,1)[0]!.replace(/^(?:站在|坐在|靠在|停在|位于|在)/u,"");
  return /^(?:(?:大门|门|窗|桌|长椅|椅|沙发|柜台|吧台|墙|床|楼梯|出口|入口|路|走廊|舞台|站台|车站|角落|房间|大厅|人群|队伍|舞池|玩家)(?:口|前|后|旁|边|角|外|内|下|上|左侧|右侧|一侧|对面|中央|附近|中间)?|左侧|右侧|前排|后排|中间|中央|左边|右边|外侧|内侧|远处|近处)$/u.test(phrase) ? phrase : "";
}

/** 新到场者能看见这里和当前站位。上一组的动作、物品、关系描述、便签和配角细节不随位置转交。 */
export function reentryLedger(ledger: RoomLedger | undefined, present: readonly string[]) {
  if (!ledger) return;
  const { location, subLocation, storyTime, clockMode } = ledger.timeAndScene;
  const fresh = createEmptyWindowSceneState("story");
  fresh.timeAndScene = { ...fresh.timeAndScene, location, subLocation, storyTime, clockMode };
  fresh.present = ledger.positions.filter(p => p.name.startsWith("role:") && present.includes(p.name.slice(5)))
    .map(p => ({ name: p.name, kind: p.kind, position: spatialPosition(p.position), holding: "", action: "", appearanceDelta: "", mood: "", subtext: "" }));
  return publicRoomLedger(fresh);
}

/** 群消息只回顾本席的公开动作。整份场景快照可能继承听众缺席时的细节，不从中抄录同伴或公共地点。 */
export function roomPhoneSceneHint(turn: RoomTurn, history: readonly RoomTurn[]): string {
  const id = turn.speakerRoleId, scope = turn.before?.sceneScope;
  if (turn.channel !== "phone" || !id || !turn.witnesses.includes(id) ||
      (scope && !sharedWith(scope.witnesses, turn.witnesses))) return "";
  const own = (ledger?: RoomLedger) => ledger?.positions.find(p => p.name === "role:" + id);
  let last: RoomLedger | undefined, seenScene = false, askedAgain = false;
  const steps: { 棒次: number; 现场描写?: string; 当时位置?: string; 当时手持?: string }[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i]!;
    if (t.seq >= turn.seq || t.deleted || t.status !== "completed") continue;
    if (!sharedWith(t.witnesses, turn.witnesses)) break;
    if (t.channel === "phone") {
      if (seenScene) break;
      // 本席转到手机时提示一次。后续只有直接追问先前的经过才再次提示。
      if (t.speakerRoleId === id && !askedAgain) return "";
      if (!turn.advance && t.turnId === turn.replyToTurnId && t.revision === (turn.replyToRevision ?? 1) &&
          t.addressedTo?.includes(id) && (asksAboutOutcome(t.content) ||
          /(?:刚才|当时|那时|先前|之前)[^。！？!?\n]{0,60}[？?吗呢]/u.test(t.content))) askedAgain = true;
      continue;
    }
    if (t.boundary || t.before?.boundary?.sourceTurnId !== turn.before?.boundary?.sourceTurnId ||
        t.before?.boundary?.sourceRevision !== turn.before?.boundary?.sourceRevision) break;
    seenScene = true;
    const ledger = t.afterLedger ?? t.before?.ledger;
    if (last && ledger && placeKey(last.timeAndScene.location) !== placeKey(ledger.timeAndScene.location)) break;
    last ??= ledger;
    if (t.speakerRoleId !== id || t.kind !== "role") continue;
    const now = own(last), before = own(t.before?.ledger), after = own(t.afterLedger);
    // 只追溯本人在共同见证下写入的末次变更。持物、站位与后续动作各归原棒，避免拼成同一时刻。
    const action = steps.length ? "" : t.segments.filter(s => s.kind === "narration" && !s.otherSpeaker).map(s => s.text).join(" ");
    const position = after?.position && after.position === now?.position && after.position !== before?.position &&
      !steps.some(s => s.当时位置) ? after.position : "";
    const holding = after?.holding && after.holding === now?.holding && after.holding !== before?.holding &&
      !steps.some(s => s.当时手持) ? after.holding : "";
    if (action || position || holding) steps.unshift({
      棒次: t.seq, ...(action && { 现场描写: boundedDialogueExcerpt(action, 180) }),
      ...(position && { 当时位置: position }), ...(holding && { 当时手持: holding }),
    });
    if (steps.some(s => s.当时位置) && steps.some(s => s.当时手持)) break;
  }
  const latest = steps.at(-1);
  if (!latest) return "";
  return "【上次见面时你的进度】" + JSON.stringify(steps) + "。只回想你当时做到的那一步，后来的变化以新消息为准。" +
    (inTransit.test(latest.当时位置 || latest.现场描写 || "") ? "朝某处走仍在途中，同伴先到不代表你也到了。" : "") +
    (steps.some(s => s.当时手持) || /递向|递出|伸手去接/u.test(latest.现场描写 ?? "") ? "拿着或递向也不能证明交接完成。" : "");
}

/** 导演只读取当前公开的场景。只有演员会合并自己的私有记录。 */
function projectScene(ledger: RoomLedger | undefined, actor: Actor | undefined, cast: Cast): WindowSceneState {
  const state = createEmptyWindowSceneState("story");
  ledger = withoutDepartedRoomSeats(ledger, cast.map(s => s.roleId));
  if (ledger) {
    state.timeAndScene = ledger.timeAndScene;
    state.spatialRelations = ledger.spatialRelations;
    state.userLocked = ledger.userLocked;
    state.present = ledger.positions.map(p => {
      const own = actor && p.name === "role:" + actor.roleId;
      return { ...p, subtext: own ? actor.subtext ?? "" : "", mood: own ? actor.mood ?? p.mood : p.kind === "npc" ? p.mood : "" };
    });
  }
  // 离场后的旧位置已失效，本人回场时仍能接续自己的情绪和念头。
  if (actor && (actor.subtext || actor.mood) && !state.present.some(p => p.name === "role:" + actor.roleId)) {
    state.present.push({
      name: "role:" + actor.roleId, kind: "role", position: "", action: "", holding: "", appearanceDelta: "",
      subtext: actor.subtext ?? "", mood: actor.mood ?? "",
    });
  }
  if (actor?.attire) state.roleAttire = actor.attire;
  if (actor?.privateScene) {
    const { characterProfiles, goals, relationshipAndTone, notes, witnessedNpcNames } = actor.privateScene;
    Object.assign(state, { goals, relationshipAndTone, notes });
    const visible = presentNpcNames(state);
    state.characterProfiles = characterProfiles.map(profile => {
      if (visible.has(profile.name)) return { ...profile, status: "present" };
      if (witnessedNpcNames?.includes(profile.name)) return { ...profile, status: "offscreen" };
      return profile;
    });
  }
  return state;
}

/** 只在玩家棒首次受理时跨场，不读取或写回席位私有记录。 */
export function preparePublicRoomScene(ledger: RoomLedger | undefined, cast: Cast, laterScene: boolean,
  arrival?: { location?: string; subLocation?: string; storyTime: string }) {
  if (!laterScene || (!ledger && !arrival)) return ledger;
  const next = prepareSceneForNextTurn(projectScene(ledger, undefined, cast), {}, true);
  if (arrival && !arrival.location) {
    next.timeAndScene.storyTime = arrival.storyTime;
  } else if (arrival?.location) {
    const old = next.timeAndScene;
    const place = placeKey(arrival.location + (arrival.subLocation ?? ""));
    if ((arrival.subLocation || place !== placeKey(old.location)) && place !== placeKey(old.location + old.subLocation)) {
      next.timeAndScene = { ...createEmptyWindowSceneState("story").timeAndScene, ...arrival };
      next.present = [];
    } else {
      old.storyTime = arrival.storyTime;
      // 相隔多日重访同一地点，固定陈设还在。重新交代谁到了哪里、手上有什么。
      if (roomDateJump(arrival.storyTime, ledger?.timeAndScene.storyTime)) {
        old.subLocation = arrival.subLocation ?? "";
        next.present = [];
      }
    }
  }
  return publicRoomLedger(next);
}

export function actorScene(
  ledger: RoomLedger | undefined, actor: Actor | undefined, cast: Cast,
  _options: { boundary?: RoomSceneBoundary | undefined } = {},
): WindowSceneState {
  // 边界是已提交的快照标识，不能当成新的清场命令。交棒只清理上一棒的瞬时动作。
  return prepareSceneForNextTurn(projectScene(ledger, actor, cast));
}

/** 内部用稳定席位编号合并，送模型时与历史说话人使用同一套称呼。 */
export function namedRoomScene(scene: WindowSceneState, cast: Cast): WindowSceneState {
  return {
    ...scene,
    present: scene.present.map(p => ({
      ...p,
      name: p.name.startsWith("role:") ? castName(cast, p.name.slice(5)) ?? p.name :
        p.kind === "protagonist" ? "玩家" : plainNpcName(p.name),
    })),
  };
}

/** 引用可撤销的单聊原句时，只有正文已经公开的现场变化才能延续。未说出口的笔记不能变成下次检索的来源。 */
export function witnessedRoomPatch(patch: SceneLedgerPatch, visible: string, cast: Cast): SceneLedgerPatch {
  const quoted = (s: string | undefined) => s !== undefined && visible.includes(s);
  const time = Object.entries(patch.timeAndScene ?? {}).filter(([key, s]) =>
    key === "clockMode" || key === "backgroundCategory" || quoted(s));
  const observations = [...(patch.present ?? []), ...(patch.upsertPresent ?? [])].flatMap(p => {
    if (!quoted(p.name) && !["player", "玩家"].includes(p.name) &&
        !cast.some(s => s.name === p.name || "role:" + s.roleId === p.name)) return [];
    const fields = Object.entries(p).filter(([key, s]) => typeof s === "string" &&
      ["position", "action", "holding", "appearanceDelta"].includes(key) && quoted(s));
    if (!fields.length) return [];
    return [{ name: p.name, kind: p.kind, ...Object.fromEntries(fields),
      ...(quoted(p.action) && p.actionOngoing !== undefined && { actionOngoing: p.actionOngoing }) }];
  });
  return {
    ...(time.length && { timeAndScene: Object.fromEntries(time) }),
    ...(observations.length && { upsertPresent: observations }),
    ...(quoted(patch.spatialRelations) && { spatialRelations: patch.spatialRelations }),
  };
}

const placeKey = (s = "") => s.normalize("NFKC").replace(/[\s·/，,、>〉]+/gu, "");
const inTransit = /途中|路上|前往|去往|赶往|走向|奔向|跑向|(?:朝|向|往)[^。！？,，\n]{0,30}(?:走|跑|赶|挪|移动)/u;

/** 重逢并确认换了地方后，按新一幕重建在场者和持物。个人目标、衣着、经历和上次见面的原话仍保留。 */
export function resumeRoomScene(state: WindowSceneState, patches: readonly SceneLedgerPatch[]): WindowSceneState {
  const next = patches.find(p => p.timeAndScene?.location)?.timeAndScene;
  const previous = state.timeAndScene;
  if (!previous.location || !next?.location ||
      placeKey(previous.location) === placeKey(next.location) ||
      placeKey(previous.location + previous.subLocation) === placeKey(next.location + (next.subLocation ?? ""))) return state;
  return {
    ...state, contactPresence: "unknown", spatialRelations: "", present: [],
    characterProfiles: state.characterProfiles.map(p => p.status === "present" ? { ...p, status: "offscreen" } : p),
  };
}

/** 同一地点可能在正文标记中拆成两级，在末尾场记中写成一串。合成一次抵达，避免抹掉刚落下的站位。 */
export function appendRoomArrival(patches: SceneLedgerPatch[], arrival: RoomBackground) {
  // 背景标记可省略细部。空白的 area 不能再清一次同棒场记明确写下的区域和站位。
  const place = {
    location: arrival.location, ...(arrival.subLocation && { subLocation: arrival.subLocation }),
    backgroundCategory: arrival.fallbackCategory ?? "neutral",
  } as const;
  const final = patches.slice().reverse().find(p => p.timeAndScene?.location || p.timeAndScene?.subLocation);
  const last = final?.timeAndScene;
  if (last?.location && last.subLocation && !place.subLocation &&
      placeKey(last.location + last.subLocation) === placeKey(place.location)) {
    // 这里是相反的写法，场记拆成两级，背景只给全称。保留细部，防止二次切场。
    last.backgroundCategory = place.backgroundCategory;
    return;
  }
  if (last && (!place.subLocation || !last.subLocation || placeKey(last.subLocation) === placeKey(place.subLocation)) &&
      (!last.location || placeKey(last.location) === placeKey(place.location) ||
       placeKey(last.location) === placeKey(place.location) + placeKey(place.subLocation))) {
    Object.assign(last, place);
  } else {
    patches.push({ timeAndScene: place });
  }
}

export function updateRoomLedger(
  previous: WindowSceneState, patch: SceneLedgerPatch, actor: Actor, cast: Cast, options: ScenePatchMergeOptions = {},
) {
  const ownKey = "role:" + actor.roleId;
  const resolveName = (name: string) => {
    const raw = plainNpcName(name);
    if (raw === actor.name || raw === actor.roleId || raw === ownKey || raw === castName(cast, actor.roleId)) return ownKey;
    // 另一席位的发言与动作由其本人的棒次提交。拒绝用 NPC 别名覆盖或再造该席位。
    if (raw.startsWith("role:") || cast.some(s => raw === s.roleId || raw === s.name || raw === castName(cast, s.roleId))) return null;
    if (raw === "player" || raw === "用户" || raw === "玩家") return "player";
    return raw ? "npc:" + raw : null;
  };
  const observations: NonNullable<SceneLedgerPatch["upsertPresent"]> = [];
  for (const p of [...(patch.present ?? []), ...(patch.upsertPresent ?? [])]) {
    const key = resolveName(p.name);
    if (!key) continue;
    if (key === ownKey) {
      observations.push({ ...p, name: key, kind: "role" });
    } else if (key === "player" || p.kind === "protagonist") {
      // 只保留玩家已展示的外在状态，不接受演员为玩家补写的决定和内心。
      observations.push({ name: "player", kind: "protagonist", position: p.position,
        holding: p.holding, appearanceDelta: p.appearanceDelta, subtext: "" });
    } else {
      observations.push({ ...p, name: key.slice(4), kind: "npc", subtext: "" });
    }
  }
  // 仅在合并时对齐配角档案姓名与在场姓名。显式离场可移除公开位置，私人档案不会据此增添在场人物。
  const present = previous.present.map(p => p.kind === "npc" ? { ...p, name: plainNpcName(p.name) } : p);
  const { state } = mergeSceneLedgerPatch({ ...previous, present }, {
    roleAttire: patch.roleAttire,
    timeAndScene: patch.timeAndScene,
    spatialRelations: patch.spatialRelations,
    upsertPresent: observations,
    removePresentNames: (patch.removePresentNames ?? []).map(resolveName)
      .filter((key): key is string => !!key && key.startsWith("npc:")).map(key => key.slice(4)),
    characterProfiles: patch.characterProfiles?.map(p => ({ ...p, name: plainNpcName(p.name) })),
    goals: patch.goals,
    upsertGoals: patch.upsertGoals,
    removeGoalTitles: patch.removeGoalTitles,
    relationshipAndTone: patch.relationshipAndTone,
    notes: patch.notes,
    appendNotes: patch.appendNotes,
    removeNotes: patch.removeNotes,
  }, { ...options, room: true });
  // 同一场所内可以分头行动。发言人抵达另一处，不能抹掉同伴、玩家或配角的站位。
  // 换到另一场所时仍按公共规则清场，不继承同名区域的站位。
  const here = state.timeAndScene;
  if (here.location === previous.timeAndScene.location &&
      here.subLocation !== previous.timeAndScene.subLocation) {
    for (const person of state.present) {
      if (person.name === ownKey || person.position ||
          observations.some(p => p.name === person.name && p.position !== undefined)) continue;
      person.position = present.find(p => p.name === person.name)?.position ?? "";
    }
  }
  const own = state.present.find(p => p.name === ownKey);
  // 到达后只结束原先的赶路动作，撑伞等仍可能继续；本棒重新注明的动作优先。
  if (own?.actionOngoing && own.position && own.position !== present.find(p => p.name === ownKey)?.position &&
      inTransit.test(own.action) && !inTransit.test(own.position) &&
      !observations.some(p => p.name === ownKey && (p.action !== undefined || p.actionOngoing !== undefined))) {
    own.action = "";
    delete own.actionOngoing;
  }
  for (const person of state.present) {
    if (person.kind === "npc") person.name = "npc:" + person.name;
  }
  actor.attire = state.roleAttire;
  actor.subtext = own?.subtext ?? actor.subtext ?? "";
  actor.mood = own?.mood ?? actor.mood ?? "";
  const { characterProfiles, goals, relationshipAndTone, notes } = state;
  actor.privateScene = { characterProfiles, goals, relationshipAndTone, notes, audienceEpoch: 0, witnessedNpcNames: [...presentNpcNames(state)] };
  return state;
}

export function publicRoomLedger(state: WindowSceneState): RoomLedger {
  return {
    timeAndScene: state.timeAndScene, spatialRelations: state.spatialRelations, userLocked: state.userLocked,
    positions: state.present.map(({ subtext, ...visible }) => ({ ...visible, mood: visible.kind === "npc" ? visible.mood : "" })),
  };
}
