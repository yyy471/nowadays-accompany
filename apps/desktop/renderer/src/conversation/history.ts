/**
 * 对话历史纯逻辑：按日统计、字面关键词检索、命中片段与上下文。
 * 不读写 DOM，也不产生展示用之外的虚构内容。
 */
import type {
  AttachmentHistoryFilter,
  MessageAttachmentView,
  MessageReferenceView,
  SegmentBackground,
} from './api-types';

export type HistoryAttachmentFilter = AttachmentHistoryFilter;

export interface PerfRow {
  performancePublished?: true;
  channel?: "scene" | "phone";
  sequence?: number;
  deliveredReceipt?: string;
  id: number;
  messageId: string;
  segmentId: string;
  ordinal: number;
  role: 'user' | 'assistant';
  text: string;
  format?: 'markdown' | 'literal';
  wholeStorySpeech?: boolean;
  otherSpeaker?: string;
  action: string;
  actionVisible: boolean;
  sprite: string | null;
  outfitId?: string | null;
  homeAssetId?: string | null;
  voiceEmotion?: string | null;
  spriteMotion?: import('../types').SpriteMotion | null;
  background?: SegmentBackground;
  /** DL-232：消息附件；用户消息取发送顺序，助手交付挂在回复末行。 */
  attachments?: MessageAttachmentView[];
  /** DL-232：消息附带的普通引用（消息、附件与页码/行号）。 */
  references?: MessageReferenceView[];
  status: 'completed' | 'interrupted' | 'failed';
  createdAt: number;
}

export interface DaySummary {
  key: string;
  count: number;
  ids: number[];
  rounds: Set<string>;
}

export interface SnippetCard {
  targetId: number;
  key: string;
  lines: Array<PerfRow & { main: boolean }>;
}

export const SESSION_GAP_MS = 45 * 60000;

export interface HistoryMessageEntry {
  messageId: string;
  targetId: number;
  role: 'user' | 'assistant';
  createdAt: number;
  status: 'completed' | 'interrupted' | 'failed';
  segments: PerfRow[];
}

export interface HistorySession {
  id: string;
  key: string;
  startedAt: number;
  endedAt: number;
  messageCount: number;
  entries: HistoryMessageEntry[];
}

export function dayKey(value: number | string | Date): string {
  const date = new Date(value);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

export function keyToDate(key: string): Date {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day);
}

export function dateLabel(key: string): string {
  const [year, month, day] = key.split('-').map(Number);
  return `${year}年${month}月${day}日`;
}

/** 字面、不区分大小写、空格分隔的 AND 检索；从不使用正则或 HTML。 */
export function termsFor(query: string): string[] {
  return [...new Set(String(query || '').trim().split(/\s+/u).filter(Boolean).map(term => term.toLocaleLowerCase('zh-CN')))];
}

export function textFor(row: PerfRow): string {
  const attachmentNames = row.attachments?.map(attachment => attachment.fileName).join('\n') ?? '';
  const refNames = row.references?.map(ref => `${ref.fileName ?? ''}\n${ref.excerpt ?? ''}`).join('\n') ?? '';
  return `${row.actionVisible && row.action ? `${row.action}\n` : ''}${row.text || ''}${attachmentNames ? `\n${attachmentNames}` : ''}${refNames ? `\n${refNames}` : ''}`;
}

/** DL-232：历史消息按全部／图片／文档与文件／角色交付筛选，不改动原消息顺序。 */
export function filterHistoryRows(rows: readonly PerfRow[], filter: HistoryAttachmentFilter): PerfRow[] {
  if (filter === 'all') return [...rows];
  return rows.filter(row => {
    const items = row.attachments ?? [];
    if (items.length === 0) return false;
    if (filter === 'image') return items.some(item => item.kind === 'image');
    if (filter === 'document') return items.some(item => item.kind !== 'image');
    return row.role === 'assistant';
  });
}

function matches(row: PerfRow, terms: string[]): boolean {
  const text = textFor(row).toLocaleLowerCase('zh-CN');
  return terms.length > 0 && terms.every(term => text.includes(term));
}

export function rangesFor(text: string, query: string): Array<[number, number]> {
  const lower = text.toLocaleLowerCase('zh-CN');
  const ranges: Array<[number, number]> = [];
  for (const term of termsFor(query)) {
    let at = lower.indexOf(term);
    while (at !== -1) {
      ranges.push([at, at + term.length]);
      at = lower.indexOf(term, at + Math.max(1, term.length));
    }
  }
  ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

export function snippet(text: string, query: string, max = 120): string {
  if (text.length <= max) return text;
  const terms = termsFor(query);
  const lower = text.toLocaleLowerCase('zh-CN');
  let at = Infinity;
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index >= 0) at = Math.min(at, index);
  }
  const start = Number.isFinite(at) ? Math.max(0, at - 30) : 0;
  return `${start ? '…' : ''}${text.slice(start, start + max)}${start + max < text.length ? '…' : ''}`;
}

export function findHits(rows: PerfRow[], query: string): PerfRow[] {
  const terms = termsFor(query);
  return terms.length ? rows.filter(row => matches(row, terms)) : [];
}

export function buildDays(rows: PerfRow[]): DaySummary[] {
  const map = new Map<string, DaySummary>();
  for (const row of rows) {
    const key = dayKey(row.createdAt);
    let day = map.get(key);
    if (!day) {
      day = { key, count: 0, ids: [], rounds: new Set() };
      map.set(key, day);
    }
    day.rounds.add(row.messageId ?? String(row.id));
    day.count = day.rounds.size;
    day.ids.push(row.id);
  }
  return [...map.values()].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

export function calendarDays(first: string, last: string): string[] {
  const days: string[] = [];
  for (let date = keyToDate(first); dayKey(date) <= last; date = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)) {
    days.push(dayKey(date));
  }
  return days;
}

export function dotTier(count: number): 1 | 2 | 3 {
  return count >= 10 ? 3 : count >= 5 ? 2 : 1;
}

/** 一张片段卡对应一处命中（或一段连续对话），取命中所在一行前后各一条。 */
export function daySnippets(rows: PerfRow[], key: string, query: string): SnippetCard[] {
  const day = rows.filter(row => dayKey(row.createdAt) === key);
  if (!day.length) return [];
  const terms = termsFor(query);
  let targets: PerfRow[];
  if (terms.length) {
    targets = day.filter(row => matches(row, terms));
  } else {
    const sessions: PerfRow[][] = [];
    let current: PerfRow[] = [];
    for (const row of day) {
      const prev = current.at(-1);
      if (prev && row.createdAt - prev.createdAt > SESSION_GAP_MS) {
        sessions.push(current);
        current = [];
      }
      current.push(row);
    }
    if (current.length) sessions.push(current);
    targets = sessions.map(session => session.find(row => row.role === 'assistant' && (row.text || row.actionVisible)) || session[0]);
  }
  const positions = new Map(day.map((row, index) => [row.id, index]));
  return targets.map(target => {
    const index = positions.get(target.id)!;
    return {
      targetId: target.id,
      key,
      // 检索返回的非连续消息不能被当作相邻上下文。
      lines: [day[index - 1], target, day[index + 1]]
        .map((row, offset) => row && (row.messageId === target.messageId || (row.id >= 0 && target.id >= 0))
          ? { ...row, main: offset === 1 } : null)
        .filter((row): row is PerfRow & { main: boolean } => row !== null)
    };
  });
}

/** 将同一天内的句段合并为完整消息，并按时间间隔拆分为多个对话时段。 */
export function daySessions(rows: PerfRow[], key?: string): HistorySession[] {
  const day = key ? rows.filter(row => dayKey(row.createdAt) === key) : rows;
  if (!day.length) return [];

  const entries: HistoryMessageEntry[] = [];
  for (const row of day) {
    const messageId = row.messageId ?? String(row.id);
    const last = entries.at(-1);
    if (last && last.messageId === messageId) {
      last.segments.push(row);
      if (row.status === 'interrupted') last.status = 'interrupted';
      else if (last.status !== 'interrupted') last.status = row.status;
    } else {
      entries.push({
        messageId,
        targetId: row.id,
        role: row.role,
        createdAt: row.createdAt,
        status: row.status,
        segments: [row],
      });
    }
  }

  const sessions: HistorySession[] = [];
  let bucket: HistoryMessageEntry[] = [];
  const flush = () => {
    if (!bucket.length) return;
    const date = dayKey(bucket[0].createdAt);
    sessions.push({
      id: `${date}-${bucket[0].targetId}`,
      key: date,
      startedAt: bucket[0].createdAt,
      endedAt: bucket.at(-1)!.createdAt,
      messageCount: bucket.length,
      entries: bucket,
    });
    bucket = [];
  };

  for (const entry of entries) {
    const prev = bucket.at(-1);
    if (prev && (entry.createdAt - prev.createdAt > SESSION_GAP_MS || dayKey(prev.createdAt) !== dayKey(entry.createdAt))) {
      flush();
    }
    bucket.push(entry);
  }
  flush();
  return sessions;
}
