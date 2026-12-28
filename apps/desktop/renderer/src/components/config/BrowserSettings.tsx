import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Field, Input, useConfirm } from '../../ui';
import { MediaGroup } from './MediaSheet';
import { ServiceRow, ServiceSheet, ServiceSheetActions } from './ServiceParts';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';
import type { Resource } from './settings-shared';

const endpoint = '/v1/resources/mcp/browser';
type BrowserStatus = {
  resourceId: string;
  customPath: string | null;
  detectedPath: string | null;
  effectivePath: string | null;
  roles: { roleId: string; name: string; enabled: boolean; login: 'opening' | 'open' | 'closed' }[];
};

export function BrowserSettings({ resource, active = true }: { resource: Resource; active?: boolean }) {
  const sheet = useSheet();
  const write = useWrite();
  const id = 'browser-path:' + resource.resourceId;
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const { status, setStatus, loadError, generation, mounted } = useBrowserStatus(resource, active, saving);

  async function save() {
    if (saving) return;
    const finish = write.beginWrite();
    if (!finish) return;
    setSaving(true);
    setSaveError('');
    try {
      const next = await api<BrowserStatus>(endpoint, {
        method: 'PATCH', body: { resourceId: resource.resourceId, customPath: draft.trim() || null },
      });
      if (!mounted.current) return;
      // 作废更早发出的轮询，避免旧状态覆盖刚保存的结果；
      // 不能在请求前递增并与 useEffect 的 saving 依赖比较，否则每次保存都会自取消。
      generation.current++;
      setStatus(next);
      sheet.closeNow(undefined, next.customPath ? '浏览器路径已保存' : '已恢复自动检测');
    } catch (error) {
      if (mounted.current) setSaveError(errorText(error));
    } finally {
      finish();
      if (mounted.current) setSaving(false);
    }
  }

  const detected = status?.effectivePath && !status.customPath
    ? /msedge|edge\.exe/i.test(status.effectivePath) ? '已找到 Edge' : '已找到 Chrome'
    : '';
  const count = Number(draft.trim() !== baseline);
  return <>
    {loadError && <p role="alert">{loadError}</p>}
    {status ? <>
      {!detected && <ServiceRow label="自动检测" value={status.detectedPath || '未找到 Chrome 或 Edge'} status={status.detectedPath ? 'ok' : 'none'}/>}
      <ServiceRow label="浏览器路径" value={detected || status.effectivePath || (status.customPath ? '自定义路径不可用' : '请选择浏览器程序')}
        status={status.effectivePath ? 'ok' : 'error'} statusText={status.customPath ? '自定义' : '自动检测'}
        onOpen={trigger => {
          setDraft(status.customPath ?? ''); setBaseline(status.customPath ?? ''); setSaveError('');
          sheet.open({ id, title: '浏览器路径', shape: 'compact', anchor: trigger.closest<HTMLElement>('.config-sum'),
            focusReturn: trigger.matches('button') ? trigger : trigger.querySelector<HTMLElement>('.config-sum-edit') });
        }}/>
      <p className="config-muted">程序由各角色共用。启用和网站登录请前往「角色配置 → 工具与技能 → MCP」。</p>
    </> : !loadError && <p role="status">正在检测浏览器…</p>}
    <ServiceSheet id={id} active={active} count={count} busy={saving} onDiscard={() => setDraft(baseline)}
      footer={<ServiceSheetActions count={count} busy={saving} error={saveError} onSubmit={() => void save()}/>}>
      {() => <MediaGroup title="浏览器程序">
        <Field label="自定义浏览器路径" hint="填写可信 Chrome 或 Edge 程序的绝对路径。留空使用自动检测，下次启动浏览器时生效。">
          <Input value={draft} spellCheck={false} disabled={saving} onChange={event => { setDraft(event.target.value); setSaveError(''); }}/>
        </Field>
        <div className="config-actions"><Button size="sm" disabled={!draft || saving} onClick={() => { setDraft(''); setSaveError(''); }}>清空路径</Button></div>
      </MediaGroup>}
    </ServiceSheet>
  </>;
}

function useBrowserStatus(resource: Resource, active: boolean, pending: boolean, roleId?: string) {
  const [status, setStatus] = useState<BrowserStatus>();
  const [loadError, setLoadError] = useState('');
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (roleId && !controller.signal.aborted && !document.hidden) {
        timer = window.setTimeout(() => void refresh(), 2500);
      }
    };
    async function refresh() {
      if (document.hidden || controller.signal.aborted) return;
      const current = ++generation.current;
      try {
        const next = await api<BrowserStatus>(roleId ? endpoint + '?roleId=' + encodeURIComponent(roleId) : endpoint, { signal: controller.signal });
        if (!controller.signal.aborted && mounted.current && current === generation.current) {
          setStatus(next);
          setLoadError('');
        }
      } catch (error) {
        if (!controller.signal.aborted && mounted.current && current === generation.current) {
          setLoadError(errorText(error));
        }
      } finally {
        schedule();
      }
    }
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
      } else {
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    void refresh();
    return () => {
      generation.current++;
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, resource.resourceId, resource.enabled, roleId, pending]);

  return { status, setStatus, loadError, generation, mounted };
}

/** 只接管当前角色已保存的独立浏览器。打开或关闭窗口不代表网站登录状态。 */
export function RoleBrowser({ roleId, roleName, resource, disabled }: { roleId: string; roleName?: string; resource: Resource; disabled: boolean }) {
  const confirm = useConfirm();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const { status, setStatus, loadError, generation, mounted } = useBrowserStatus(resource, true, opening, roleId);
  const role = status?.roles.find(item => item.roleId === roleId);
  const label = roleName ?? role?.name ?? '角色';
  const open = role?.login === 'open';
  const pending = opening || role?.login === 'opening';
  const reason = loadError || (!status ? '正在检查浏览器…' : status.resourceId !== resource.resourceId || !role?.enabled
    ? '请重新确认当前角色的浏览器授权。' : !status.effectivePath ? '未找到浏览器，请在共用 MCP 中检查程序位置。' : '');
  const launch = async () => {
    if (disabled || pending || open || !role || reason) return;
    const ok = await confirm({ title: '打开' + label + '的浏览器', confirmLabel: '打开专用窗口',
      description: '请在专用窗口亲自登录或验证。' + label + ' 后续可能访问该账号可见的内容，建议使用专用账号。关窗不会退出网站，退出账号请在网站内操作。' });
    if (!ok || !mounted.current) return;
    setOpening(true); setError('');
    try {
      const next = await api<BrowserStatus>(endpoint + '/login', { method: 'POST', body: { roleId } });
      if (mounted.current) { generation.current++; setStatus(next); }
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      if (mounted.current) setOpening(false);
    }
  };
  return <div className="config-role-browser">
    <p className="config-sheet-note" role="status">{reason || (open
      ? '你正在操作，角色已暂停浏览。关闭窗口后可继续浏览。'
      : '公开网页通常无需登录。网站要求登录或验证时，用此角色的独立窗口操作，其他角色不会共用登录状态。')}</p>
    <Button size="sm" busy={pending} disabled={disabled || open || !!reason} onClick={() => void launch()}>
      {pending ? '正在打开…' : open ? '专用窗口已打开' : '打开' + label + '的浏览器'}
    </Button>
    {error && <p role="alert">{error}</p>}
  </div>;
}
