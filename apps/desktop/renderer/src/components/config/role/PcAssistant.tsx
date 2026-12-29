import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Disclosure, Switch } from '../../../ui';

const statuses = { success: '成功', failed: '失败', cancelled: '已停止', denied: '已拒绝' };

// 内置授权独立于可导入导出的普通 MCP 绑定。所有变更都经宿主操作，页面只提交意图和版本。
export function PcAssistant({ roleId }: { roleId: string }) {
  const [view, setView] = useState<PcAssistantView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<PcAssistantAction>();
  const writing = useRef(false);
  const sequence = useRef(0);
  const request = window.nowadaysDesk?.pcAssistant;
  const perform = useCallback(async (action: PcAssistantAction, revision?: string) => {
    if (!request || writing.current) return;
    const current = ++sequence.current;
    if (action !== 'get') {
      writing.current = true;
      setBusy(action);
    }
    try {
      const result = await request(roleId, action, revision);
      if (current !== sequence.current) return;
      if (result.ok) {
        setView(result.view);
        setError('');
      } else {
        setError(result.message);
        if (action !== 'get') setView(undefined);
      }
    } catch {
      if (current === sequence.current) {
        setError('无法连接电脑助手，正在重新读取。');
        if (action !== 'get') setView(undefined);
      }
    } finally {
      if (current === sequence.current) {
        writing.current = false;
        setBusy(undefined);
      }
    }
  }, [request, roleId]);

  useEffect(() => {
    void perform('get');
    return () => { sequence.current++; };
  }, [perform]);
  useEffect(() => {
    if (!view?.enabled && !error) return;
    // 命令行可能在首次调用时通过原生弹窗开启。仅在本页可见时同步开关与记录。
    const timer = window.setInterval(() => {
      if (!document.hidden) void perform('get');
    }, error ? 2000 : 5000);
    return () => window.clearInterval(timer);
  }, [perform, view?.enabled, error]);

  if (!request) return null;
  const run = (action: PcAssistantAction) => void perform(action, view?.revision);
  const disabled = !!busy;
  return <section className="config-pc-assistant" aria-label="电脑助手" aria-busy={!!busy}>
    <div className="config-pc-row">
      <span className="config-resource-name">
        <strong>电脑助手 · 内置</strong>
        <small>在你发起的桌面单聊中管理文件、查看系统和操作支持的窗口。</small>
      </span>
      {!view && !error && <small role="status">正在读取…</small>}
      {view && (view.bound ? <>
        <Switch label="电脑控制" checked={view.enabled} disabled={disabled} busy={busy === 'enable' || busy === 'disable'}
          onCheckedChange={on => run(on ? 'enable' : 'disable')}/>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => run('unbind')}>解绑</Button>
      </> : <Button size="sm" disabled={disabled} busy={busy === 'enable'} aria-haspopup="dialog"
        aria-label="添加并开启电脑助手" onClick={() => run('enable')}>添加并开启</Button>)}
    </div>
    {view?.bound && <>
      {view.enabled && <div className="config-pc-row">
        <span className="config-resource-name">
          <strong>PowerShell / CMD</strong>
          <small>{view.commands ? '关闭电脑控制也会关闭命令行。' : '首次使用时会单独确认，也可在此开启。'}</small>
        </span>
        <Switch label="命令行执行" checked={view.commands} disabled={disabled} busy={busy === 'allow_commands' || busy === 'disable_commands'}
          onCheckedChange={on => run(on ? 'allow_commands' : 'disable_commands')}/>
      </div>}
      <div className="config-pc-row">
        <span className="config-resource-name">
          <strong>工作目录</strong>
          <small>{view.folder || '默认角色目录'} · 更换目录不会移动已有文件</small>
        </span>
        <Button size="sm" disabled={disabled} onClick={() => run('open_workspace')}>打开</Button>
        <Button size="sm" disabled={disabled} busy={busy === 'choose_workspace'} aria-haspopup="dialog" onClick={() => run('choose_workspace')}>更换</Button>
        {view.folder && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => run('reset_workspace')}>恢复默认</Button>}
      </div>
      {view.enabled && <small className="config-muted">操作时可按 Ctrl + Alt + F12 或在托盘菜单中停止本次操作。</small>}
    </>}
    {view && (view.bound || !!view.history.length) && <Disclosure title="近期操作记录">
      {view.history.length === 0 && <small className="config-muted">暂无操作记录</small>}
      {view.history.map((item, i) => <div key={i} className="config-pc-row">
        <time dateTime={item.startedAt}>{new Date(item.startedAt).toLocaleString('zh-CN')}</time>
        <span>{item.label}</span><span>{statuses[item.status]}</span>
      </div>)}
    </Disclosure>}
    {error && <div className="config-pc-row">
      <p role="alert">{error}</p>
      <Button size="sm" disabled={!!busy} onClick={() => run('get')}>重新读取</Button>
    </div>}
  </section>;
}
