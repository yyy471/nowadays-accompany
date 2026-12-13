import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Checkbox, Disclosure, Field, Icon, Input, Select, Switch } from '../../ui';
import { executorSources, probeMessage, sourceIncluded, type EngineeringExecutor, type EngineeringSettings,
  type ExecutorPatch, type ExecutorProbe, type MemberSummary } from './engineering-settings';

type Save = (patch: { defaultExecutorId?: string; executors?: ExecutorPatch[] }, receipt: string) => Promise<boolean>;
const states = {
  ready: '已就绪', disabled: '已停用', unbound: '席位未启用', empty: '没有可用模型',
  exhausted: '维护或冷却中', unavailable: '未找到程序',
};

export function EngineeringExecutors({ settings, blocked, save }: {
  settings: EngineeringSettings; blocked: boolean; save: Save;
}) {
  if (!settings.executors?.length) return null;
  return <section className="engineering-column" aria-label="工程执行器">
    <h3><Icon name="terminal" size={18}/>工程执行器</h3>
    <Field label="默认执行器"><Select value={settings.defaultExecutorId ?? 'pi'} disabled={blocked}
      onChange={event => void save({ defaultExecutorId: event.target.value }, '已更新默认执行器')}>
      {settings.executors.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
    </Select></Field>
    <p className="nd-usage-caption">新任务默认使用此执行器。停用执行器不会中断已有任务。</p>
    <div className="engineering-executors">
      {settings.executors.map(item => <ExecutorRow key={item.id} item={item} members={settings.members}
        enabled={settings.enabled} revision={settings.revision} blocked={blocked} save={save}/>)}
    </div>
    <p className="nd-usage-caption">DeepSeek 官方 Chat 服务可共用同一成员，系统会按执行器选择请求地址。</p>
  </section>;
}

function ExecutorRow({ item, members, enabled, revision, blocked, save }: {
  item: EngineeringExecutor; members: MemberSummary[]; enabled: boolean; revision: number; blocked: boolean; save: Save;
}) {
  const { id, displayName, allowedMembers, compatibleMembers } = item;
  // 宿主可按官方地址选择不同协议。旧版本未返回清单时仍展示整个池。
  const candidates = compatibleMembers === undefined ? members : members.filter(member => sourceIncluded(compatibleMembers, member));
  const update = (patch: Omit<ExecutorPatch, 'id'>, message: string) => save({ executors: [{ id, ...patch }] }, message);
  const status = !enabled && item.enabled ? '工程已关闭' : states[item.readiness];
  const summary = [status, item.version, '匹配 ' + item.compatibleCount + ' 个模型'].filter(Boolean).join(' · ');
  return <Disclosure title={displayName} description={summary} action={
    <Switch label={'启用 ' + displayName} checked={item.enabled} disabled={blocked} hideValue
      onCheckedChange={value => void update({ enabled: value }, value ? '已启用 ' + displayName : '已停用 ' + displayName)}/>}>
    <div className="engineering-executor-options">
      {item.driver === 'cli' && <ProgramLocation item={item} revision={revision} blocked={blocked}
        onSave={path => update({ executablePath: path }, path ? '已保存程序位置' : '已恢复自动查找')}/>}
      {item.driver === 'sdk' && !item.installed && <p className="nd-usage-caption">{probeMessage(item)}</p>}
      {item.modelProtocols.length > 0 && <p className="nd-usage-caption">支持 {item.modelProtocols.join('、')}
        {item.driver === 'cli' && '。CLI 不沿用池中的思考等级。设置了最大输出或上下文上限的模型无法用于此执行器。'}</p>}
      <Field label="可用模型"><Select disabled={blocked} value={allowedMembers === null ? 'all' : 'selected'}
        onChange={event => void update({ allowedMembers: event.target.value === 'all' ? null : executorSources(candidates, candidates) }, '已更新模型范围')}>
        <option value="all">全部兼容成员（含以后添加的成员）</option>
        <option value="selected">仅选中的成员</option>
      </Select></Field>
      {allowedMembers && <div role="group" aria-label={displayName + ' 可用模型'} className="engineering-executor-options">
        {!candidates.length && <p className="nd-usage-caption">{members.length ? '没有匹配的成员，请检查协议和模型参数上限' : '请先在工程模型消耗池中添加成员'}</p>}
        {candidates.map(member => {
          const checked = sourceIncluded(allowedMembers, member);
          const toggle = () => {
            const selected = checked ? allowedMembers.filter(source => !sourceIncluded([source], member)) : [...allowedMembers, member];
            void update({ allowedMembers: executorSources(members, selected) }, '已更新可用模型');
          };
          return <label key={JSON.stringify([member.resourceId, member.modelName])} className="engineering-source">
            <Checkbox disabled={blocked} checked={checked} onChange={toggle}/>
            <span>{member.resourceName ?? member.resourceId} · {member.modelName}</span>
          </label>;
        })}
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
    return () => pending.current?.abort();
  }, [item.hasCustomPath, item.installed, item.version]);
  const probe = async () => {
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
    } finally { setBusy(false); }
  };
  const saveLocation = async (next: string | null) => {
    if (changed) { setDraftRevision(revision); return; }
    if (await onSave(next)) { setPath(''); setResult(''); }
  };
  return <>
    <Field label={item.displayName + ' 程序位置'}><Input value={path} disabled={blocked || busy} maxLength={4096}
      placeholder={item.hasCustomPath ? '已使用自定义位置，输入完整路径可更换' : '自动查找，或输入可执行文件的完整路径'}
      onChange={event => {
        if (!path.trim()) setDraftRevision(revision);
        setPath(event.target.value);
      }}/></Field>
    <div className="engineering-pool-actions">
      <Button size="sm" disabled={blocked || busy || !path.trim()} onClick={() => void saveLocation(path.trim())}>{changed ? '确认最新设置' : '保存位置'}</Button>
      {item.hasCustomPath && <Button size="sm" disabled={blocked || busy || changed} onClick={() => void saveLocation(null)}>恢复自动查找</Button>}
      <Button size="sm" disabled={blocked || !!path.trim()} busy={busy} onClick={() => void probe()}>检测版本</Button>
    </div>
    <p className="nd-usage-caption" role="status">{changed ? '工程设置已更新。请核对后再保存输入的位置。' : path.trim() ? '请先保存位置，再检测版本。' : result || probeMessage(item)}</p>
  </>;
}
