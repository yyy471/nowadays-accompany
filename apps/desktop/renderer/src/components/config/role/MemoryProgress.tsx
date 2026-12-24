import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api';
import { errorText } from '../../../lib/error-text';
import { Button } from '../../../ui';
import { memoryProgress, type MemoryStatus } from './memory-status';

export function MemoryProgress({ roleId }: { roleId: string }) {
  const path = '/v1/roles/' + encodeURIComponent(roleId) + '/memory';
  const [status, setStatus] = useState<MemoryStatus>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const mountedRef = useRef(true);
  const roleTokenRef = useRef(0);
  const lastRoleRef = useRef(roleId);
  if (lastRoleRef.current !== roleId) {
    lastRoleRef.current = roleId;
    roleTokenRef.current += 1;
  }
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      roleTokenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const token = roleTokenRef.current;
    let timer: number;
    let rechecks = 0;
    async function refresh() {
      try {
        const result = await api<MemoryStatus>(path + '/status', { signal });
        if (signal.aborted || !mountedRef.current || roleTokenRef.current !== token) return;
        setStatus(result);
        if (result.runningBatchId) {
          setMessage('');
          timer = window.setTimeout(refresh, 2500);
        } else if (revision && memoryProgress(result).canRetry && rechecks++ < 2) {
          // 手动请求先入队，稍后才可能出现运行中的批次。
          timer = window.setTimeout(refresh, 2500);
        } else {
          setMessage('');
          setBusy(false);
        }
      } catch (reason) {
        if (!signal.aborted && mountedRef.current && roleTokenRef.current === token) {
          setStatus(undefined);
          setMessage(errorText(reason));
          setBusy(false);
        }
      }
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, revision]);

  const progress = status && memoryProgress(status);
  async function retry() {
    const token = roleTokenRef.current;
    setBusy(true);
    setMessage('');
    try {
      await api(path + '/batches', { method: 'POST' });
      if (!mountedRef.current || roleTokenRef.current !== token) return;
      setMessage('已提交整理请求。');
      setRevision(value => value + 1);
    } catch (reason) {
      if (!mountedRef.current || roleTokenRef.current !== token) return;
      setMessage(errorText(reason));
      setBusy(false);
    }
  }

  return <div className="memory-progress-bar">
    <span className="config-sheet-note" role="status">
      {progress?.text ?? (message ? '' : '正在读取记忆整理进度…')}
      {message ? (progress?.text ? ` ${message}` : message) : null}
    </span>
    {progress?.canRetry && <Button size="sm" busy={busy} onClick={() => void retry()}>重新整理</Button>}
  </div>;
}
