import { errorText } from '../../lib/error-text';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { Button, Disclosure, Field, Input, Select } from '../../ui';
import type { RoleListItem } from '../../types';
import { MediaGroup } from '../config/MediaSheet';
import {
  ServiceDeleteEntry, ServiceDeleteSheet, ServiceHeading, ServiceManagementRow, ServiceProbeAction,
  ServiceRow, ServiceSheet, ServiceSheetActions, ServiceUseRow, serviceHost, serviceMaintenanceOf, serviceProbeNotice, serviceWriteFailure, useServiceSheetExit,
} from '../config/ServiceParts';
import { T12, T16, T32 } from '../config/config-texts';
import { captureSavedSummary } from '../config/sheet/save-feedback';
import { useSheet } from '../config/sheet/sheet-context';
import { useMediaOccupancy } from '../config/use-media-occupancy';
import { useWrite } from '../config/write-runner';
import { SecretInput } from '../model/SecretInput';
import { createSecretDraft, nextSecretDraftOnInput, SECRET_MASK_SENTINEL, secretOperationOf } from '../model/model-picker';
import { ImageModelPicker } from './ImageModelPicker';
import { ModelDirectory } from '../config/ModelDirectory';
import { clearImageModelCache, imageServiceCacheKey, writeImageModelCache } from './image-cache';
import { useImageProbe, type ImageProbeTarget } from './use-image-probe';
import { describeImageFailure, imageServiceIssues, savedImageModelOf } from '../../image-config';

export type ImageService = {
  serviceId: string;
  name: string;
  enabled: boolean;
  updatedAt?: string;
  choices?: Array<{ modelName: string; referenceLimit: number }>;
  config: { protocol?: 'comfyui' | 'openai-images'; baseUrl: string; modelName?: string; credentialRef?: string; timeoutMs?: number };
  credential: { status: string; reference?: string | null; resolvable?: boolean };
};

function imageErrorText(reason: unknown): string {
  return reason instanceof ApiError ? describeImageFailure(reason.code, errorText(reason)) : errorText(reason);
}

export function ImageServiceCreate({ trigger, onCancel, onCreated }: {
  trigger: HTMLElement | null;
  onCancel: () => void;
  onCreated: (service: ImageService, tested?: boolean | null) => void;
}) {
  return <ImageServiceEditor trigger={trigger} onCancel={onCancel} onCreated={onCreated}/>;
}

export function ImageServiceDetail({ service, roles, activities, tested, onTested, onUpdated, onRemoved }: {
  service?: ImageService;
  roles: RoleListItem[];
  activities: Array<{ roleId: string; state: 'active' | 'stopping' | 'stopped' }>;
  tested?: boolean | null;
  onTested: (tested: boolean | null) => void;
  onUpdated: (changedServiceId: string, updated?: ImageService) => void;
  onRemoved: (serviceId: string) => void;
}) {
  const occupancy = useMediaOccupancy('image', service?.serviceId ?? '', roles, activities);
  if (!service) return null;
  const label = (id: string) => roles.find(role => role.roleId === id)?.displayName ?? id;
  return <ImageServiceEditor service={service} occupancy={occupancy} roleName={label} tested={tested} onTested={onTested} onUpdated={onUpdated} onRemoved={onRemoved}/>;
}

function ImageServiceEditor({ service, trigger, occupancy, roleName = id => id, tested, onTested, onCancel, onCreated, onUpdated, onRemoved }: {
  service?: ImageService;
  trigger?: HTMLElement | null;
  occupancy?: ReturnType<typeof useMediaOccupancy>;
  roleName?: (id: string) => string;
  tested?: boolean | null;
  onTested?: (tested: boolean | null) => void;
  onCancel?: () => void;
  onCreated?: (service: ImageService, tested?: boolean | null) => void;
  onUpdated?: (changedServiceId: string, updated?: ImageService) => void;
  onRemoved?: (serviceId: string) => void;
}) {
  const sheet = useSheet();
  const write = useWrite();
  const saved = useRef(service);
  useEffect(() => { saved.current = service; }, [service]);
  const [name, setName] = useState(service?.name ?? '');
  const [url, setUrl] = useState(service?.config.baseUrl ?? '');
  const [protocol, setProtocol] = useState(service?.config.protocol ?? 'comfyui');
  const [advanced, setAdvanced] = useState(false);
  const timeoutInput = useRef<HTMLInputElement>(null);
  const [timeoutSeconds, setTimeoutSeconds] = useState(String((service?.config.timeoutMs ?? 180000) / 1000));
  const [templateOpen, setTemplateOpen] = useState(!!savedImageModelOf(service));
  const [directory, setDirectory] = useState('');
  const workflowSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      workflowSeq.current += 1;
    };
  }, []);
  const [model, setModel] = useState(savedImageModelOf(service));
  const [secret, setSecret] = useState(() => createSecretDraft(service?.credential.status));
  const [visible, setVisible] = useState(false);
  const [secretUpdated, setSecretUpdated] = useState(false);
  const [operation, setOperation] = useState<'save' | 'toggle' | 'delete' | null>(null);
  const [error, setError] = useState('');
  // DL-205：显式提交后才在字段内标错，修正后即时消失。
  const [showErrors, setShowErrors] = useState(false);
  const [draftTest, setDraftTest] = useState<boolean | null>(null);
  const [probeGroup, setProbeGroup] = useState<'connection' | 'model'>('model');
  const [probeNeedsUrl, setProbeNeedsUrl] = useState<'test' | 'list' | null>(null);
  const creating = !service;
  const sheetId = service ? `image-form:${service.serviceId}` : 'new-image-service';
  const deleteId = service ? `image-delete:${service.serviceId}` : 'image-delete';
  const savedKey = service ? imageServiceCacheKey(service) : '';
  const secretOp = secretOperationOf(secret);
  const testKey = secretOp.action === 'replace' ? secretOp.secret : secretOp.action;
  const changedProtocol = protocol !== (service?.config.protocol ?? 'comfyui');
  const changedTimeout = Number(timeoutSeconds) * 1000 !== (service?.config.timeoutMs ?? 180000);
  const connectionChanged = changedProtocol || url.trim() !== (service?.config.baseUrl ?? '') || secretOp.action !== 'keep';
  const matchesSaved = !!service && !connectionChanged;
  const probe = useImageProbe(matchesSaved ? savedKey : `${savedKey}|draft|${protocol}|${url}|${testKey}`, { shared: matchesSaved });
  useEffect(() => { if (creating) sheet.open({ id: sheetId, title: '添加生图服务', shape: 'full', focusReturn: trigger }); }, [creating, sheetId]);
  useServiceSheetExit(sheetId, () => { probe.cancelPending(); setVisible(false); setProbeNeedsUrl(null); });
  useServiceSheetExit(deleteId, () => setError(''));
  useEffect(() => () => { probe.cancelPending(); }, [probe.cancelPending]);

  const modelChanged = model.trim() !== savedImageModelOf(service);
  const count = [changedProtocol, changedTimeout, name.trim() !== (service?.name ?? ''), url.trim() !== (service?.config.baseUrl ?? ''), modelChanged, secretOp.action !== 'keep'].filter(Boolean).length;
  const mustReplace = !!service && !!url.trim() && secret.hasExisting && (changedProtocol || serviceHost(url) !== serviceHost(service.config.baseUrl)) && secretOp.action === 'keep';
  const issues = imageServiceIssues({ name, baseUrl: url }, { credentialMessage: mustReplace ? T12 : '' });
  const fieldInvalid = issues.length > 0;
  const fieldError = (field: 'name' | 'baseUrl' | 'credential') => showErrors ? issues.find(issue => issue.field === field)?.message : undefined;
  // DL-205：折叠纸笺只显示一组；首错在别的组（尤其换站点后的密钥）时展开完整表单再聚焦。
  const expandAndFocus = () => {
    setShowErrors(true);
    setError('');
    const firstField = issues[0]?.field;
    const firstGroup = firstField === 'name' ? '名称' : firstField === 'credential' ? '密钥' : firstField ? '连接' : null;
    if (sheet.sheet?.id === sheetId && sheet.sheet.shape === 'compact' && sheet.sheet.group !== firstGroup) {
      sheet.open({ id: sheetId, title: service ? `编辑「${service.name}」` : '添加生图服务', shape: 'full' });
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
    }));
  };
  // 修正后即时解除；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!fieldInvalid) setShowErrors(false); }, [fieldInvalid]);
  const affected = occupancy?.activeIds ?? [];
  const pauseNames = service && connectionChanged ? affected.map(roleName) : [];
  const target = (): ImageProbeTarget => service && matchesSaved && !modelChanged ? { kind: 'savedService', serviceId: service.serviceId, cacheKey: savedKey } : {
    kind: 'draft',
    config: {
      ...(service && secretOp.action === 'keep' ? { serviceId: service.serviceId, credentialRef: service.config.credentialRef } : {}),
      protocol,
      baseUrl: url.trim(),
      ...(secretOp.action === 'replace' ? { secret: secretOp.secret } : {}),
      ...(service?.config.timeoutMs !== undefined ? { timeoutMs: service.config.timeoutMs } : {}),
      ...(model.trim() ? { modelName: model.trim() } : {}),
    },
  };
  useEffect(() => {
    if (!probe.notice || probe.notice.source !== 'test') return;
    const success = probe.notice.role === 'status';
    setDraftTest(success);
    if (matchesSaved && !modelChanged) onTested?.(success);
  }, [probe.notice, matchesSaved, modelChanged]);

  const submit = async () => {
    if (operation) return;
    if (fieldInvalid) { expandAndFocus(); return; }
    if (!Number.isInteger(Number(timeoutSeconds)) || Number(timeoutSeconds) < 5 || Number(timeoutSeconds) > 900) {
      setAdvanced(true);
      requestAnimationFrame(() => timeoutInput.current?.focus());
      setError('生成超时请填 5 到 900 秒之间的整数。'); return;
    }
    if (!count) return;
    const finish = write.beginWrite(pauseNames.length ? affected : []);
    if (!finish) return;
    const carriedModels = probe.listLoaded ? [...probe.models] : null;
    const nextStatus = draftTest ?? (matchesSaved && !modelChanged ? tested : null);
    setOperation('save');
    setError('');
    try {
      const config = {
        protocol,
        baseUrl: url.trim(),
        ...(model.trim() ? { modelName: model.trim() } : {}),
        ...(secretOp.action === 'keep' && service?.config.credentialRef ? { credentialRef: service.config.credentialRef } : {}),
        ...(changedTimeout || service?.config.timeoutMs !== undefined ? { timeoutMs: Number(timeoutSeconds) * 1000 } : {}),
      };
      const result = await api<{ service: ImageService; maintenance?: { pausedRoleIds: string[] } }>(
        service ? `/v1/image-services/${encodeURIComponent(service.serviceId)}` : '/v1/image-services',
        { method: service ? 'PATCH' : 'POST', body: { name: name.trim(), config, ...(secretOp.action === 'replace' ? { secret: secretOp.secret } : secretOp.action === 'clear' ? { secret: null } : {}) } },
      );
      write.recordPaused(result.maintenance?.pausedRoleIds ?? []);
      saved.current = result.service;
      const nextKey = imageServiceCacheKey(result.service);
      if (savedKey && (secretOp.action !== 'keep' || nextKey !== savedKey)) clearImageModelCache(savedKey);
      if (secretOp.action !== 'keep' && nextKey !== savedKey) clearImageModelCache(nextKey);
      if (carriedModels !== null) writeImageModelCache(nextKey, carriedModels);
      if (service) {
        onUpdated?.(service.serviceId, result.service);
        if (nextStatus !== undefined) onTested?.(nextStatus);
        setName(result.service.name);
        setUrl(result.service.config.baseUrl);
        setModel(savedImageModelOf(result.service));
        setSecret(createSecretDraft(result.service.credential.status));
        if (secretOp.action !== 'keep') setSecretUpdated(secretOp.action === 'replace');
        sheet.closeNow(undefined, `${result.service.name} 已保存`);
      } else {
        sheet.closeNow(() => onCreated?.(result.service, nextStatus), `${result.service.name} 已添加`);
      }
    } catch (reason) {
      write.recordPaused(serviceMaintenanceOf(reason).paused);
      setError(serviceWriteFailure(reason, service ? '保存' : '添加', imageErrorText(reason), roleName));
    } finally { setOperation(null); finish(); }
  };
  const toggle = async (enabled: boolean) => {
    if (!service || operation) return;
    const finish = write.beginWrite(enabled ? [] : affected);
    if (!finish) return;
    const feedback = captureSavedSummary();
    setOperation('toggle');
    try {
      const result = await api<{ service: ImageService; maintenance?: { pausedRoleIds: string[] } }>(
        `/v1/image-services/${encodeURIComponent(service.serviceId)}`, { method: 'PATCH', body: { enabled } },
      );
      write.recordPaused(result.maintenance?.pausedRoleIds ?? []);
      if (!enabled) {
        clearImageModelCache(savedKey);
        onTested?.(null);
      }
      onUpdated?.(service.serviceId, result.service);
      write.reportResult(`${service.name} ${enabled ? '已全局启用' : '已全局停用'}`);
      feedback();
    } catch (reason) {
      write.recordPaused(serviceMaintenanceOf(reason).paused);
      write.reportFailure(T32.toggleFail(enabled ? '启用' : '停用', imageErrorText(reason)));
    } finally { setOperation(null); finish(); }
  };
  const remove = async () => {
    if (!service || operation || affected.length) return;
    const finish = write.beginWrite();
    if (!finish) return;
    setOperation('delete');
    setError('');
    try {
      await api(`/v1/image-services/${encodeURIComponent(service.serviceId)}`, { method: 'DELETE' });
      clearImageModelCache(savedKey);
      sheet.closeNow(() => onRemoved?.(service.serviceId));
    } catch (reason) { setError(T32.saveFail('删除', imageErrorText(reason))); } finally { setOperation(null); finish(); }
  };

  const discard = () => {
    setProtocol(saved.current?.config.protocol ?? 'comfyui');
    setAdvanced(false);
    setTimeoutSeconds(String((saved.current?.config.timeoutMs ?? 180000) / 1000));
    setName(saved.current?.name ?? '');
    setUrl(saved.current?.config.baseUrl ?? '');
    setModel(savedImageModelOf(saved.current));
    setSecret(createSecretDraft(saved.current?.credential.status));
    setVisible(false);
    setError('');
    setDraftTest(null);
    setShowErrors(false);
    onCancel?.();
  };
  const open = (group: string | undefined, trigger: HTMLElement) => {
    if (!service || write.busy) return;
    sheet.open({ id: sheetId, title: group ? `${service.name} · ${group}` : `编辑「${service.name}」`, shape: group ? 'compact' : 'full', group,
      anchor: trigger.closest<HTMLElement>('.config-sum') ?? trigger, focusReturn: trigger.matches('button') ? trigger : trigger.querySelector<HTMLElement>('.config-sum-edit') });
  };
  const names = (occupancy?.names ?? []).map(name => `${name} · 生图`);
  const savedModel = savedImageModelOf(service);
  const hasSecret = !!service && service.credential.status !== 'missing';
  const busy = operation !== null || write.busy;
  useEffect(() => { setDirectory(''); }, [savedKey, service?.enabled, service?.updatedAt]);
  const runProbe = (action: 'test' | 'list', group: 'connection' | 'model' = 'model') => {
    setProbeGroup(group);
    if (!url.trim()) { setProbeNeedsUrl(action); return; }
    setProbeNeedsUrl(null);
    if (action === 'list') void probe.refresh(target());
    else void probe.test(target(), model, group === 'connection');
  };
  const probeNotice = probeNeedsUrl ? { role: 'alert', source: probeNeedsUrl, text: T16.needUrl } as const : serviceProbeNotice(probe.notice, probe.models.length);
  const modelPicker = <ImageModelPicker settings label="默认模型" placeholder={protocol === 'openai-images' ? '如 gpt-image-1' : '可选，如 xxx.safetensors'} value={model}
    onChange={value => { setModel(value); setDraftTest(null); probe.invalidateTest(); }}
    models={matchesSaved ? [...(service?.choices ?? []).map(item => item.modelName), ...probe.models] : probe.models}
    listBusy={probe.listBusy} testBusy={probe.testBusy} notice={probeGroup === 'model' ? probeNotice : null}
    onRefresh={() => runProbe('list')} onTest={() => runProbe('test')} probeDisabled={mustReplace} disabled={busy}/>;
  return <div className="config-prose">
    {service && <>
      <ServiceHeading title={service.name} address={service.config.baseUrl} enabled={service.enabled} tested={tested ?? null} onEdit={anchor => open(undefined, anchor)}/>
      <ServiceRow label="连接" value={service.config.protocol === "openai-images" ? "云端生图" : "ComfyUI"} keys={[service.config.baseUrl]} onOpen={anchor => open('连接', anchor)}/>
      <ServiceRow label="密钥" value={hasSecret ? '已设置' : '未设置'} keys={secretUpdated ? ['刚刚更新'] : []} status={hasSecret ? 'ok' : 'none'}
        statusText={hasSecret ? '已设置' : '未设置（选填）'} onOpen={anchor => open('密钥', anchor)}/>
      {service.config.protocol !== 'openai-images' && service.enabled && <div className="config-service-field-one">
        <Button size="sm" variant="ghost" disabled={busy} onClick={async () => {
          const seq = ++workflowSeq.current;
          setDirectory('正在读取工作流…');
          try {
            const { items } = await api<{items: string[]}>('/v1/image-services/' + encodeURIComponent(service.serviceId) + '/workflows');
            if (!mounted.current || seq !== workflowSeq.current) return;
            setDirectory(items.length ? '工作流 ' + items.length + ' 份 · ' + items.join('、') : '目录为空，可在角色生图设置导入 JSON。');
          } catch (reason) {
            if (!mounted.current || seq !== workflowSeq.current) return;
            setDirectory(imageErrorText(reason));
          }
        }}>查看可用工作流</Button>
        <p role="status" className="config-service-hint">{directory || '在角色生图设置中选择人物、背景和参考图工作流。'}</p>
      </div>}
      <ServiceRow label="默认模型" value={savedModel || '未设置'} keys={matchesSaved && probe.listLoaded ? [`${probe.models.length} 个可选`] : []}
        status={tested === false ? 'error' : tested ? 'ok' : 'off'} statusText={tested === false ? '连接失败' : tested ? '连接正常' : savedModel ? '尚未测试' : '未设置'} onOpen={anchor => open('默认模型', anchor)}/>
      <ServiceManagementRow name={service.name} enabled={service.enabled} busy={operation === 'toggle'} disabled={busy || write.resuming} onChange={enabled => void toggle(enabled)}/>
      <ServiceUseRow entries={names} loading={occupancy?.loading} error={occupancy?.error}/>
      <ServiceDeleteEntry id={deleteId} kind="image" disabled={busy || !!occupancy?.loading || !!occupancy?.error} activeNames={affected.map(roleName)}/>
      <ServiceDeleteSheet id={deleteId} name={service.name} occupied={names} busy={operation === 'delete'} disabled={affected.length > 0}
        error={error} onRemove={() => void remove()}/>
    </>}
    <ServiceSheet id={sheetId} active count={count} busy={operation === 'save'} onDiscard={discard} footer={<ServiceSheetActions creating={creating} count={count} busy={operation === 'save'} invalid={showErrors && fieldInvalid} error={error} pauseNames={pauseNames} onInvalidSubmit={expandAndFocus} onSubmit={() => void submit()}/>}>
      {group => <>
        <MediaGroup title="名称" group={group}><div className="config-service-field-one"><Field label="生图服务名称" error={fieldError('name')}><Input aria-label="生图服务名称" maxLength={200} value={name} disabled={busy} placeholder={creating ? '起一个好认的名字' : undefined} onChange={event => setName(event.target.value)}/></Field></div></MediaGroup>
        <MediaGroup title="连接" group={group}>
          <Field label="生图接口"><Select disabled={busy} value={protocol} onChange={event => {
            const cloud = event.target.value === 'openai-images';
            setProtocol(cloud ? 'openai-images' : 'comfyui');
            setUrl(cloud ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8188');
            setModel(cloud ? 'gpt-image-1' : '');
            setDraftTest(null); probe.reset();
          }}><option value="comfyui">ComfyUI 工作流</option><option value="openai-images">云端生图 · OpenAI 兼容</option></Select></Field>
          <div className="config-service-unlabelled"><Field label="服务地址" error={fieldError('baseUrl')}><Input spellCheck={false} value={url} disabled={busy} placeholder="http://127.0.0.1:8188" onChange={event => { setUrl(event.target.value); setDraftTest(null); setProbeNeedsUrl(null); probe.reset(); }}/></Field></div>
          <Disclosure title="高级设置" open={advanced} onOpenChange={setAdvanced}>
            <Field label="生成超时（秒）" hint="试画和正式生成共用，范围 5 到 900 秒。"><Input ref={timeoutInput} disabled={busy} value={timeoutSeconds} inputMode="numeric" onChange={e => setTimeoutSeconds(e.target.value)}/></Field>
          </Disclosure>
          {protocol === 'comfyui' && <p className="config-service-hint">保存后，可为角色选择对话使用的工作流。</p>}
          {(group === '连接' || (protocol === 'comfyui' && !group && !templateOpen)) && <ServiceProbeAction busy={probe.testBusy} disabled={busy || mustReplace || probe.listBusy} notice={probeGroup === 'connection' ? probeNotice : null}
            onClick={() => runProbe('test', 'connection')}/>}
          {mustReplace && <p className="config-service-form-note">{T12}</p>}
        </MediaGroup>
        <MediaGroup title="密钥" group={group}><Field label="生图密钥" error={fieldError('credential')}><SecretInput aria-label="生图密钥" placeholder={secret.hasExisting ? '留空则保留原密钥' : '选填'} disabled={busy}
          value={secret.value} visible={visible} onToggleVisible={() => setVisible(previous => !previous)}
          onFocus={event => { if (!secret.dirty && secret.value === SECRET_MASK_SENTINEL) event.currentTarget.select(); }}
          onChange={value => { setSecret(previous => nextSecretDraftOnInput(previous, value)); setDraftTest(null); probe.reset(); }}/></Field>
        </MediaGroup>
        <MediaGroup title="默认模型" group={group}>
          {service && <div className="config-directory-row">
            <ModelDirectory target="service" serviceId={service.serviceId} models={probe.models} disabled={busy || !matchesSaved}
              changed={() => onUpdated?.(service.serviceId)} />
            {!matchesSaved && !busy && <span className="config-service-hint">连接地址或密钥改动未保存，保存后可管理可选型号。</span>}
          </div>}
          {protocol === 'openai-images' || group === '默认模型' ? modelPicker :
            <Disclosure title="内置 MOSS-Image 模板" open={templateOpen} onOpenChange={setTemplateOpen}>
              {templateOpen && modelPicker}
            </Disclosure>}
        </MediaGroup>
      </>}
    </ServiceSheet>
  </div>;
}
