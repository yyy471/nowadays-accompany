import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';

type Progress = { phase: 'queued' | 'checking' | 'staging' | 'committing'; done: number; total: number; file?: string };
const endpoint = '/v1/role-module-imports/';
const phases = { queued: '等待导入', checking: '校验图片', staging: '复制图片', committing: '保存资料' };

function status(operationId: string, cancel: boolean) {
  return api<{ progress: Progress | null }>(endpoint + 'progress', {
    method: 'POST', body: { operationId, cancel },
  });
}

/** 终态由预检或确认的实际回包决定。停止请求不切断响应，以免丢失已经完成的提交。 */
export function useImportProgress() {
  const current = useRef('');
  const stopping = useRef(false);
  const [message, setMessage] = useState('');
  const [working, setWorking] = useState(false);
  const [stopped, setStopped] = useState(false);

  useEffect(() => () => {
    stopping.current = true;
    if (current.current) void status(current.current, true).catch(() => {});
    current.current = '';
  }, []);

  function begin() {
    stopping.current = false;
    setStopped(false);
    setMessage('');
  }

  function stop() {
    stopping.current = true;
    setStopped(true);
    if (current.current) void status(current.current, true).catch(() => {});
  }

  async function request<T>(action: 'preflight' | 'confirm', body: object, signal?: AbortSignal): Promise<T> {
    if (stopping.current) throw new Error('已停止导入');
    const operationId = crypto.randomUUID();
    current.current = operationId;
    setWorking(true);
    setMessage(action === 'confirm' ? '正在准备图片…' : '正在检查材料…');
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (current.current !== operationId) return;
      try {
        const { progress } = await status(operationId, stopping.current);
        if (progress && current.current === operationId) {
          const count = progress.total ? ` ${progress.done + 1} / ${progress.total}` : '';
          setMessage(phases[progress.phase] + count + (progress.file ? ' · ' + progress.file : ''));
        }
      } catch { /* 查询失败不影响原操作。 */ }
      if (current.current === operationId) timer = setTimeout(poll, 350);
    };
    timer = setTimeout(poll, 180);
    try {
      return await api<T>(endpoint + action, { method: 'POST', body: { ...body, operationId }, signal });
    } finally {
      clearTimeout(timer);
      if (current.current === operationId) {
        current.current = '';
        setWorking(false);
        setMessage('');
      }
    }
  }
  return { begin, stop, request, stopped, working, stopping, message: stopped ? '正在停止…' : message };
}
