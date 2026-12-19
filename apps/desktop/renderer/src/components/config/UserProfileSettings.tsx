import { useEffect, useState } from 'react';
import type { GlobalProfile, RoleProfile } from '../../../../../backend/src/domain/user-profile';
import { api, ApiError } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Field, Input, Select, Textarea } from '../../ui';
import { MediaGroup, MediaStateRow } from './MediaSheet';
import { ServiceRow, ServiceSheet, ServiceSheetActions } from './ServiceParts';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';

type RoleView = RoleProfile & { globalCallName: string };
type View = GlobalProfile | RoleView;
const sources = { global: '使用全局资料', custom: '为这个角色单独设定', off: '不提供个人资料' };
const knowledge = { natural: '自然认识', known: '预先知晓' };

function changes(saved: View, draft: View) {
  const options = 'source' in saved && 'source' in draft
    ? Number(saved.source !== draft.source) + Number(saved.knowledge !== draft.knowledge) : 0;
  return options + Number(saved.profile.callName !== draft.profile.callName.trim())
    + Number(saved.profile.persona !== draft.profile.persona);
}

/** 两个入口共用一份编辑纸笺。独立资料保留在本角色名下，切换来源不复制全局正文。 */
export function UserProfileSettings({ roleId }: { roleId?: string }) {
  const endpoint = roleId ? '/v1/roles/' + encodeURIComponent(roleId) + '/user-profile' : '/v1/user-profile';
  const id = 'user-profile:' + (roleId ?? 'global');
  const title = roleId ? '我的身份' : '我的资料';
  const sheet = useSheet();
  const write = useWrite();
  const [saved, setSaved] = useState<View>();
  const [draft, setDraft] = useState<View>();
  const [readError, setReadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setReadError('');
    setSaved(undefined);
    api<View>(endpoint, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      if (typeof value?.profile?.callName !== 'string' || typeof value.profile.persona !== 'string' ||
          (roleId && !('source' in value))) {
        setReadError('资料暂时不可用。');
        return;
      }
      setSaved(value);
    }).catch(error => { if (!controller.signal.aborted) setReadError(errorText(error)); });
    return () => controller.abort();
  }, [endpoint, refresh, roleId]);

  if (!saved) return <MediaStateRow label={title} loading={!readError} error={readError} onRetry={() => setRefresh(v => v + 1)}/>;

  const current = draft ?? saved;
  const count = changes(saved, current);
  const edit = (trigger: HTMLElement) => {
    setDraft(saved);
    setSaveError('');
    setConflict(false);
    sheet.open({ id, title: '编辑' + title, shape: 'full',
      focusReturn: trigger.matches('button') ? trigger : trigger.querySelector<HTMLElement>('.config-sum-edit') });
  };
  const save = async () => {
    const finish = write.beginWrite();
    if (!finish) return;
    setSaving(true);
    setSaveError('');
    try {
      const next = await api<View>(endpoint, { method: 'PUT', body: {
        expectedRevision: current.revision, profile: current.profile,
        ...('source' in current && { source: current.source, knowledge: current.knowledge }),
      } });
      setSaved(next);
      setDraft(next);
      sheet.closeNow(undefined, title + '已保存');
    } catch (error) {
      setSaveError(errorText(error));
      setConflict(error instanceof ApiError && error.code === 'USER_PROFILE_REVISION_CONFLICT');
    } finally { finish(); setSaving(false); }
  };

  return <>
    {'source' in saved
      ? <ServiceRow label={title} value={sources[saved.source]}
          keys={saved.source === 'off' ? [] : [knowledge[saved.knowledge],
            (saved.source === 'global' ? saved.globalCallName : saved.profile.callName) || '称呼为「你」']}
          status={saved.source === 'off' ? 'off' : 'ok'}
          statusText={saved.source === 'off' ? '已关闭' : '已生效'} onOpen={edit}/>
      : <div className="config-prose config-local-page">
          <header className="config-sec-head"><h2 tabIndex={-1}>{title}</h2>
            <Button icon="edit" aria-label="编辑我的资料" onClick={event => edit(event.currentTarget)}>编辑</Button>
          </header>
          <p className="config-muted">默认供所有角色使用，可在「我的身份」单独更改。</p>
          <MediaGroup title="用户称呼"><div className="config-user-text">{saved.profile.callName || '未填写，使用「你」'}</div></MediaGroup>
          <MediaGroup title="用户设定"><div className="config-user-text">{saved.profile.persona.trim() ? saved.profile.persona : '未填写'}</div>
            <span className="config-muted">只有设为「预先知晓」的角色会收到设定全文。</span>
          </MediaGroup>
        </div>}
    <ServiceSheet id={id} active count={count} busy={saving} onDiscard={() => setDraft(undefined)}
      footer={<ServiceSheetActions count={count} busy={saving} error={saveError} invalid={conflict} onSubmit={() => void save()}/>}>
      {() => <>
        {'source' in current && <MediaGroup title="使用方式">
          <Field label="资料来源" hint={current.source === 'global' ? '当前全局称呼为「' + (current.globalCallName || '你') + '」。'
            : current.source === 'off' ? '称呼使用「你」，不提供用户设定。' : '只在与这个角色相处时使用。'}>
            <Select disabled={saving} value={current.source} onChange={event => setDraft({ ...current, source: event.target.value as RoleProfile['source'] })}>
              {Object.entries(sources).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
            </Select>
          </Field>
          {current.source !== 'off' && <Field label="初始知情范围" hint={current.knowledge === 'natural'
            ? '只替换称呼，角色通过相处了解你。' : '从初次互动起，角色在所有场景中都能看到设定全文。'}>
            <Select disabled={saving} value={current.knowledge} onChange={event => setDraft({ ...current, knowledge: event.target.value as RoleProfile['knowledge'] })}>
              {Object.entries(knowledge).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
            </Select>
          </Field>}
        </MediaGroup>}
        {(!('source' in current) || current.source === 'custom') && <MediaGroup title={roleId ? '独立资料' : '全局资料'}>
          <Field label="用户称呼" hint="留空时使用「你」。">
            <Input value={current.profile.callName} maxLength={200} disabled={saving}
              onChange={event => setDraft({ ...current, profile: { ...current.profile, callName: event.target.value } })}/>
          </Field>
          <Field label="用户设定" hint="可留空。仅在「预先知晓」时随角色卡提供全文。">
            <Textarea rows={6} value={current.profile.persona} maxLength={32000} disabled={saving}
              placeholder="身份、经历或喜好"
              onChange={event => setDraft({ ...current, profile: { ...current.profile, persona: event.target.value } })}/>
          </Field>
        </MediaGroup>}
        {conflict && <Button variant="ghost" onClick={() => sheet.requestClose(() => setRefresh(v => v + 1))}>重新读取</Button>}
      </>}
    </ServiceSheet>
  </>;
}
