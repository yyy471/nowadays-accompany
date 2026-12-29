import { isDeepStrictEqual } from "node:util";
import {
  extractChangedSectionKeys,
  MAX_SCENE_GOALS,
  MAX_SCENE_NOTES,
  MAX_SCENE_PRESENT,
  MAX_SCENE_PROFILES,
  mergeSceneLedgerPatch,
  prepareSceneForNextTurn,
  sceneLedgerPatchSchema,
  type DialogueMode,
  type SceneChangeFlags,
  type SceneLedgerPatch,
  type ScenePatchMergeOptions,
  type WindowSceneState,
} from "../../domain/scene-ledger.js";

interface AmendmentTurn {
  messageId: string;
  sequence: number;
  resetScene: boolean;
  protectPlace: boolean;
}

export interface SceneAmendmentInput {
  windowId: string;
  dialogueMode: DialogueMode;
  expectedVersion: number;
  stageEntryId: string;
  chain: readonly AmendmentTurn[];
  patch: SceneLedgerPatch | null;
  movedActors?: ScenePatchMergeOptions["movedActors"];
  invalid: boolean;
  relationshipEvidence?: ScenePatchMergeOptions["relationshipEvidence"];
  goalEvidence: NonNullable<ScenePatchMergeOptions["goalEvidence"]>;
  allowedBuiltinGroups: NonNullable<ScenePatchMergeOptions["allowedBuiltinGroups"]>;
  now: string;
}

interface Frame {
  snapshot: WindowSceneState;
  changeFlags: SceneChangeFlags;
}

/** 已交付的地点标记和演出由前台负责。辅助模型不能反向切换预设服饰（baseOutfitId）、阶段或覆盖整组，仅允许提交经核验的 roleAttire 穿着状态。 */
function amendmentPatch(patch: SceneLedgerPatch, protectPlace: boolean): SceneLedgerPatch {
  const { roleAttire, upsertPresent, spatialRelations, characterProfiles, upsertGoals, relationshipAndTone, appendNotes } = patch;
  const safeAttire = roleAttire && (roleAttire.state === "intact" || (roleAttire.state === "modified" && roleAttire.effectiveClothing))
    ? (roleAttire.state === "intact"
        ? { state: "intact" as const }
        : { state: "modified" as const, effectiveClothing: roleAttire.effectiveClothing })
    : undefined;
  const result: SceneLedgerPatch = {
    ...(safeAttire ? { roleAttire: safeAttire } : {}),
    upsertPresent, spatialRelations, characterProfiles, upsertGoals, relationshipAndTone, appendNotes,
  };
  if (patch.timeAndScene) {
    const { clockMode: _clock, backgroundCategory: _category, ...time } = patch.timeAndScene;
    if (protectPlace) {
      delete time.location;
      delete time.subLocation;
    }
    result.timeAndScene = time;
  }
  return result;
}

/** 只沿用前驱真正改变、且后继仍与前驱原值一致的字段。后继自己写过的字段以已交付快照为准。 */
function carryFields<T extends object>(before: T, after: T, stored: T): T {
  const result = { ...stored };
  const keys = new Set([...Object.keys(before), ...Object.keys(after)] as (keyof T)[]);
  for (const key of keys) {
    if (isDeepStrictEqual(before[key], after[key]) || !isDeepStrictEqual(before[key], stored[key])) continue;
    if (after[key] === undefined) delete result[key];
    else result[key] = after[key];
  }
  return result;
}

/** 列表按身份比对，不能用数组位置推断同一人或同一目标。后继新增和移除的成员保持原样。 */
function carryEntries<T extends object>(before: T[], after: T[], stored: T[], key: (entry: T) => string,
  limit: number, carry?: (before: T, after: T, stored: T) => T): T[] {
  if (isDeepStrictEqual(before, after)) return stored;
  if (isDeepStrictEqual(before, stored)) return after;
  const previous = new Map(before.map(entry => [key(entry), entry]));
  const corrected = new Map(after.map(entry => [key(entry), entry]));
  const result = stored.flatMap(entry => {
    const original = previous.get(key(entry));
    if (!original) return [entry];
    const update = corrected.get(key(entry));
    if (isDeepStrictEqual(original, entry)) return update ? [update] : [];
    return [update && carry ? carry(original, update, entry) : entry];
  });
  for (const entry of after) {
    if (result.length === limit) break;
    if (!previous.has(key(entry)) && !result.some(other => key(other) === key(entry))) result.push(entry);
  }
  return result;
}

/** 对同一前台边界分别重放补写前后的状态。跳时、换场和瞬时动作清理全部使用正式领域规则。 */
function nextFrame(before: WindowSceneState, after: WindowSceneState, stored: Frame, turn: AmendmentTurn,
  options: ScenePatchMergeOptions): Frame {
  const { timeAndScene: place } = stored.snapshot;
  const protectedPlace = turn.protectPlace || place.location !== before.timeAndScene.location ||
    place.subLocation !== before.timeAndScene.subLocation;
  const advance = (state: WindowSceneState) => {
    const ready = prepareSceneForNextTurn(state, { ...options, decayEmotion: true }, turn.resetScene);
    if (!protectedPlace) return { state: ready, changeFlags: stored.changeFlags };
    return mergeSceneLedgerPatch(ready, {
      timeAndScene: {
        location: place.location, subLocation: place.subLocation, backgroundCategory: place.backgroundCategory,
      },
      changeFlags: stored.changeFlags,
    }, options);
  };
  const original = advance(before).state;
  const carried = advance(after);
  const snapshot = carrySceneChanges(original, carried.state, stored.snapshot);
  if (protectedPlace) {
    snapshot.timeAndScene.location = place.location;
    snapshot.timeAndScene.subLocation = place.subLocation;
    if (place.backgroundCategory === undefined) delete snapshot.timeAndScene.backgroundCategory;
    else snapshot.timeAndScene.backgroundCategory = place.backgroundCategory;
  }
  return { snapshot, changeFlags: carried.changeFlags };
}

/** 将历史补写的有效差量投到后继或手改后的当前窗口，不以历史回放覆盖当前窗口。 */
export function carrySceneChanges(original: WindowSceneState, corrected: WindowSceneState, current: WindowSceneState) {
  const snapshot = carryFields(original, corrected, current);
  snapshot.timeAndScene = carryFields(original.timeAndScene, corrected.timeAndScene, current.timeAndScene);
  snapshot.present = carryEntries(original.present, corrected.present, current.present, p => p.name,
    MAX_SCENE_PRESENT, (old, updated, current) => {
      if (current.kind !== old.kind || updated.kind !== old.kind) return current;
      return carryFields(old, updated, current);
    });
  snapshot.characterProfiles = carryEntries(original.characterProfiles, corrected.characterProfiles,
    current.characterProfiles, p => p.name, MAX_SCENE_PROFILES, carryFields);
  // 一个目标的出处、进度和状态是同一份证据，不逐字段拼接。
  snapshot.goals = carryEntries(original.goals, corrected.goals, current.goals, g => g.title, MAX_SCENE_GOALS);
  if (!isDeepStrictEqual(original.notes, corrected.notes) && !isDeepStrictEqual(original.notes, current.notes)) {
    const added = corrected.notes.filter(note => !original.notes.includes(note) && !current.notes.includes(note));
    const later = current.notes.filter(note => !original.notes.includes(note));
    snapshot.notes = [...current.notes.filter(note => original.notes.includes(note) && corrected.notes.includes(note)),
      ...added, ...later].slice(-MAX_SCENE_NOTES);
  }
  return snapshot;
}

/** 队首的回合边界已经在前台结算过。补写不再清理本轮动作、不再切换锚点，也不复制候选到后续回合。 */
export function amendSceneFrames(input: SceneAmendmentInput, originals: readonly Frame[]) {
  const frames = [...originals];
  const lastChanged = new Map<string, number>();
  const head = originals[0]!;
  if (input.invalid || !input.patch) return { frames, lastChanged, invalid: input.invalid };
  const parsed = sceneLedgerPatchSchema.safeParse(input.patch);
  if (!parsed.success) return { frames, lastChanged, invalid: true };
  const options: ScenePatchMergeOptions = {
    allowedBuiltinGroups: input.allowedBuiltinGroups,
    relationshipEvidence: input.relationshipEvidence ?? {},
    goalEvidence: { ...input.goalEvidence, assisted: true, checkProgress: true },
  };
  const patch = amendmentPatch(parsed.data, input.chain[0]!.protectPlace);
  // 迁移主体仅限队首这次提交。后继按各自已交付的镜头重放。
  const merged = mergeSceneLedgerPatch(head.snapshot, { ...patch, changeFlags: head.changeFlags },
    { ...options, movedActors: input.movedActors });
  const changed = extractChangedSectionKeys(head.snapshot, merged.state);
  if (!changed.length) {
    // 正式来源和临时编号的核对结果可能不同。全拒时保留原快照，不能把旧目标当成本轮已通过。
    const invalid = !!patch.upsertGoals?.length && !patch.upsertGoals.some(goal => merged.state.goals.some(saved =>
      saved.title === goal.title && saved.progress === goal.progress && saved.lastStep?.step === goal.step &&
      input.goalEvidence.lines.some(line => saved.lastStep?.sequence === line.sequence && saved.lastStep.source === line.source)));
    return { frames, lastChanged, invalid };
  }
  frames[0] = { snapshot: merged.state, changeFlags: merged.changeFlags };
  for (const key of changed) lastChanged.set(key, input.chain[0]!.sequence);
  for (let i = 1; i < frames.length; i++) {
    const prior = frames[i - 1]!.snapshot;
    const turn = input.chain[i]!;
    const original = originals[i]!;
    const frame = nextFrame(originals[i - 1]!.snapshot, prior, original, turn, options);
    if (!isDeepStrictEqual(frame.snapshot, original.snapshot) ||
        !isDeepStrictEqual(frame.changeFlags, original.changeFlags)) frames[i] = frame;
    // 继承沿用原出处。后续清场或前台改写才把对应分组的变化序号向后推进。
    for (const key of extractChangedSectionKeys(prior, frame.snapshot)) {
      if (lastChanged.has(key)) lastChanged.set(key, turn.sequence);
    }
  }
  return { frames, lastChanged, invalid: false };
}
