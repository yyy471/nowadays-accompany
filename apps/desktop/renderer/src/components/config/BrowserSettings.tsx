import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Field, Input } from '../../ui';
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

export function BrowserSettings({ resource }: { resource: Resource }) {
  const sheet = useSheet();
  const write = useWrite();
  const id = 'browser-path:' + resource.resourceId;
  const [status, setStatus] = useState<BrowserStatus>();
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [opening, setOpening] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loadError, setLoadError] = useState('');
  const generation = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const current = ++generation.current;
      try {
        const next = await api<BrowserStatus>(endpoint, { signal: controller.signal });
        if (current === generation.current) { setStatus(next); setLoadError(''); }
      } catch (error) {
        if (current === generation.current) setLoadError(errorText(error));
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 2500);
      }
    }
    void refresh();
    return () => { generation.current++; controller.abort(); window.clearTimeout(timer); };
  }, [resource.resourceId, resource.enabled, opening, saving]);

  async function save() {
    const finish = write.beginWrite();
    if (!finish) return;
    setSaving(true);
    setSaveError('');
    try {
      const next = await api<BrowserStatus>(endpoint, {
        method: 'PATCH', body: { resourceId: resource.resourceId, customPath: draft.trim() || null },
      });
      generation.current++;
      setStatus(next);
      sheet.closeNow(undefined, next.customPath ? '浏览器路径已保存' : '已恢复自动检测');
    } catch (error) { setSaveError(errorText(error)); }
    finally { finish(); setSaving(false); }
  }

  async function login(roleId: string) {
    if (opening) return;
    setOpening(roleId);
    setLoginError('');
    try {
      const next = await api<BrowserStatus>(endpoint + '/login', { method: 'POST', body: { roleId } });
      generation.current++;
      setStatus(previous => previous && ({ ...previous, roles: previous.roles.map(role =>
        next.roles.find(item => item.roleId === role.roleId) ?? role) }));
    } catch (error) { setLoginError(errorText(error)); }
    finally { setOpening(''); }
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
      <section className="config-browser-roles" aria-label="角色登录">
        <strong>角色登录</strong>
        <p className="config-muted">{status.roles.length
          ? '每个角色使用独立账号。登录时角色暂停浏览，关窗后即可继续。'
          : '为角色开启浏览器后即可登录。'}</p>
        {status.roles.map(role => {
          const pending = opening === role.roleId || role.login === 'opening';
          const open = role.login === 'open';
          return <div key={role.roleId} className="config-browser-login">
            <span>{role.name}</span>
            <Button size="sm" busy={pending} aria-label={'为' + role.name + '打开登录窗口'}
              disabled={!!opening || open || !role.enabled || !resource.enabled || !status.effectivePath}
              onClick={() => void login(role.roleId)}>
              {pending ? '正在打开…' : open ? '用户操作中' : !role.enabled ? '角色已停用' : '打开登录窗口'}
            </Button>
          </div>;
        })}
        {loginError && <p role="alert">{loginError}</p>}
      </section>
    </> : !loadError && <p role="status">正在检测浏览器…</p>}
    <ServiceSheet id={id} active count={count} busy={saving} onDiscard={() => setDraft(baseline)}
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
