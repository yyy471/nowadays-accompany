import {
  createEmptyWindowSceneState, mergeSceneLedgerPatch, prepareSceneForNextTurn,
  type SceneLedgerPatch, type ScenePatchMergeOptions, type WindowSceneState,
} from "../../domain/scene-ledger.js";
import type { RoomLedger, RoomSceneBoundary, RoomSeat } from "../../domain/room-turn.js";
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

/** 导演只读取当前公开的场景。只有演员会合并自己的私有记录。 */
function projectScene(ledger: RoomLedger | undefined, actor: Actor | undefined, cast: Cast): WindowSceneState {
  const state = createEmptyWindowSceneState("story");
  if (ledger) {
    state.timeAndScene = ledger.timeAndScene;
    state.spatialRelations = ledger.spatialRelations;
    state.userLocked = ledger.userLocked;
    state.present = ledger.positions.filter(p => !p.name.startsWith("role:") || cast.some(s => "role:" + s.roleId === p.name))
      .map(p => {
        const own = actor && p.name === "role:" + actor.roleId;
        return { ...p, subtext: own ? actor.subtext ?? "" : "", mood: own ? actor.mood ?? p.mood : p.kind === "npc" ? p.mood : "" };
      });
    if (state.present.length !== ledger.positions.length) state.spatialRelations = "";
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
export function preparePublicRoomScene(ledger: RoomLedger | undefined, cast: Cast, laterScene: boolean) {
  if (!ledger || !laterScene) return ledger;
  return publicRoomLedger(prepareSceneForNextTurn(projectScene(ledger, undefined, cast), {}, true));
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
  }, options);
  for (const person of state.present) {
    if (person.kind === "npc") person.name = "npc:" + person.name;
  }
  actor.attire = state.roleAttire;
  const own = state.present.find(p => p.name === ownKey);
  actor.subtext = own?.subtext ?? actor.subtext ?? "";
  actor.mood = own?.mood ?? actor.mood ?? "";
  const { characterProfiles, goals, relationshipAndTone, notes } = state;
  actor.privateScene = { characterProfiles, goals, relationshipAndTone, notes, witnessedNpcNames: [...presentNpcNames(state)] };
  return state;
}

export function publicRoomLedger(state: WindowSceneState): RoomLedger {
  return {
    timeAndScene: state.timeAndScene, spatialRelations: state.spatialRelations, userLocked: state.userLocked,
    positions: state.present.map(({ subtext, ...visible }) => ({ ...visible, mood: visible.kind === "npc" ? visible.mood : "" })),
  };
}
