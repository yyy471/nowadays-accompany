import { BrowserSettings } from './BrowserSettings';
import { describeCapabilities, pricingDraft, pricingOf } from '../model/model-catalog';
import { Disclosure, Select } from '../../ui';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import type { RoleListItem } from '../../types';
import { Button, Field, Input, useConfirm } from '../../ui';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';
import { captureSavedSummary } from './sheet/save-feedback';
import { ExtensionFields, SavedMcpProbe } from './ExtensionImport';
import { COMMAND_MCP_RISK, extensionIssues, isCommandMcp, isRemoteMcpConfig, pairsFromConfig, validateExtensionPairs } from './extension-import';
import { OfficialSkillGuide } from './OfficialSkillGuide';
import { MediaGroup } from './MediaSheet';
import { ModelNamePicker } from '../model/ModelNamePicker';
import { SecretInput } from '../model/SecretInput';
import { useModelProbe, type ModelProbeTarget } from '../model/use-model-probe';
import {
  applyRevealedSecret,
  createSecretDraft,
  hasVertexSafety,
  hideUneditedSecret,
  modelAdapterOf,
  modelConnectionFields,
  modelCredentialScope,
  modelPresets,
  modelVisionTag,
  nextSecretDraftOnInput,
  resolveModelBaseUrlOnProtocolChange,
  SECRET_MASK_SENTINEL,
  secretOperationOf,
  vertexSafetyOf,
} from '../model/model-picker';
import { clearModelCache, providerCacheKey, writeModelCache } from '../model/model-cache';
import {
  ServiceDeleteEntry,
  ServiceDeleteSheet,
  ServiceHeading,
  ServiceManagementRow,
  ServiceProbeAction,
  ServiceRow,
  ServiceSheet,
  ServiceSheetActions,
  ServiceUseRow,
  serviceHost,
  serviceMaintenanceOf,
  serviceProbeNotice,
  serviceWriteFailure,
  useServiceSheetExit,
} from './ServiceParts';
import { T10, T12, T16, T32 } from './config-texts';
import { ModelDirectory } from './ModelDirectory';
import {
  ModelConnectionInputs,
  modelAdapterLabel,
  roleDisplayName,
  savedModelNameOf,
  useModelAddress,
  type Activity,
  type Binding,
  type Resource,
} from './settings-shared';


function ResourceDetail({ resource, showPrice, onPriceOpened, roles, activities, active, canWrite, testedOverride, onTested, onRemoved, onUpdated }: { showPrice: boolean; onPriceOpened: () => void; resource: Resource; roles: RoleListItem[]; activities: Activity[]; active: boolean; canWrite: boolean; testedOverride?: boolean | null; onTested: (tested: boolean | null) => void; onRemoved: (id: string) => void; onUpdated: (resource?: Resource) => void }) {
  const sheetApi = useSheet();
  const write = useWrite();
  const savedRef = useRef(resource);
  const [model, setModel] = useState(() => savedModelNameOf(resource));
  const savedModelRef = useRef(savedModelNameOf(resource));
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  // DL-205：模型服务表单显式提交后才在字段内标错。
  const [showErrors, setShowErrors] = useState(false);
  const [draftName, setDraftName] = useState(resource.name);
  const [price, setPrice] = useState(() => pricingDraft(resource.config.pricing));
  const [draftAdapter, setDraftAdapter] = useState(modelAdapterOf(resource.config));
  const [draftSafety, setDraftSafety] = useState(() => vertexSafetyOf(resource.config.vertexSafety));
  const draftAddress = useModelAddress(String(resource.config.baseUrl || ''), resource.config.vertexRouting);
  const { url: draftUrl, setAddress: setDraftUrl } = draftAddress;
  const [secretDraft, setSecretDraft] = useState(() => createSecretDraft(resource.credential?.status));
  const secretStatusRef = useRef(resource.credential?.status);
  const [secretVisible, setSecretVisible] = useState(false);
  const [secretLoading, setSecretLoading] = useState(false);
  const [secretError, setSecretError] = useState('');
  const revealSeq = useRef(0);
  const [impact, setImpact] = useState<ResourceImpact | null>(null);
  const [impactError, setImpactError] = useState('');
  const [impactVersion, setImpactVersion] = useState(0);
  const [secretUpdated, setSecretUpdated] = useState(false);
  const [probePrompt, setProbePrompt] = useState<ReturnType<typeof serviceProbeNotice>>(null);
  const [probeGroup, setProbeGroup] = useState<'connection' | 'model'>('model');
  const savedAdapter = modelAdapterOf(resource.config);
  const savedBaseUrl = String(resource.config.baseUrl || '');
  const savedKey = providerCacheKey(resource);
  const secretOp = secretOperationOf(secretDraft);
  const secretProbeKey = secretOp.action === 'replace' ? `replace:${secretOp.secret}` : secretOp.action;
  const safetyDirty = hasVertexSafety(draftAdapter, draftUrl) && draftSafety !== vertexSafetyOf(resource.config.vertexSafety);
  const routingDirty = draftAddress.manualExpress !== (resource.config.vertexRouting === 'manual');
  const sameConnection = !routingDirty && !safetyDirty && secretOp.action === 'keep' && draftAdapter === savedAdapter && draftUrl.trim() === savedBaseUrl;
  const probe = useModelProbe(sameConnection ? savedKey : `${savedKey}|${secretProbeKey}|${draftAdapter}|${draftUrl}|${draftSafety}|${draftAddress.manualExpress}`, {
    shared: sameConnection, onSavedList: () => onUpdated(), onSavedTest: () => onUpdated(),
  });
  const changeDraftAdapter = (next: string) => {
    const url = resolveModelBaseUrlOnProtocolChange(draftUrl, next, draftAdapter);
    if (modelCredentialScope(next, url, resource.config.provider) !== modelCredentialScope(draftAdapter, draftUrl, resource.config.provider)) {
      revealSeq.current += 1;
      setSecretLoading(false);
      setSecretVisible(false);
      setSecretDraft(createSecretDraft(resource.credential?.status));
    }
    setDraftAdapter(next);
    setDraftUrl(url);
    probe.reset();
  };
  useEffect(() => {
    if (sameConnection && probe.notice?.source === 'test' && probe.testModel === savedModelNameOf(resource)) {
      onTested(probe.notice.role === 'status');
    }
  }, [probe.notice, sameConnection]);
  const sheetId = `model-form:${resource.resourceId}`;
  useServiceSheetExit(sheetId, () => {
    revealSeq.current += 1;
    setSecretLoading(false);
    setProbePrompt(null);
    setSecretVisible(false);
    setSecretDraft(previous => hideUneditedSecret(previous));
    setShowErrors(false);
    probe.cancelPending();
  });
  useEffect(() => { savedRef.current = resource; }, [resource]);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    const nextSavedModel = savedModelNameOf(resource);
    if (nextSavedModel !== savedModelRef.current) {
      if (model === savedModelRef.current) setModel(nextSavedModel);
      savedModelRef.current = nextSavedModel;
    }
  }, [resource.config.modelName, resource.lastTest?.modelName, model]);
  useEffect(() => {
    const nextStatus = resource.credential?.status;
    if (nextStatus !== secretStatusRef.current) {
      secretStatusRef.current = nextStatus;
      setSecretDraft(previous => (previous.dirty ? previous : createSecretDraft(nextStatus)));
    }
  }, [resource.credential?.status]);
  useEffect(() => {
    if (active) return;
    // 切换页面或切走当前模型后，读取/测试点击日志与未编辑的明文立即失效。
    revealSeq.current += 1;
    probe.clearLog();
    setSecretVisible(false);
    setSecretDraft(previous => hideUneditedSecret(previous));
    setSecretError('');
    setMessage('');
    setShowErrors(false);
  }, [active, probe.clearLog]);
  const activitySummary = activities.map(item => `${item.roleId}:${item.state}`).sort().join(',');
  useEffect(() => {
    if (!active || resource.kind !== 'model') return;
    let alive = true;
    setImpactError('');
    api<ResourceImpact>(`/v1/resources/${encodeURIComponent(resource.resourceId)}/impact`)
      .then(value => { if (alive) setImpact(value); })
      .catch(reason => { if (alive) { setImpact(null); setImpactError(errorText(reason)); } });
    return () => { alive = false; };
  }, [active, resource.kind, resource.resourceId, impactVersion, activitySummary]);
  const toggleSecretVisible = async () => {
    if (busy || secretLoading) return;
    setSecretError('');
    if (secretVisible) {
      revealSeq.current += 1;
      setSecretVisible(false);
      setSecretDraft(previous => hideUneditedSecret(previous));
      return;
    }
    if (!secretDraft.hasExisting || secretDraft.dirty || secretDraft.baselineSecret !== null) {
      setSecretVisible(true);
      return;
    }
    const seq = ++revealSeq.current;
    setSecretLoading(true);
    try {
      const revealed = await api<{ status: 'stored' | 'reference' | 'missing'; secret?: string; reference?: string }>(
        `/v1/resources/${encodeURIComponent(resource.resourceId)}/secret/reveal`,
        { method: 'POST' },
      );
      if (!live.current || seq !== revealSeq.current) return;
      if (revealed.status === 'stored') {
        setSecretDraft(previous => applyRevealedSecret(previous, revealed.secret ?? ''));
      } else if (revealed.status === 'reference') {
        setSecretDraft(previous => applyRevealedSecret(previous, revealed.secret ?? revealed.reference ?? ''));
      } else {
        setSecretDraft(previous => (previous.dirty ? { ...previous, revealed: true } : { hasExisting: false, baselineSecret: null, dirty: false, value: '', revealed: true }));
      }
      setSecretVisible(true);
    } catch (error) {
      if (live.current && seq === revealSeq.current) {
        setSecretError(errorText(error));
      }
    } finally {
      if (live.current && seq === revealSeq.current) {
        setSecretLoading(false);
      }
    }
  };
  // 未保存的修改用草稿探测；保留密钥时按资源解析（后端核对 origin）。
  const probeTarget = (forTest = false): ModelProbeTarget => {
    const base = modelConnectionFields(draftAdapter, draftUrl, resource.config.provider, draftSafety, draftAddress.manualExpress);
    // 未改动的配置走按资源接口，结果写回资源摘要；其余用草稿探测。
    if (sameConnection && (!forTest || (draftAddress.location && !draftAddress.location.region && draftAdapter === 'google-gemini') || model.trim() === savedModelNameOf(resource))) {
      return { kind: 'saved', resourceId: resource.resourceId, cacheKey: savedKey };
    }
    if (secretOp.action === 'replace') return { kind: 'draft', config: { ...base, secret: secretOp.secret } };
    if (secretOp.action === 'clear' || !secretDraft.hasExisting) return { kind: 'draft', config: base };
    return { kind: 'draft', config: { ...base, resourceId: resource.resourceId } };
  };
  useEffect(() => setProbePrompt(null), [draftUrl, draftAdapter, draftSafety, draftAddress.manualExpress, secretProbeKey, model]);
  const connectionDirty = routingDirty || secretOp.action !== 'keep' || draftAdapter !== savedAdapter || draftUrl.trim() !== savedBaseUrl;
  const activeDeps = (impact?.roles ?? []).filter(item => item.state !== 'stopped' && item.usages.some(usage => usage !== 'task'));
  const pauseNames = connectionDirty ? activeDeps.map(item => item.displayName) : [];
  const staleSite = !!draftUrl.trim() && secretDraft.hasExisting && secretOp.action === 'keep' &&
    modelCredentialScope(draftAdapter, draftUrl, resource.config.provider) !== modelCredentialScope(savedAdapter, savedBaseUrl, resource.config.provider);
  const credentialNotice = T12;
  const runProbe = (action: 'test' | 'list', group: 'connection' | 'model' = 'model') => {
    setProbeGroup(group);
    const problem = draftAddress.error || (!draftUrl.trim() ? T16.needUrl : action === 'test' && !model.trim() ? T16.needModel : staleSite ? credentialNotice : '');
    setProbePrompt(problem ? { source: action, role: 'alert', text: problem } : null);
    if (problem) { probe.clearLog(); return; }
    if (action === 'list') void probe.refresh(probeTarget());
    else void probe.test(probeTarget(true), model.trim());
  };
  const probeNotice = probePrompt ?? serviceProbeNotice(probe.notice, probe.models.length);
  const priceDirty = JSON.stringify(price) !== JSON.stringify(pricingDraft(resource.config.pricing));
  const count = [priceDirty, routingDirty, safetyDirty, draftName !== resource.name, draftAdapter !== savedAdapter, draftUrl.trim() !== savedBaseUrl, model.trim() !== savedModelNameOf(resource), secretOp.action !== 'keep'].filter(Boolean).length;
  // DL-205：名称、地址与换站点后的密钥在各自输入项内标出；紧凑纸笺提交时展开完整表单。
  const nameInvalid = !draftName.trim();
  const addressInvalid = Boolean(draftAddress.error) || !draftUrl.trim();
  const fieldInvalid = nameInvalid || addressInvalid || staleSite;
  const expandAndFocus = () => {
    setShowErrors(true);
    // 紧凑纸笺只渲染一组：首错不在当前组时展开完整表单（含换站点后的密钥组）。
    const firstErrorGroup = nameInvalid ? '名称' : addressInvalid ? '连接' : staleSite ? '密钥' : null;
    if (sheetApi.sheet?.id === sheetId && sheetApi.sheet.shape === 'compact' && sheetApi.sheet.group !== firstErrorGroup) sheetApi.open({ id: sheetId, title: `编辑「${resource.name}」`, shape: 'full' });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
    }));
  };
  // 修正后即时解除；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!fieldInvalid) setShowErrors(false); }, [fieldInvalid]);
  const save = async () => {
    if (busy || !canWrite) return;
    if (fieldInvalid) { expandAndFocus(); return; }
    if (!count) return;
    const finish = write.beginWrite(connectionDirty ? activeDeps.map(item => item.roleId) : []);
    if (!finish) return;
    // 提交配置与读取列表时一致才转交候选；换密钥先清理旧候选。
    const carriedModels = probe.listLoaded ? [...probe.models] : null;
    const trimmedModel = model.trim();
    const carriedTestCallId = probe.testModel === trimmedModel ? probe.draftTestCallId : undefined;
    const carriedResult = probe.notice?.source === 'test' && probe.testModel === trimmedModel ? probe.notice.role === 'status' : undefined;
    setBusy(true); setMessage('');
    try {
      const config: Record<string, unknown> = { ...resource.config, ...modelConnectionFields(draftAdapter, draftUrl, resource.config.provider, draftSafety, draftAddress.manualExpress) };
      const pricing = pricingOf(price);
      if (pricing) config.pricing = pricing;
      else delete config.pricing;
      if (!draftAddress.manualExpress) delete config.vertexRouting;
      if (!hasVertexSafety(draftAdapter, draftUrl)) delete config.vertexSafety;
      if (trimmedModel) {
        config.modelName = trimmedModel;
      } else {
        delete config.modelName;
      }
      if (secretOp.action !== 'keep') delete config.credentialRef;
      const result = await api<Resource & { maintenance?: { connectionChanged: boolean; pausedRoleIds: string[] } }>(
        `/v1/resources/${encodeURIComponent(resource.resourceId)}`,
        {
          method: 'PATCH',
          body: {
            name: draftName.trim(),
            config,
            ...(secretOp.action === 'replace' ? { secret: secretOp.secret } : secretOp.action === 'clear' ? { secret: null } : {}),
            ...(carriedTestCallId ? { draftTestCallId: carriedTestCallId } : {}),
            ...(probe.draftRouteTestIds.length ? { draftRouteTestIds: probe.draftRouteTestIds } : {}),
          },
        },
      );
      write.recordPaused(result.maintenance?.pausedRoleIds ?? []);
      savedRef.current = result;
      if (!live.current) return;
      setImpactVersion(value => value + 1);
      const resultKey = providerCacheKey(result);
      if (secretOp.action !== 'keep') { clearModelCache(resultKey); setSecretUpdated(secretOp.action === 'replace'); }
      if (carriedModels !== null) writeModelCache(resultKey, carriedModels, probe.capabilities);
      const nextSavedModel = savedModelNameOf(result) || trimmedModel;
      savedModelRef.current = nextSavedModel;
      secretStatusRef.current = result.credential?.status;
      setDraftName(result.name);
      setDraftAdapter(modelAdapterOf(result.config));
      setDraftSafety(vertexSafetyOf(result.config.vertexSafety));
      setDraftUrl(String(result.config.baseUrl || ''), result.config.vertexRouting);
      setPrice(pricingDraft(result.config.pricing));
      setModel(nextSavedModel);
      setSecretDraft(createSecretDraft(result.credential?.status));
      setSecretVisible(false);
      setSecretError('');
      if (carriedResult !== undefined) onTested(carriedResult);
      else if (!sameConnection || model.trim() !== savedModelNameOf(resource)) onTested(null);
      setMessage('');
      sheetApi.closeNow(undefined, `${result.name} 已保存`);
      onUpdated(result);
    } catch (e) { if (live.current) {
      const maintenance = serviceMaintenanceOf(e);
      write.recordPaused(maintenance.paused);
      if (maintenance.paused.length) setImpactVersion(value => value + 1);
      setMessage(serviceWriteFailure(e, '保存', errorText(e), id => roleDisplayName(roles, id)));
    } } finally { if (live.current) setBusy(false); finish(); }
  };
  useEffect(() => {
    if (!showPrice || !active || resource.kind !== 'model' || sheetApi.sheet || sheetApi.closing) return;
    sheetApi.open({ id: sheetId, title: resource.name + ' · 费用估算', shape: 'compact', group: '费用估算' });
    onPriceOpened();
  }, [active, resource.kind, resource.name, sheetId, sheetApi, showPrice, onPriceOpened]);
  if (resource.kind !== 'model') return <ExtensionManagement resource={resource} roles={roles} activities={activities} active={active} onRemoved={onRemoved} onUpdated={onUpdated}/>;
  const open = (group?: string, trigger?: HTMLElement) => sheetApi.open({ id: sheetId, title: group ? `${resource.name} · ${group}` : `编辑「${resource.name}」`, shape: group ? 'compact' : 'full', group, anchor: trigger?.closest<HTMLElement>('.config-sum') ?? trigger, focusReturn: trigger?.matches('button') ? trigger : trigger?.querySelector<HTMLElement>('.config-sum-edit') });
  const discard = () => { const saved = savedRef.current; setPrice(pricingDraft(saved.config.pricing)); setDraftName(saved.name); setDraftSafety(vertexSafetyOf(saved.config.vertexSafety)); setDraftAdapter(modelAdapterOf(saved.config)); setDraftUrl(String(saved.config.baseUrl || ''), saved.config.vertexRouting); setModel(savedModelNameOf(saved)); setSecretDraft(createSecretDraft(saved.credential?.status)); setSecretVisible(false); setSecretError(''); setMessage(''); setShowErrors(false); probe.cancelPending(); };
  const secretStatus = !resource.credential?.status || resource.credential.status === 'missing' ? 'none' : resource.credential?.status === 'unavailable' ? 'error' : 'ok';
  const tested = testedOverride !== undefined ? testedOverride : resource.lastTest && !resource.lastTest.stale ? resource.lastTest.ok : null;
  const visionKey = !resource.lastTest?.stale && resource.lastTest?.ok
    ? modelVisionTag(resource.lastTest.vision)
    : null;
  const modelKeys = [
    ...(sameConnection && probe.listLoaded ? [`${probe.models.length} 个可选`] : []),
    ...(!resource.lastTest?.stale && resource.lastTest?.replyComplete !== undefined ? [resource.lastTest.replyComplete ? '回复完整' : '回复截断'] : []),
    ...(visionKey ? [visionKey] : resource.lastTest?.vision === 'unknown' ? ['识图未验证'] : []),
  ];
  const pricingNote = '每百万 Token 单价，留空不估算。优先采用厂商返回的费用。';
  const savedPrice = pricingDraft(resource.config.pricing);
  const hasSavedPrice = Boolean(savedPrice.input || savedPrice.output || savedPrice.cached);
  const priceCurrencyLabel = savedPrice.currency === 'USD' ? '美元' : '人民币';
  const priceSummaryValue = hasSavedPrice
    ? `${savedPrice.model || savedModelNameOf(resource) || '默认型号'} · 输入 ${savedPrice.input || '—'} / 输出 ${savedPrice.output || '—'}`
    : '未设置';
  const priceSummaryKeys = hasSavedPrice
    ? [`${priceCurrencyLabel} / 百万 Token`, ...(savedPrice.cached ? [`缓存读取 ${savedPrice.cached}`] : [])]
    : ['点击配置单价以估算费用'];
  const pricingFields = <>
    <Field label="计价型号" hint="仅为该型号估算，清空三项单价可关闭。"><Input value={price.model} disabled={busy} placeholder={model} onChange={e => setPrice({ ...price, model: e.target.value })}/></Field>
    <Field label="币种"><Select disabled={busy} value={price.currency} onChange={e => setPrice({ ...price, currency: e.target.value })}>
      <option value="CNY">人民币</option><option value="USD">美元</option>
    </Select></Field>
    {([['input', '输入单价'], ['output', '输出单价'], ['cached', '缓存读取单价（选填）']] as const).map(([key, label]) =>
      <Field key={key} label={label}><Input disabled={busy} inputMode="decimal" value={price[key]} onChange={e =>
        setPrice({ ...price, model: price.model || model, [key]: e.target.value })}/></Field>)}
  </>;
  return <div hidden={!active} className="config-prose">
    <ServiceHeading title={resource.name} address={String(resource.config.baseUrl || '')} enabled={resource.enabled} tested={tested} onEdit={trigger => open(undefined, trigger)}/>
    <ServiceRow label="连接" value={modelAdapterLabel(savedAdapter)} keys={[String(resource.config.baseUrl || '')]} onOpen={trigger => open('连接', trigger)}/>
    <ServiceRow label="密钥" keys={secretUpdated ? ['刚刚更新'] : []} value={secretStatus === 'none' ? '未设置' : secretStatus === 'error' ? '不可用' : '已设置'} status={secretStatus} statusText={secretStatus === 'none' ? '未设置（选填）' : secretStatus === 'error' ? '密钥不可用' : '已设置'} onOpen={trigger => open('密钥', trigger)}/>
    <ServiceRow label="模型" value={savedModelNameOf(resource) || '未选择'} keys={modelKeys} status={tested === null ? 'off' : tested ? 'ok' : 'error'} statusText={tested === null ? '尚未测试' : tested ? '连接正常' : '连接失败'} onOpen={trigger => open('模型', trigger)}/>
    <ServiceRow label="费用估算" value={priceSummaryValue} keys={priceSummaryKeys} status={hasSavedPrice ? 'ok' : 'none'} statusText={hasSavedPrice ? '已配置' : '未配置'} onOpen={trigger => open('费用估算', trigger)}/>
    <ModelManagement resource={resource} roles={roles} activities={activities} impact={impact} active={active} canWrite={canWrite} onRemoved={onRemoved} onUpdated={onUpdated}/>
    <ServiceSheet id={sheetId} active={active} count={count} busy={busy} onDiscard={discard}
      footer={<ServiceSheetActions count={count} busy={busy} invalid={showErrors ? (nameInvalid ? T10.name : addressInvalid ? (draftAddress.error || T10.url) : staleSite ? credentialNotice : '') : ''} error={message} pauseNames={pauseNames} onInvalidSubmit={showErrors && fieldInvalid ? expandAndFocus : undefined} onSubmit={() => void save()}/>}>
      {group => <>
        {group === '费用估算' && <MediaGroup title={group} group={group}><p className="config-muted">{pricingNote}</p>{pricingFields}</MediaGroup>}
        {connectionDirty && !!impact?.directorRooms?.length && <p className="config-service-form-note">以下群聊的导演将使用新连接：{impact.directorRooms.map(room => room.name).join('、')}</p>}
        <MediaGroup title="名称" group={group}><div className="config-service-field-one"><Field label="模型服务名称" error={showErrors && nameInvalid ? T10.name : undefined}><Input aria-label="模型服务名称" maxLength={200} disabled={busy} value={draftName} onChange={event => setDraftName(event.target.value)}/></Field></div></MediaGroup>
        <MediaGroup title="连接" group={group}>
          <ModelConnectionInputs safety={draftSafety} onSafety={setDraftSafety} adapter={draftAdapter} address={draftAddress} disabled={busy} onAdapter={changeDraftAdapter}
            showErrors={showErrors} errors={{ address: !draftUrl.trim() ? (draftAddress.error || T10.url) : '' }}
            onAddress={value => { setDraftUrl(value); probe.reset(); }}/>
          {group === '连接' && <ServiceProbeAction busy={probe.testBusy} disabled={busy || probe.listBusy} notice={probeGroup === 'connection' ? probeNotice : null} onClick={() => runProbe('test', 'connection')}/>}
          <div className="config-connection-feedback">{staleSite && <p className="config-service-form-note">{credentialNotice}</p>}
            {impactError && connectionDirty && <p role="alert">影响范围读取失败：{impactError}</p>}</div></MediaGroup>
        <MediaGroup title="密钥" group={group}><Field label="模型密钥" error={staleSite ? credentialNotice : undefined}><SecretInput aria-label="模型密钥" disabled={busy} loading={secretLoading} value={secretDraft.value} visible={secretVisible} placeholder={secretDraft.hasExisting ? '留空则保留原密钥' : '选填'} onFocus={event => { if (!secretDraft.dirty && secretDraft.baselineSecret === null && secretDraft.value === SECRET_MASK_SENTINEL) event.currentTarget.select(); }} onToggleVisible={() => void toggleSecretVisible()} onChange={nextValue => { setSecretDraft(previous => nextSecretDraftOnInput(previous, nextValue)); setSecretError(''); probe.reset(); }}/></Field>{secretError && <p role="alert">{secretError}</p>}</MediaGroup>
        <MediaGroup title="模型" group={group}>
          <div className="config-directory-row">
            <ModelDirectory target="service" serviceId={resource.resourceId} disabled={busy || !sameConnection}
              models={modelPresets(draftAdapter, draftUrl) ?? probe.textModels} changed={() => onUpdated()} />
            {!sameConnection && !busy && <span className="config-service-hint">连接地址或密钥改动未保存，保存后可管理可选型号。</span>}
          </div>
          <ModelNamePicker settings presets={modelPresets(draftAdapter, draftUrl)}
            saved={sameConnection ? resource.textModels : undefined} capabilities={probe.capabilities}
            value={model} onChange={value => { setModel(value); probe.invalidateTest(); }} models={probe.textModels} listBusy={probe.listBusy} listError={probe.listError} listLoaded={probe.listLoaded} testBusy={probe.testBusy} testNote={probe.testModel === model ? probe.testNote : ''} notice={probeGroup === 'model' ? probeNotice : null} onRefresh={() => runProbe('list')} onTest={() => runProbe('test')} disabled={busy}/>
          {describeCapabilities(probe.capabilities[model]) && <p className="config-service-hint">{describeCapabilities(probe.capabilities[model])}</p>}
          {group !== '费用估算' && <Disclosure title="费用估算" description={pricingNote}>{pricingFields}</Disclosure>}
        </MediaGroup>
      </>}
    </ServiceSheet>
  </div>;
}

type ResourceReference = { capability?: string | null; bindingEnabled: boolean | null; taskId?: string } & (
  | { roleId: string; reason: 'ROLE_BINDING' | 'TASK_CHAIN' | 'INFLIGHT_CALL' }
  | { roleId: null; reason: 'ROOM_DIRECTOR'; roomName: string }
  | { roleId: null; reason: 'STORY'; storyTitle: string }
  | { roleId: null; reason: 'INFLIGHT_CALL' }
);
type ResourceReferences = { references: ResourceReference[]; canUpdate: boolean; canDisable: boolean; canDelete: boolean };
type ResourceImpact = { directorRooms?: Array<{ roomId: string; name: string }>; roles: Array<{ roleId: string; displayName: string; usages: Array<'chat' | 'memory' | 'scene_extraction' | 'task'>; taskIds: string[]; state: string; running: boolean }>; blockingTasks: number };

function referenceUsers(entries: ResourceReferences['references'], roles: RoleListItem[], activities: Activity[], useLabel: (entry: ResourceReferences['references'][number]) => string) {
  const byId = new Map<string, string[]>();
  for (const entry of entries) {
    if (!entry.roleId || entry.reason !== 'ROLE_BINDING' || !entry.bindingEnabled) continue;
    const usage = useLabel(entry);
    const usages = byId.get(entry.roleId) ?? [];
    if (!usages.includes(usage)) usages.push(usage);
    byId.set(entry.roleId, usages);
  }
  return [...byId].map(([roleId, usages]) => ({
    roleId, usages, name: roleDisplayName(roles, roleId), state: activities.find(activity => activity.roleId === roleId)?.state,
  }));
}

function ResourceUseList({ entries, roles, busy, pending, closeBindings, endTask, extension }: {
  extension?: boolean;
  entries: ResourceReferences['references']; roles: RoleListItem[]; busy: boolean; pending: string | null;
  closeBindings: (roleIds: string[], key: string) => Promise<void>; endTask: (roleId: string, taskId: string) => Promise<void>;
}) {
  if (!entries.length) return null;
  const boundRoles = [...new Set(entries.flatMap(item => item.reason === 'ROLE_BINDING' && item.bindingEnabled ? [item.roleId] : []))];
  return <>
    <ul className="config-occupancy-list">
      {boundRoles.map(roleId => <li key={roleId}>{roleDisplayName(roles, roleId)} · {extension ? '已添加' : '已绑定'}
        <Button size="sm" busy={pending === `binding:${roleId}`} disabled={busy} onClick={() => void closeBindings([roleId], `binding:${roleId}`)}>{extension ? '从该角色移除' : '关闭该角色绑定'}</Button>
      </li>)}
      {entries.filter(item => item.reason !== 'ROLE_BINDING').map((item, index) => <li key={`${item.reason}-${item.roleId}-${item.taskId ?? index}`}>
        {item.reason === 'STORY' ? '互动故事 · ' + item.storyTitle : item.reason === 'ROOM_DIRECTOR' ? `${item.roomName} · 群聊导演` : item.roleId === null ? '模型调用中' : `${roleDisplayName(roles, item.roleId)} · ${item.reason === 'TASK_CHAIN' ? '任务仍在使用' : '后台调用进行中'}`}
        {item.reason === 'TASK_CHAIN' && item.taskId && <Button size="sm" busy={pending === `task:${item.roleId}:${item.taskId}`} disabled={busy} onClick={() => void endTask(item.roleId, item.taskId!)}>结束任务</Button>}
      </li>)}
    </ul>
    {boundRoles.length > 1 && <Button size="sm" busy={pending === 'all-bindings'} disabled={busy} onClick={() => void closeBindings(boundRoles, 'all-bindings')}>{extension ? '从所有角色移除' : '关闭全部启用绑定'}</Button>}
  </>;
}

function ResourceUseDetails(props: {
  entries: ResourceReferences['references']; roles: RoleListItem[]; busy: boolean; pending: string | null;
  closeBindings: (roleIds: string[], key: string) => Promise<void>; endTask: (roleId: string, taskId: string) => Promise<void>;
}) {
  if (!props.entries.length) return null;
  return <Disclosure title="查看占用详情"><ResourceUseList {...props}/></Disclosure>;
}

/** 资源详情中的任务终结：只结束指定任务的后续执行（278 §3）。 */
async function finishTaskForResource(roleId: string, taskId: string): Promise<void> {
  await api(`/v1/roles/${encodeURIComponent(roleId)}/tasks/${encodeURIComponent(taskId)}/finish`, {
    method: 'POST',
    body: { status: 'completed', endReason: '用户在资源详情中结束任务' },
  });
}

/** 移除角色的 MCP / Skill 或关闭模型绑定。仅恢复本次操作暂停的角色。 */
async function closeRoleResourceBinding(roleId: string, resourceId: string, roleLabel: string, recordPaused: () => void): Promise<void> {
  const activityPath = `/v1/roles/${encodeURIComponent(roleId)}/activity`;
  const before = await api<{ activity: { state: string } }>(activityPath);
  const ownStop = before.activity.state === 'active';
  let stopped = before.activity.state === 'stopped';
  if (before.activity.state !== 'stopped') {
    if (ownStop) await api(`${activityPath}/stop`, { method: 'POST' });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const view = await api<{ activity: { state: string } }>(activityPath);
      if (view.activity.state === 'stopped') { stopped = true; break; }
      await new Promise(resolve => window.setTimeout(resolve, 250));
    }
    if (!stopped) throw new Error(`角色 ${roleLabel} 尚未确认停止，请稍后重试。`);
  }
  let updated = false;
  try {
    const path = `/v1/roles/${encodeURIComponent(roleId)}/bindings`;
    const current = await api<{ items: Binding[]; revision: string }>(path);
    const next = current.items.filter(item => item.resourceId !== resourceId || (item.capability !== 'mcp' && item.capability !== 'skill')).map(item => ({
      capability: item.capability,
      resourceId: item.resourceId,
      enabled: item.resourceId === resourceId ? false : item.enabled,
      ...(item.modelName ? { modelName: item.modelName } : {}),
    }));
    await api(path, { method: 'PUT', body: { bindings: next, expectedRevision: current.revision } });
    updated = true;
  } finally {
    if (ownStop) {
      try { await api(`${activityPath}/resume`, { method: 'POST' }); }
      catch (error) {
        recordPaused();
        if (updated) throw new Error(`已更新绑定，恢复活动失败：${errorText(error)}`);
      }
    }
  }
}

function useResourceUseActions(resource: Resource, roles: RoleListItem[], onChanged: () => void) {
  const { resourceId } = resource;
  const extension = resource.kind !== 'model';
  const write = useWrite();
  const confirm = useConfirm();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');
  const run = async (key: string, action: () => Promise<void>) => {
    const finish = write.beginWrite();
    if (!finish) return;
    setPending(key); setError('');
    try { await action(); }
    catch (reason) { setError(errorText(reason)); }
    finally { onChanged(); setPending(null); finish(); }
  };
  const closeBindings = async (roleIds: string[], key: string) => {
    if (extension) {
      const target = roleIds.length === 1 ? roleDisplayName(roles, roleIds[0]) : `这 ${roleIds.length} 位角色`;
      const accepted = await confirm({
        title: `从${target}移除「${resource.name}」？`,
        description: '设置中的配置会保留。活动中的角色会短暂暂停，移除后自动恢复。',
        confirmLabel: '移除',
        cancelLabel: '取消',
        tone: 'danger',
      });
      if (!accepted) return;
    }
    await run(key, async () => {
      const failures: string[] = [];
      const closed: string[] = [];
      for (const roleId of roleIds) {
        const name = roleDisplayName(roles, roleId);
        try {
          await closeRoleResourceBinding(roleId, resourceId, name, () => write.recordPaused([roleId]));
          closed.push(name);
        } catch (reason) { failures.push(`${name}：${errorText(reason)}`); }
      }
      if (closed.length > 0) write.reportResult(extension ? `已从${closed.join('、')}移除「${resource.name}」` : `已关闭${closed.join('、')}的绑定`, failures.length ? 'warning' : 'success');
      if (failures.length > 0) setError(failures.join('；'));
    });
  };
  const endTask = async (roleId: string, taskId: string) => {
    const accepted = await confirm({
      title: '结束运行中的任务？',
      description: `确定结束「${roleDisplayName(roles, roleId)}」的这个运行中任务？后续步骤不再执行，已发出的调用按原任务结算。`,
      confirmLabel: '结束任务',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!accepted) return;
    await run(`task:${roleId}:${taskId}`, async () => {
      await finishTaskForResource(roleId, taskId);
      write.reportResult('已结束任务');
    });
  };
  return { pending, error, closeBindings, endTask };
}

function ModelManagement({ resource, roles, activities, impact, active, canWrite, onRemoved, onUpdated }: { resource: Resource; roles: RoleListItem[]; activities: Activity[]; impact: ResourceImpact | null; active: boolean; canWrite: boolean; onRemoved: (id: string) => void; onUpdated: (resource?: Resource) => void }) {
  const [report, setReport] = useState<ResourceReferences | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sheetApi = useSheet();
  const write = useWrite();
  const [deleteError, setDeleteError] = useState('');
  const [toggleBusy, setToggleBusy] = useState(false);
  const useActions = useResourceUseActions(resource, roles, () => { setVersion(value => value + 1); onUpdated(); });
  // 轮询请求互不取消：慢响应仍可应用；切换资源或卸载后旧响应全部丢弃（283 §10 R01）。
  const referenceQuery = useRef({ token: 0, seq: 0, applied: 0, mounted: true });
  useEffect(() => {
    referenceQuery.current.mounted = true;
    return () => { referenceQuery.current.mounted = false; };
  }, []);
  useEffect(() => {
    referenceQuery.current.token += 1;
    referenceQuery.current.applied = 0;
  }, [active, resource.resourceId]);
  useEffect(() => {
    if (!active) return;
    // 刷新时保留上一份占用报告，避免在途轮询造成「正在读取」闪烁。
    const query = referenceQuery.current;
    const token = query.token;
    const seq = ++query.seq;
    const apply = (action: () => void) => {
      if (!query.mounted || query.token !== token || seq < query.applied) return;
      query.applied = seq;
      action();
    };
    api<ResourceReferences>(`/v1/resources/${encodeURIComponent(resource.resourceId)}/references`)
      .then(value => apply(() => { setReport(value); setError(''); }))
      .catch(reason => apply(() => setError(errorText(reason))));
  }, [active, resource.resourceId, version]);
  const hasInflight = !!report?.references.some(item => item.reason === 'INFLIGHT_CALL');
  useEffect(() => {
    // 在途调用结算后占用会自动解除；详情保持打开时轮询刷新（283 §9 R01）。
    if (!active || !hasInflight) return;
    const timer = window.setInterval(() => setVersion(value => value + 1), 3000);
    return () => window.clearInterval(timer);
  }, [active, hasInflight, resource.resourceId]);
  const entries = (report?.references ?? []).filter(item => item.reason !== 'ROLE_BINDING' || item.bindingEnabled);
  const selected = impact ? impact.roles.flatMap(item => {
    const usages = item.usages.flatMap(usage => usage === 'chat' ? ['对话'] : usage === 'memory' ? ['记忆整理'] : usage === 'scene_extraction' ? ['辅助场记'] : []);
    return usages.length ? [{ roleId: item.roleId, state: item.state, name: item.displayName, usages }] : [];
  }) : referenceUsers(entries, roles, activities, reference => reference.capability === 'memory_model' ? '记忆整理' : reference.capability === 'scene_extraction' ? '辅助场记' : '对话');
  const activeUsers = selected.filter(item => item.state !== 'stopped');
  const names = selected.map(item => `${item.name} · ${item.usages.join('、')}`);
  for (const item of entries) if (item.reason === 'STORY') names.push('互动故事 · ' + item.storyTitle);
  const rooms = entries.filter(item => item.reason === 'ROOM_DIRECTOR');
  for (const room of rooms) names.push(`${room.roomName} · 群聊导演`);
  if (entries.some(item => item.reason === 'INFLIGHT_CALL' && item.capability === 'director')) names.push('群聊导演 · 调用中');
  const deleteId = `model-delete:${resource.resourceId}`;
  const path = `/v1/resources/${encodeURIComponent(resource.resourceId)}`;
  const toggle = async (enabled: boolean) => {
    if (busy || !canWrite || !report || (resource.enabled && !report.canDisable)) return;
    const feedback = captureSavedSummary();
    setToggleBusy(true);
    const result = await write.runWrite({
      roleIds: enabled ? [] : activeUsers.map(item => item.roleId), verb: enabled ? '启用' : '停用', toggle: true, announceSuccess: false,
      commit: async () => {
        const updated = await api<Resource>(path, { method: 'PATCH', body: { enabled } });
        onUpdated(updated);
        setVersion(value => value + 1);
        feedback();
      },
    });
    if (result.ok) write.reportResult(`${resource.name} ${enabled ? '已全局启用' : '已全局停用'}`);
    else if (result.failure.message) write.reportFailure(result.failure.message);
    setToggleBusy(false);
  };
  const remove = async () => {
    if (busy || !report?.canDelete || activeUsers.length) return;
    const finish = write.beginWrite();
    if (!finish) return;
    setBusy(true);
    setDeleteError('');
    try {
      await api(path, { method: 'DELETE' });
      sheetApi.closeNow(() => { onRemoved(resource.resourceId); onUpdated(); });
    } catch (reason) {
      setDeleteError(T32.saveFail('删除', errorText(reason)));
      setVersion(value => value + 1);
    } finally { setBusy(false); finish(); }
  };
  useServiceSheetExit(deleteId, () => setDeleteError(''));
  return <>
    <ServiceManagementRow name={resource.name} enabled={resource.enabled} busy={toggleBusy} disabled={write.busy || write.resuming || !report || (resource.enabled && !report.canDisable)} onChange={enabled => void toggle(enabled)}/>
    <ServiceUseRow entries={names} loading={!report} error={error}/>
    <ResourceUseDetails entries={entries} roles={roles} {...useActions} busy={write.busy || write.resuming}/>
    {useActions.error && <p role="alert">{useActions.error}</p>}
    <ServiceDeleteEntry id={deleteId} kind="model" disabled={busy || write.busy || !canWrite || !report?.canDelete} activeNames={activeUsers.map(item => item.name)}
      blocker={rooms.length ? '请先在群聊中更换导演或切回自动选择。' : report && !report.canDelete ? '资源仍在使用，请查看占用详情。' : undefined}/>
    <ServiceDeleteSheet id={deleteId} active={active} name={resource.name} occupied={names} busy={busy} disabled={!report?.canDelete || activeUsers.length > 0} error={deleteError} onRemove={() => void remove()}/>
  </>;
}

function sameExtensionEnv(next: Record<string, string>, saved: unknown): boolean {
  const baseline = saved && typeof saved === 'object' ? saved as Record<string, unknown> : {};
  const keys = Object.keys(next);
  return keys.length === Object.keys(baseline).length && keys.every(key => Object.hasOwn(baseline, key) && baseline[key] === next[key]);
}

function ExtensionManagement({ resource, roles, activities, active, onRemoved, onUpdated }: { resource: Resource; roles: RoleListItem[]; activities: Activity[]; active: boolean; onRemoved: (id: string) => void; onUpdated: (resource?: Resource) => void }) {
  const [report, setReport] = useState<ResourceReferences | null>(null);
  const [reportError, setReportError] = useState('');
  const sheetApi = useSheet();
  const write = useWrite();
  const confirm = useConfirm();
  const savedRef = useRef(resource);
  useEffect(() => { savedRef.current = resource; }, [resource]);
  const [name, setName] = useState(resource.name);
  const [command, setCommand] = useState(String(resource.config.command || ''));
  const args = Array.isArray(resource.config.args) ? resource.config.args.filter((item): item is string => typeof item === 'string') : [];
  const browser = resource.kind === 'mcp' && String(resource.config.command || '') === 'nowadays-browser';
  const remote = resource.kind === 'mcp' && isRemoteMcpConfig(resource.config);
  const [envPairs, setEnvPairs] = useState(() => pairsFromConfig(resource.config.env));
  const [url, setUrl] = useState(String(resource.config.url || ''));
  const [headerPairs, setHeaderPairs] = useState(() => pairsFromConfig(resource.config.headers));
  const [sourcePath, setSourcePath] = useState(String(resource.config.sourcePath || ''));
  const [busy, setBusy] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [writeError, setWriteError] = useState('');
  // DL-205：显式提交后才在字段内标错，修正后即时消失。
  const [showErrors, setShowErrors] = useState(false);
  const [version, setVersion] = useState(0);
  const useActions = useResourceUseActions(resource, roles, () => { setVersion(value => value + 1); onUpdated(); });
  useEffect(() => {
    if (!active) return;
    let live = true; setReport(null); setReportError('');
    api<ResourceReferences>(`/v1/resources/${encodeURIComponent(resource.resourceId)}/references`).then(value => { if (live) setReport(value); }).catch(error => { if (live) setReportError(errorText(error)); });
    return () => { live = false; };
  }, [active, resource.resourceId, version]);
  const sheetId = `extension-form:${resource.resourceId}`;
  const deleteId = `extension-delete:${resource.resourceId}`;
  const isMcp = resource.kind === 'mcp';
  const kind = isMcp ? 'mcp' : 'skill';
  const transport = remote ? 'streamable-http' : 'stdio';
  const savedUrl = remote ? String(resource.config.url || '') : undefined;
  const envCheck = validateExtensionPairs(envPairs, 'env');
  const headerCheck = validateExtensionPairs(headerPairs, 'headers', { url, savedUrl });
  const variables = envCheck.record;
  const parsedHeaders = headerCheck.record;
  const baseIssues = extensionIssues({
    kind,
    transport,
    name,
    command,
    env: JSON.stringify(variables ?? {}),
    url,
    savedUrl,
    headers: JSON.stringify(parsedHeaders ?? {}),
    source: sourcePath,
  });
  const firstPairIssue = isMcp
    ? remote
      ? headerCheck.error ? { field: 'headers' as const, group: '请求头', message: headerCheck.error } : undefined
      : envCheck.error ? { field: 'env' as const, group: '环境变量', message: envCheck.error } : undefined
    : undefined;
  const issues = firstPairIssue ? [...baseIssues, firstPairIssue] : baseIssues;
  const fieldInvalid = issues.length > 0;
  const firstIssue = issues[0];
  const envChanged = variables ? !sameExtensionEnv(variables, resource.config.env) : true;
  const headersChanged = parsedHeaders ? !sameExtensionEnv(parsedHeaders, resource.config.headers) : true;
  const urlChanged = remote && url.trim() !== String(resource.config.url || '');
  const commandChanged = isMcp && !remote && !browser && command.trim() !== String(resource.config.command || '');
  const connectionChanges = isMcp ? (remote ? [urlChanged, headersChanged] : [commandChanged, envChanged]) : [];
  const count = [name.trim() !== resource.name, ...connectionChanges, !isMcp && sourcePath.trim() !== String(resource.config.sourcePath || '')].filter(Boolean).length;
  // 外部刷新资源且当前无未保存草稿时同步表单状态，避免显示过时值。
  useEffect(() => {
    if (sheetApi.sheet?.id === sheetId || count > 0) return;
    setName(resource.name);
    setCommand(String(resource.config.command || ''));
    setEnvPairs(pairsFromConfig(resource.config.env));
    setUrl(String(resource.config.url || ''));
    setHeaderPairs(pairsFromConfig(resource.config.headers));
    setSourcePath(String(resource.config.sourcePath || ''));
  }, [resource.name, resource.config]);
  const entries = (report?.references ?? []).filter(item => item.reason !== 'ROLE_BINDING' || item.bindingEnabled);
  const users = referenceUsers(entries, roles, activities, () => '已添加');
  const activeUsers = users.filter(item => item.state !== 'stopped');
  const names = users.map(item => `${item.name} · ${item.usages.join('、')}`);
  const pauseNames: string[] = [];
  // DL-205：折叠纸笺只显示一组，首错不在当前组时展开完整表单再聚焦。
  const expandAndFocus = () => {
    setShowErrors(true);
    if (sheetApi.sheet?.id === sheetId && sheetApi.sheet.shape === 'compact' && sheetApi.sheet.group !== firstIssue?.group) {
      sheetApi.open({ id: sheetId, title: `编辑「${resource.name}」`, shape: 'full' });
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
    }));
  };
  // 修正后即时解除；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!fieldInvalid) setShowErrors(false); }, [fieldInvalid]);
  useEffect(() => { if (!active) setShowErrors(false); }, [active]);
  const path = `/v1/resources/${encodeURIComponent(resource.resourceId)}`;
  const run = async (operation: 'save' | 'enable' | 'disable' | 'delete') => {
    if (busy || !report || (operation === 'save' && (!report.canUpdate || !count)) || (operation === 'disable' && !report.canDisable) || (operation === 'delete' && (!report.canDelete || activeUsers.length))) return;
    if (operation === 'save' && fieldInvalid) { expandAndFocus(); return; }
    if (operation === 'enable' || operation === 'disable') {
      if (operation === 'enable' && isMcp && isCommandMcp(resource.config)) {
        const accepted = await confirm({
          title: '启用本机命令型 MCP？',
          description: `${COMMAND_MCP_RISK}。确定启用「${resource.name}」吗？`,
          confirmLabel: '确认启用',
          cancelLabel: '取消',
          tone: 'danger',
        });
        if (!accepted) return;
      }
      setToggleBusy(true);
      const enabled = operation === 'enable';
      const feedback = captureSavedSummary();
      const result = await write.runWrite({
        roleIds: enabled ? [] : activeUsers.map(item => item.roleId), verb: enabled ? '启用' : '停用', toggle: true, announceSuccess: false,
        commit: async () => {
          const updated = await api<Resource>(path, { method: 'PATCH', body: { enabled } });
          onUpdated(updated);
          setVersion(value => value + 1);
          feedback();
        },
      });
      if (result.ok) write.reportResult(`${resource.name} ${enabled ? '已全局启用' : '已全局停用'}`);
      else if (result.failure.message) write.reportFailure(result.failure.message);
      setToggleBusy(false);
      return;
    }
    const finish = write.beginWrite();
    if (!finish) return;
    setBusy(true);
    setDeleteError('');
    setWriteError('');
    try {
      if (operation === 'delete') {
        await api(path, { method: 'DELETE' });
        sheetApi.closeNow(() => { onRemoved(resource.resourceId); onUpdated(); });
        return;
      }
      const config = isMcp
        ? remote
          ? { ...resource.config, transport: 'streamable-http', url: url.trim(), headers: parsedHeaders }
          : { ...resource.config, ...(browser ? {} : { command: command.trim() }), env: variables }
        : { ...resource.config, sourcePath: sourcePath.trim(), description: sourcePath.trim() === resource.config.sourcePath ? resource.config.description : undefined };
      const updated = await api<Resource>(path, { method: 'PATCH', body: { name: name.trim(), config } });
      savedRef.current = updated;
      setName(updated.name);
      setCommand(String(updated.config.command || ''));
      setEnvPairs(pairsFromConfig(updated.config.env));
      setUrl(String(updated.config.url || ''));
      setHeaderPairs(pairsFromConfig(updated.config.headers));
      sheetApi.closeNow(undefined, `${updated.name} 已保存`);
      onUpdated(updated);
    } catch (error) {
      if (operation === 'delete') setDeleteError(T32.saveFail('删除', errorText(error)));
      else setWriteError(T32.saveFail('保存', errorText(error)));
    } finally { setVersion(value => value + 1); setBusy(false); finish(); }
  };
  useServiceSheetExit(deleteId, () => setDeleteError(''));
  const open = (group?: string, trigger?: HTMLElement) => sheetApi.open({ id: sheetId, title: group ? `${resource.name} · ${group}` : `编辑「${resource.name}」`, shape: group ? 'compact' : 'full', group, anchor: trigger?.closest<HTMLElement>('.config-sum') ?? trigger, focusReturn: trigger?.matches('button') ? trigger : trigger?.querySelector<HTMLElement>('.config-sum-edit') });
  const discard = () => {
    const saved = savedRef.current;
    setName(saved.name);
    setCommand(String(saved.config.command || ''));
    setEnvPairs(pairsFromConfig(saved.config.env));
    setUrl(String(saved.config.url || ''));
    setHeaderPairs(pairsFromConfig(saved.config.headers));
    setSourcePath(String(saved.config.sourcePath || ''));
    setWriteError('');
    setShowErrors(false);
  };
  const remoteHost = serviceHost(String(resource.config.url || ''));
  const address = browser ? '内置工具' : remote ? (remoteHost ? `远程 · ${remoteHost}` : '远程 MCP') : isMcp ? (command.trim() ? `本地 · ${command.trim()}` : '本地 MCP') : String(resource.config.sourcePath || '');
  const envKeys = Object.keys((resource.config.env || {}) as Record<string, unknown>);
  const headerKeys = Object.keys((resource.config.headers || {}) as Record<string, unknown>);
  const skillDescription = String(resource.config.description || '').trim() || (resource.officialSkill ? 'Nowadays 官方创作与校验手册，随应用版本更新。' : '');
  const usageSummary = reportError ? '读取失败' : users.length ? `${users.length} 位角色已添加` : `${entries.length} 处使用中`;
  const hasUsage = entries.length > 0 || Boolean(reportError);
  return <div hidden={!active} className="config-prose">
    <ServiceHeading title={resource.name} address={address} enabled={resource.enabled} onEdit={!isMcp && resource.officialSkill ? undefined : trigger => open(undefined, trigger)}/>
    {isMcp ? <>
      {browser ? <BrowserSettings resource={resource} active={active}/> : remote ? <>
        <ServiceRow label="服务地址" value={String(resource.config.url || '')} onOpen={trigger => open('服务地址', trigger)}/>
        <ServiceRow label="请求头" value={headerKeys.join('、') || '无'} status={headerKeys.length ? 'ok' : 'none'} statusText={headerKeys.length ? '已设置' : '未设置'} onOpen={trigger => open('请求头', trigger)}/>
      </> : <>
        <ServiceRow label="启动命令" value={String(resource.config.command || '') || '未设置'} keys={args.length ? [args.join(' ')] : []} onOpen={trigger => open('启动命令', trigger)}/>
        <ServiceRow label="环境变量" value={envKeys.join('、') || '无'} status={envKeys.length ? 'ok' : 'none'} statusText={envKeys.length ? '已设置' : '未设置'} onOpen={trigger => open('环境变量', trigger)}/>
      </>}
      {active && <div className="config-mcp-probe"><SavedMcpProbe managed={browser} key={version} resourceId={resource.resourceId} enabled={resource.enabled}/></div>}
    </> : <>
      {skillDescription && <p className="config-skill-desc">{skillDescription}</p>}
      {resource.officialSkill
        ? <ServiceRow label="来源" value="应用内置，随版本更新" status="none" statusText="应用内置"><OfficialSkillGuide/></ServiceRow>
        : <ServiceRow label="来源目录" value={String(resource.config.sourcePath || '')} onOpen={trigger => open('来源目录', trigger)}/>}
    </>}
    <ServiceManagementRow name={resource.name} enabled={resource.enabled} busy={toggleBusy} disabled={write.busy || write.resuming || !report || (resource.enabled && !report.canDisable)} onChange={enabled => void run(enabled ? 'enable' : 'disable')}/>
    {isMcp && isCommandMcp(resource.config) && <p className="config-sheet-note">{COMMAND_MCP_RISK}</p>}
    {hasUsage && <div className="config-extension-usage"><Disclosure title="使用情况" description={usageSummary}>
      {reportError ? <p role="alert">{reportError}</p> : <ResourceUseList extension entries={entries} roles={roles} {...useActions} busy={write.busy || write.resuming}/>}
    </Disclosure></div>}
    {useActions.error && <p role="alert">{useActions.error}</p>}
    {(isMcp || !resource.officialSkill) && <>
      <ServiceDeleteEntry id={deleteId} kind={kind} disabled={busy || write.busy || !report?.canDelete} activeNames={activeUsers.map(item => item.name)}
        blocker={report && !report.canDelete ? '资源仍在使用，请展开「使用情况」处理。' : undefined}/>
      <ServiceDeleteSheet id={deleteId} active={active} name={resource.name} occupied={names} busy={busy} disabled={!report?.canDelete || activeUsers.length > 0} error={deleteError} onRemove={() => void run('delete')}/>
    </>}
    <ServiceSheet id={sheetId} active={active} count={count} busy={busy} onDiscard={discard}
      footer={<ServiceSheetActions count={count} busy={busy} invalid={showErrors && fieldInvalid} blockedReason={report ? !report.canUpdate ? '请先解除正在使用的绑定或任务。' : undefined : reportError || '正在检查占用…'} error={writeError} pauseNames={pauseNames} onInvalidSubmit={showErrors && fieldInvalid ? expandAndFocus : undefined} onSubmit={() => void run('save')}/>}>
      {group => <><ExtensionFields officialSkill={resource.officialSkill} kind={kind} transport={transport} group={group} name={name} onName={setName} command={command} onCommand={browser ? undefined : setCommand} args={args} managed={browser} env={JSON.stringify(variables ?? {})} onEnv={() => {}} envPairs={envPairs} onEnvPairs={setEnvPairs} url={url} savedUrl={savedUrl} onUrl={setUrl} headers={JSON.stringify(parsedHeaders ?? {})} onHeaders={() => {}} headerPairs={headerPairs} onHeaderPairs={setHeaderPairs} source={sourcePath} onSource={setSourcePath} busy={busy} showErrors={showErrors}/></>}
    </ServiceSheet>
  </div>;
}

export { ResourceDetail };
