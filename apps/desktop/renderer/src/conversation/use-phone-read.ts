import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { PerfRow } from './history';
import type { ConversationSnapshot } from './session-types';

type PhoneRead = { unread: number; readThrough: number; initialized: boolean; cursor: string };
type PhoneRows = readonly PerfRow[];
type ReadMark = { through: number; cursor: string };
type Seen = { ids: string[]; digest: string };
const emptyRows: PerfRow[] = [];

// 首次读到的主机游标也可能领先于页面。摘要只覆盖本次展示过的角色短信，未加载的历史不代读。
export async function phoneReadSeen(rows: PhoneRows, through: number): Promise<Seen | undefined> {
  const seen = rows.filter(row => row.role === 'assistant' && (row.sequence ?? 0) > 0 && (row.sequence ?? 0) <= through)
    .sort((a, b) => a.sequence! - b.sequence!).slice(-1000);
  if (!seen.length) return;
  const data = JSON.stringify(seen.map(row => [row.messageId, row.sequence, row.text]));
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return {
    ids: seen.map(row => row.messageId),
    digest: Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join(''),
  };
}

export function savedPhoneRead(key: string) {
  try {
    const value = Number(localStorage.getItem(key));
    if (Number.isSafeInteger(value) && value >= 0) return value;
  } catch { /* 存储不可用时使用会话内游标。 */ }
  return 0;
}

// 按角色和窗口串行处理。新消息或到底事件到达时只保留最新一次请求，避免旧轮询盖过已读回执。
export function phoneReadSync(roleId: string, windowId: string, legacy: number,
  publish: (state?: PhoneRead, readyRows?: PhoneRows) => void) {
  const path = '/v1/roles/' + encodeURIComponent(roleId) + '/windows/' + encodeURIComponent(windowId) + '/phone-read';
  const controller = new AbortController();
  let busy = false, refresh = false, changed = false, failed = false;
  let view: PhoneRows = emptyRows;
  let cursor: string | undefined;
  let pending: ReadMark | undefined;
  let latest: number | undefined;
  const visible = () => !controller.signal.aborted && !document.hidden;
  async function request(body?: (ReadMark & { seen: Seen }) | { through: number; initialize: true }) {
    const state = await api<PhoneRead>(path, {
      method: body ? 'POST' : 'GET', body,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    });
    if (!Number.isSafeInteger(state.unread) || state.unread < 0 || !Number.isSafeInteger(state.readThrough) ||
        state.readThrough < 0 || typeof state.initialized !== 'boolean' || typeof state.cursor !== 'string' ||
        !state.cursor) throw new Error('INVALID_PHONE_READ');
    return state;
  }
  async function flush() {
    if (busy || !visible()) return;
    busy = true;
    try {
      while (visible() && (refresh || pending)) {
        refresh = false;
        const projected = view;
        const mark = pending;
        pending = undefined;
        const seen = mark && await phoneReadSeen(projected, mark.through);
        if (!visible()) { latest = undefined; return; }
        if (projected !== view || (mark && !seen)) continue;
        let state: PhoneRead;
        try {
          state = await request(mark && seen ? { ...mark, seen } : undefined);
        } catch (error) {
          if (!mark || !(error instanceof ApiError) || error.status !== 409 || error.code !== 'MOBILE_HISTORY_CHANGED') throw error;
          // 消息在阅读后发生修订。只重取未读数，原来的到底事件不能代替用户读过新版。
          if (projected === view) {
            changed = true;
            cursor = pending = undefined;
          }
          refresh = true;
          continue;
        }
        if (!visible()) return;
        if (!state.initialized) {
          // 旧序号只用于首次迁移。后续绝不拿本地最大值填平主机仍未读的空洞。
          state = await request({ through: legacy, initialize: true });
          if (!visible()) return;
          if (!state.initialized) throw new Error('PHONE_READ_NOT_INITIALIZED');
        }
        if (projected !== view) continue;
        failed = false;
        // 同一批已展示行只绑定一次版本。轮询不能替尚未显示的新修订换上最新游标。
        if (!changed) cursor ??= state.cursor;
        if (!pending && !refresh) publish(state, cursor ? view : undefined);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      latest = pending = undefined;
      failed = true;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) controller.abort();
      publish();
    } finally {
      busy = false;
    }
  }
  return {
    refresh(rows: PhoneRows = view) {
      if (view !== rows) {
        view = rows;
        changed = false;
        latest = pending = cursor = undefined;
      }
      if (!visible()) return;
      refresh = true;
      return flush();
    },
    mark(through: number, rows: PhoneRows) {
      // 手机行投影在修订时会换数组。相同序号的改写仍需确认，重复滚动与定时查询则不重复写入。
      if (!visible() || failed || !cursor || rows !== view || latest === through) return;
      latest = through;
      pending = { through, cursor };
      return flush();
    },
    hide() {
      if (pending) latest = pending = undefined;
      refresh = false;
    },
    dispose() { controller.abort(); },
  };
}

export function usePhoneRead(roleId: string, windowId: string | null, snapshot: ConversationSnapshot | null, open: boolean) {
  const rows = snapshot?.phoneMessages ?? emptyRows;
  const ready = !!roleId && !!windowId && snapshot?.roleId === roleId && snapshot.windowId === windowId && !snapshot.loading;
  const key = 'nowadays-phone-read:' + roleId + ':' + (windowId ?? '');
  const legacy = useMemo(() => savedPhoneRead(key), [key]);
  const [local, setLocal] = useState({ key: '', sequence: 0 });
  const [remote, setRemote] = useState<{ key: string; unread: number; readyRows?: PhoneRows }>();
  const localThrough = local.key === key ? local.sequence : legacy;
  const connected = remote?.key === key;
  const sync = useRef<(ReturnType<typeof phoneReadSync> & { key: string }) | null>(null);

  useEffect(() => {
    setRemote(undefined);
    // 宿主令牌仅由 desk:// 主进程代理补签，未配置宿主的服务没有此路由。
    if (!ready || !window.nowadaysDesk || window.location.protocol !== 'desk:') return;
    const current = phoneReadSync(roleId, windowId, legacy, (state, readyRows) => {
      setRemote(previous => !state ? undefined : previous?.key === key && previous.unread === state.unread && previous.readyRows === readyRows
        ? previous : { key, unread: state.unread, readyRows });
    });
    sync.current = { ...current, key };
    const visibility = () => { if (document.hidden) current.hide(); else void current.refresh(); };
    document.addEventListener('visibilitychange', visibility);
    const timer = window.setInterval(current.refresh, 8000);
    return () => {
      current.dispose();
      sync.current = null;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [ready, roleId, windowId, key, legacy]);
  useEffect(() => { void sync.current?.refresh(rows); }, [ready, key, rows]);

  // PhoneChat 仅在未搜索、未定位历史且实际到底时调用。修订和重连后由它重新判断可见位置。
  const markPhoneRead = useCallback((sequence: number) => {
    if (!open || !ready || document.hidden || !Number.isSafeInteger(sequence) || sequence <= 0 ||
        (sync.current && sync.current.key !== key)) return;
    if (sequence > localThrough) {
      setLocal({ key, sequence });
      try { localStorage.setItem(key, String(sequence)); } catch { /* 仍保留会话内游标。 */ }
    }
    if (remote?.readyRows === rows) void sync.current?.mark(sequence, rows);
  }, [open, ready, key, rows, localThrough, remote?.readyRows]);

  const phoneUnread = connected ? remote.unread
    : rows.filter(row => row.role === 'assistant' && (row.sequence ?? 0) > localThrough).length;
  return { phoneUnread, markPhoneRead };
}
