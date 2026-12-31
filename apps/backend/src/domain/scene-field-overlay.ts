import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { BuiltinSceneGroupKey } from "./dialogue-preset.js";
import { peerPerspective } from "./peer-impression.js";
import { standingTerms } from "./scene-agreement.js";
import { prepareSceneForNextTurn, type SceneChangeFlags, type SceneLedgerPatch, type WindowSceneState } from "./scene-ledger.js";

export type SceneFieldStatus = "confirmed" | "pending" | "uncertain" | "locked";

/** 场景提取与延迟遮蔽共用的外显神情/表情载体正则，仅匹配可观察的外在神态，不匹配纯私密心理词。 */
export const OBSERVABLE_MOOD_CARRIER =
  /(?:神色|脸色|面色|表情|神情|神态|眉[头眼宇心]|皱[了起着]?眉|舒展(?:眉|开)|眼[神眸眶角]|红了?眼|眼眶发红|含泪|泪光|落泪|哽咽|嘴角|唇角|抿[了着]?唇|咬[了着]?唇|微笑|轻笑|冷笑|苦笑|笑意|笑了笑|叹了?口气|松了?口气|面无表情|面露|耳根发红|脸颊泛红|涨红了?脸)/u;
export interface SceneFieldAnchor {
  key: string;
  revision: number;
  sourceMessageId?: string;
  sourceSequence: number;
  manualRevision: number;
  status: SceneFieldStatus;
}
export interface PendingSceneField {
  key: string;
  baseRevision: number;
  baseManualRevision: number;
  operation: "verify" | "replace" | "clear";
}
export interface PendingSceneOverlay {
  messageId: string;
  windowId: string;
  sequence: number;
  stageEntryId: string;
  definitionRevision: number;
  presetVersion: number;
  fields: readonly PendingSceneField[];
}
export interface SceneFieldCommitResult {
  applied: string[];
  skipped: string[];
  conflicts: string[];
  stale: boolean;
  resultingVersion: number;
}

type Person = WindowSceneState["present"][number];
type Goal = WindowSceneState["goals"][number];

// 和账本增量键保持一致。名字、标题、便签原文不进入本机任务表和诊断。
const identity = (text: string) => createHash("sha256").update(text).digest("hex");
export const profileKey = (name: string) => "profile:" + identity(name);
export const noteKey = (note: string) => "note:" + identity(note);
export const goalKey = (title: string) => "goal:" + identity(title);

// 直聊只有一个主角色和一个用户。旧数据的重名、重复席位或无出处目标不按数组下标拆分。
export function personId(state: WindowSceneState, person: Pick<Person, "name" | "kind">): string {
  if (!person.name.trim() || state.present.filter(p => p.name === person.name).length > 1) return "";
  if (person.kind === "npc") return "npc:" + identity(person.name);
  return state.present.filter(p => p.kind === person.kind).length > 1 ? "" : person.kind;
}
export function goalField(state: WindowSceneState, goal: Pick<Goal, "title">): string {
  const matches = state.goals.filter(g => g.title === goal.title);
  return matches.length > 1 || (matches.length === 1 && !matches[0]!.lastStep) ? "goals" : goalKey(goal.title);
}

/** 只比较语义值。时空、人物和目标的内部属性不逐个拼接，短时动作和手持物可以单独过期。 */
export function sceneFields(state: WindowSceneState): Map<string, unknown> {
  const { location, subLocation, backgroundCategory, fixedAppearance, ...time } = state.timeAndScene;
  const fields = new Map<string, unknown>([
    ["place", { location, subLocation, backgroundCategory }], ["time", time], ["fixedAppearance", fixedAppearance],
    ["spatial", [state.spatialRelations, state.contactPresence]], ["relationship:tone", state.relationshipAndTone.tone],
    ["relationship:agreement", state.relationshipAndTone.relationshipDynamics],
    ["attire", state.roleAttire], ["userLocked", state.userLocked],
  ]);
  for (const person of state.present) {
    const id = personId(state, person);
    if (!id) { fields.set("present", state.present); continue; }
    const { action, actionOngoing, holding, position, mood, subtext, ...identityOnly } = person;
    fields.set("present:" + id, identityOnly);
    if (position) fields.set("position:" + id, position);
    if (holding) fields.set("holding:" + id, holding);
    if (action) fields.set("action:" + id, [action, actionOngoing]);
    if (mood) fields.set("mood:" + id, mood);
    if (subtext && id === "role") fields.set("subtext:role", subtext);
  }
  for (const entry of state.characterProfiles) fields.set(profileKey(entry.name), entry);
  for (const entry of state.goals) {
    const key = goalField(state, entry);
    fields.set(key, key === "goals" ? state.goals.filter(g => goalField(state, g) === "goals") : entry);
  }
  for (const note of state.notes) fields.set(noteKey(note), note);
  for (const [key, value] of Object.entries(state.custom)) fields.set("custom:" + key, value);
  for (const [key, value] of Object.entries(state.capturedBlocks)) fields.set("capture:" + key, value);
  return fields;
}

export function changedSceneFields(before: WindowSceneState, after: WindowSceneState): string[] {
  const left = sceneFields(before), right = sceneFields(after);
  return [...new Set([...left.keys(), ...right.keys()])].filter(key => !isDeepStrictEqual(left.get(key), right.get(key)));
}

export interface SceneFieldSignal {
  key: string;
  operation: PendingSceneField["operation"];
  dependsOn?: readonly string[];
}

/** 只标记需要核对的范围，不凭关键词写入事实。强信号无法归类时收窄到相关动作或环境。 */
export function pendingSceneSignals(state: WindowSceneState, groups: ReadonlySet<BuiltinSceneGroupKey>,
  reply: string, userLines: readonly string[], protectPlace: boolean): SceneFieldSignal[] {
  const signals = new Map<string, SceneFieldSignal>();
  function mark(key: string, dependsOn?: string[], operation: PendingSceneField["operation"] = "verify") {
    signals.set(key, { key, operation, ...(dependsOn && { dependsOn }) });
  }
  const text = [...userLines, reply].join("\n");
  if (groups.has("time_and_scene")) {
    // “取出了书”“找到了吗”没有到达新场所。单独的“到了”须有独立主语或句界。
    if (!protectPlace && /走进|走出|走入|进入|来到|抵达|到达|回到|赶到|去了|离开|换到|转到|挪到|搬到|身处|置身|现在在|已经在|换场|换个地方|(?:^|[\s，。！？*“我他她])(?:已经|终于)?(?:到了|进了|出了)/mu.test(text)) mark("place");
    if (/天色|天气|[下落]雨|[雨雪]停|下雪|放晴|阴天|阳光|灯光|光线|天亮|天黑|清晨|傍晚|深夜|时钟|[点时]整|[0-9一二三四五六七八九十]点/u.test(text)) mark("time");
    if (/陈设|布置|布局|装修|装潢|摆设|环境.{0,6}(?:变|不同)/u.test(text)) mark("fixedAppearance", ["place"]);
  }
  if (groups.has("present_and_spatial")) {
    // “那本书你带了吗”指向角色，不应把用户自己的手持物也遮住。
    const asksRole = (line: string) => /[你您].{0,20}(?:吗|呢|[?？])/u.test(line);
    const roleLines = [reply, ...userLines.filter(asksRole)].join("\n");
    const ownLines = userLines.filter(line => !asksRole(line)).join("\n");
    for (const [kind, lines] of [["role", roleLines], ["protagonist", ownLines]] as const) {
      const person = state.present.find(p => p.kind === kind);
      const id = person ? personId(state, person) : kind;
      const field = (name: string) => id ? name + ":" + id : "present";
      const holding = /取出|翻出|掏|拿|握|捧|端起|提起|递|交给|接过|抱着|拎|手中|手里|手上|放下|松开|收起|塞进|背包|包里|带了|携带|翻找|摸出|抽出|举起/u.test(lines);
      const moving = /站在|坐在|站到|坐到|靠近|走近|起身|挪|移步|退后|转身|上前|蹲下|坐下|坐直|走向|走进|走出|离开|进门|身旁|对面/u.test(lines);
      const identity = id ? ["present:" + id] : [];
      if (holding) mark(field("holding"), identity, /放下|松开|交给|递给|收起/u.test(lines) ? "clear" : "verify");
      if (moving) mark(field("position"), [...identity, "place", "spatial"]);
      if (/相隔|并肩|对坐|面对面|牵手|相拥|距离|身旁|对面|靠近|走近|接触/u.test(lines)) {
        mark("spatial", ["place", "position:role", "position:protagonist"]);
      }
      if (/松开|[抽收]了?回|移开/u.test(lines) || (!moving && !holding && /\*[^*]+\*|动作|忽然|突然|变了|不一样了|发生了变化/u.test(lines))) mark(field("action"), identity);
    }
    // 外显神情按发言来源严格隔离：角色神情只看 R1 非台词旁白；主角神情排除针对“你/您”的发问（如“你为什么皱眉？”），仅在用户自述旁白或以“我”为主语的神情句中标记。
    const stripQuoted = (s: string) => s.replace(/[“「『"][^”」』"]*[”」』"]/gu, " ");
    const roleNarration = stripQuoted(reply);
    const protagonistNarration = userLines
      .map(stripQuoted)
      .flatMap(line => line.split(/[。！？!?\n]+/u))
      .filter(clause => {
        const s = clause.trim();
        if (!s || !OBSERVABLE_MOOD_CARRIER.test(s)) return false;
        // 排除以“你/您”为主语的发问或动作句（如“你为什么皱眉？”“你为什么对我皱眉？”），保留“*我对你微笑。*”“*我对着你微笑。*”等主角面向对方的神情。
        if (/^[你您]/u.test(s) || /(?<![对朝向给冲看望替帮跟和]着?)(?<![对朝向给冲看望替帮跟和])[你您][^，,；;]{0,12}(?:皱|笑|神色|脸色|表情|神情|眼眶|红了眼|落泪|叹|松了口气|抿唇|咬唇)/u.test(s)) return false;
        return /\*[^*]+\*/u.test(s) || /(?:^|[，,；;\s（(*])我/u.test(s);
      })
      .join("\n");
    for (const [kind, narration] of [["role", roleNarration], ["protagonist", protagonistNarration]] as const) {
      if (!OBSERVABLE_MOOD_CARRIER.test(narration)) continue;
      const person = state.present.find(p => p.kind === kind);
      const id = person ? personId(state, person) : kind;
      mark(id ? "mood:" + id : "present", id ? ["present:" + id] : []);
    }
  }
  if (groups.has("character_profiles") && /身穿|穿着|外套|衣服|头发|发色|发型|眼睛|长相|戴着|外貌|模样|打扮/u.test(text)) {
    const named = state.characterProfiles.filter(p => text.includes(p.name));
    if (!named.length) mark("profileCandidate");
    for (const p of named) mark(profileKey(p.name));
  }
  if (groups.has("goals") && /答应|同意|负责|承诺|说定|约好|完成|办妥|取消|改口|拒绝|正在|开始|打算|我想|归还了|还完|改成|不做了/u.test(text)) {
    const goals = state.goals.filter(g => text.includes(g.title));
    if (!goals.length) mark("goalCandidate");
    for (const goal of goals) mark(goalField(state, goal));
  }
  if (groups.has("relationship_and_tone") && /语气|口气|关系|态度|和好|决裂|分手|冷淡|亲密|疏远/u.test(text)) mark("relationship:tone");
  if (groups.has("relationship_and_tone") && /约定|说定|说好|约好|规矩|取消|撤销|撤回|作废|改成|改为/u.test(text)) mark("relationship:agreement");
  if (groups.has("notes") && /便签|记下|线索|秘密|伏笔|别忘了/u.test(text)) {
    const notes = state.notes.filter(n => text.includes(n));
    if (!notes.length) mark("noteCandidate");
    for (const note of notes) mark(noteKey(note));
  }
  return [...signals.values()];
}

/** 多轮取并集，同一字段只接受晚于其最近确认且未越过手改的待办。返回值不修改持久快照。 */
export function projectSceneForPrompt(confirmed: WindowSceneState, anchors: readonly SceneFieldAnchor[],
  pending: readonly PendingSceneOverlay[], extra: readonly string[] = [], currentFrame = false): { state: WindowSceneState; uncertainKeys: readonly string[] } {
  const byKey = new Map(anchors.map(a => [a.key, a]));
  const dirty = new Set(anchors.filter(a => a.status === "uncertain" || a.status === "pending").map(a => a.key));
  for (const turn of pending) for (const field of turn.fields) {
    const anchor = byKey.get(field.key);
    if (anchor && (anchor.status === "locked" || anchor.sourceSequence > turn.sequence ||
        anchor.manualRevision !== field.baseManualRevision)) continue;
    dirty.add(field.key);
  }
  for (const key of extra) dirty.add(key);
  dirty.delete("attire");
  dirty.delete("userLocked");
  const state = currentFrame ? { ...confirmed } : prepareSceneForNextTurn(confirmed);
  const scene = { ...state.timeAndScene };
  if (dirty.has("place")) {
    scene.location = scene.subLocation = scene.fixedAppearance = "";
    delete scene.backgroundCategory;
  }
  if (dirty.has("fixedAppearance")) scene.fixedAppearance = "";
  if (dirty.has("time")) scene.storyTime = scene.weather = scene.lightingAndEnv = "";
  state.timeAndScene = scene;
  if (dirty.has("spatial") || dirty.has("place") || dirty.has("present") || [...dirty].some(key => key.startsWith("position:") || key.startsWith("present:"))) {
    state.spatialRelations = "";
    state.contactPresence = "unknown";
  }
  state.present = dirty.has("present") ? [] : confirmed.present.flatMap(person => {
    const id = personId(confirmed, person);
    if (dirty.has("present:" + id)) return [];
    // 旧账本重名或重复席位时不能凭下标决定究竟哪一人可信。
    if (!id && [...dirty].some(key => key.endsWith(":" + person.kind) ||
        (person.kind === "npc" && key.includes(":npc:")))) return [];
    const entry = { ...person };
    if (dirty.has("position:" + id) || dirty.has("place")) entry.position = "";
    if (dirty.has("action:" + id) || (!currentFrame && !entry.actionOngoing)) {
      entry.action = "";
      delete entry.actionOngoing;
    }
    if (dirty.has("holding:" + id)) entry.holding = "";
    if (dirty.has("mood:" + id)) entry.mood = "";
    if (id !== "role" || dirty.has("subtext:" + id)) entry.subtext = "";
    return [entry];
  });
  state.characterProfiles = state.characterProfiles.filter(p => !dirty.has(profileKey(p.name)));
  state.goals = state.goals.filter(g => !dirty.has(goalField(confirmed, g)));
  state.notes = state.notes.filter(n => !dirty.has(noteKey(n)));
  if (dirty.has("relationship") || dirty.has("relationship:tone") || dirty.has("relationship:agreement")) {
    const { tone, relationshipDynamics } = state.relationshipAndTone;
    state.relationshipAndTone = {
      tone: dirty.has("relationship") || dirty.has("relationship:tone") ? "" : tone,
      relationshipDynamics: dirty.has("relationship") || dirty.has("relationship:agreement")
        ? standingTerms(relationshipDynamics) : relationshipDynamics,
    };
  }
  state.custom = Object.fromEntries(Object.entries(state.custom).filter(([key]) => !dirty.has("custom:" + key)));
  return { state, uncertainKeys: [...dirty] };
}

export function describeUncertainFields(keys: readonly string[]): string {
  const labels: Record<string, string> = {
    place: "地点", time: "时间、天气与光照", fixedAppearance: "场景陈设", spatial: "相对位置",
    position: "站位", action: "动作", mood: "神情与情绪", subtext: "个人想法", present: "在场人物", holding: "手持物", profile: "人物档案", profileCandidate: "人物档案",
    goal: "目标进展", goals: "目标进展", goalCandidate: "新目标或进展", relationship: "关系与语气",
    note: "便签", noteCandidate: "新线索", custom: "自定义信息",
  };
  return [...new Set(keys.map(key => labels[key.split(":")[0]!] ?? "现场变化"))].join("、");
}

export type FieldTrust = NonNullable<SceneChangeFlags["fieldTrustV1"]>[number];
export interface SceneTrustDelta {
  acceptedKeys: string[];
  rejectedKeys: string[];
  missingRequiredBlock: boolean;
  wholeBlockInvalid: boolean;
  protocolState: "ok" | "partial" | "invalid" | "truncated";
  reasons: string[];
}

const volatile = /^(?:holding|position|action|mood|subtext):/u;
export function volatileSceneKeys(state: WindowSceneState): string[] {
  return [...sceneFields(state).keys()].filter(key => volatile.test(key) || key === "present" ||
    (key === "spatial" && !!(state.spatialRelations || (state.contactPresence && state.contactPresence !== "unknown"))));
}

/** 只有成功落入最终状态的显式字段才可同值复核。省略的属性（特别是持物）不是确认。 */
export function confirmedSceneKeys(state: WindowSceneState, patch: SceneLedgerPatch,
  enabled?: ReadonlySet<BuiltinSceneGroupKey>): string[] {
  const keys = new Set<string>();
  const allow = (key: BuiltinSceneGroupKey) => !enabled || enabled.has(key);
  const t = patch.timeAndScene;
  if (t && allow("time_and_scene")) {
    if (t.location !== undefined && t.location === state.timeAndScene.location) keys.add("place");
    if (t.fixedAppearance !== undefined && t.fixedAppearance === state.timeAndScene.fixedAppearance) keys.add("fixedAppearance");
    if (t.storyTime !== undefined && t.storyTime === state.timeAndScene.storyTime) keys.add("time");
  }
  if (allow("present_and_spatial")) {
    if (patch.spatialRelations !== undefined && patch.spatialRelations === state.spatialRelations) keys.add("spatial");
    if (patch.present) keys.add("present");
    for (const update of [...(patch.present ?? []), ...(patch.upsertPresent ?? [])]) {
      const person = state.present.find(p => p.name === update.name && (!update.kind || update.kind === p.kind));
      if (!person) continue;
      const id = personId(state, person);
      if (!id) continue;
      keys.add("present:" + id);
      for (const field of ["position", "holding", "action", "mood", "subtext"] as const) {
        if (update[field] !== undefined && update[field] === person[field]) keys.add(field + ":" + id);
      }
    }
  }
  const relation = patch.relationshipAndTone;
  if (allow("relationship_and_tone") && relation?.tone !== undefined && relation.tone === state.relationshipAndTone.tone) {
    keys.add("relationship:tone");
  }
  if (allow("relationship_and_tone") && relation?.relationshipDynamics !== undefined &&
      relation.relationshipDynamics === state.relationshipAndTone.relationshipDynamics) {
    keys.add("relationship:agreement");
  }
  if (allow("character_profiles")) for (const entry of patch.characterProfiles ?? []) {
    if (state.characterProfiles.some(p => p.name === entry.name)) keys.add(profileKey(entry.name));
  }
  return [...keys];
}

/** 外置提取的单项证据失败与内联分组失败共用字段锚点，不把无效约定升级成现场整体损坏。 */
export function rejectedExtractionKeys(state: WindowSceneState, groups: ReadonlySet<BuiltinSceneGroupKey>,
  rejected: ReadonlySet<string>): Set<string> {
  const dirty = new Set<string>();
  if (groups.has("time_and_scene")) {
    if (rejected.has("location") || rejected.has("subLocation")) dirty.add("place");
    if (rejected.has("fixedAppearance")) dirty.add("fixedAppearance");
    if (rejected.has("storyTime") || rejected.has("weather") || rejected.has("lightingAndEnv")) dirty.add("time");
  }
  if (groups.has("relationship_and_tone") && rejected.has("tone")) dirty.add("relationship:tone");
  if (groups.has("present_and_spatial")) {
    for (const key of volatileSceneKeys(state)) {
      const field = key.split(":")[0]!;
      if (rejected.has(field) || (field === "holding" && rejected.has("release"))) dirty.add(key);
    }
  }
  return dirty;
}

/** 失败线索只扩大待核范围。整块损坏不抹掉档案、目标、长期约定或衣柜。 */
export function sceneTrustKeys(state: WindowSceneState, groups: ReadonlySet<BuiltinSceneGroupKey>,
  delta: SceneTrustDelta, signals: readonly SceneFieldSignal[]): Set<string> {
  const rejected = new Set(delta.rejectedKeys);
  const whole = delta.wholeBlockInvalid || delta.missingRequiredBlock;
  const dirty = rejectedExtractionKeys(state, groups, rejected);
  const fields = sceneFields(state);
  const people = groups.has("present_and_spatial");
  if (people && (whole || rejected.has("upsertPresent") || rejected.has("present") || rejected.has("removePresentNames"))) {
    for (const key of volatileSceneKeys(state)) dirty.add(key);
  }
  if (people && (rejected.has("spatialRelations") || rejected.has("contactPresence"))) dirty.add("spatial");
  if (groups.has("time_and_scene") && rejected.has("timeAndScene")) {
    if (state.timeAndScene.location || state.timeAndScene.subLocation || state.timeAndScene.backgroundCategory) dirty.add("place");
    if (state.timeAndScene.storyTime || state.timeAndScene.weather || state.timeAndScene.lightingAndEnv) dirty.add("time");
    if (state.timeAndScene.fixedAppearance) dirty.add("fixedAppearance");
  }
  if (groups.has("relationship_and_tone") && (rejected.has("relationshipAndTone") ||
      (whole && state.relationshipAndTone.tone))) dirty.add("relationship:tone");
  for (const key of fields.keys()) {
    if (rejected.has("characterProfiles") && groups.has("character_profiles") && key.startsWith("profile:")) dirty.add(key);
    if (groups.has("goals") && (rejected.has("upsertGoals") || rejected.has("goals") || rejected.has("removeGoalTitles")) &&
        (key.startsWith("goal:") || key === "goals")) dirty.add(key);
    if (rejected.has("custom") && key.startsWith("custom:")) dirty.add(key);
  }
  for (const { key } of signals) {
    if (whole && (volatile.test(key) || ["place", "time", "fixedAppearance", "spatial", "relationship:tone", "present"].includes(key)) &&
        fields.has(key)) dirty.add(key);
  }
  return dirty;
}

/** 只传一个人的原话。短时的“没事了”也只撤下本人旧状态，不证明误会消除或双方和好。 */
export function settlesConflict(lines: readonly string[], channel: "scene" | "phone" = "scene") {
  const text = lines.join("\n").trim();
  return /^(?:[“「『"])?我(?:已经|现在)?没事了[。！!啦]*[”」』"]?$/u.test(text) || peerPerspective(text,channel).released;
}

/** 只读表演投影。余韵没有场记写权，也不成为下轮事实来源。 */
export function projectEmotionalInertia(scene: WindowSceneState,
    ages: { mood: number; subtext: number; tone: number; protagonist?: number },
    flags: { gap: boolean; laterScene: boolean; playerSettled?: boolean }) {
  const { gap, laterScene } = flags;
  const own = scene.present.find(p => p.kind === "role" && personId(scene, p) === "role");
  const emotionalResidue = !laterScene && own?.mood && (gap || ages.mood >= 2) && ages.mood < (gap ? 3 : 5)
    ? own.mood : undefined;
  const state = { ...scene, present: scene.present.map(entry => entry.kind !== "role" ? {
    ...entry, subtext: "",
    mood: laterScene || gap || (entry.kind === "protagonist" && (flags.playerSettled || (ages.protagonist ?? 0) >= 2))
      ? "" : entry.mood,
  } : {
    ...entry, mood: laterScene || gap || ages.mood >= 2 ? "" : entry.mood,
    subtext: laterScene || gap || ages.subtext >= 2 ? "" : entry.subtext,
  }), relationshipAndTone: { ...scene.relationshipAndTone,
    tone: laterScene || gap || ages.tone >= 2 ? "" : scene.relationshipAndTone.tone } };
  return { state, emotionalResidue };
}
