import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { RoleListItem } from '../../types';
import type { Binding } from './settings-shared';

/** 仅角色卡和技能目录需要跨角色摘要。限制并发，单角色读取失败时保持未知。 */
export function useRoleDirectory(active: boolean, roles: RoleListItem[], version: number) {
  const [directory, setDirectory] = useState(new Map<string, Binding[]>());
  const ids = JSON.stringify(roles.map(role => role.roleId));
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    const queue = JSON.parse(ids) as string[];
    const entries = new Map<string, Binding[]>();
    const read = async () => {
      while (!request.signal.aborted && queue.length) {
        const id = queue.shift()!;
        try {
          const response = await api<{ items: Binding[] }>('/v1/roles/' + encodeURIComponent(id) + '/bindings', { signal: request.signal });
          if (Array.isArray(response.items)) entries.set(id, response.items);
        } catch { /* 读取失败不推断是否配置。 */ }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, queue.length) }, read)).then(() => {
      if (!request.signal.aborted) setDirectory(entries);
    });
    return () => request.abort();
  }, [active, ids, version]);
  return directory;
}
