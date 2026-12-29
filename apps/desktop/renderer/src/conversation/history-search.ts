import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { MessagePageView } from './api-types';
import { groupSegments, rowsForMessage } from './window-model';
import type { HistoryAttachmentFilter, PerfRow } from './history';
import { LIMIT } from './session-types';

export function messageSearchPath(roleId: string, windowId: string) {
  return `/v1/roles/${encodeURIComponent(roleId)}/windows/${encodeURIComponent(windowId)}/messages/search`;
}

type Result = { nextBefore: number | null };
type SearchPage = Pick<MessagePageView, 'items' | 'segments' | 'nextBefore'>;
type Results<T> = { key: string; pages: T[]; busy: boolean; failed: boolean };
const empty: never[] = [];

// 检索只补足连续分页之前的部分。查询结果有独立游标，不修改现场、未读或消息流。
export function useHistorySearch<T extends Result>(path: string, before: number | null | undefined,
  input: { query: string; channel?: 'scene' | 'phone'; attachmentFilter?: HistoryAttachmentFilter; speaker?: string; day?: string[] }) {
  const query = input.query.trim();
  const active = !!before && !!(query || input.day || input.speaker || (input.attachmentFilter && input.attachmentFilter !== 'all'));
  const body = { ...input, query, limit: LIMIT };
  const key = active ? JSON.stringify([path, before, body]) : '';
  const [result, setResult] = useState<Results<T> | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const current = result?.key === key ? result : null;
  const pages = current?.pages ?? empty;
  const cursor = pages.length ? pages[0].nextBefore : before;
  const invalid = query.length > 512 || new Set(query.toLocaleLowerCase().split(/\s+/u)).size > 32;

  async function request(at: number, previous: T[]) {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setResult({ key, pages: previous, busy: true, failed: false });
    try {
      const page = await api<T>(path, { method: 'POST', body: { ...body, before: at }, signal: controller.signal });
      if (page.nextBefore !== null && (!Number.isSafeInteger(page.nextBefore) || page.nextBefore >= at || page.nextBefore < 1))
        throw new Error('检索游标没有向前推进');
      if (!controller.signal.aborted) setResult({ key, pages: [page, ...previous], busy: false, failed: false });
    } catch {
      if (!controller.signal.aborted) setResult({ key, pages: previous, busy: false, failed: true });
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
    }
  }

  useEffect(() => {
    setResult(null);
    if (!key || !before || invalid) return;
    const timer = window.setTimeout(() => void request(before, []), 260);
    return () => {
      clearTimeout(timer);
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [key]);

  const busy = active && !invalid && (!current || current.busy);
  const status = !active ? '' : invalid ? '请将关键词缩短至 512 字、32 个词以内' : busy ? '正在查找更早记录…'
    : current?.failed ? '更早记录读取失败' : cursor ? '还有更早的匹配记录' : '已检索全部记录';
  return { pages, active, status, busy, invalid: active && invalid, failed: !!current?.failed, more: active && !invalid && !!cursor,
    load: () => { if (cursor && !busy && !invalid) void request(cursor, pages); } };
}

export function useMessageSearch(roleId: string, windowId: string, before: number | null | undefined,
  query: string, channel: 'scene' | 'phone', local: readonly PerfRow[], attachmentFilter?: HistoryAttachmentFilter) {
  const search = useHistorySearch<SearchPage>(messageSearchPath(roleId, windowId), before, { query, channel, attachmentFilter });
  const remote = useMemo(() => {
    // 负数仅供检索结果定位。按从新到旧的页序编号，追加早期结果不改变已有行的标识。
    let next = 0;
    return search.pages.slice().reverse().map(page => {
      const segments = groupSegments(page.segments);
      return page.items.filter(item => item.windowId === windowId && (item.channel ?? 'scene') === channel)
        .flatMap(item => rowsForMessage(item, segments.get(item.messageId) ?? [], () => --next));
    }).reverse().flat();
  }, [search.pages, channel, windowId]);
  const rows = useMemo(() => {
    if (!remote.length) return local;
    const known = new Set(local.map(row => row.messageId));
    return [...remote.filter(row => !known.has(row.messageId)), ...local];
  }, [remote, local]);
  return { ...search, rows };
}
