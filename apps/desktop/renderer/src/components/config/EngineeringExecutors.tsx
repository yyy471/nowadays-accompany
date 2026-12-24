import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Disclosure, Field, Icon, Input, Select, Switch } from '../../ui';
import { executorSources, probeMessage, sourceIncluded, type EngineeringExecutor, type EngineeringSettings,
  type ExecutorPatch, type ExecutorProbe, type MemberSummary } from './engineering-settings';

type Save = (patch: { defaultExecutorId?: string; executors?: ExecutorPatch[] }, receipt: string) => Promise<boolean>;
const states = {
  ready: '已就绪', disabled: '已停用', unbound: '尚未启用', empty: '没有可用模型',
  exhausted: '维护或冷却中', unavailable: '未找到程序',
};

export function EngineeringExecutors({ settings, blocked, save }: {
  settings: EngineeringSettings; blocked: boolean; save: Save;
}) {
  if (!settings.executors?.length) return null;
  return <section className="engineering-column" aria-label="工程执行器">
    <div className="engineering-column-heading">
      <h3><Icon name="terminal" size={18}/>工程执行器</h3>
    </div>
    <Field label="默认执行器"><Select value={settings.defaultExecutorId ?? 'pi'} disabled={blocked}
      onChange={event => void save({ defaultExecutorId: event.target.value }, '已更新默认执行器')}>
      {settings.executors.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
    </Select></Field>
    <p className="nd-usage-caption">新任务默认使用此执行器。停用执行器不会中断已有任务。</p>
    <div className="engineering-executors">
      {settings.executors.map(item => <ExecutorRow key={item.id} item={item} members={settings.members}
        enabled={settings.enabled} revision={settings.revision} blocked={blocked} save={save}/>)}
    </div>
    <p className="nd-usage-caption">DeepSeek 官方 Chat 服务可共用同一工程模型，系统会按执行器选择请求地址。</p>
  </section>;
}

function ExecutorRow({ item, members, enabled, revision, blocked, save }: {
  item: EngineeringExecutor; members: MemberSummary[]; enabled: boolean; revision: number; blocked: boolean; save: Save;
}) {
  const { id, displayName, allowedMembers, compatibleMembers } = item;
  const [busySource, setBusySource] = useState<string | null>(null);
  const [authError, setAuthError] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // 宿主可按官方地址选择不同协议。旧版本未返回清单时仍展示全部工程模型。
  const candidates = compatibleMembers === undefined ? members : members.filter(member => sourceIncluded(compatibleMembers, member));
  const update = (patch: Omit<ExecutorPatch, 'id'>, message: string) => save({ executors: [{ id, ...patch }] }, message);
  const status = !enabled && item.enabled ? '工程已关闭' : states[item.readiness];
  const summary = [status, item.version, '可用 ' + item.compatibleCount + ' 个模型'].filter(Boolean).join(' · ');
  return <Disclosure headingLevel={4} title={displayName} description={summary} action={
    <Switch label={'启用 ' + displayName} checked={item.enabled} disabled={blocked} hideValue
      onCheckedChange={value => void update({ enabled: value }, value ? '已启用 ' + displayName : '已停用 ' + displayName)}/>}>
    <div className="engineering-executor-options">
      {item.driver === 'cli' && <ProgramLocation item={item} revision={revision} blocked={blocked}
        onSave={path => update({ executablePath: path }, path ? '已保存程序位置' : '已清除自定义位置并恢复自动查找')}/>}
      {item.driver === 'sdk' && !item.installed && <p className="nd-usage-caption">{probeMessage(item)}</p>}
      {item.modelProtocols.length > 0 && <p className="nd-usage-caption">支持 {item.modelProtocols.join('、')}
        {item.driver === 'cli' && '。CLI 执行器不使用此处设置的深度思考档位；设置了最大输出或上下文上限的模型无法用于此执行器。'}</p>}
      <Field label="可用模型"><Select disabled={blocked || busySource !== null} value={allowedMembers === null ? 'all' : 'selected'}
        onChange={event => {
          setAuthError('');
          void update({ allowedMembers: event.target.value === 'all' ? null : executorSources(candidates, candidates) }, '已更新可用模型范围');
        }}>
        <option value="all">全部适用模型（含后续添加的模型）</option>
        <option value="selected">仅选中的模型</option>
      </Select></Field>
      {allowedMembers && <div role="group" aria-label={displayName + ' 可用模型'} className="engineering-executor-options">
        {!candidates.length && <p className="nd-usage-caption">{members.length ? '没有适用模型，请检查协议和模型参数上限' : '请先在左侧添加工程模型'}</p>}
        {candidates.map(member => {
          const key = JSON.stringify([member.resourceId, member.modelName]);
          const checked = sourceIncluded(allowedMembers, member);
          const label = `${member.resourceName ?? member.resourceId} · ${member.modelName}`;
          const toggle = async (nextChecked: boolean) => {
            if (busySource !== null) return;
            setBusySource(key);
            setAuthError('');
            const selected = nextChecked
              ? (checked ? allowedMembers : [...allowedMembers, member])
              : allowedMembers.filter(source => !sourceIncluded([source], member));
            const ok = await update({ allowedMembers: executorSources(members, selected) }, nextChecked ? '已授权 ' + label : '已取消授权 ' + label);
            if (mounted.current) {
              if (!ok) setAuthError(`更新「${label}」授权失败，请核对上方提示后重试。`);
              setBusySource(null);
            }
          };
          return <div key={key} className="engineering-auth-row">
            <Switch layout="trailing" label={label} checked={checked}
              busy={busySource === key}
              disabled={blocked || (busySource !== null && busySource !== key)}
              offLabel="未授权"
              onCheckedChange={next => void toggle(next)}/>
          </div>;
        })}
        {authError && <p role="alert" className="engineering-inline-error">{authError}</p>}
      </div>}
    </div>
  </Disclosure>;
}

function ProgramLocation({ item, revision, blocked, onSave }: {
  item: EngineeringExecutor; revision: number; blocked: boolean; onSave: (path: string | null) => Promise<boolean>;
}) {
  const [path, setPath] = useState('');
  const [draftRevision, setDraftRevision] = useState<number | null>(null);
  const changed = !!path.trim() && draftRevision !== revision;
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    setResult('');
    return () => { pending.current?.abort(); };
  }, [item.hasCustomPath, item.installed, item.version]);
  const probe = async () => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setResult('');
    try {
      const info = await api<ExecutorProbe>('/v1/engineering/executors/' + encodeURIComponent(item.id) + '/probe',
        { method: 'POST', signal: request.signal });
      if (!request.signal.aborted) setResult(probeMessage(info));
    } catch (error) {
      if (!request.signal.aborted) setResult(errorText(error));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  };
  const saveLocation = async (next: string | null) => {
    if (changed) { setDraftRevision(revision); return; }
    if (await onSave(next)) { setPath(''); setResult(''); }
  };
  return <div className="engineering-program-location">
    <p className="nd-usage-caption engineering-path-state">
      当前路径状态：<strong>{item.hasCustomPath ? '已使用自定义位置' : '自动查找'}</strong>
    </p>
    <Field label={item.displayName + ' 程序位置'} hint={item.hasCustomPath ? '出于隐私保护，界面不回显旧路径；输入新路径可替换，或点击「清除自定义位置」恢复自动查找。' : '留空将自动查找系统中的可执行文件。'}>
      <Input value={path} disabled={blocked || busy} maxLength={4096}
        placeholder={item.hasCustomPath ? '输入新的可执行文件完整路径以替换' : '输入可执行文件的完整路径'}
        onChange={event => {
          if (!path.trim()) setDraftRevision(revision);
          setPath(event.target.value);
        }}/>
    </Field>
    <div className="engineering-pool-actions">
      <Button size="sm" disabled={blocked || busy || !path.trim()} onClick={() => void saveLocation(path.trim())}>{changed ? '确认最新配置' : '保存位置'}</Button>
      {item.hasCustomPath && <Button size="sm" variant="ghost" disabled={blocked || busy || changed} onClick={() => void saveLocation(null)}>清除自定义位置</Button>}
      <Button size="sm" disabled={blocked || !!path.trim()} busy={busy} onClick={() => void probe()}>检测版本</Button>
    </div>
    <p className="nd-usage-caption" role="status">{changed ? '配置已被更新，请确认后再保存输入的位置。' : path.trim() ? '请先保存位置，再检测版本。' : result || probeMessage(item)}</p>
  </div>;
}
