import { errorText } from '../../lib/error-text';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { AsyncBoundary, Button, ControlButton, Disclosure, Field, Icon, Input, Select, StatusDot, Switch } from '../../ui';
import { SavedModelField } from '../model/SavedModelField';
import { editEngineeringMember, engineeringAddErrors, memberInputs, memberStatus, moveMember, removeEngineeringMember, sourceIncluded, type EngineeringMember, type EngineeringSettings, type EngineeringThinkingLevel } from './engineering-settings';
import { FORM_INVALID_HINT } from './MediaSheet';
import { ARIA, T8, T29 } from './config-texts';
import { ShellSetting } from './ShellSetting';
import { EngineeringExecutors } from './EngineeringExecutors';
import type { ExecutorPatch } from './engineering-settings';
import { ServiceSheet } from './ServiceParts';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';
import '../../styles/engineering-settings.css';

const endpoint = '/v1/engineering/settings';
const addSheet = 'engineering:add';
const readinessLabels = {
  ready: '已就绪', disabled: '工程已关闭', unbound: '主角色尚未启用工程席位，重新打开工程可启用席位', empty: '还需添加工程模型', exhausted: '模型正在维护或冷却',
  unavailable: '默认执行器不可用，请检查程序位置或更换默认执行器',
};
// 界面只给中文短句；未绑定席位的内部状态名保留在 title 供排查。
const readinessTitles: Partial<Record<EngineeringSettings['readiness'], string>> = {
  unbound: 'unbound：主角色尚未启用工程席位，重新打开工程可启用席位',
};
type ModelOption = { resourceId: string; name: string; config: Record<string, unknown>; textModels?: string[] };
type Patch = Partial<Pick<EngineeringSettings, 'enabled' | 'mode' | 'allowShell' | 'defaultExecutorId'>> &
  { members?: EngineeringMember[]; executors?: ExecutorPatch[] };

export function EngineeringSection({ newResourceId, onResourceHandled, models, catalogError, catalogReady, onAddService }: {
  newResourceId: string; onResourceHandled: () => void;
  models: ModelOption[]; catalogError: string; catalogReady: boolean; onAddService: () => void;
}) {
  const [snapshot, setSnapshot] = useState<{ settings: EngineeringSettings; received: number } | null>(null);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [prefill, setPrefill] = useState({ resourceId: '', modelName: '' });
  const [advanced, setAdvanced] = useState(false);
  const [resourceId, setResourceId] = useState('');
  const [modelName, setModelName] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [thinkingLevel, setThinkingLevel] = useState<EngineeringThinkingLevel>('off');
  const [saving, setSaving] = useState(false);
  const [showAddErrors, setShowAddErrors] = useState(false);
  const [addRevision, setAddRevision] = useState<number | null>(null);
  const version = useRef(0);
  const writing = useRef(false);
  const resourceRef = useRef<HTMLSelectElement>(null);
  const [editing, setEditing] = useState<EngineeringMember | null>(null);
  const maxTokensRef = useRef<HTMLInputElement>(null);
  const sheet = useSheet();
  const write = useWrite();
  const settings = snapshot?.settings;
  const adding = sheet.sheet?.id === addSheet;
  const reviewAdd = adding && settings && settings.revision !== addRevision;
  const blocked = write.busy || write.resuming;
  const update = (value: EngineeringSettings) => {
    const received = Date.now();
    setNow(received);
    setSnapshot({ settings: value, received });
    setReadError('');
  };

  // 分区卸载即停止轮询。迟到的 GET 不能覆盖 PUT 的回执，纸笺字段只随用户输入改变。
  useEffect(() => {
    const request = new AbortController();
    let timer: number;
    const read = async () => {
      const current = version.current;
      try {
        if (!document.hidden && !writing.current) {
          const result = await api<EngineeringSettings>(endpoint, { signal: request.signal });
          if (!request.signal.aborted && current === version.current) update(result);
        }
      } catch (error) {
        if (!request.signal.aborted && current === version.current) setReadError(errorText(error));
      } finally {
        if (!request.signal.aborted) timer = window.setTimeout(read, 5000);
      }
    };
    void read();
    return () => { request.abort(); window.clearTimeout(timer); };
  }, [refresh]);

  const cooling = settings?.members.some(member => member.state === 'cooldown');
  useEffect(() => {
    if (!cooling) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [cooling]);

  const save = async (patch: Patch, receipt: string) => {
    if (!settings) return false;
    const finish = write.beginWrite();
    if (!finish) return false;
    writing.current = true;
    version.current++;
    setSaving(true);
    setWriteError('');
    try {
      const expectedRevision = adding ? addRevision : settings.revision;
      update(await api<EngineeringSettings>(endpoint, { method: 'PUT', body: { ...patch, expectedRevision } }));
      if (adding) sheet.closeNow(undefined, receipt);
      else write.reportResult(receipt);
      return true;
    } catch (error) {
      setWriteError(errorText(error));
      if (error instanceof ApiError && error.code === 'ENGINEERING_REVISION_CONFLICT') setRefresh(value => value + 1);
      return false;
    } finally {
      writing.current = false;
      setSaving(false);
      finish();
    }
  };
  const resetForm = () => { setEditing(null); setResourceId(''); setModelName(''); setMaxTokens(''); setThinkingLevel('off'); setWriteError(''); setShowAddErrors(false); };
  const selected = models.find(item => item.resourceId === resourceId);
  const trimmedName = modelName.trim();
  const duplicate = Boolean(trimmedName) && Boolean(settings?.members.some(item => (!editing || !sourceIncluded([editing], item)) && item.resourceId === resourceId && item.modelName === trimmedName));
  const parsedTokens = maxTokens.trim() ? Number(maxTokens) : undefined;
  const addErrors = engineeringAddErrors({ resourceId, modelName, maxTokens }, { serviceAvailable: Boolean(selected), duplicate });
  const addInvalid = Boolean(addErrors.resourceId || addErrors.modelName || addErrors.maxTokens);
  const count = editing
    ? Number(resourceId !== editing.resourceId) + Number(modelName !== editing.modelName) +
      Number(maxTokens !== String(editing.maxTokens ?? '')) + Number(thinkingLevel !== (editing.thinkingLevel ?? 'off'))
    : Number(resourceId !== prefill.resourceId) + Number(trimmedName !== prefill.modelName) + Number(!!maxTokens) + Number(thinkingLevel !== 'off');
  const addBlocked = saving || write.busy || write.resuming;
  // 修正后即时解除字段原因；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!addInvalid) setShowAddErrors(false); }, [addInvalid]);
  const focusFirstAddError = () => {
    if (addErrors.resourceId) resourceRef.current?.focus({ preventScroll: true });
    else if (addErrors.modelName) document.getElementById('engineering-model-name')?.focus({ preventScroll: true });
    else if (addErrors.maxTokens) {
      setAdvanced(true);
      requestAnimationFrame(() => maxTokensRef.current?.focus({ preventScroll: true }));
    }
  };
  const submitAdd = () => {
    if (addBlocked || !settings) return;
    if (reviewAdd) {
      setAddRevision(settings.revision);
      setWriteError('');
      return;
    }
    if (addInvalid) { setShowAddErrors(true); setWriteError(''); focusFirstAddError(); return; }
    const draft = {
      resourceId, modelName: trimmedName,
      ...(parsedTokens === undefined ? {} : { maxTokens: parsedTokens }),
      ...(thinkingLevel === 'off' ? {} : { thinkingLevel }),
    };
    if (editing) {
      const patch = editEngineeringMember(settings, editing, draft);
      if (!patch) { setWriteError('原成员已移除，请关闭后核对最新名单。'); return; }
      void save(patch, '已更新工程模型');
    } else {
      void save({ members: [...memberInputs(settings.members), { ...draft, enabled: true }] }, '已添加工程模型');
    }
  };
  const openAdd = (preferred?: ModelOption, anchor?: HTMLElement) => {
    if (!settings) return;
    resetForm();
    setAdvanced(false);
    const option = preferred ?? (models.length === 1 ? models[0] : undefined);
    const initial = {
      resourceId: option?.resourceId ?? '',
      modelName: typeof option?.config.modelName === 'string' ? option.config.modelName : '',
    };
    setPrefill(initial);
    setResourceId(initial.resourceId);
    setModelName(initial.modelName);
    setAddRevision(settings.revision);
    sheet.open({ id: addSheet, title: '添加工程模型', shape: 'compact', anchor });
  };
  useEffect(() => {
    if (!newResourceId || !settings || blocked || !catalogReady || sheet.sheet || sheet.closing) return;
    const option = models.find(item => item.resourceId === newResourceId);
    if (option) openAdd(option);
    onResourceHandled();
  }, [newResourceId, settings, catalogReady, blocked, sheet, models, onResourceHandled]);
  const multiple = (settings?.members.filter(member => member.state === 'ready').length ?? 0) > 1;
  const elapsed = snapshot ? Math.max(0, Math.floor((now - snapshot.received) / 1000)) : 0;
  const readiness = settings && (settings.enabled && settings.readiness === 'disabled' ? '默认执行器已停用，请启用或更换默认执行器' :
    settings.enabled && settings.readiness === 'empty' && settings.members.length ? '默认执行器没有可用的工程模型' : readinessLabels[settings.readiness]);
  return <div className="config-prose engineering-settings">
    <header className="config-sec-head engineering-head">
      <h2 tabIndex={-1}>工程</h2>
      {settings && <>
        <div role="status" title={readinessTitles[settings.readiness]} className="engineering-readiness">
          <StatusDot status={!settings.enabled ? 'off' : settings.readiness === 'ready' ? 'ok' : 'dirty'} label={readiness ?? ''}/>
        </div>
        <Switch label="启用工程" checked={settings.enabled} disabled={blocked} hideValue
          onCheckedChange={enabled => void save({ enabled }, enabled ? '已启用工程' : '已关闭工程')}/>
      </>}
    </header>
    <p className="config-muted">让主角色制作和修复扩展。工程模型独立于日常对话。</p>
    <AsyncBoundary hasData={!!settings} error={readError} loading={!settings && !readError} onRetry={() => setRefresh(value => value + 1)}>
      {settings && <>
        {!adding && writeError && <p role="alert">{writeError}</p>}
        <div className="engineering-workspace">
          <section className="engineering-column" aria-label="工程模型">
            <div className="engineering-pool-heading">
              <h3><Icon name="slots" size={18}/>工程模型{settings.members.length > 0 && <span> · {settings.members.length}</span>}</h3>
              <div className="engineering-pool-actions">
                <Button size="sm" variant="primary" disabled={blocked || !!catalogError || !catalogReady} onClick={event => {
                  if (models.length) openAdd(undefined, event.currentTarget);
                  else onAddService();
                }}>添加工程模型</Button>
                {models.length > 0 && <Button size="sm" variant="ghost" disabled={blocked} onClick={onAddService}>添加模型服务</Button>}
              </div>
            </div>
            {multiple && <>
              <Field label="调度模式"><Select value={settings.mode} disabled={blocked}
                onChange={event => void save({ mode: event.target.value as EngineeringSettings['mode'] }, '已更新工程调度模式')}>
                <option value="priority">优先级降级</option><option value="round_robin">按任务轮询</option>
              </Select></Field>
              <p className="nd-usage-caption">{settings.mode === 'priority'
                ? '按顺序使用，自动跳过不可用模型。'
                : '新任务轮流使用可用模型。'}</p>
            </>}
            {catalogError && <p role="alert">{catalogError}</p>}
            {settings.members.length === 0 ? !catalogError && catalogReady && <p className="engineering-empty">
              {models.length ? '选择模型后，再为执行器授权。' : '先连接模型服务，再确认工程使用的型号。'}
            </p> :
              <ol className="engineering-pool-list">{settings.members.map((member, index) => {
                const name = `${member.resourceName ?? member.resourceId} · ${member.modelName}`;
                const grants = settings.executors?.filter(item => item.allowedMembers && sourceIncluded(item.allowedMembers, member));
                const extras = [
                  member.maxTokens === undefined ? '' : `上限 ${member.maxTokens}`,
                  member.thinkingLevel && member.thinkingLevel !== 'off' ? `思考 ${member.thinkingLevel}` : '',
                ].filter(Boolean).join(' · ');
                return <li key={JSON.stringify([member.resourceId, member.modelName])}>
                  <div><strong>{multiple && <span className="engineering-order">{String(index + 1).padStart(2, '0')}</span>}{name}</strong><span className="nd-usage-caption">{memberStatus(member, elapsed)}{extras ? ` · ${extras}` : ''}</span></div>
                  <div className="engineering-pool-actions" role="group" aria-label={name}>
                    <Switch label="参与调度" checked={member.enabled} disabled={blocked} offLabel="已暂停"
                      onCheckedChange={enabled => void save({ members: memberInputs(settings.members).map((item, i) => i === index ? { ...item, enabled } : item) }, '已更新成员状态')}/>
                    <Button size="sm" disabled={blocked} aria-label={'编辑 ' + name} onClick={event => {
                      resetForm();
                      setEditing(member);
                      setAdvanced(!!member.maxTokens || !!member.thinkingLevel && member.thinkingLevel !== 'off');
                      setAddRevision(settings.revision);
                      setResourceId(member.resourceId);
                      setModelName(member.modelName);
                      setMaxTokens(String(member.maxTokens ?? ''));
                      setThinkingLevel(member.thinkingLevel ?? 'off');
                      sheet.open({ id: addSheet, title: '编辑工程模型', shape: 'compact', anchor: event.currentTarget });
                    }}>编辑</Button>
                    {multiple && <>
                    <Button size="sm" aria-label={`上移 ${name}`} disabled={blocked || index === 0} onClick={() => void save({ members: moveMember(settings.members, index, -1) }, '已更新成员顺序')}>上移</Button>
                    <Button size="sm" aria-label={`下移 ${name}`} disabled={blocked || index === settings.members.length - 1} onClick={() => void save({ members: moveMember(settings.members, index, 1) }, '已更新成员顺序')}>下移</Button>
                    </>}
                    <Button size="sm" variant="ghost" aria-label={`移除 ${name}${grants?.length ? ' 并撤销授权' : ''}`} disabled={blocked}
                      title={grants?.length ? '同时撤销授权 · ' + grants.map(item => item.displayName).join('、') : undefined}
                      onClick={() => void save(removeEngineeringMember(settings, member), '已移除工程模型')}>
                      {grants?.length ? '移除并撤销授权' : '移除'}
                    </Button>
                  </div>
                </li>;
              })}</ol>}
          </section>
          <EngineeringExecutors settings={settings} blocked={blocked} save={save}/>
        </div>
        <section className="engineering-permissions" aria-label="高级权限">
          <h3><Icon name="shield" size={18}/>高级权限</h3>
          <ShellSetting allowShell={settings.allowShell} disabled={blocked} save={patch => void save(patch, '已更新本机 Shell 权限')}/>
        </section>
        <p className="nd-usage-caption">共享主角色已启用的 Skill 与常规外部 MCP。独立审查只能读取草稿。</p>
        <ServiceSheet id={addSheet} active={adding} count={count} busy={saving} onDiscard={resetForm}
          footer={<div className="config-sheet-actions config-service-actions">
            <div className="config-service-action-status">
              {reviewAdd ? <span className="config-sheet-error" role="alert">设置已更新，输入已保留。请核对最新名单。</span>
                : writeError ? <span className="config-sheet-error" role="alert">{writeError}</span>
                : saving ? null
                : showAddErrors && addInvalid ? <span>{FORM_INVALID_HINT}</span>
                : count > 0 ? <span>{editing ? T8.dirty(count) : T8.filled(count)}</span> : null}
            </div>
            <button className="config-sheet-cancel" type="button" disabled={saving} onClick={() => sheet.requestClose()}>取消</button>
            <ControlButton className="config-save-btn" type="button" busy={saving} disabled={addBlocked}
              data-on={addBlocked ? undefined : 'true'}
              aria-label={addBlocked || reviewAdd || editing ? undefined : addInvalid ? ARIA.addNeedRequired : undefined}
              onClick={submitAdd}>{saving && <span className="spinner" aria-hidden="true"/>}{saving ? T29.saving : reviewAdd ? '采用最新名单' : editing ? '保存' : T29.add}</ControlButton>
          </div>}>
          {() => <div className="config-grp-fields">
            <Field label="模型服务" error={showAddErrors ? addErrors.resourceId : undefined}>
              <Select truncateLabel ref={resourceRef} value={resourceId} disabled={saving} onChange={event => {
                const resource = models.find(item => item.resourceId === event.target.value);
                setResourceId(event.target.value);
                setModelName(typeof resource?.config.modelName === 'string' ? resource.config.modelName : '');
              }}><option value="">请选择模型服务</option>{models.map(item => <option key={item.resourceId} value={item.resourceId}>{item.name}</option>)}</Select>
            </Field>
            <SavedModelField id="engineering-model-name" resourceId={selected?.resourceId ?? ''} saved={selected?.textModels} value={modelName}
              onChange={setModelName} disabled={saving} error={showAddErrors ? addErrors.modelName : undefined}/>
            <Disclosure title="输出与思考" open={advanced} onOpenChange={setAdvanced}>
              <Field label="最大输出 Token" error={showAddErrors ? addErrors.maxTokens : undefined}>
                <Input ref={maxTokensRef} type="number" inputMode="numeric" min={1024} max={131072} step={1}
                  value={maxTokens} placeholder="按协议自动设置" disabled={saving}
                  onChange={event => setMaxTokens(event.target.value)}/>
              </Field>
              <Field label="深度思考"><Select value={thinkingLevel} disabled={saving}
                onChange={event => setThinkingLevel(event.target.value as EngineeringThinkingLevel)}>
                <option value="off">关闭（默认）</option><option value="minimal">极低（minimal）</option><option value="low">低（low）</option>
                <option value="medium">中（medium）</option><option value="high">高（high）</option><option value="xhigh">极高（xhigh）</option>
              </Select></Field>
            </Disclosure>
          </div>}
        </ServiceSheet>
      </>}
    </AsyncBoundary>
  </div>;
}
