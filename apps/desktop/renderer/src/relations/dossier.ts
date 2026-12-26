/** 关系页纯逻辑：角色切换门闩、状态原文和记忆投影。不写界面，也不补虚构经历。 */

export interface RoleTicket { token: number; roleId: string }
export interface RoleRequestGate {
  begin(nextRoleId: string): RoleTicket;
  accept(ticket: RoleTicket): boolean;
  currentRoleId(): string;
}
export interface StateLine { key: string; label: string; value: string }
/** 各分组是否仍在读取；已返回的分组先展示，慢的一篇不挡住其余资料。 */
export interface RelationPending {
  events: boolean;
  summaries: boolean;
  diaries: boolean;
}
export interface RelationPacket {
  roleId: string;
  displayName: string;
  /** 设置页维护的人物介绍，可为空串。 */
  bioText: string;
  isBuiltin: boolean;
  definitionText: string;
  definitionRevision: number;
  createdAt: string;
  stateLines: StateLine[];
  sentence: string;
  portraitUrl: string | null;
  events: RelationEvent[];
  diaries: RelationDiary[];
  summaries: RelationSummary[];
  memoryError: string;
  diaryError: string;
  pending: RelationPending;
}
export interface RelationEvent {
  id: string;
  date: string;
  title: string;
  summary: string;
  subjective: string;
  evidenceIds: string[];
  consultedRoleIds?: string[];
}
export interface RelationDiary {
  id: string;
  date: string;
  title: string;
  paragraphs: string[];
  eventIds?: readonly string[];
}
export interface RelationSummary {
  id: string;
  date: string;
  title: string;
  summary: string;
}
interface ExperienceDay {
  date: string;
  events: RelationEvent[];
  summaries: RelationSummary[];
  diaries: RelationDiary[];
}

/** 只以已有经历、概况开页。日记同日只用于导航，具体关联另看 eventIds。 */
export function experienceDays(packet: Pick<RelationPacket, 'events' | 'summaries' | 'diaries'>): ExperienceDay[] {
  const days = new Map<string, ExperienceDay>();
  function day(date: string) {
    const key = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '';
    if (!days.has(key)) days.set(key, { date: key, events: [], summaries: [], diaries: [] });
    return days.get(key)!;
  }
  for (const event of packet.events) day(event.date).events.push(event);
  for (const summary of packet.summaries) day(summary.date).summaries.push(summary);
  for (const diary of packet.diaries) {
    if (diary.date) days.get(diary.date)?.diaries.push(diary);
  }
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date));
}

export interface RelationUi {
  roleId: string;
  view: "home" | "experiences" | "diary" | "profile";
  packet: RelationPacket | null;
  openEventId: string | null;
  evidenceId: string | null;
  diaryIndex: number;
  error: string;
}
export type RelationAction =
  | { type: "switch"; roleId: string }
  | { type: "loaded"; roleId: string; packet: RelationPacket }
  | { type: "failed"; roleId: string; error: string }
  | { type: "view"; view: RelationUi["view"] }
  | { type: "diary"; index: number }
  | { type: "readDiary"; id: string }
  | { type: "event"; eventId: string }
  | { type: "evidence"; evidenceId: string };

const SKIPPED_STATE_KEYS = new Set(["outfitId"]);

export function createRoleRequestGate(): RoleRequestGate {
  let generation = 0;
  let roleId = "";
  return {
    begin(nextRoleId) {
      roleId = nextRoleId;
      generation += 1;
      return { token: generation, roleId };
    },
    accept(ticket) {
      return !!ticket && ticket.token === generation && ticket.roleId === roleId;
    },
    currentRoleId() {
      return roleId;
    }
  };
}

export function initialRelationUi(roleId = ""): RelationUi {
  return {
    roleId,
    view: "home",
    packet: null,
    openEventId: null,
    evidenceId: null,
    diaryIndex: 0,
    error: ""
  };
}

/** 换人时立刻丢掉上一份介绍、经历、日记和依据，视图层级保持不变。 */
export function reduceRelation(state: RelationUi, action: RelationAction): RelationUi {
  if (action.type === "switch") {
    return {
      ...state,
      roleId: action.roleId,
      packet: null,
      openEventId: null,
      evidenceId: null,
      diaryIndex: 0,
      error: ""
    };
  }
  if (action.type === "loaded") {
    if (action.roleId !== state.roleId) return state;
    // 日记分批到达：补入排序靠前的日记会把后面的条目整体后移，
    // 按 id 重新定位，用户正在读的那一篇不会被换掉。
    const selected = state.packet?.diaries[state.diaryIndex];
    let diaryIndex = state.diaryIndex;
    if (selected) {
      const nextIndex = action.packet.diaries.findIndex(item => item.id === selected.id);
      diaryIndex = nextIndex >= 0
        ? nextIndex
        : Math.min(state.diaryIndex, Math.max(0, action.packet.diaries.length - 1));
    }
    return { ...state, packet: action.packet, error: "", diaryIndex };
  }
  if (action.type === "failed") {
    if (action.roleId !== state.roleId) return state;
    return { ...state, error: action.error };
  }
  if (action.type === "view") {
    return { ...state, view: action.view, openEventId: null, evidenceId: null };
  }
  if (action.type === "readDiary") {
    const diaryIndex = visiblePacket(state)?.diaries.findIndex(item => item.id === action.id) ?? -1;
    return diaryIndex < 0 ? state : { ...state, diaryIndex };
  }
  if (action.type === "diary") {
    return { ...state, diaryIndex: action.index };
  }
  if (action.type === "event") {
    const same = state.openEventId === action.eventId;
    return { ...state, openEventId: same ? null : action.eventId, evidenceId: null };
  }
  if (action.type === "evidence") {
    return { ...state, evidenceId: state.evidenceId === action.evidenceId ? null : action.evidenceId };
  }
  return state;
}

export function visiblePacket(state: RelationUi): RelationPacket | null {
  if (!state.packet || state.packet.roleId !== state.roleId) return null;
  return state.packet;
}

export function profileModel(state: RelationUi, listName = ""): { name: string; definition: string; lines: StateLine[]; loading: boolean; missing: boolean } {
  const packet = visiblePacket(state);
  if (!packet) {
    return { name: listName, definition: "", lines: [], loading: state.roleId !== "" && state.error === "", missing: state.roleId === "" };
  }
  return {
    name: packet.displayName || listName,
    definition: packet.definitionText,
    lines: packet.stateLines,
    loading: false,
    missing: false
  };
}

export function stateLines(state: Record<string, unknown> | null | undefined): StateLine[] {
  if (!state || typeof state !== "object") return [];
  const lines: StateLine[] = [];
  for (const [key, value] of Object.entries(state)) {
    if (SKIPPED_STATE_KEYS.has(key) || typeof value !== "string") continue;
    const text = value.trim();
    if (!text) continue;
    lines.push({ key, label: stateLabel(key), value: text });
    if (lines.length >= 6) break;
  }
  return lines;
}

export function stateSentence(state: Record<string, unknown> | null | undefined): string {
  const preferred = ["moodSummary", "note", "mood", "心境", "关注事项", "关系感受", "目标"];
  for (const key of preferred) {
    const value = state?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  // 服饰确认日期属于资料字段，不能单独充当近况。
  return stateLines(state).find(line => line.key !== "outfitReviewedOn")?.value ?? "";
}

function stateLabel(key: string): string {
  const known: Record<string, string> = {
    mood: "近况",
    moodSummary: "近况",
    outfitReviewedOn: "服饰确认日期",
    note: "近况",
    心境: "心境",
    关注: "关注",
    关注事项: "关注",
    关系感受: "关系感受",
    目标: "目标"
  };
  return known[key] ?? key;
}

/** 目录只展示已读取的记录。日记预览跟随阅读位置，经历沿用内页的日期排序。 */
export function relationPreviews(packet: RelationPacket, diaryIndex: number) {
  const day = experienceDays({ events: packet.events, summaries: packet.summaries, diaries: [] })[0];
  const record = day?.events[0] ?? day?.summaries[0];
  const diary = packet.diaries[diaryIndex] ?? packet.diaries[0];
  const intro = (packet.isBuiltin && packet.bioText.trim()) || packet.definitionText.trim();
  return {
    experiences: record?.title || record?.summary ||
      (packet.pending.events || packet.pending.summaries ? '正在读取经历…' : packet.memoryError ? '经历暂时无法读取' : '还没有经历'),
    diary: diary?.title || (packet.pending.diaries ? '正在读取日记…' : packet.diaryError ? '日记暂时无法读取' : '还没有日记'),
    profile: intro.split(/\r?\n/, 1)[0].replace(/^#+\s*/, '') || '还没有介绍'
  };
}

export function splitDefinition(text: string): { quote: string; body: string } {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { quote: "", body: "" };
  const parts = trimmed.split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
  if (parts.length > 1) return { quote: parts[0], body: parts.slice(1).join("\n\n") };
  return { quote: "", body: trimmed };
}

export function diaryTitle(content: string, date: string): string {
  const lines = String(content ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const heading = lines.find(line => line.startsWith("#"));
  const source = heading ? heading.replace(/^#+\s*/, "") : lines.find(line => !line.startsWith("#"));
  const title = (source || date || "日记").replace(/^#+\s*/, "").trim();
  return [...title].slice(0, 40).join("");
}

export function diaryParagraphs(content: string): string[] {
  const body = String(content ?? "")
    .split(/\r?\n/)
    .filter(line => !line.trim().startsWith("#"))
    .join("\n")
    .trim();
  if (!body) return [];
  return body.split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
}

export function formatExperienceDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ""));
  if (!match) return String(value ?? "");
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function projectSearchItem(item: { id: string; type: string; title?: string; snippet?: string }): { id: string; type: string; title: string; snippet: string; date: string } {
  return {
    id: item.id,
    type: item.type,
    title: item.title || "未命名记录",
    snippet: item.snippet || "",
    date: ""
  };
}
