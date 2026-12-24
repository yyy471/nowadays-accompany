import { useModelProbe } from '../model/use-model-probe';
import { errorText } from '../../lib/error-text';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { Button, Checkbox, Disclosure, EditableCombobox, Field, Select, StatusDot } from '../../ui';
import {
  embeddingFieldErrors,
  embeddingStatusLabel,
  filterEmbeddingCompatibleModels,
  toEmbeddingDraft,
  validateEmbeddingDraft,
  type EmbeddingModelOption,
  type EmbeddingFieldErrors,
  type MemoryEmbeddingDraft,
  type MemoryEmbeddingSettings,
} from './memory-embedding';
import { FORM_INVALID_HINT } from './MediaSheet';
import { useWrite } from './write-runner';

const endpoint = '/v1/memory/embedding-settings';
const testEndpoint = '/v1/memory/embedding-settings/test';

const emptyDraft = { enabled: false, resourceId: '', modelName: '' };

/** 默认只查本机关键词，用户确认保存后再启用语义记忆搜索。 */
export function MemoryEmbeddingGroup({ active, models, initialDraft, discardToken, onDraftChange, onSaving, onAddService, focusOnReturn }: {
  initialDraft?: MemoryEmbeddingDraft | null;
  discardToken?: number;
  onDraftChange?: (draft: MemoryEmbeddingDraft | null) => void;
  onSaving?: (value: boolean) => void;
  onAddService?: (draft: MemoryEmbeddingDraft) => void;
  focusOnReturn?: boolean;
  active: boolean;
  models: EmbeddingModelOption[];
}) {
  const write = useWrite();
  const [settings, setSettings] = useState<MemoryEmbeddingSettings | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [draft, setDraft] = useState(initialDraft ?? emptyDraft);
  const restored = useRef(initialDraft);
  const returnToField = useRef(focusOnReturn);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [testNotice, setTestNotice] = useState('');
  const [testError, setTestError] = useState('');
  const [testing, setTesting] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const resourceRef = useRef<HTMLSelectElement>(null);
  const catalog = useModelProbe(draft.resourceId);
  const modelRef = useRef<HTMLDivElement>(null);
  const savingRef = useRef(false);
  const testController = useRef<AbortController | null>(null);
  const testSeq = useRef(0);

  // 分区可见时静默读取；隐藏即中止，避免跨页迟到回包覆盖草稿或测试结果错位。
  useEffect(() => {
    if (!active) {
      testController.current?.abort();
      testController.current = null;
      testSeq.current += 1;
      setTesting(false);
      return;
    }
    const controller = new AbortController();
    setReadError('');
    void api<{ settings: MemoryEmbeddingSettings }>(endpoint, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setSettings(result.settings);
        setDraft(restored.current ?? toEmbeddingDraft(result.settings));
        setShowErrors(false);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setReadError(errorText(reason));
      });
    return () => {
      controller.abort();
      testController.current?.abort();
      testController.current = null;
    };
  }, [active]);

  useEffect(() => {
    if (!settings || !returnToField.current) return;
    const frame = requestAnimationFrame(() => {
      returnToField.current = false;
      const element = draft.resourceId || draft.modelName ? modelRef.current?.querySelector('input') : resourceRef.current;
      element?.focus({ preventScroll: true });
      element?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [settings, draft.resourceId]);

  const status = embeddingStatusLabel(settings);
  const compatibleModels = useMemo(() => filterEmbeddingCompatibleModels(models), [models]);
  const enabledModelIds = useMemo(() => compatibleModels.map(item => item.resourceId), [compatibleModels]);
  const validation = validateEmbeddingDraft(draft, enabledModelIds);
  const fieldErrors: EmbeddingFieldErrors = showErrors ? embeddingFieldErrors(draft, enabledModelIds) : {};
  const baseline = settings ? toEmbeddingDraft(settings) : null;
  const dirty = baseline !== null && (
    draft.enabled !== baseline.enabled
    || draft.resourceId !== baseline.resourceId
    || draft.modelName !== baseline.modelName
  );
  useLayoutEffect(() => {
    if (settings) onDraftChange?.(dirty ? draft : null);
  }, [draft, dirty, settings, onDraftChange]);
  const blocked = saving || write.busy || write.resuming;
  const canSave = settings !== null && !blocked && dirty;

  // 确认离开配置页并放弃改动时，重置常驻组件的内部草稿到已保存基线。
  useEffect(() => {
    if (!discardToken) return;
    testController.current?.abort();
    testSeq.current += 1;
    restored.current = null;
    setDraft(settingsRef.current ? toEmbeddingDraft(settingsRef.current) : emptyDraft);
    setShowErrors(false);
    setWriteError('');
    setNotice('');
    setTestNotice('');
    setTestError('');
    setTesting(false);
  }, [discardToken]);

  // 修正后即时解除字段原因；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (validation.ok) setShowErrors(false); }, [validation.ok]);

  const invalidateTest = () => {
    testController.current?.abort();
    testController.current = null;
    testSeq.current += 1;
    setTesting(false);
    setTestNotice('');
    setTestError('');
  };

  const restore = () => {
    invalidateTest();
    setDraft(settingsRef.current ? toEmbeddingDraft(settingsRef.current) : emptyDraft);
    setShowErrors(false);
    setWriteError('');
    setNotice('');
  };

  const save = async () => {
    if (savingRef.current || write.busy || write.resuming) return;
    if (!validation.ok) {
      setShowErrors(true);
      setWriteError('');
      setNotice('');
      const errors = embeddingFieldErrors(draft, enabledModelIds);
      (errors.resourceId ? resourceRef.current : modelRef.current?.querySelector('input'))?.focus({ preventScroll: true });
      return;
    }
    const finish = write.beginWrite();
    if (!finish) return;
    savingRef.current = true;
    setShowErrors(false);
    setSaving(true);
    onSaving?.(true);
    setWriteError('');
    setNotice('');
    try {
      const result = await api<{ settings: MemoryEmbeddingSettings }>(endpoint, {
        method: 'PUT',
        body: validation.payload,
      });
      setSettings(result.settings);
      setDraft(toEmbeddingDraft(result.settings));
      restored.current = null;
      setNotice('已保存语义记忆搜索设置');
      write.reportResult('语义记忆搜索设置已保存');
    } catch (reason) {
      setWriteError(errorText(reason));
    } finally {
      savingRef.current = false;
      setSaving(false);
      onSaving?.(false);
      finish();
    }
  };

  // 测试连接只探测，不写入设置；支持取消与代次校验防竞态。
  const testConnection = async () => {
    if (!validation.ok) { setTestError(validation.message); return; }
    testController.current?.abort();
    const controller = new AbortController();
    testController.current = controller;
    const seq = ++testSeq.current;
    setTesting(true);
    setTestError('');
    setTestNotice('');
    try {
      const response = await api<{ result: { ok: true; dimensions: number; modelName: string } }>(testEndpoint, {
        method: 'POST',
        signal: controller.signal,
        body: {
          resourceId: draft.resourceId.trim(),
          modelName: draft.modelName.trim(),
        },
      });
      if (controller.signal.aborted || seq !== testSeq.current) return;
      setTestNotice(`连接正常（维度 ${response.result.dimensions}）`);
    } catch (reason) {
      if (controller.signal.aborted || seq !== testSeq.current) return;
      setTestError(errorText(reason));
    } finally {
      if (!controller.signal.aborted && seq === testSeq.current) setTesting(false);
      if (testController.current === controller) testController.current = null;
    }
  };

  return <div className="config-grp" id="config-local-memory-embedding">
    <div className="config-grp-label">
      <b>记忆搜索</b>
      <small>{dirty ? '未保存 · 需保存生效' : '需保存生效'}</small>
    </div>
    <div className="config-grp-fields">
      <p className="nd-usage-caption">默认在本机搜关键词。开启语义记忆搜索后会调用模型，失败时仍可用关键词搜索。</p>
      {settings?.enabled && !dirty && <StatusDot status={status.tone} label={settings?.ready && !settings.lastCheck ? '已配置 · 尚未验证' : status.label}/>}
      <label className="config-checkbox-row">
        <Checkbox checked={draft.enabled} disabled={blocked || settings === null}
          onChange={event => {
            invalidateTest();
            setNotice('');
            setWriteError('');
            setDraft(previous => ({ ...previous, enabled: event.target.checked }));
          }}/>
        <span>启用语义记忆搜索</span>
      </label>
      {draft.enabled && <>
        <Field label="模型服务" error={fieldErrors.resourceId}>
          <Select truncateLabel ref={resourceRef} value={draft.resourceId} disabled={blocked}
            onChange={event => {
              invalidateTest();
              setNotice('');
              setWriteError('');
              setDraft(previous => ({ ...previous, resourceId: event.target.value }));
            }}>
            <option value="">请选择模型服务</option>
            {compatibleModels.map(item => <option key={item.resourceId} value={item.resourceId}>{item.name}</option>)}
          </Select>
        </Field>
        {!compatibleModels.length && onAddService && <Button size="sm" icon="plus" disabled={blocked} onClick={() => onAddService(draft)}>添加兼容服务</Button>}
        <div ref={modelRef}><Field label="检索型号" error={fieldErrors.modelName}>
          <EditableCombobox options={catalog.vectorModels} listLabel="检索型号候选" value={draft.modelName} maxLength={200} disabled={blocked} placeholder="如 bge-m3"
            onChange={value => {
              invalidateTest();
              setNotice('');
              setWriteError('');
              setDraft(previous => ({ ...previous, modelName: value }));
            }}/>
        </Field></div>
        <Button size="sm" variant="ghost" busy={catalog.listBusy} disabled={!draft.resourceId || blocked}
          onClick={() => void catalog.refresh({ kind: 'saved', resourceId: draft.resourceId })}>读取可选型号</Button>
        {catalog.listLoaded && <p className="nd-usage-caption" role="status">发现 {catalog.vectorModels.length} 个候选，仍可手填并测试。</p>}
        {catalog.listError && <p role="alert">{catalog.listError}</p>}
        <Disclosure title="兼容接口说明"><p>请选择支持向量检索的 OpenAI 兼容模型服务，并填写对应的检索型号名称。</p></Disclosure>
      </>}
      <div className="config-field-actions">
        <div className="config-actions">
          {dirty && <>
            <Button size="sm" variant="primary" busy={saving} disabled={!canSave} onClick={() => void save()}>保存</Button>
            <Button size="sm" variant="ghost" disabled={blocked} onClick={restore}>还原</Button>
          </>}
          {draft.enabled && <Button size="sm" busy={testing} disabled={!validation.ok || blocked || testing} onClick={() => void testConnection()}>测试连接</Button>}
        </div>
        {draft.enabled && !validation.ok && !showErrors && <p className="nd-usage-caption">{validation.message}，填写完整后可测试连接。</p>}
        {showErrors && !validation.ok && <p className="nd-usage-caption" role="alert">{FORM_INVALID_HINT}</p>}
        {readError && <p role="alert">{readError}</p>}
        {writeError && <p role="alert">{writeError}</p>}
        {notice && <p className="nd-usage-caption" role="status">{notice}</p>}
        {testNotice && <p className="nd-usage-caption" role="status">{testNotice}</p>}
        {testError && <p role="alert">{testError}</p>}
      </div>
    </div>
  </div>;
}
