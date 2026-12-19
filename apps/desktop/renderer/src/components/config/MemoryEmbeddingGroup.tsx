import { useModelProbe } from '../model/use-model-probe';
import { errorText } from '../../lib/error-text';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { Button, Disclosure, Field, EditableCombobox, Select, StatusDot, Switch } from '../../ui';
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

const endpoint = '/v1/memory/embedding-settings';
const testEndpoint = '/v1/memory/embedding-settings/test';

const emptyDraft = { enabled: false, resourceId: '', modelName: '' };

/** 默认只查本机，用户确认保存后再启动语义检索。 */
export function MemoryEmbeddingGroup({ active, models, initialDraft, onDraftChange, onSaving, onAddService, focusOnReturn }: {
  initialDraft?: MemoryEmbeddingDraft | null;
  onDraftChange?: (draft: MemoryEmbeddingDraft | null) => void;
  onSaving?: (value: boolean) => void;
  onAddService?: (draft: MemoryEmbeddingDraft) => void;
  focusOnReturn?: boolean;
  active: boolean;
  models: EmbeddingModelOption[];
}) {
  const [settings, setSettings] = useState<MemoryEmbeddingSettings | null>(null);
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

  // 分区可见时静默读取；隐藏即中止，避免跨页迟到回包覆盖草稿。
  useEffect(() => {
    if (!active) return;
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
    return () => controller.abort();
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
  // 有错时保存仍可点击以触发字段内校验；写入中、未加载及未改动时保持禁用。
  const canSave = settings !== null && !saving && dirty;

  // 修正后即时解除字段原因；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (validation.ok) setShowErrors(false); }, [validation.ok]);

  const save = async () => {
    if (!validation.ok) {
      setShowErrors(true);
      setWriteError('');
      setNotice('');
      const errors = embeddingFieldErrors(draft, enabledModelIds);
      (errors.resourceId ? resourceRef.current : modelRef.current?.querySelector("input"))?.focus({ preventScroll: true });
      return;
    }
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
      setNotice('已保存');
    } catch (reason) {
      setWriteError(errorText(reason));
    } finally {
      setSaving(false);
      onSaving?.(false);
    }
  };

  // 测试连接只探测，不写入设置；结果随服务或型号变化失效。
  const testConnection = async () => {
    if (!validation.ok) { setTestError(validation.message); return; }
    setTesting(true);
    setTestError('');
    setTestNotice('');
    try {
      const response = await api<{ result: { ok: true; dimensions: number; modelName: string } }>(testEndpoint, {
        method: 'POST',
        body: {
          resourceId: draft.resourceId.trim(),
          modelName: draft.modelName.trim(),
        },
      });
      setTestNotice(`Embedding 连接正常（维度 ${response.result.dimensions}）`);
    } catch (reason) {
      setTestError(errorText(reason));
    } finally {
      setTesting(false);
    }
  };

  return <div className="config-grp" id="config-local-memory-embedding">
    <div className="config-grp-label"><b>记忆搜索</b>{dirty && <span className="config-network-dirty">未保存</span>}</div>
    <div className="config-grp-fields">
      <p className="nd-usage-caption">默认在本机搜关键词。开启后会调用模型，失败时仍可用关键词搜索。</p>
      {settings?.enabled && !dirty && <StatusDot status={status.tone} label={settings?.ready && !settings.lastCheck ? '已配置 · 尚未验证' : status.label}/>}
      <Switch label="按意思搜索记忆" checked={draft.enabled} disabled={saving || settings === null}
        onCheckedChange={(enabled) => { setNotice(''); setDraft(previous => ({ ...previous, enabled })); }}/>
      {draft.enabled && <>
        <Field label="向量模型服务" error={fieldErrors.resourceId}>
          <Select truncateLabel ref={resourceRef} value={draft.resourceId} disabled={saving} onChange={event => { setNotice(''); setTestNotice(''); setTestError(''); setDraft(previous => ({ ...previous, resourceId: event.target.value })); }}>
            <option value="">请选择模型服务</option>
            {compatibleModels.map(item => <option key={item.resourceId} value={item.resourceId}>{item.name}</option>)}
          </Select>
        </Field>
        {!compatibleModels.length && onAddService && <Button size="sm" icon="plus" disabled={saving} onClick={() => onAddService(draft)}>添加兼容服务</Button>}
        <div ref={modelRef}><Field label="向量型号" error={fieldErrors.modelName}>
          <EditableCombobox options={catalog.vectorModels} listLabel="向量型号候选" value={draft.modelName} maxLength={200} disabled={saving} placeholder="如 bge-m3"
            onChange={value => { setNotice(''); setTestNotice(''); setTestError(''); setDraft(previous => ({ ...previous, modelName: value })); }}/>
        </Field></div>
        <Button size="sm" variant="ghost" busy={catalog.listBusy} disabled={!draft.resourceId || saving}
          onClick={() => void catalog.refresh({ kind: 'saved', resourceId: draft.resourceId })}>读取向量型号</Button>
        {catalog.listLoaded && <p className="nd-usage-caption" role="status">发现 {catalog.vectorModels.length} 个候选，仍可手填并测试。</p>}
        {catalog.listError && <p role="alert">{catalog.listError}</p>}
        <Disclosure title="兼容接口"><p>选择支持 /embeddings 的 OpenAI 兼容服务，填写它的向量模型名称。</p></Disclosure>
      </>}
      <div>
        <div className="config-actions">
          {dirty && <Button size="sm" busy={saving} disabled={!canSave} onClick={() => void save()}>保存</Button>}
          {draft.enabled && <Button size="sm" busy={testing} disabled={!validation.ok || saving || testing} onClick={() => void testConnection()}>测试连接</Button>}
        </div>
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
