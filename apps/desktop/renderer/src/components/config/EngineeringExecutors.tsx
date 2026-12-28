import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Disclosure, Field, Icon, Input, Select, Switch, useConfirm } from '../../ui';
import { executorSources, probeMessage, sourceIncluded, type EngineeringExecutor, type EngineeringSettings,
  type ExecutorPatch, type ExecutorProbe, type MemberSummary } from './engineering-settings';

type Save = (patch: { defaultExecutorId?: string; executors?: ExecutorPatch[] }, receipt: string) => Promise<boolean>;
const states = {
  ready: '已就绪', disabled: '已停用', unbound: '主角色尚未绑定', empty: '没有可用模型',
  exhausted: '维护或冷却中', unavailable: '未找到程序',
};

export function EngineeringExecutors({ settings, blocked, save, addModel, refresh }: {
  settings: EngineeringSettings; blocked: boolean; save: Save; addModel: () => void; refresh: () => void;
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
    <p className="nd-usage-caption">仅影响新任务。</p>
    <div className="engineering-executors">
      {settings.executors.map(item => <ExecutorRow key={item.id} item={item} members={settings.members}
        enabled={settings.enabled} addModel={addModel} refresh={refresh} revision={settings.revision} blocked={blocked} save={save}/>)}
    </div>
  </section>;
}

function ExecutorRow({ item, members, enabled, revision, blocked, save, addModel, refresh }: {
  addModel: () => void; refresh: () => void;
  item: EngineeringExecutor; members: MemberSummary[]; enabled: boolean; revision: number; blocked: boolean; save: Save;
}) {
  const { id, displayName, allowedMembers, compatibleMembers } = item;
  const confirm = useConfirm();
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
  const location = item.driver === 'cli' ? item.installed
    ? item.hasCustomPath ? '已指定程序' : '已自动找到' : item.hasCustomPath ? '指定位置已失效' : '未找到本机程序' : '应用内置';
  const access = !candidates.length ? '缺少兼容模型' : !item.compatibleCount
    ? candidates.length + ' 个兼容模型，未授权' : '已授权 ' + item.compatibleCount + ' 个兼容模型';
  const summary = [location, item.version, access, status].filter(Boolean).join(' · ');
  return <Disclosure headingLevel={4} title={displayName} description={summary} action={
    <Switch label={'启用 ' + displayName} checked={item.enabled} disabled={blocked} hideValue
      onCheckedChange={value => void update({ enabled: value }, value ? '已启用 ' + displayName : '已停用 ' + displayName)}/>}>
    <div className="engineering-executor-options">
      {item.driver === 'cli' && <p className="nd-usage-caption">使用这里授权的工程模型，无需导入个人 CLI 账号或配置。{!item.installed && probeMessage(item)}</p>}
      {!candidates.length && <Button size="sm" disabled={blocked} onClick={addModel}>添加工程模型</Button>}
      {item.driver === 'sdk' && !item.installed && <p className="nd-usage-caption">{probeMessage(item)}</p>}
      {item.modelProtocols.length > 0 && <p className="nd-usage-caption">协议：{item.modelProtocols.join('、')}{item.driver === 'cli' ? '（不适用深度思考与 Token 上限设置）' : ''}</p>}
      {item.driver === 'cli' && item.installed && !item.enabled && !item.compatibleCount && !!candidates.length &&
        <p className="nd-usage-caption">选择一个型号，确认后即可启用。工程总开关和默认执行器可单独设置。</p>}
      <Field label="可用模型"><Select disabled={blocked || busySource !== null} value={allowedMembers === null ? 'all' : 'selected'}
        onChange={event => {
          setAuthError('');
          if (event.target.value === 'all') {
            void confirm({ title: '授权所有适用模型', description: displayName + ' 将能使用当前及以后添加的适用模型。', confirmLabel: '确认授权' })
              .then(ok => { if (ok && mounted.current) void update({ allowedMembers: null }, '已授权全部适用模型'); });
          } else void update({ allowedMembers: executorSources(candidates, candidates) }, '已更新可用模型范围');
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
            const first = nextChecked && !item.enabled && item.installed && !item.compatibleCount && item.driver === 'cli';
            if (first) {
              const accepted = await confirm({
                title: '授权并启用 ' + displayName + '？',
                description: '允许使用「' + label + '」，已有授权保持不变。不会更改工程总开关、默认执行器和 Shell 权限。',
                confirmLabel: '授权并启用',
              });
              if (!accepted || !mounted.current) return;
            }
            setBusySource(key);
            setAuthError('');
            const selected = nextChecked
              ? (checked ? allowedMembers : [...allowedMembers, member])
              : allowedMembers.filter(source => !sourceIncluded([source], member));
            const ok = await update({ allowedMembers: executorSources(members, selected), ...(first && { enabled: true }) },
              first ? '已授权并启用 ' + displayName : nextChecked ? '已授权 ' + label : '已取消授权 ' + label);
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
      {item.driver === 'cli' && <ProgramLocation item={item} revision={revision} blocked={blocked} refresh={refresh}
        onSelect={candidateId => update({ candidateId }, '已选用本机程序')}
        onSave={path => update({ executablePath: path }, path ? '已保存程序位置' : '已恢复自动查找')}/>}
    </div>
  </Disclosure>;
}

type Program = { candidateId: string; source: string; version: string | null; current: boolean };

function ProgramLocation({ item, revision, blocked, onSave, onSelect, refresh }: {
  onSelect: (candidateId: string) => Promise<boolean>;
  refresh: () => void; item: EngineeringExecutor; revision: number; blocked: boolean; onSave: (path: string | null) => Promise<boolean>;
}) {
  const [manual, setManual] = useState(false);
  const [choices, setChoices] = useState<{ items: Program[]; revision: number } | null>(null);
  const [candidate, setCandidate] = useState('');
  const [path, setPath] = useState('');
  const [draftRevision, setDraftRevision] = useState<number | null>(null);
  const changed = !!path.trim() && draftRevision !== revision;
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    setResult('');
    setBusy(false);
    return () => { pending.current?.abort(); };
  }, [item.hasCustomPath, item.installed, item.version]);
  const findPrograms = async () => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setBusy(true); setResult(''); setChoices(null); setCandidate('');
    try {
      const { items, revision: scanRevision } = await api<{ items: Program[]; revision: number }>('/v1/engineering/executors/' + encodeURIComponent(item.id) + '/programs',
        { signal: request.signal });
      if (request.signal.aborted) return;
      setChoices({ items, revision: scanRevision });
      setCandidate(items.find(program => program.current)?.candidateId ?? items[0]?.candidateId ?? '');
      refresh();
    } catch (error) {
      if (!request.signal.aborted) setResult(errorText(error));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  };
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
  const choose = async () => {
    const picker = window.nowadaysDesk?.chooseEngineeringProgram;
    if (!picker || busy) return;
    setBusy(true);
    try {
      const selected = await picker();
      if (selected) {
        setDraftRevision(revision);
        setPath(selected);
        setManual(true);
        setResult('');
      }
    } catch { setResult('未能选择程序，请选择本机可执行文件。'); }
    finally { setBusy(false); }
  };
  const saveLocation = async (next: string | null) => {
    if (changed) { setDraftRevision(revision); return; }
    if (await onSave(next)) { setChoices(null); setManual(false); setPath(''); setResult(''); }
  };
  return <div className="engineering-program-location">
    <div className="engineering-pool-actions">
      <Button size="sm" disabled={blocked || busy} onClick={() => void findPrograms()}>
        {item.installed && !choices ? '查看本机安装' : '重新查找'}</Button>
      {typeof window !== 'undefined' && window.nowadaysDesk?.chooseEngineeringProgram && <Button size="sm" disabled={blocked || busy} onClick={() => void choose()}>
        {item.installed ? '更换程序' : '选择本机程序'}</Button>}
      <Button size="sm" variant="ghost" aria-expanded={manual} disabled={blocked || busy} onClick={() => setManual(!manual)}>手动填写路径</Button>
      {path.trim() && <Button size="sm" variant="ghost" disabled={blocked || busy} onClick={() => {
        setPath(''); setDraftRevision(null); setResult('');
      }}>放弃未保存的位置</Button>}
    </div>
    <p className="nd-usage-caption engineering-path-state">
      当前路径状态：<strong>{item.hasCustomPath ? '已使用自定义位置' : '自动查找'}</strong>
    </p>
    {choices && (choices.items.length
      ? <div className="engineering-executor-options">
          <Field label={item.displayName + ' 本机安装'} hint="选择后只更改程序位置，不会启动程序或授权模型。">
            <Select value={candidate} disabled={blocked || busy} onChange={event => setCandidate(event.target.value)}>
              {choices.items.map((program, index) => <option key={program.candidateId} value={program.candidateId}>
                {index + 1} · {item.displayName} · {program.source}{program.version && ' · ' + program.version}{program.current && '（当前）'}
              </option>)}
            </Select>
          </Field>
          {choices.revision !== revision && <p role="status">工程设置已更新，请重新查找后再选择。</p>}
          <div className="engineering-pool-actions">
            <Button size="sm" disabled={blocked || busy || !candidate || choices.revision !== revision || !!path.trim()}
              onClick={async () => { if (await onSelect(candidate)) { setChoices(null); setResult(''); } }}>使用所选程序</Button>
            <Button size="sm" variant="ghost" onClick={() => setChoices(null)}>收起</Button>
          </div>
        </div>
      : <p className="nd-usage-caption" role="status">未在常用目录找到可执行程序。Windows 的 .cmd 或 .ps1 快捷脚本不能直接使用，请选择实际的 .exe 文件。</p>)}
    {manual && <Field label={item.displayName + ' 程序位置'} hint={item.hasCustomPath ? '出于隐私保护不回显旧路径，输入新路径可替换。' : '留空自动查找系统可执行文件。'}>
      <Input value={path} disabled={blocked || busy} maxLength={4096}
        placeholder={item.hasCustomPath ? '输入新的可执行文件完整路径以替换' : '输入可执行文件的完整路径'}
        onChange={event => {
          if (!path.trim()) setDraftRevision(revision);
          setPath(event.target.value);
        }}/>
    </Field>}
    <div className="engineering-pool-actions">
      {manual && <Button size="sm" disabled={blocked || busy || !path.trim()} onClick={() => void saveLocation(path.trim())}>{changed ? '确认最新配置' : '保存位置'}</Button>}
      {item.hasCustomPath && <Button size="sm" variant="ghost" disabled={blocked || busy || changed} onClick={() => void saveLocation(null)}>恢复自动查找</Button>}
      <Button size="sm" disabled={blocked || busy || !item.installed || !!path.trim()} busy={busy} onClick={() => void probe()}>检测版本</Button>
    </div>
    <p className="nd-usage-caption" role="status">{path.trim() && !manual ? '有未保存的位置。展开手动路径继续编辑，或放弃后使用本机安装。' : changed ? '配置已被更新，请确认后再保存。' : path.trim() ? '请核对并保存新位置，之后可检测版本。' : result || (item.installed ? item.version ? probeMessage(item) : '检测版本会运行程序的 --version 命令。' : '请先安装官方 CLI。Windows 请选择本机 .exe 程序，不能使用脚本快捷方式。')}</p>
  </div>;
}
