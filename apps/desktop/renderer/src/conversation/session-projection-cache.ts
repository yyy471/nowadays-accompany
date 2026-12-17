import type { MessageView, SegmentView } from './api-types';
import type { PerfRow } from './history';
import { latestRoundMessages } from './latest-turn';
import { rowsForMessage } from './window-model';

export interface ProjectionRevision {
  messageRevision: number;
  segmentRevision: number;
  annotationRevision: number;
  visibilityRevision: number;
}

export interface MessageEntry {
  record: MessageView;
  segments: SegmentView[];
  revision?: ProjectionRevision;
}

export interface MessageProjection {
  readonly messageId: string;
  readonly revision: Readonly<ProjectionRevision>;
  readonly rows: readonly PerfRow[];
}

export function revisionOf(entry: { revision?: ProjectionRevision }): ProjectionRevision {
  return entry.revision ?? { messageRevision: 0, segmentRevision: 0, annotationRevision: 0, visibilityRevision: 0 };
}

function sameRevision(a: ProjectionRevision, b: ProjectionRevision) {
  return a.messageRevision === b.messageRevision && a.segmentRevision === b.segmentRevision &&
    a.annotationRevision === b.annotationRevision && a.visibilityRevision === b.visibilityRevision;
}

function sameRow(a: PerfRow, b: PerfRow) {
  const keys = Object.keys(a) as (keyof PerfRow)[];
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && a[k] === b[k]);
}

/** 行里的附件、引用和地点来自接口对象；只冻结投影自己的副本，不改变源数据。 */
function freezeRow(row: PerfRow): PerfRow {
  if (row.background) row.background = Object.freeze({ ...row.background });
  if (row.attachments) {
    row.attachments = row.attachments.map(item => Object.freeze({ ...item,
      ...(item.publication && { publication: Object.freeze({ ...item.publication }) }) }));
    Object.freeze(row.attachments);
  }
  if (row.references) {
    row.references = row.references.map(item => Object.freeze({ ...item,
      ...(item.locator && { locator: Object.freeze({ ...item.locator }) }) }));
    Object.freeze(row.references);
  }
  return Object.freeze(row);
}

/** 只缓存整条消息。已读位置、分页来源和回看模式均不参与键。 */
export class SessionProjectionCache {
  private readonly entries = new Map<string, { record: MessageView; segments: SegmentView[]; value: MessageProjection }>();
  private computations = 0;

  constructor(private readonly idFor: (anchor: string) => number, private readonly capacity = 512) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('INVALID_PROJECTION_CAPACITY');
  }

  get size() { return this.entries.size; }
  get computed() { return this.computations; }

  project(entry: MessageEntry): MessageProjection {
    const { record, segments } = entry;
    const { messageId } = record;
    const revision = revisionOf(entry);
    const hit = this.entries.get(messageId);
    if (hit) {
      this.entries.delete(messageId);
      if (hit.record === record && hit.segments === segments && sameRevision(hit.value.revision, revision)) {
        this.entries.set(messageId, hit);
        return hit.value;
      }
    }
    this.computations++;
    const rows = rowsForMessage(record, segments, this.idFor);
    for (let i = 0; i < rows.length; i++) {
      // 追加稳定段或终态合入时，已读前缀可能原样保留，避免打断该行的阅读和演出。
      const previous = hit?.value.rows[i];
      rows[i] = previous && sameRow(previous, rows[i]) ? previous : freezeRow(rows[i]);
    }
    const value = Object.freeze({ messageId, revision: Object.freeze({ ...revision }), rows: Object.freeze(rows) });
    this.entries.set(messageId, { record, segments, value });
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    return value;
  }

  invalidate(messageId: string) { this.entries.delete(messageId); }
  clear() { this.entries.clear(); }
}

/** 按序号稳定插入。普通追加直接走尾部，只有历史补页和乱序事件需要二分。 */
function insertionPoint<T extends { sequence: number }>(items: readonly T[], sequence: number) {
  let low = 0, high = items.length;
  if (!high || items[high - 1].sequence <= sequence) return high;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (items[mid].sequence <= sequence) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** 所有写入口都经过同一份更改清单，包括删除、分页和同 ID 替换。 */
export class MessageEntries extends Map<string, MessageEntry> {
  readonly changed = new Set<string>();
  readonly ordered: MessageView[] = [];
  structureChanged = false;

  override set(id: string, entry: MessageEntry) {
    const old = this.get(id);
    if (old && (old.record !== entry.record || old.segments !== entry.segments)) {
      const revision = revisionOf(old);
      entry = { ...entry, revision: { ...revision, messageRevision: revision.messageRevision + Number(old.record !== entry.record),
        segmentRevision: revision.segmentRevision + Number(old.segments !== entry.segments),
        visibilityRevision: revision.visibilityRevision + Number(old.record.status !== entry.record.status) } };
    }
    if (old?.record !== entry.record) {
      if (old) this.ordered.splice(this.ordered.indexOf(old.record), 1);
      this.ordered.splice(insertionPoint(this.ordered, entry.record.sequence), 0, entry.record);
    }
    if (old !== entry) this.structureChanged = true;
    this.changed.add(id);
    return super.set(id, entry);
  }

  override delete(id: string) {
    const old = this.get(id);
    if (!old) return false;
    this.structureChanged = true;
    this.changed.add(id);
    this.ordered.splice(this.ordered.indexOf(old.record), 1);
    return super.delete(id);
  }

  override clear() {
    this.structureChanged = true;
    for (const id of this.keys()) this.changed.add(id);
    this.ordered.length = 0;
    super.clear();
  }
}

type Span = { sequence: number; start: number; count: number; entry: MessageEntry; revision?: ProjectionRevision };

/** 索引只保存源消息和区间。平铺行即页面当前消费的数组，不另存逐条历史投影或旧快照。 */
class RowIndex {
  private readonly spans: Span[] = [];
  private readonly byId = new Map<string, Span>();
  private rows: PerfRow[] = [];
  private editing = false;

  publish() {
    this.editing = false;
    return this.rows;
  }

  update(id: string, entry: MessageEntry | undefined, cache: SessionProjectionCache) {
    const old = this.byId.get(id);
    if (old?.entry === entry && old?.revision === entry?.revision) return;
    if (!this.editing) {
      // 每次发布最多浅拷贝一次，未变行保留身份，之前交给 React 的数组永不原地写入。
      this.rows = this.rows.slice();
      this.editing = true;
    }
    const rows = entry ? cache.project(entry).rows : [];
    if (old && entry && old.sequence === entry.record.sequence && old.count === rows.length) {
      old.entry = entry;
      old.revision = entry.revision;
      for (let i = 0; i < rows.length; i++) this.rows[old.start + i] = rows[i];
      return;
    }
    if (old) {
      const index = this.spans.indexOf(old);
      this.spans.splice(index, 1);
      this.byId.delete(id);
      this.rows.splice(old.start, old.count);
      for (let i = index; i < this.spans.length; i++) this.spans[i].start -= old.count;
    }
    if (!entry) return;
    const sequence = entry.record.sequence;
    const index = insertionPoint(this.spans, sequence);
    const start = this.spans[index]?.start ?? this.rows.length;
    const span = { sequence, start, count: rows.length, entry, revision: entry.revision };
    this.spans.splice(index, 0, span);
    this.byId.set(id, span);
    this.rows.splice(start, 0, ...rows);
    for (let i = index + 1; i < this.spans.length; i++) this.spans[i].start += rows.length;
  }
}

function hiddenStatus(status: string) {
  return status === 'regenerating' || status === 'regenerating_deleted';
}

/** 历史行和过场图区间共用同一可见来源，重生成时旧分页副本不能覆盖现场的隐藏状态。 */
export function historicalEntry(live?: MessageEntry, saved?: MessageEntry) {
  const entry = live && live.record.status !== 'generating' ? live : saved;
  return entry && !hiddenStatus(entry.record.status) ? entry : undefined;
}

/** 情绪补标和阅读进度变化都不改变消息边界、末轮权限来源和开场白资格。 */
function summarize(messages: MessageEntries, deleted: Set<string>) {
  const visible: MessageEntry[] = [];
  const availableRounds = new Set<string>();
  let regenerating = false;
  let openingLocked = false;
  let opening: string | null = null;
  for (const record of messages.ordered) {
    if (hiddenStatus(record.status)) {
      regenerating = true;
      continue;
    }
    if (deleted.has(record.messageId)) continue;
    visible.push(messages.get(record.messageId)!);
    if (record.sender === 'assistant') {
      regenerating = false;
      if (record.status !== 'generating') availableRounds.add(record.messageId);
      if (record.isOpening) opening ??= record.content;
    }
    if (record.sender === 'user' || !record.isOpening) openingLocked = true;
  }
  const round = latestRoundMessages(visible.map(entry => entry.record));
  return { visible, round, regenerating, availableRounds, openingLocked, opening };
}

/** 视图与会话同寿命。超出 LRU 的旧消息继续显示，后续补标只替换对应区间。 */
export class SessionRowViews {
  private readonly scene = new RowIndex();
  private readonly history = new RowIndex();
  private readonly phone = new RowIndex();
  private deleted = new Set<string>();
  private pendingId: string | null = null;
  private summary?: ReturnType<typeof summarize>;

  update(messages: MessageEntries, history: MessageEntries, deleted: Set<string>,
    pendingId: string | null, cache: SessionProjectionCache) {
    const dirty = messages.changed;
    for (const id of history.changed) dirty.add(id);
    for (const id of this.deleted) if (!deleted.has(id)) { dirty.add(id); messages.structureChanged = true; }
    for (const id of deleted) if (!this.deleted.has(id)) { dirty.add(id); messages.structureChanged = true; }
    if (this.pendingId !== pendingId) {
      if (this.pendingId) dirty.add(this.pendingId);
      if (pendingId) dirty.add(pendingId);
    }
    for (const id of dirty) {
      const live = messages.get(id);
      const visible = !deleted.has(id) && !hiddenStatus(live?.record.status ?? '');
      const historical = visible ? historicalEntry(live, history.get(id)) : undefined;
      if (!visible || (!live && !historical)) cache.invalidate(id);
      this.scene.update(id, visible && id !== pendingId && live?.record.channel !== 'phone' ? live : undefined, cache);
      this.history.update(id, historical?.record.channel !== 'phone' ? historical : undefined, cache);
      this.phone.update(id, historical?.record.channel === 'phone' ? historical : undefined, cache);
    }
    dirty.clear();
    history.changed.clear();
    if (!this.summary || messages.structureChanged) this.summary = summarize(messages, deleted);
    messages.structureChanged = false;
    this.deleted = deleted;
    this.pendingId = pendingId;
    return { scene: this.scene.publish(), history: this.history.publish(), phone: this.phone.publish(), ...this.summary };
  }
}
