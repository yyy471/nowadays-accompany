import { errorText } from '../lib/error-text';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';

/**
 * 角色活动状态的实例级快照（B1）。
 *
 * 复用现有 GET /v1/activities：同一窗口内的选角页、首页、关系页、动态与设置
 * 共享同一份数据与一次在途读取，避免各自轮询造成状态分叉与重复请求。服务短暂
 * 断开时保留最近一次成功快照，恢复后由下一次成功读取覆盖。
 */
export type RoleActivityView = {
  roleId: string;
  state: 'active' | 'stopping' | 'stopped';
  running: boolean;
  initStatus: string;
  requestedAt?: string | null;
  confirmedAt?: string | null;
};

/** 显式的读取依赖，便于测试或替身替换默认的 Activity API。 */
export type RoleActivityLoader = (signal: AbortSignal) => Promise<RoleActivityView[]>;

export async function loadRoleActivities(signal: AbortSignal): Promise<RoleActivityView[]> {
  const result = await api<{ items: RoleActivityView[] }>('/v1/activities', { signal });
  return result.items;
}

export interface RoleActivityContextValue {
  activities: RoleActivityView[];
  error: string;
  /** 至少成功读取过一次；失败刷新不会把它改回 false。 */
  ready: boolean;
  refreshing: boolean;
  /** 普通并发调用共享读取。状态变更发生在读取期间时，合并为一次后续读取。 */
  refresh: (reason?: 'change') => Promise<boolean>;
  /** 写入接口返回的后端确认视图立即并入快照，并作废更早的在途读取结果。 */
  apply: (activity: RoleActivityView) => void;
  /** 角色移除后从快照中摘除。 */
  forget: (roleId: string) => void;
}

const RoleActivityContext = createContext<RoleActivityContextValue | null>(null);

export function RoleActivityProvider({ children, load = loadRoleActivities }: { children: ReactNode; load?: RoleActivityLoader }) {
  const [activities, setActivities] = useState<RoleActivityView[]>([]);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // 每次成功读取或写入确认都会推进序号，慢返回的旧请求不得覆盖新快照。
  const sequence = useRef(0);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const activeRequest = useRef<AbortController | null>(null);

  const needsRefresh = useRef(false);
  const refresh = useCallback(function read(reason?: 'change'): Promise<boolean> {
    if (inFlight.current) {
      if (reason === 'change') needsRefresh.current = true;
      return inFlight.current;
    }
    needsRefresh.current = false;
    const request = new AbortController();
    activeRequest.current = request;
    const seq = ++sequence.current;
    setRefreshing(true);
    const task = (async () => {
      try {
        const items = await load(request.signal);
        if (request.signal.aborted || seq !== sequence.current) return false;
        setActivities(items);
        setError('');
        setReady(true);
        return true;
      } catch (reason) {
        // 后台读取失败时保留已知数据，只记录错误供界面提示。
        if (request.signal.aborted || seq !== sequence.current) return false;
        setError(errorText(reason));
        return false;
      } finally {
        if (activeRequest.current === request) activeRequest.current = null;
        if (seq === sequence.current) setRefreshing(false);
      }
    })();
    inFlight.current = task;
    void task.finally(() => {
      if (inFlight.current !== task) return;
      inFlight.current = null;
      if (needsRefresh.current) void read();
    });
    return task;
  }, [load]);

  // 写入和移除都要让旧读取失效，避免已删除的角色被慢响应放回列表。
  const invalidateRead = useCallback(() => {
    sequence.current += 1;
    activeRequest.current?.abort();
    activeRequest.current = null;
    inFlight.current = null;
    setRefreshing(false);
  }, []);

  const apply = useCallback((activity: RoleActivityView) => {
    invalidateRead();
    setActivities(previous => [...previous.filter(item => item.roleId !== activity.roleId), activity]);
    setError('');
    setReady(true);
  }, [invalidateRead]);

  const forget = useCallback((roleId: string) => {
    invalidateRead();
    setActivities(previous => previous.filter(item => item.roleId !== roleId));
  }, [invalidateRead]);

  useEffect(() => () => {
    sequence.current += 1;
    activeRequest.current?.abort();
    activeRequest.current = null;
    inFlight.current = null;
  }, []);

  const value = useMemo<RoleActivityContextValue>(() => ({
    activities, error, ready, refreshing, refresh, apply, forget,
  }), [activities, error, ready, refreshing, refresh, apply, forget]);

  return <RoleActivityContext.Provider value={value}>{children}</RoleActivityContext.Provider>;
}

export function useRoleActivity(): RoleActivityContextValue {
  const value = useContext(RoleActivityContext);
  if (!value) throw new Error('ROLE_ACTIVITY_PROVIDER_MISSING');
  return value;
}
