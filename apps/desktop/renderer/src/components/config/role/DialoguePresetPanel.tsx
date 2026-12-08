import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../../api';
import { errorText } from '../../../lib/error-text';
import {
  Button,
  ControlButton,
  Field,
  Icon,
  Input,
  Modal,
  Select,
  Switch,
  Textarea,
  useConfirm,
} from '../../../ui';
import type {
  BuiltinSceneGroupKey,
  DialoguePresetItem,
  DialoguePresetItemKind,
  DialogueSampling,
  GuardrailRules,
  PresetPromptChannelScope,
  DialoguePresetSummary,
  DialoguePresetsListResponse,
  ImportedDialoguePreset,
  ReplyPacing,
  RoleDialoguePresetView,
} from '../../../conversation/api-types';
import { BUILTIN_SCENE_GROUP_KEYS, BUILTIN_SCENE_GROUP_LABELS, sceneStateErrorText } from '../../../conversation/scene-state';
import type { ConfigDraftState } from '../../config-draft';
import { FORM_INVALID_HINT, MediaGroup, MediaStateRow, RoleSaveActions, SheetHost } from '../MediaSheet';
import { ServiceRow } from '../ServiceParts';
import { useSheet } from '../sheet/sheet-context';
import {
  buildSaveRolePresetPayload,
  countRolePresetChanges,
  createEmptyTemplateItem,
  createRolePresetDraft,
  createTemplateEditorDraft,
  DEFAULT_GUARDRAIL_RULES,
  isScenePresetItem,
  effectivePresetItemFlags,
  resolveSystemPresetDetails,
  setPresetItemFlags,
  SYSTEM_DIALOGUE_PRESET_ID,
  templateDraftToInput,
  updateBuiltinGroupSetting,
  validateTemplateEditorDraft,
  type RolePresetDraft,
  type TemplateEditorDraft,
  type TemplateEditorIssue,
  type TemplateItemDraft,
} from './dialogue-preset-helpers';

type Props = {
  roleId: string;
  active: boolean;
  guardWrite: <T,>(action: () => Promise<T>, verb: string, announceSuccess?: boolean) => Promise<T>;
  onDraftChange: (state: ConfigDraftState) => void;
};

type InspectTarget =
  | { kind: 'story_mode' }
  | { kind: 'guardrails' }
  | { kind: 'builtin_group'; key: BuiltinSceneGroupKey }
  | { kind: 'preset_item'; item: DialoguePresetItem };

const ITEM_KIND_LABEL: Record<DialoguePresetItemKind, string> = {
  prompt: '普通提示词',
  recency: '临场提醒',
  custom_scene: '自定义场景字段',
  tag_capture: '起止标签抓取',
};

const CUSTOM_VALUE_KIND_LABEL: Record<'text' | 'kv' | 'list', string> = {
  text: '文本（text）',
  kv: '键值对（kv）',
  list: '列表（list）',
};

const GUARDRAIL_LABELS: Record<keyof GuardrailRules, string> = {
  spatialContinuity: '空间与物理连续性',
  antiOmniscience: '反全知与信息差',
  antiRepetition: '鲜活表达与口吻保持',
  emotionalDrive: '情绪内驱与推进感',
  attireAndStageBoundary: '着装与阶段边界连续性',
};
const SAMPLING_NUMBERS = [
  { key: 'temperature', label: '温度', min: 0, max: 2 },
  { key: 'topP', label: 'Top P', min: 0, max: 1 },
  { key: 'frequencyPenalty', label: '频率惩罚', min: -2, max: 2 },
  { key: 'presencePenalty', label: '存在惩罚', min: -2, max: 2 },
] as const;

function SamplingFields({ value, disabled, onChange }: {
  value?: DialogueSampling;
  disabled: boolean;
  onChange: (sampling: DialogueSampling | undefined) => void;
}) {
  const patch = (key: keyof DialogueSampling, next: string) => {
    const sampling = { ...value };
    if (key === 'reasoningEffort') {
      if (next) sampling.reasoningEffort = next as DialogueSampling['reasoningEffort'];
      else delete sampling.reasoningEffort;
    } else if (next) sampling[key] = Number(next);
    else delete sampling[key];
    onChange(Object.keys(sampling).length ? sampling : undefined);
  };
  return <div className="config-preset-item-subgrid">
    {SAMPLING_NUMBERS.map(field => <Field key={field.key} label={field.label}>
      <Input type="number" min={field.min} max={field.max} step="any" placeholder="服务默认"
        disabled={disabled} value={value?.[field.key] ?? ''} onChange={event => patch(field.key, event.target.value)} />
    </Field>)}
    <Field label="推理深度">
      <Select value={value?.reasoningEffort ?? ''} disabled={disabled} onChange={event => patch('reasoningEffort', event.target.value)}>
        <option value="">沿用服务</option><option value="default">默认</option><option value="off">关闭</option>
        <option value="low">低</option><option value="medium">中</option><option value="high">高</option>
      </Select>
    </Field>
  </div>;
}

function previewSnippet(text: string): string {
  const compacted = text.replace(/\s+/gu, ' ').trim();
  return compacted.length > 44 ? `${compacted.slice(0, 44)}…` : compacted;
}

function formatJsonSample(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function PresetToggleRow({
  title,
  subtitle,
  checked,
  disabled,
  switchLabel,
  onInspect,
  onToggle,
}: {
  title: string;
  subtitle?: string;
  checked: boolean;
  disabled?: boolean;
  switchLabel: string;
  onInspect: (trigger: HTMLElement) => void;
  onToggle: (next: boolean) => void;
}) {
  return (
    <div className="config-toggle-row config-preset-row">
      <button
        type="button"
        className="config-preset-row-trigger"
        onClick={event => onInspect(event.currentTarget)}
      >
        <strong>{title}</strong>
        {subtitle ? <small>{subtitle}</small> : null}
      </button>
      <Switch
        label={switchLabel}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onToggle}
      />
    </div>
  );
}

export function DialoguePresetPanel({ roleId, active, guardWrite, onDraftChange }: Props) {
  const sheet = useSheet();
  const confirm = useConfirm();
  const fileInput = useRef<HTMLInputElement>(null);
  const [saved, setSaved] = useState<RoleDialoguePresetView | null>(null);
  const [draft, setDraft] = useState<RolePresetDraft | null>(null);
  const [templates, setTemplates] = useState<DialoguePresetSummary[]>([]);
  const [readAttempt, setReadAttempt] = useState(0);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importedWarnings, setImportedWarnings] = useState<Array<{ title: string; reason: string }>>([]);
  const [importedSkipped, setImportedSkipped] = useState<Array<{ title: string; reason: string }>>([]);
  const [templateEditor, setTemplateEditor] = useState<TemplateEditorDraft | null>(null);
  const [showTplErrors, setShowTplErrors] = useState(false);
  const [tplTouched, setTplTouched] = useState<Set<string>>(() => new Set());
  const [tplError, setTplError] = useState('');
  const [inspectTarget, setInspectTarget] = useState<InspectTarget | null>(null);
  const [inspectSource, setInspectSource] = useState<HTMLElement | null>(null);
  const savingRef = useRef(false);
  const rolePath = `/v1/roles/${encodeURIComponent(roleId)}/dialogue-preset`;

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setReadError('');
    try {
      const [roleCfg, catalog] = await Promise.all([
        api<RoleDialoguePresetView>(rolePath, signal ? { signal } : undefined),
        api<DialoguePresetsListResponse>('/v1/dialogue-presets', signal ? { signal } : undefined),
      ]);
      if (signal?.aborted) return;
      setSaved(roleCfg);
      setDraft(createRolePresetDraft(roleCfg));
      setTemplates(catalog.items);
      setConflict(false);
      setWriteError('');
    } catch (error) {
      if (!signal?.aborted) setReadError(errorText(error));
    }
  }, [rolePath]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [active, loadAll, readAttempt]);

  const discard = useCallback(() => {
    if (saved) setDraft(createRolePresetDraft(saved));
    setTemplateEditor(null);
    setInspectTarget(null);
    setShowTplErrors(false);
    setTplTouched(new Set());
    setTplError('');
    setWriteError('');
    setNotice('');
    setConflict(false);
  }, [saved]);

  const dirtyCount = useMemo(() => countRolePresetChanges(saved, draft), [saved, draft]);

  useEffect(() => {
    onDraftChange({ dirty: dirtyCount > 0 || templateEditor !== null, count: dirtyCount, busy, discard });
  }, [dirtyCount, templateEditor, busy, discard, onDraftChange]);

  const tplIssues = useMemo(
    () => (templateEditor ? validateTemplateEditorDraft(templateEditor) : []),
    [templateEditor],
  );
  useEffect(() => {
    if (tplIssues.length === 0) setShowTplErrors(false);
  }, [tplIssues.length]);

  const tplFieldError = (field: TemplateEditorIssue['field']): string | undefined => {
    if (!showTplErrors && !tplTouched.has(field)) return undefined;
    return tplIssues.find(issue => issue.field === field)?.message;
  };

  const openInspect = (target: InspectTarget, trigger: HTMLElement) => {
    setInspectSource(trigger);
    setInspectTarget(target);
  };

  const selectTemplate = async (nextId: string) => {
    if (!draft || busy) return;
    setWriteError('');
    setNotice('');
    if (nextId === SYSTEM_DIALOGUE_PRESET_ID) {
      setDraft(prev => prev ? {
        ...prev,
        presetId: SYSTEM_DIALOGUE_PRESET_ID,
        applyTemplateDefaults: false,
        presetName: '系统原生预设',
        presetSnapshot: null,
      } : prev);
      return;
    }
    setBusy(true);
    try {
      const tpl = await api<ImportedDialoguePreset>(`/v1/dialogue-presets/${encodeURIComponent(nextId)}`);
      setDraft(prev => prev ? {
        ...prev,
        presetId: tpl.id,
        presetName: tpl.name,
        presetSnapshot: tpl,
        applyTemplateDefaults: false,
      } : prev);
    } catch (error) {
      setWriteError(sceneStateErrorText(error));
    } finally {
      setBusy(false);
    }
  };

  const importJsonFile = async (file: File) => {
    if (file.size > 1024 * 1024) {
      setWriteError('预设文件体积须小于 1 MB。');
      return;
    }
    setImporting(true);
    setWriteError('');
    setNotice('');
    setImportedSkipped([]);
    setImportedWarnings([]);
    try {
      const data: unknown = JSON.parse((await file.text()).replace(/^\uFEFF/u, ''));
      const imported = await api<ImportedDialoguePreset>('/v1/dialogue-presets', {
        method: 'POST',
        body: { fileName: file.name, data },
      });
      setTemplates(prev => [
        {
          id: imported.id,
          name: imported.name,
          description: imported.description,
          sourceKind: imported.sourceKind,
          isBuiltin: false,
          itemCount: imported.items.length,
          sceneItemCount: imported.items.filter(item => isScenePresetItem(item.kind)).length,
          templateVersion: imported.templateVersion,
          updatedAt: imported.updatedAt,
        },
        ...prev.filter(item => item.id !== imported.id),
      ]);
      setImportedWarnings(imported.warnings ?? []);
      setImportedSkipped(
        imported.skippedDetails?.length
          ? imported.skippedDetails
          : imported.skipped.map(title => ({ title, reason: '酒馆专用标记或不支持的宏' })),
      );
      setDraft(prev => prev ? {
        ...prev,
        presetId: imported.id,
        presetName: imported.name,
        presetSnapshot: imported,
      } : prev);
      const skipCount = imported.skipped.length;
      setNotice(`已导入「${imported.name}」并载入草稿（${imported.items.length} 条${skipCount > 0 ? `，跳过 ${skipCount} 条` : ''}），保存后生效。`);
    } catch (error) {
      setWriteError(
        error instanceof SyntaxError
          ? '所选文件不是合法的 JSON 格式。'
          : sceneStateErrorText(error),
      );
    } finally {
      setImporting(false);
    }
  };

  const openEditTemplate = async () => {
    if (!draft || draft.presetId === SYSTEM_DIALOGUE_PRESET_ID || busy) return;
    setBusy(true);
    setTplError('');
    setShowTplErrors(false);
    setTplTouched(new Set());
    try {
      const tpl = await api<ImportedDialoguePreset>(`/v1/dialogue-presets/${encodeURIComponent(draft.presetId)}`);
      setTemplateEditor(createTemplateEditorDraft(tpl));
    } catch {
      if (draft.presetSnapshot) {
        setTemplateEditor(createTemplateEditorDraft(draft.presetSnapshot));
      } else {
        setWriteError('原全局预设模板已删除；可先「复制模板」后再编辑。');
      }
    } finally {
      setBusy(false);
    }
  };

  const duplicateCurrentTemplate = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setWriteError('');
    setNotice('');
    try {
      const copy = await api<ImportedDialoguePreset>(
        `/v1/dialogue-presets/${encodeURIComponent(draft.presetId)}/duplicate`,
        { method: 'POST' },
      );
      setTemplates(prev => [{
        id: copy.id,
        name: copy.name,
        description: copy.description,
        sourceKind: copy.sourceKind,
        isBuiltin: false,
        itemCount: copy.items.length,
        sceneItemCount: copy.items.filter(item => isScenePresetItem(item.kind)).length,
        templateVersion: copy.templateVersion,
        updatedAt: copy.updatedAt,
      }, ...prev]);
      setDraft(prev => prev ? {
        ...prev,
        presetId: copy.id,
        presetName: copy.name,
        presetSnapshot: copy,
      } : prev);
      setNotice(`已复制为「${copy.name}」并载入当前角色草稿。`);
    } catch (error) {
      setWriteError(sceneStateErrorText(error));
    } finally {
      setBusy(false);
    }
  };

  const deleteSelectedTemplate = async () => {
    if (!draft || draft.presetId === SYSTEM_DIALOGUE_PRESET_ID || busy) return;
    const ok = await confirm({
      title: '删除全局预设模板',
      description: `确认删除模板「${draft.presetName}」吗？已保存了副本的其他角色不会受影响。`,
      confirmLabel: '删除模板',
      tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    setWriteError('');
    try {
      const deletedId = draft.presetId;
      await api(`/v1/dialogue-presets/${encodeURIComponent(deletedId)}`, { method: 'DELETE' });
      setTemplates(prev => prev.filter(item => item.id !== deletedId));
      if (saved?.presetId === deletedId) {
        setSaved(prev => prev ? { ...prev, latestTemplateDeleted: true, templateUpdateAvailable: false } : prev);
      }
      setDraft(prev => prev ? {
        ...prev,
        presetId: SYSTEM_DIALOGUE_PRESET_ID,
        applyTemplateDefaults: false,
        presetName: '系统原生预设',
        presetSnapshot: null,
      } : prev);
      setNotice('已删除全局预设模板，当前角色已切换回系统原生预设草稿。');
    } catch (error) {
      setWriteError(sceneStateErrorText(error));
    } finally {
      setBusy(false);
    }
  };

  const saveTemplateForm = async () => {
    if (!templateEditor || busy) return;
    setTplError('');
    if (tplIssues.length > 0) {
      setShowTplErrors(true);
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
      });
      return;
    }
    setBusy(true);
    try {
      const body = templateDraftToInput(templateEditor);
      const savedTpl = templateEditor.editingId
        ? await api<ImportedDialoguePreset>(
            `/v1/dialogue-presets/${encodeURIComponent(templateEditor.editingId)}`,
            { method: 'PATCH', body },
          )
        : await api<ImportedDialoguePreset>('/v1/dialogue-presets', {
            method: 'POST',
            body,
          });
      setTemplates(prev => [
        {
          id: savedTpl.id,
          name: savedTpl.name,
          description: savedTpl.description,
          sourceKind: savedTpl.sourceKind,
          isBuiltin: false,
          itemCount: savedTpl.items.length,
          sceneItemCount: savedTpl.items.filter(item => isScenePresetItem(item.kind)).length,
          templateVersion: savedTpl.templateVersion,
          updatedAt: savedTpl.updatedAt,
        },
        ...prev.filter(item => item.id !== savedTpl.id),
      ]);
      setDraft(prev => prev ? {
        ...prev,
        presetId: savedTpl.id,
        presetName: savedTpl.name,
        presetSnapshot: savedTpl,
      } : prev);
      setTemplateEditor(null);
      setShowTplErrors(false);
      setTplTouched(new Set());
      setNotice(`全局模板「${savedTpl.name}」已保存，请确认开关后点击保存。`);
    } catch (error) {
      setTplError(sceneStateErrorText(error));
    } finally {
      setBusy(false);
    }
  };

  const syncRolePreset = async () => {
    if (!saved || busy || savingRef.current) return;
    setBusy(true);
    setWriteError('');
    setNotice('');
    try {
      const updated = await guardWrite(
        () => api<RoleDialoguePresetView>(`${rolePath}/sync`, {
          method: 'POST',
          body: { expectedVersion: saved.version },
        }),
        '同步对话预设模板',
        false,
      );
      setSaved(updated);
      setDraft(createRolePresetDraft(updated));
      setNotice('已同步全局模板的最新内容到本角色副本。');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'ROLE_DIALOGUE_PRESET_VERSION_CONFLICT') {
        setConflict(true);
      }
      setWriteError(sceneStateErrorText(error));
    } finally {
      setBusy(false);
    }
  };

  const saveRolePreset = async () => {
    if (!saved || !draft || !dirtyCount || conflict || savingRef.current) return;
    savingRef.current = true;
    setBusy(true);
    setWriteError('');
    try {
      const payload = buildSaveRolePresetPayload(saved, draft);
      const updated = await guardWrite(async () => {
        try {
          return await api<RoleDialoguePresetView>(rolePath, { method: 'PUT', body: payload });
        } catch (error) {
          if (error instanceof ApiError && error.code === 'ROLE_DIALOGUE_PRESET_VERSION_CONFLICT') {
            setConflict(true);
          }
          throw error;
        }
      }, '保存角色对话预设', false);
      setSaved(updated);
      setDraft(createRolePresetDraft(updated));
      sheet.closeNow(undefined, '已保存对话预设');
    } catch (error) {
      setWriteError(sceneStateErrorText(error));
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  };

  if (!active) return null;
  if (!saved || !draft) {
    return <MediaStateRow label="对话预设" loading={!readError} error={readError} onRetry={() => setReadAttempt(attempt => attempt + 1)} />;
  }

  const systemDetails = resolveSystemPresetDetails(saved.systemDetails);
  const enabledBuiltinCount = BUILTIN_SCENE_GROUP_KEYS.filter(key => saved.builtinGroups[key].enabled).length;
  const totalCustomSceneCount = saved.presetSnapshot
    ? saved.presetSnapshot.items.filter(item => isScenePresetItem(item.kind)).length
    : 0;
  const enabledCustomSceneCount = saved.presetSnapshot
    ? saved.presetSnapshot.items.filter(item => {
        if (!isScenePresetItem(item.kind)) return false;
        const ov = saved.itemOverrides.find(o => o.presetId === saved.presetId && o.itemId === item.id);
        return ov?.enabled ?? item.enabled;
      }).length
    : 0;
  const availableTemplates =
    draft.presetId !== SYSTEM_DIALOGUE_PRESET_ID && !templates.some(item => item.id === draft.presetId)
      ? [{ id: draft.presetId, name: `${draft.presetName}（当前副本）` }, ...templates]
      : templates;
  const isCustomTemplate = draft.presetId !== SYSTEM_DIALOGUE_PRESET_ID
    && !templates.some(template => template.id === draft.presetId && template.isBuiltin === true);
  const hasTemplateDefaults = draft.presetSnapshot && (
    draft.presetSnapshot.defaultDialogueMode !== undefined || draft.presetSnapshot.defaultGuardrailsEnabled !== undefined
    || draft.presetSnapshot.defaultStoryAutoContinue !== undefined || draft.presetSnapshot.defaultBuiltinGroups !== undefined
    || draft.presetSnapshot.defaultSampling !== undefined
  );
  const applyDefaults = () => {
    setDraft(previous => {
      const source = previous?.presetSnapshot;
      if (!previous || !source) return previous;
      const dialogueMode = source.defaultDialogueMode ?? previous.dialogueMode;
      return {
        ...previous,
        applyTemplateDefaults: true,
        samplingEdited: false,
        dialogueMode,
        storyAutoContinue: dialogueMode === 'story' && (source.defaultStoryAutoContinue ?? previous.storyAutoContinue),
        guardrailsEnabled: source.defaultGuardrailsEnabled ?? previous.guardrailsEnabled,
        builtinGroupsFollowMode: source.defaultBuiltinGroups ? false : previous.builtinGroupsFollowMode,
        builtinGroups: { ...previous.builtinGroups, ...source.defaultBuiltinGroups },
        sampling: source.defaultSampling ?? previous.sampling,
      };
    });
    setNotice('已将模板默认值载入草稿，保存后生效。');
  };

  const updateTemplateItem = (id: string, patch: Partial<TemplateItemDraft>) => {
    setTemplateEditor(prev => prev ? {
      ...prev,
      items: prev.items.map(item => item.id === id ? { ...item, ...patch } : item),
    } : prev);
  };

  const moveTemplateItem = (index: number, delta: -1 | 1) => {
    setTemplateEditor(prev => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.items.length) return prev;
      const items = [...prev.items];
      const [moved] = items.splice(index, 1);
      if (moved) items.splice(target, 0, moved);
      return { ...prev, items };
    });
  };

  const renderInspectModal = () => {
    if (!inspectTarget) return null;
    let title = '';
    let subtitle = '';
    let body: React.ReactNode = null;

    if (inspectTarget.kind === 'story_mode') {
      title = systemDetails.storyMode.title;
      subtitle = '系统能力 · 对话叙事方式';
      body = (
        <div className="ui-modal-content config-preset-detail">
          <p>{systemDetails.storyMode.summary}</p>
          <div className="config-preset-detail-section">
            <h4>普通轮次注入指令</h4>
            <pre className="config-preset-detail-pre">{systemDetails.storyMode.promptText}</pre>
          </div>
          <div className="config-preset-detail-section">
            <h4>空输入自动推进指令</h4>
            <pre className="config-preset-detail-pre">{systemDetails.storyMode.autoContinuePromptText}</pre>
          </div>
        </div>
      );
    } else if (inspectTarget.kind === 'guardrails') {
      title = systemDetails.guardrails.title;
      subtitle = '系统场景约束（仅在启用至少 1 项场景能力时生效）';
      body = (
        <div className="ui-modal-content config-preset-detail">
          <p>{systemDetails.guardrails.intro}</p>
          <ul className="config-preset-detail-rules">
            {systemDetails.guardrails.rules.map((rule, idx) => (
              <li key={idx}>{rule}</li>
            ))}
          </ul>
        </div>
      );
    } else if (inspectTarget.kind === 'builtin_group') {
      const detail = systemDetails.builtinGroups[inspectTarget.key];
      title = BUILTIN_SCENE_GROUP_LABELS[inspectTarget.key];
      subtitle = detail.writable
        ? '内置场景分组 · 随每轮对话自动更新并展示在对话情景页'
        : '内置场景分组 · 模型绝对只读，仅由用户在对话情景页维护';
      body = (
        <div className="ui-modal-content config-preset-detail">
          <p>{detail.summary}</p>
          <div className="config-preset-detail-section">
            <h4>包含字段</h4>
            <ul className="config-preset-detail-list">
              {detail.fields.map(fieldText => (
                <li key={fieldText}>{fieldText}</li>
              ))}
            </ul>
          </div>
          {detail.promptSample ? (
            <div className="config-preset-detail-section">
              <h4>模型更新结构示例</h4>
              <pre className="config-preset-detail-pre" data-code="true">{formatJsonSample(detail.promptSample)}</pre>
            </div>
          ) : null}
        </div>
      );
    } else {
      const item = inspectTarget.item;
      title = item.title;
      subtitle = item.kind === 'prompt'
        ? `${ITEM_KIND_LABEL.prompt} · 直聊注入静态前缀（不在对话情景页展示）`
        : item.kind === 'custom_scene'
          ? `${ITEM_KIND_LABEL.custom_scene} · 随剧情更新并展示于对话情景页`
          : `${ITEM_KIND_LABEL.tag_capture} · 流式隐藏剥离并展示于对话情景页`;
      body = (
        <div className="ui-modal-content config-preset-detail">
          {item.customSchema ? (
            <dl className="config-preset-detail-kv">
              <div><dt>字段键名</dt><dd><code>{item.customSchema.key}</code></dd></div>
              <div><dt>值格式</dt><dd>{CUSTOM_VALUE_KIND_LABEL[item.customSchema.valueKind]}</dd></div>
              {item.customSchema.description ? (
                <div><dt>字段说明</dt><dd>{item.customSchema.description}</dd></div>
              ) : null}
            </dl>
          ) : null}
          {item.captureTags ? (
            <dl className="config-preset-detail-kv">
              <div><dt>起始标签</dt><dd><code>{item.captureTags.open}</code></dd></div>
              <div><dt>结束标签</dt><dd><code>{item.captureTags.close}</code></dd></div>
            </dl>
          ) : null}
          <div className="config-preset-detail-section">
            <h4>实际指令 / 正文</h4>
            <pre className="config-preset-detail-pre">{item.text}</pre>
          </div>
        </div>
      );
    }

    return (
      <Modal
        open
        title={title}
        description={subtitle}
        source={inspectSource}
        className="config-preset-detail-modal"
        onClose={() => setInspectTarget(null)}
      >
        {body}
        <footer className="ui-dialog-actions">
          <Button size="sm" onClick={() => setInspectTarget(null)}>关闭</Button>
        </footer>
      </Modal>
    );
  };

  const footerNode = templateEditor ? (
    <div className="config-sheet-actions config-role-save-actions">
      <div className="config-sheet-spacer" role={tplError ? 'alert' : undefined}>
        {tplError || (showTplErrors && tplIssues.length > 0 ? FORM_INVALID_HINT : '')}
      </div>
      <button type="button" className="config-sheet-cancel" disabled={busy} onClick={() => { setTemplateEditor(null); setShowTplErrors(false); setTplError(''); }}>
        返回角色配置
      </button>
      <ControlButton className="config-save-btn" type="button" data-on="true" busy={busy} disabled={busy} onClick={() => void saveTemplateForm()}>
        {busy && <span className="spinner" aria-hidden="true" />}
        {templateEditor.editingId ? '保存模板' : '创建模板'}
      </ControlButton>
    </div>
  ) : (
    <RoleSaveActions
      count={dirtyCount}
      pause={false}
      busy={busy}
      invalid={conflict}
      error={writeError}
      onSave={() => void saveRolePreset()}
    />
  );

  return <>
    <ServiceRow
      label="对话预设"
      value={saved.presetName}
      keys={[
        ...(saved.dialogueMode === 'story' ? ['故事模式'] : []),
        `场景 ${enabledBuiltinCount + enabledCustomSceneCount} / ${BUILTIN_SCENE_GROUP_KEYS.length + totalCustomSceneCount}`,
        ...(saved.templateUpdateAvailable ? ['模板有更新'] : []),
      ]}
      status={dirtyCount > 0 ? 'dirty' : saved.templateUpdateAvailable ? 'dirty' : 'ok'}
      statusText={dirtyCount > 0 ? '有改动未保存' : saved.templateUpdateAvailable ? '模板可同步' : '已生效'}
      onOpen={anchor => sheet.open({
        id: 'dialogue-preset',
        title: '配置对话预设',
        shape: 'full',
        anchor: anchor.closest<HTMLElement>('.config-sum'),
        focusReturn: anchor.matches('button') ? anchor : anchor.querySelector('button'),
      })}
    />
    <SheetHost id="dialogue-preset" active={active} state={{ dirty: dirtyCount > 0 || templateEditor !== null, count: dirtyCount, busy, discard }} footer={footerNode}>
      {() => templateEditor ? (
        <form className="config-preset-template-form" noValidate onSubmit={event => { event.preventDefault(); void saveTemplateForm(); }}>
          <MediaGroup title="模板基本信息">
            <Field label="模板名称" error={tplFieldError('name')}>
              <Input
                value={templateEditor.name}
                maxLength={160}
                disabled={busy}
                onBlur={() => setTplTouched(prev => new Set(prev).add('name'))}
                onChange={event => setTemplateEditor(prev => prev ? { ...prev, name: event.target.value } : prev)}
              />
            </Field>
            <Field label="模板说明">
              <Input
                value={templateEditor.description}
                maxLength={600}
                disabled={busy}
                placeholder="可选，记录此套预设适用题材"
                onChange={event => setTemplateEditor(prev => prev ? { ...prev, description: event.target.value } : prev)}
              />
            </Field>
          </MediaGroup>
          <MediaGroup title="模板默认值">
            <div className="config-preset-item-subgrid">
              <Field label="对话模式"><Select disabled={busy} value={templateEditor.defaultDialogueMode ?? ''}
                onChange={event => setTemplateEditor(previous => previous ? { ...previous,
                  defaultDialogueMode: (event.target.value || undefined) as TemplateEditorDraft['defaultDialogueMode'],
                } : previous)}>
                <option value="">沿用角色</option><option value="chat">对话</option><option value="story">故事</option>
              </Select></Field>
              {([
                ['defaultGuardrailsEnabled', '防穿帮与防复读约束'],
                ['defaultStoryAutoContinue', '空输入推进故事'],
              ] as const).map(([key, label]) => <Field label={label} key={key}><Select disabled={busy}
                  value={templateEditor[key] === undefined ? '' : String(templateEditor[key])}
                  onChange={event => setTemplateEditor(previous => previous ? { ...previous,
                    [key]: event.target.value === '' ? undefined : event.target.value === 'true',
                  } : previous)}>
                  <option value="">沿用角色</option><option value="true">开启</option><option value="false">关闭</option>
                </Select></Field>)}
              {BUILTIN_SCENE_GROUP_KEYS.map(key => {
                const group = templateEditor.defaultBuiltinGroups?.[key];
                return <Field label={BUILTIN_SCENE_GROUP_LABELS[key]} key={key}><Select disabled={busy}
                  value={group ? String(group.enabled) : ''} onChange={event => {
                    const next = event.target.value;
                    setTemplateEditor(previous => {
                      if (!previous) return previous;
                      const groups = { ...previous.defaultBuiltinGroups };
                      if (next === '') delete groups[key];
                      else groups[key] = { enabled: next === 'true', showInDialogue: next === 'true' };
                      return { ...previous, defaultBuiltinGroups: Object.keys(groups).length ? groups : undefined };
                    });
                  }}>
                  <option value="">沿用角色</option><option value="true">开启</option><option value="false">关闭</option>
                </Select></Field>;
              })}
            </div>
            <SamplingFields value={templateEditor.defaultSampling} disabled={busy}
              onChange={defaultSampling => setTemplateEditor(previous => previous ? { ...previous, defaultSampling } : previous)} />
          </MediaGroup>
          <MediaGroup title="模板条目">
            <div className="config-preset-items-editor">
              {templateEditor.items.map((item, index) => (
                <fieldset key={item.id} className="config-preset-item-fieldset">
                  <legend>条目 {index + 1} · {ITEM_KIND_LABEL[item.kind]}</legend>
                  <div className="config-preset-item-head">
                    <Field label="条目标题" error={tplFieldError(`item:${item.id}:title`)}>
                      <Input
                        value={item.title}
                        maxLength={160}
                        disabled={busy}
                        onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:title`))}
                        onChange={event => updateTemplateItem(item.id, { title: event.target.value })}
                      />
                    </Field>
                    <Field label="条目类型">
                      <Select
                        value={item.kind}
                        disabled={busy}
                        onChange={event => {
                          const nextKind = event.target.value as DialoguePresetItemKind;
                          updateTemplateItem(item.id, {
                            kind: nextKind,
                            showInDialogue: isScenePresetItem(nextKind),
                          });
                        }}
                      >
                        <option value="prompt">普通提示词</option>
                        <option value="recency">临场提醒</option>
                        <option value="custom_scene">自定义场景字段（经场景账本回填）</option>
                        <option value="tag_capture">起止标签抓取（流式隐藏抓取）</option>
                      </Select>
                    </Field>
                  </div>
                  {(item.kind === 'prompt' || item.kind === 'recency') && <Field label="适用渠道"><Select disabled={busy}
                    value={item.channelScope ?? 'scene'} onChange={event => updateTemplateItem(item.id, {
                      channelScope: event.target.value as PresetPromptChannelScope,
                    })}>
                    <option value="scene">现场</option><option value="phone">手机</option><option value="all">全部</option>
                  </Select></Field>}
                  {item.kind === 'custom_scene' && (
                    <div className="config-preset-item-subgrid">
                      <Field label="字段键名" hint="英文标识，如 level、hp、inventory" error={tplFieldError(`item:${item.id}:customKey`)}>
                        <Input
                          value={item.customKey}
                          maxLength={80}
                          disabled={busy}
                          onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:customKey`))}
                          onChange={event => updateTemplateItem(item.id, { customKey: event.target.value })}
                        />
                      </Field>
                      <Field label="值格式">
                        <Select
                          value={item.customValueKind}
                          disabled={busy}
                          onChange={event => updateTemplateItem(item.id, { customValueKind: event.target.value as 'text' | 'kv' | 'list' })}
                        >
                          <option value="text">单行/短文本（text）</option>
                          <option value="kv">键值对（kv）</option>
                          <option value="list">列表清单（list）</option>
                        </Select>
                      </Field>
                      <Field label="字段说明">
                        <Input
                          value={item.customDescription}
                          maxLength={400}
                          disabled={busy}
                          placeholder="可选，提示模型如何更新此字段"
                          onChange={event => updateTemplateItem(item.id, { customDescription: event.target.value })}
                        />
                      </Field>
                    </div>
                  )}
                  {item.kind === 'tag_capture' && (
                    <div className="config-preset-item-subgrid">
                      <Field label="起始标签" error={tplFieldError(`item:${item.id}:captureOpen`)}>
                        <Input
                          value={item.captureOpen}
                          maxLength={64}
                          disabled={busy}
                          onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:captureOpen`))}
                          onChange={event => updateTemplateItem(item.id, { captureOpen: event.target.value })}
                        />
                      </Field>
                      <Field label="结束标签" error={tplFieldError(`item:${item.id}:captureClose`)}>
                        <Input
                          value={item.captureClose}
                          maxLength={64}
                          disabled={busy}
                          onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:captureClose`))}
                          onChange={event => updateTemplateItem(item.id, { captureClose: event.target.value })}
                        />
                      </Field>
                    </div>
                  )}
                  <Field label="条目指令 / 提示正文" error={tplFieldError(`item:${item.id}:text`)}>
                    <Textarea
                      rows={3}
                      value={item.text}
                      maxLength={24000}
                      disabled={busy}
                      onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:text`))}
                      onChange={event => updateTemplateItem(item.id, { text: event.target.value })}
                    />
                  </Field>
                  <div className="config-preset-item-controls">
                    <div className="config-preset-editor-switch">
                      <span>默认启用</span>
                      <Switch
                        label={`默认启用 ${item.title || `条目 ${index + 1}`}`}
                        hideValue
                        checked={item.enabled}
                        disabled={busy}
                        onCheckedChange={enabled => updateTemplateItem(item.id, { enabled, showInDialogue: isScenePresetItem(item.kind) })}
                      />
                    </div>
                    <div className="config-preset-item-order">
                      <Button size="sm" variant="ghost" disabled={busy || index === 0} onClick={() => moveTemplateItem(index, -1)}>上移</Button>
                      <Button size="sm" variant="ghost" disabled={busy || index === templateEditor.items.length - 1} onClick={() => moveTemplateItem(index, 1)}>下移</Button>
                      <Button size="sm" variant="danger" disabled={busy || templateEditor.items.length <= 1} onClick={() => setTemplateEditor(prev => prev ? { ...prev, items: prev.items.filter(entry => entry.id !== item.id) } : prev)}>删除</Button>
                    </div>
                  </div>
                </fieldset>
              ))}
              <div className="config-actions">
                <Button size="sm" disabled={busy} onClick={() => setTemplateEditor(prev => prev ? { ...prev, items: [...prev.items, createEmptyTemplateItem('prompt')] } : prev)}>
                  <Icon name="plus" size={14} /> 添加普通提示词
                </Button>
                <Button size="sm" disabled={busy} onClick={() => setTemplateEditor(prev => prev ? { ...prev, items: [...prev.items, createEmptyTemplateItem('custom_scene')] } : prev)}>
                  <Icon name="plus" size={14} /> 添加自定义场景字段
                </Button>
                <Button size="sm" disabled={busy} onClick={() => setTemplateEditor(prev => prev ? { ...prev, items: [...prev.items, createEmptyTemplateItem('tag_capture')] } : prev)}>
                  <Icon name="plus" size={14} /> 添加标签抓取条目
                </Button>
              </div>
            </div>
          </MediaGroup>
        </form>
      ) : (
        <>
          {saved.migratedFromMixedWindows && (
            <p className="config-sheet-note" role="status">
              已将该角色原多个对话窗口的配置合并为统一角色预设，保存后消除本提示。
            </p>
          )}
          {saved.templateUpdateAvailable && saved.presetId === draft.presetId && (
            <div className="config-preset-sync-banner" role="status">
              <span>全局模板已更新至 v{saved.latestTemplateVersion}（当前副本 v{saved.templateVersion}）。</span>
              <Button size="sm" disabled={busy || dirtyCount > 0} onClick={() => void syncRolePreset()}>
                同步模板更新
              </Button>
            </div>
          )}
          {saved.latestTemplateDeleted && saved.presetId === draft.presetId && (
            <p className="config-sheet-note" role="status">
              原全局模板已删除，当前角色继续独立使用已保存副本。
            </p>
          )}
          {notice && <p className="config-sheet-note" role="status">{notice}</p>}
          {conflict && (
            <div className="config-actions">
              <Button size="sm" disabled={busy} onClick={() => void loadAll()}>载入最新配置</Button>
            </div>
          )}

          <MediaGroup title="预设模板">
            <Field label="当前角色使用预设">
              <Select
                value={draft.presetId}
                disabled={busy}
                onChange={event => void selectTemplate(event.target.value)}
              >
                <option value={SYSTEM_DIALOGUE_PRESET_ID}>系统原生预设（内置）</option>
                {availableTemplates.map(tpl => (
                  <option key={tpl.id} value={tpl.id}>{tpl.name}{tpl.isBuiltin ? '（推荐）' : null}</option>
                ))}
              </Select>
            </Field>
            <div className="config-actions">
              <Button size="sm" busy={importing} disabled={busy} onClick={() => fileInput.current?.click()}>导入 JSON</Button>
              <Button size="sm" disabled={busy} onClick={() => { setTplError(''); setShowTplErrors(false); setTplTouched(new Set()); setTemplateEditor(createTemplateEditorDraft(null)); }}>新建模板</Button>
              {isCustomTemplate && (
                <Button size="sm" disabled={busy} onClick={() => void openEditTemplate()}>编辑模板</Button>
              )}
              <Button size="sm" disabled={busy} onClick={() => void duplicateCurrentTemplate()}>复制模板</Button>
              {isCustomTemplate && (
                <Button size="sm" variant="danger" disabled={busy} onClick={() => void deleteSelectedTemplate()}>删除模板</Button>
              )}
            </div>
            {hasTemplateDefaults && <Button size="sm" disabled={busy} onClick={applyDefaults}>应用模板默认值</Button>}
            <p className="config-sheet-note">对当前角色的直接对话生效。点击条目可查看内容与规则。</p>
            <input
              ref={fileInput}
              hidden
              type="file"
              accept=".json,application/json"
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void importJsonFile(file);
              }}
            />
            {importedSkipped.length > 0 && (
              <details className="config-preset-skip-details">
                <summary>导入时跳过了 {importedSkipped.length} 条</summary>
                <ul className="config-preset-skip-list">
                  {importedSkipped.map((item, idx) => (
                    <li key={`${idx}:${item.title}`}>{item.title}：{item.reason}</li>
                  ))}
                </ul>
              </details>
            )}
          </MediaGroup>

          {importedWarnings.length > 0 && <details className="config-preset-skip-details">
            <summary>导入调整 {importedWarnings.length} 条</summary>
            <ul className="config-preset-skip-list">{importedWarnings.map((item, idx) => <li key={`${idx}:${item.title}`}>{item.title}：{item.reason}</li>)}</ul>
          </details>}
          <MediaGroup title="系统能力">
            <div className="config-toggle-list">
              <PresetToggleRow
                title={systemDetails.storyMode.title}
                subtitle="以小说式叙述推进，可与所选预设自由叠加"
                switchLabel="故事模式"
                checked={draft.dialogueMode === 'story'}
                disabled={busy}
                onInspect={trigger => openInspect({ kind: 'story_mode' }, trigger)}
                onToggle={enabled => setDraft(prev => {
                  if (!prev) return prev;
                  const dialogueMode = enabled ? 'story' : 'chat';
                  const nextGroups = prev.builtinGroupsFollowMode
                    ? Object.fromEntries(
                        BUILTIN_SCENE_GROUP_KEYS.map(key => [key, { enabled, showInDialogue: enabled }]),
                      ) as RolePresetDraft['builtinGroups']
                    : prev.builtinGroups;
                  return {
                    ...prev,
                    dialogueMode,
                    storyAutoContinue: enabled ? prev.storyAutoContinue : false,
                    builtinGroups: nextGroups,
                  };
                })}
              />
              {draft.dialogueMode === 'story' && (
                <PresetToggleRow
                  title="输入为空时可推进故事"
                  subtitle="不输入台词直接发送时，由角色接续下一段"
                  switchLabel="输入为空时可推进故事"
                  checked={draft.storyAutoContinue}
                  disabled={busy}
                  onInspect={trigger => openInspect({ kind: 'story_mode' }, trigger)}
                  onToggle={storyAutoContinue => setDraft(prev => prev ? { ...prev, storyAutoContinue } : prev)}
                />
              )}
              <PresetToggleRow
                title={systemDetails.guardrails.title}
                subtitle="开启场景后生效；点击查看 5 条规则原文"
                switchLabel={systemDetails.guardrails.title}
                checked={draft.guardrailsEnabled}
                disabled={busy}
                onInspect={trigger => openInspect({ kind: 'guardrails' }, trigger)}
                onToggle={guardrailsEnabled => setDraft(prev => prev ? { ...prev, guardrailsEnabled } : prev)}
              />
              {(Object.keys(GUARDRAIL_LABELS) as Array<keyof GuardrailRules>).map(key => (
                <div className="config-toggle-row" key={key}>
                  <span>{GUARDRAIL_LABELS[key]}</span>
                  <Switch label={GUARDRAIL_LABELS[key]} checked={(draft.guardrailRules ?? DEFAULT_GUARDRAIL_RULES)[key]}
                    disabled={busy || !draft.guardrailsEnabled} onCheckedChange={next => setDraft(previous => previous ? {
                      ...previous, guardrailRules: { ...(previous.guardrailRules ?? DEFAULT_GUARDRAIL_RULES), [key]: next },
                    } : previous)} />
                </div>
              ))}
            </div>
          </MediaGroup>

          <MediaGroup title="回复节奏与模型参数">
            <Field label="回复节奏">
              <Select value={draft.replyPacing ?? 'auto'} disabled={busy}
                onChange={event => {
                  const replyPacing = event.target.value as ReplyPacing;
                  setDraft(previous => previous ? { ...previous, replyPacing } : previous);
                }}>
                <option value="auto">跟随角色卡</option><option value="concise">简短</option>
                <option value="balanced">适中</option><option value="rich">丰富</option>
              </Select>
            </Field>
            <SamplingFields value={draft.sampling} disabled={busy}
              onChange={sampling => setDraft(previous => previous ? { ...previous, sampling, samplingEdited: true } : previous)} />
          </MediaGroup>
          <MediaGroup title="内置场景分组">
            <div className="config-toggle-list">
              {BUILTIN_SCENE_GROUP_KEYS.map(key => {
                const label = BUILTIN_SCENE_GROUP_LABELS[key];
                const detail = systemDetails.builtinGroups[key];
                return (
                  <PresetToggleRow
                    key={key}
                    title={label}
                    subtitle={detail.writable ? detail.summary : '模型只读 · 本窗锁定规则与主角固定外观'}
                    switchLabel={`启用 ${label}`}
                    checked={draft.builtinGroups[key].enabled}
                    disabled={busy}
                    onInspect={trigger => openInspect({ kind: 'builtin_group', key }, trigger)}
                    onToggle={enabled => setDraft(prev => prev ? updateBuiltinGroupSetting(prev, key, { enabled, showInDialogue: enabled }) : prev)}
                  />
                );
              })}
            </div>
          </MediaGroup>

          {draft.presetId !== SYSTEM_DIALOGUE_PRESET_ID && draft.presetSnapshot && (
            <MediaGroup title="预设条目">
              <div className="config-toggle-list">
                {draft.presetSnapshot.items.map(item => {
                  const flags = effectivePresetItemFlags(draft, item);
                  const kindTag = item.customSchema
                    ? `${ITEM_KIND_LABEL[item.kind]} · ${item.customSchema.key} (${item.customSchema.valueKind})`
                    : item.captureTags
                      ? `${ITEM_KIND_LABEL[item.kind]} · ${item.captureTags.open}…${item.captureTags.close}`
                      : ITEM_KIND_LABEL[item.kind];
                  return (
                    <PresetToggleRow
                      key={item.id}
                      title={item.title}
                      subtitle={`${kindTag} — ${previewSnippet(item.text)}`}
                      switchLabel={`启用 ${item.title}`}
                      checked={flags.enabled}
                      disabled={busy}
                      onInspect={trigger => openInspect({ kind: 'preset_item', item }, trigger)}
                      onToggle={enabled => setDraft(prev => prev
                        ? setPresetItemFlags(prev, item, { enabled, showInDialogue: isScenePresetItem(item.kind) ? enabled : false })
                        : prev)}
                    />
                  );
                })}
              </div>
            </MediaGroup>
          )}
        </>
      )}
    </SheetHost>
    {renderInspectModal()}
  </>;
}
