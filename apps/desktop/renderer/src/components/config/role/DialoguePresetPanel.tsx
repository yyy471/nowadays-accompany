import { explicitEffort, reasoningProfile, type ReasoningModel, type SavedEffort } from '../../../../../../backend/src/domain/reasoning';
import { applySamplingDefaults } from '../../../../../../backend/src/domain/model-sampling';
import { ReasoningField, effortLabel } from '../../model/ReasoningField';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from '../../../api';
import { errorText } from '../../../lib/error-text';
import {
  announceLive,
  Button,
  ControlButton,
  Disclosure,
  DropdownMenu,
  Field,
  Icon,
  Input,
  Select,
  Switch,
  Textarea,
  useConfirm,
  fileDropProps,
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
import { FORM_INVALID_HINT, MediaGroup, MediaStateRow, RoleSaveActions } from '../MediaSheet';
import { RoleModuleImportModal, useMaterialImportSource } from '../RoleModuleImportModal';
import { Sheet } from '../sheet/Sheet';
import { useSheet } from '../sheet/sheet-context';
import { WritingPicker } from '../../../writing/WritingPicker';
import {
  buildSaveRolePresetPayload,
  countRolePresetChanges,
  createEmptyTemplateItem,
  createRolePresetDraft,
  restoreRoleVoice,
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

export type PresetDraftState = ConfigDraftState & { effortDirty: boolean; otherDirty: boolean };

type Props = {
  modelHost: HTMLDivElement | null;
  model?: ReasoningModel;
  onOpenModel: () => void;
  openDetails?: boolean;
  roleName?: string;
  roleId: string;
  active: boolean;
  guardWrite: <T,>(action: () => Promise<T>, verb: string, announceSuccess?: boolean) => Promise<T>;
  onDraftChange: (state: PresetDraftState) => void;
};

type InspectTarget =
  | { kind: 'story_mode' | 'story_continue' }
  | { kind: 'guardrails' }
  | { kind: 'guardrail'; key: keyof GuardrailRules }
  | { kind: 'builtin_group'; key: BuiltinSceneGroupKey }
  | { kind: 'preset_item'; item: DialoguePresetItem };

const ITEM_KIND_LABEL: Record<DialoguePresetItemKind, string> = {
  prompt: '普通提示词',
  recency: '临场提醒',
  custom_scene: '自定义场景记录',
  tag_capture: '隐藏标签抓取',
};

const CUSTOM_VALUE_KIND_LABEL: Record<'text' | 'kv' | 'list', string> = {
  text: '单行/短文本',
  kv: '键值对',
  list: '列表清单',
};

const GUARDRAIL_LABELS: Record<keyof GuardrailRules, string> = {
  spatialContinuity: '空间与物理连续性',
  antiOmniscience: '反全知与信息差',
  antiRepetition: '鲜活表达与口吻保持',
  emotionalDrive: '情绪内驱与推进感',
  attireAndStageBoundary: '着装与阶段边界连续性',
};

const SAMPLING_NUMBERS = [
  { key: 'temperature', label: '温度', hint: '0–2，越高越发散', min: 0, max: 2 },
  { key: 'topP', label: 'Top P（核采样）', hint: '0–1，限制候选范围', min: 0, max: 1 },
  { key: 'frequencyPenalty', label: '频率惩罚', hint: '-2–2，抑制重复用词', min: -2, max: 2 },
  { key: 'presencePenalty', label: '存在惩罚', hint: '-2–2，鼓励引入新话题', min: -2, max: 2 },
] as const;

type SamplingNumericKey = (typeof SAMPLING_NUMBERS)[number]['key'];

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function SamplingFields({ value, disabled, onChange, showReasoning = true }: {
  value?: DialogueSampling;
  disabled: boolean;
  onChange: (sampling: DialogueSampling | undefined) => void;
  showReasoning?: boolean;
}) {
  const [rawInputs, setRawInputs] = useState<Partial<Record<SamplingNumericKey, string>>>({});
  const [errors, setErrors] = useState<Partial<Record<SamplingNumericKey, string>>>({});

  // 切换模板或外部重置采样参数时清空临时输入文本与报错。
  useEffect(() => {
    setRawInputs(prev => {
      const next: Partial<Record<SamplingNumericKey, string>> = {};
      for (const field of SAMPLING_NUMBERS) {
        const external = value?.[field.key];
        const currentRaw = prev[field.key];
        if (currentRaw !== undefined && Number(currentRaw) === external) next[field.key] = currentRaw;
      }
      return next;
    });
    setErrors({});
  }, [value?.temperature, value?.topP, value?.frequencyPenalty, value?.presencePenalty]);

  const emit = (nextSampling: DialogueSampling) => {
    onChange(Object.keys(nextSampling).length ? nextSampling : undefined);
  };

  const patchNumber = (field: (typeof SAMPLING_NUMBERS)[number], next: string) => {
    const trimmed = next.trim();
    if (!trimmed) {
      setRawInputs(prev => {
        const copy = { ...prev };
        delete copy[field.key];
        return copy;
      });
      setErrors(prev => {
        const copy = { ...prev };
        delete copy[field.key];
        return copy;
      });
      const sampling = { ...value };
      delete sampling[field.key];
      emit(sampling);
      return;
    }

    setRawInputs(prev => ({ ...prev, [field.key]: next }));
    // 允许输入负号或小数点等中间态，但不写入 NaN。
    if (trimmed === '-' || trimmed === '.' || trimmed === '-.') {
      setErrors(prev => ({ ...prev, [field.key]: `请输入 ${field.min} 到 ${field.max} 之间的数字` }));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setErrors(prev => ({ ...prev, [field.key]: '请输入有效数字' }));
      return;
    }
    if (parsed < field.min || parsed > field.max) {
      setErrors(prev => ({ ...prev, [field.key]: `取值范围需在 ${field.min} 至 ${field.max} 之间` }));
      return;
    }
    setErrors(prev => {
      const copy = { ...prev };
      delete copy[field.key];
      return copy;
    });
    emit({ ...value, [field.key]: parsed });
  };

  const patchReasoning = (next: string) => {
    const sampling = { ...value };
    if (next) sampling.reasoningEffort = next as DialogueSampling['reasoningEffort'];
    else delete sampling.reasoningEffort;
    emit(sampling);
  };

  return <div className="config-preset-item-subgrid">
    {SAMPLING_NUMBERS.map(field => <Field key={field.key} label={field.label} hint={field.hint} error={errors[field.key]}>
      <Input
        type="number"
        min={field.min}
        max={field.max}
        step="any"
        placeholder="服务默认"
        disabled={disabled}
        value={rawInputs[field.key] ?? (value?.[field.key] !== undefined && Number.isFinite(value[field.key]) ? String(value[field.key]) : '')}
        onChange={event => patchNumber(field, event.target.value)}
        onBlur={() => {
          // 失焦时若仍无效则回退到已保存合法值，避免脏文本滞留。
          if (errors[field.key]) {
            setRawInputs(prev => {
              const copy = { ...prev };
              delete copy[field.key];
              return copy;
            });
            setErrors(prev => {
              const copy = { ...prev };
              delete copy[field.key];
              return copy;
            });
          }
        }}
      />
    </Field>)}
    {showReasoning && <div className="config-template-effort">
      <ReasoningField label="模板思考等级" template value={value?.reasoningEffort} disabled={disabled}
        hint="选填。应用模板时只覆盖已指定的字段。" onChange={patchReasoning} />
      {explicitEffort(value?.reasoningEffort) && <Button size="sm" variant="ghost" disabled={disabled}
        onClick={() => patchReasoning('')}>移除模板档位</Button>}
    </div>}
  </div>;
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
  checked,
  disabled,
  switchLabel,
  onInspect,
  onToggle,
}: {
  title: string;
  checked: boolean;
  disabled?: boolean;
  switchLabel: string;
  onInspect: (trigger: HTMLElement) => void;
  onToggle: (next: boolean) => void;
}) {
  return (
    <div className="config-toggle-row config-preset-row">
      <ControlButton
        className="config-preset-row-trigger config-material-row-trigger"
        aria-haspopup="dialog"
        onClick={event => onInspect(event.currentTarget)}
      >
        <strong>{title}</strong>
        <Icon name="chev-right" size={16} />
      </ControlButton>
      <Switch
        hideValue
        label={switchLabel}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onToggle}
      />
    </div>
  );
}

export function RestoreRoleVoiceButton({ hasWriting, preview, busy, conflict, onRestore }: {
  hasWriting: boolean;
  preview: boolean;
  busy: boolean;
  conflict: boolean;
  onRestore: () => void;
}) {
  if (!hasWriting || preview) return null;
  return <Button size="sm" variant="ghost" disabled={busy || conflict} onClick={onRestore}>恢复角色原声</Button>;
}

export function DialoguePresetPanel({ modelHost, model, onOpenModel, openDetails, roleId, roleName, active, guardWrite, onDraftChange }: Props) {
  const sheet = useSheet();
  const confirm = useConfirm();
  const [saved, setSaved] = useState<RoleDialoguePresetView | null>(null);
  const [roleDraft, setDraft] = useState<RolePresetDraft | null>(null);
  // 浏览模板时，只读预览与当前角色的待保存选择彼此独立。
  const [preview, setPreview] = useState<RolePresetDraft | null>(null);
  const draft = preview ?? roleDraft;
  const [templates, setTemplates] = useState<DialoguePresetSummary[]>([]);
  const [readAttempt, setReadAttempt] = useState(0);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const { importSource, choosingSource, chooseSource, closeImport } = useMaterialImportSource(active, 'presets');
  const [templateEditor, setTemplateEditor] = useState<TemplateEditorDraft | null>(null);
  const initialTemplate = useRef<TemplateEditorDraft | null>(null);
  const startEditor = (editor: TemplateEditorDraft) => {
    initialTemplate.current = editor;
    setTemplateEditor(editor);
  };
  const templateDirty = useMemo(() => Boolean(templateEditor && JSON.stringify(initialTemplate.current) !== JSON.stringify(templateEditor)), [templateEditor]);
  const [showTplErrors, setShowTplErrors] = useState(false);
  const [tplTouched, setTplTouched] = useState<Set<string>>(() => new Set());
  const [tplError, setTplError] = useState('');
  const [openTechItems, setOpenTechItems] = useState<Set<string>>(() => new Set());
  const [inspectTarget, setInspectTarget] = useState<InspectTarget | null>(null);
  const [showItems, setShowItems] = useState(false);
  const itemsHeading = useRef<HTMLHeadingElement>(null);
  const [sceneOpen, setSceneOpen] = useState(false);
  const sceneGroup = useRef<HTMLDivElement>(null);
  const focusScene = useRef(false);
  const presetList = useRef<HTMLUListElement>(null);
  const lastOpenedPreset = useRef(SYSTEM_DIALOGUE_PRESET_ID);
  const preserveDraft = useRef(false);
  const savingRef = useRef(false);
  const rolePath = `/v1/roles/${encodeURIComponent(roleId)}/dialogue-preset`;

  // 角色切换与卸载令牌，避免并发请求写回过期状态。
  const mountedRef = useRef(true);
  const roleTokenRef = useRef(0);
  const actionSeqRef = useRef(0);
  const actionAbortRef = useRef<AbortController | null>(null);
  const lastRoleRef = useRef(roleId);
  if (lastRoleRef.current !== roleId) {
    lastRoleRef.current = roleId;
    roleTokenRef.current += 1;
    actionSeqRef.current += 1;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
  }
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      roleTokenRef.current += 1;
      actionSeqRef.current += 1;
      actionAbortRef.current?.abort();
      actionAbortRef.current = null;
    };
  }, []);

  const beginAction = () => {
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;
    const seq = ++actionSeqRef.current;
    const token = roleTokenRef.current;
    const isStale = () => !mountedRef.current || roleTokenRef.current !== token || actionSeqRef.current !== seq || controller.signal.aborted;
    return { controller, isStale };
  };

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    const token = roleTokenRef.current;
    setReadError('');
    try {
      const [roleCfg, catalog] = await Promise.all([
        api<RoleDialoguePresetView>(rolePath, signal ? { signal } : undefined),
        api<DialoguePresetsListResponse>('/v1/dialogue-presets', signal ? { signal } : undefined),
      ]);
      if (!mountedRef.current || roleTokenRef.current !== token || signal?.aborted || (signal && preserveDraft.current)) return;
      // 切换角色时要用已保存的预设回滚。读取失败的响应不能覆盖上一次可用的快照。
      const nextDraft = createRolePresetDraft(roleCfg);
      setSaved(roleCfg);
      if (!signal) setPreview(null);
      setDraft(nextDraft);
      setTemplates(catalog.items);
      setConflict(false);
      setWriteError('');
    } catch (error) {
      if (mountedRef.current && roleTokenRef.current === token && !signal?.aborted && !isAbortError(error)) {
        setReadError(errorText(error));
      }
    }
  }, [rolePath]);

  const visible = active || !!modelHost;
  useEffect(() => {
    if (!visible || preserveDraft.current) return;
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [visible, active, loadAll, readAttempt]);

  const discard = useCallback(() => {
    if (saved) setDraft(createRolePresetDraft(saved));
    setPreview(null);
    setTemplateEditor(null);
    setInspectTarget(null);
    setShowTplErrors(false);
    setTplTouched(new Set());
    setTplError('');
    setWriteError('');
    setNotice('');
    setConflict(false);
  }, [saved]);

  const dirtyCount = useMemo(() => countRolePresetChanges(saved, roleDraft), [saved, roleDraft]);
  preserveDraft.current = dirtyCount > 0 || templateEditor !== null || busy || choosingSource;

  useEffect(() => {
    focusScene.current = false;
    if (active && openDetails && !templateEditor) {
      focusScene.current = true;
      setSceneOpen(true);
      setPreview(null);
      setShowItems(true);
    }
  }, [active, openDetails]);

  useEffect(() => {
    if (!active || !showItems || templateEditor || !saved) return;
    // 从场景记录进入时跳过前面的自定义条目，下一次 Tab 即可检查第一项。
    if (focusScene.current) {
      const trigger = sceneGroup.current?.querySelector<HTMLButtonElement>('button[aria-expanded]');
      if (!trigger) return;
      focusScene.current = false;
      trigger.focus({ preventScroll: true });
      trigger.scrollIntoView({ block: 'center' });
    } else itemsHeading.current?.focus();
  }, [active, openDetails, showItems, templateEditor, !!saved]);

  const effortDirty = explicitEffort(roleDraft?.sampling?.reasoningEffort) !== explicitEffort(saved?.sampling?.reasoningEffort);
  const otherDirty = templateDirty || (effortDirty && roleDraft
    ? countRolePresetChanges(saved, { ...roleDraft, sampling: { ...roleDraft.sampling, reasoningEffort: saved?.sampling?.reasoningEffort } }) > 0
    : dirtyCount > 0);
  useEffect(() => {
    onDraftChange({ dirty: effortDirty || otherDirty, effortDirty, otherDirty,
      count: dirtyCount + Number(templateDirty), busy: busy || choosingSource, discard });
  }, [dirtyCount, templateDirty, effortDirty, otherDirty, busy, choosingSource, discard, onDraftChange]);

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

  const openInspect = (title: string, target: InspectTarget, trigger: HTMLElement) => {
    setInspectTarget(target);
    sheet.open({ id: 'dialogue-preset-detail', title, shape: 'compact', placement: 'right-center', focusReturn: trigger });
  };

  const selectTemplate = async (nextId: string) => {
    if (!roleDraft || busy || choosingSource) return;
    lastOpenedPreset.current = nextId;
    setWriteError('');
    setNotice('');
    if (nextId === roleDraft.presetId) { setPreview(null); setShowItems(true); return; }
    const { controller, isStale } = beginAction();
    setBusy(true);
    try {
      const tpl = nextId === SYSTEM_DIALOGUE_PRESET_ID ? null
        : nextId === saved?.presetId ? saved.presetSnapshot
        : await api<ImportedDialoguePreset>(`/v1/dialogue-presets/${encodeURIComponent(nextId)}`, { signal: controller.signal });
      if (isStale()) return;
      setPreview({
        ...roleDraft,
        presetId: nextId,
        presetName: tpl?.name ?? '系统原生预设',
        presetSnapshot: tpl,
        applyTemplateDefaults: false,
      });
      setShowItems(true);
    } catch (error) {
      if (!isStale() && !isAbortError(error)) setWriteError(sceneStateErrorText(error));
    } finally {
      if (mountedRef.current && actionAbortRef.current === controller) {
        actionAbortRef.current = null;
        setBusy(false);
      }
    }
  };

  const openEditTemplate = async () => {
    if (!draft || draft.presetId === SYSTEM_DIALOGUE_PRESET_ID || busy) return;
    const { controller, isStale } = beginAction();
    setBusy(true);
    setTplError('');
    setShowTplErrors(false);
    setTplTouched(new Set());
    try {
      const tpl = await api<ImportedDialoguePreset>(`/v1/dialogue-presets/${encodeURIComponent(draft.presetId)}`, { signal: controller.signal });
      if (isStale()) return;
      startEditor(createTemplateEditorDraft(tpl));
    } catch (error) {
      if (isStale() || isAbortError(error)) return;
      if (draft.presetSnapshot) {
        startEditor(createTemplateEditorDraft(draft.presetSnapshot));
      } else {
        setWriteError('原全局预设模板已删除；可先「复制模板」后再编辑。');
      }
    } finally {
      if (mountedRef.current && actionAbortRef.current === controller) {
        actionAbortRef.current = null;
        setBusy(false);
      }
    }
  };

  const duplicateCurrentTemplate = async () => {
    if (!draft || busy) return;
    const { controller, isStale } = beginAction();
    setBusy(true);
    setWriteError('');
    setNotice('');
    try {
      const copy = await api<ImportedDialoguePreset>(
        `/v1/dialogue-presets/${encodeURIComponent(draft.presetId)}/duplicate`,
        { method: 'POST', signal: controller.signal },
      );
      if (isStale()) return;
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
      setPreview({ ...draft, presetId: copy.id, presetName: copy.name, presetSnapshot: copy, applyTemplateDefaults: false });
      setNotice(`已复制为「${copy.name}」。`);
    } catch (error) {
      if (!isStale() && !isAbortError(error)) setWriteError(sceneStateErrorText(error));
    } finally {
      if (mountedRef.current && actionAbortRef.current === controller) {
        actionAbortRef.current = null;
        setBusy(false);
      }
    }
  };

  const deleteSelectedTemplate = async () => {
    if (!draft || draft.presetId === SYSTEM_DIALOGUE_PRESET_ID || busy) return;
    const token = roleTokenRef.current;
    const deletedId = draft.presetId;
    const ok = await confirm({
      title: '删除全局预设模板',
      description: `确认删除模板「${draft.presetName}」吗？已保存了副本的其他角色不会受影响。`,
      confirmLabel: '删除模板',
      tone: 'danger',
    });
    if (!ok || !mountedRef.current || roleTokenRef.current !== token) return;
    const { controller, isStale } = beginAction();
    setBusy(true);
    setWriteError('');
    try {
      await api(`/v1/dialogue-presets/${encodeURIComponent(deletedId)}`, { method: 'DELETE', signal: controller.signal });
      if (isStale()) return;
      setTemplates(prev => prev.filter(item => item.id !== deletedId));
      if (saved?.presetId === deletedId) {
        setSaved(prev => prev ? { ...prev, latestTemplateDeleted: true, templateUpdateAvailable: false } : prev);
      }
      if (preview) {
        setPreview(null);
        setShowItems(false);
        setNotice('已删除全局模板。');
        return;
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
      if (!isStale() && !isAbortError(error)) setWriteError(sceneStateErrorText(error));
    } finally {
      if (mountedRef.current && actionAbortRef.current === controller) {
        actionAbortRef.current = null;
        setBusy(false);
      }
    }
  };

  const saveTemplateForm = async () => {
    if (!templateEditor || busy) return;
    setTplError('');
    if (tplIssues.length > 0) {
      setShowTplErrors(true);
      setOpenTechItems(prev => {
        const next = new Set(prev);
        for (const issue of tplIssues) {
          if (issue.field.endsWith(':customKey') || issue.field.endsWith(':captureOpen') || issue.field.endsWith(':captureClose')) {
            const parts = issue.field.split(':');
            if (parts[1]) next.add(parts[1]);
          }
        }
        return next;
      });
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('.config-preset-template-form [aria-invalid="true"]')?.focus();
      });
      return;
    }
    const { controller, isStale } = beginAction();
    setBusy(true);
    try {
      const body = templateDraftToInput(templateEditor);
      const savedTpl = templateEditor.editingId
        ? await api<ImportedDialoguePreset>(
            `/v1/dialogue-presets/${encodeURIComponent(templateEditor.editingId)}`,
            { method: 'PATCH', body, signal: controller.signal },
          )
        : await api<ImportedDialoguePreset>('/v1/dialogue-presets', {
            method: 'POST',
            body,
            signal: controller.signal,
          });
      if (isStale()) return;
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
      if (saved?.presetId === savedTpl.id) {
        const version = savedTpl.templateVersion;
        setSaved(previous => previous && version !== undefined ? {
          ...previous,
          latestTemplateVersion: version,
          templateUpdateAvailable: previous.templateVersion !== version,
        } : previous);
        setNotice(`全局模板「${savedTpl.name}」已保存，可以同步到当前角色。`);
      } else {
        if (roleDraft) {
          const updated = { ...roleDraft, presetId: savedTpl.id, presetName: savedTpl.name, presetSnapshot: savedTpl, applyTemplateDefaults: false };
          if (roleDraft.presetId === savedTpl.id) setDraft(updated);
          else setPreview(updated);
        }
        setNotice(`已保存全局模板「${savedTpl.name}」。`);
      }
      setTemplateEditor(null);
      setShowTplErrors(false);
      setTplTouched(new Set());
    } catch (error) {
      if (!isStale() && !isAbortError(error)) setTplError(sceneStateErrorText(error));
    } finally {
      if (mountedRef.current && actionAbortRef.current === controller) {
        actionAbortRef.current = null;
        setBusy(false);
      }
    }
  };

  const syncRolePreset = async () => {
    if (!saved || busy || savingRef.current) return;
    const token = roleTokenRef.current;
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
      if (!mountedRef.current || roleTokenRef.current !== token) return;
      setSaved(updated);
      setDraft(createRolePresetDraft(updated));
      setNotice('已同步全局模板的最新内容到本角色副本。');
    } catch (error) {
      if (!mountedRef.current || roleTokenRef.current !== token) return;
      if (error instanceof ApiError && error.code === 'ROLE_DIALOGUE_PRESET_VERSION_CONFLICT') {
        setConflict(true);
      }
      setWriteError(sceneStateErrorText(error));
    } finally {
      if (mountedRef.current && roleTokenRef.current === token) setBusy(false);
    }
  };

  const saveRolePreset = async (effortOnly = false) => {
    if (!saved || !roleDraft || !dirtyCount || conflict || savingRef.current) return;
    const token = roleTokenRef.current;
    savingRef.current = true;
    setBusy(true);
    setWriteError('');
    try {
      // 模型页只更新思考档位，预设页的其他草稿留待用户单独保存。
      const payload = effortOnly
        ? { expectedVersion: saved.version, sampling: { ...saved.sampling, reasoningEffort: roleDraft.sampling?.reasoningEffort } }
        : buildSaveRolePresetPayload(saved, roleDraft);
      const updated = await guardWrite(async () => {
        try {
          return await api<RoleDialoguePresetView>(rolePath, { method: 'PUT', body: payload });
        } catch (error) {
          if (error instanceof ApiError && error.code === 'ROLE_DIALOGUE_PRESET_VERSION_CONFLICT') {
            if (mountedRef.current && roleTokenRef.current === token) setConflict(true);
          }
          throw error;
        }
      }, '保存角色对话预设', false);
      if (!mountedRef.current || roleTokenRef.current !== token) return;
      setSaved(updated);
      if (!effortOnly) setDraft(createRolePresetDraft(updated));
      const message = effortOnly ? '已保存对话思考等级' : '已保存对话预设';
      setNotice(message);
      announceLive(message);
    } catch (error) {
      if (mountedRef.current && roleTokenRef.current === token) setWriteError(sceneStateErrorText(error));
    } finally {
      savingRef.current = false;
      if (mountedRef.current && roleTokenRef.current === token) setBusy(false);
    }
  };

  if (modelHost) {
    if (!saved || !roleDraft) return createPortal(
      <MediaStateRow label="对话思考等级" loading={!readError} error={readError} onRetry={() => setReadAttempt(attempt => attempt + 1)} />, modelHost);
    const value = roleDraft.sampling?.reasoningEffort;
    const original = saved.sampling?.reasoningEffort;
    const changed = effortDirty;
    const changeLevel = (level?: SavedEffort) => {
      setNotice('');
      if (!conflict) setWriteError('');
      const patch = (current: RolePresetDraft | null) => {
        if (!current) return current;
        const sampling = { ...current.sampling };
        if (level) sampling.reasoningEffort = level;
        else delete sampling.reasoningEffort;
        return { ...current, sampling: Object.keys(sampling).length ? sampling : undefined, samplingEdited: true };
      };
      setDraft(patch);
      setPreview(patch);
    };
    return createPortal(<>
      <ReasoningField label="对话思考等级" value={value} model={model} disabled={busy} sampling={roleDraft.sampling}
        hint="仅影响该角色的现场、手机和群聊发言。" onChange={changeLevel} />
      {changed && <div className="config-actions">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => changeLevel(original)}>还原</Button>
        <Button size="sm" variant="primary" busy={busy} disabled={busy || conflict} onClick={() => void saveRolePreset(true)}>保存档位</Button>
      </div>}
      {conflict && <Button size="sm" disabled={busy} onClick={() => void loadAll()}>载入最新配置</Button>}
      {writeError ? <small role="alert" className="config-sheet-error">{writeError}</small>
        : !changed && notice === '已保存对话思考等级' && <small role="status">{notice}</small>}
    </>, modelHost);
  }
  if (!active) return null;
  if (!saved || !draft) {
    return <><header className="config-sec-head"><h2 tabIndex={-1}>预设</h2></header>
      <MediaStateRow label="预设" loading={!readError} error={readError} onRetry={() => setReadAttempt(attempt => attempt + 1)} /></>;
  }

  const systemDetails = resolveSystemPresetDetails(saved.systemDetails);
  const availableTemplates: Array<{ id: string; name: string }> = [
    { id: SYSTEM_DIALOGUE_PRESET_ID, name: '系统原生预设' },
    ...templates.filter(template => !template.isBuiltin || template.id === saved.presetId || template.id === draft.presetId),
  ];
  for (const rolePreset of [saved, draft]) {
    if (!availableTemplates.some(template => template.id === rolePreset.presetId)) {
      availableTemplates.push({ id: rolePreset.presetId, name: `${rolePreset.presetName}（角色副本）` });
    }
  }
  const isCustomTemplate = draft.presetId !== SYSTEM_DIALOGUE_PRESET_ID
    && !templates.some(template => template.id === draft.presetId && template.isBuiltin === true);
  const hasTemplateDefaults = draft.presetSnapshot && (
    draft.presetSnapshot.defaultDialogueMode !== undefined || draft.presetSnapshot.defaultGuardrailsEnabled !== undefined
    || draft.presetSnapshot.defaultStoryAutoContinue !== undefined || draft.presetSnapshot.defaultBuiltinGroups !== undefined
    || draft.presetSnapshot.defaultSampling !== undefined
  );
  const template = draft.presetSnapshot;
  const reasoningProfileForRole = model && reasoningProfile(model);
  const templateLevel = explicitEffort(template?.defaultSampling?.reasoningEffort);
  const roleLevel = explicitEffort(roleDraft?.sampling?.reasoningEffort);
  const templateChanges = [
    template?.defaultDialogueMode !== undefined && template.defaultDialogueMode !== draft.dialogueMode && '对话模式',
    template?.defaultStoryAutoContinue !== undefined && template.defaultStoryAutoContinue !== draft.storyAutoContinue && '空输入续写',
    template?.defaultGuardrailsEnabled !== undefined && template.defaultGuardrailsEnabled !== draft.guardrailsEnabled && '一致性守则',
    ...BUILTIN_SCENE_GROUP_KEYS.filter(key => template?.defaultBuiltinGroups?.[key] &&
      JSON.stringify(template.defaultBuiltinGroups[key]) !== JSON.stringify(draft.builtinGroups[key])).map(key => BUILTIN_SCENE_GROUP_LABELS[key]),
    ...SAMPLING_NUMBERS.filter(({ key }) => template?.defaultSampling?.[key] !== undefined &&
      template.defaultSampling[key] !== roleDraft?.sampling?.[key]).map(({ label, key }) => label + ' → ' + template?.defaultSampling?.[key]),
    !!templateLevel && templateLevel !== roleLevel && '思考等级 → ' + effortLabel(templateLevel),
  ].filter(Boolean);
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
        sampling: applySamplingDefaults(previous.sampling, source.defaultSampling),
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

  const removeTemplateItem = async (item: TemplateItemDraft, index: number) => {
    if (!templateEditor || busy || templateEditor.items.length <= 1) return;
    const token = roleTokenRef.current;
    const ok = await confirm({
      title: '删除预设条目',
      description: `确认删除「${item.title.trim() || `条目 ${index + 1}`}」吗？`,
      confirmLabel: '删除条目',
      cancelLabel: '保留',
      tone: 'danger',
    });
    if (!ok || !mountedRef.current || roleTokenRef.current !== token) return;
    setTemplateEditor(prev => prev ? {
      ...prev,
      items: prev.items.filter(entry => entry.id !== item.id),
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

  const renderInspect = () => {
    if (!inspectTarget) return null;
    if (inspectTarget.kind === 'story_mode' || inspectTarget.kind === 'story_continue') {
      const { promptText, autoContinuePromptText } = systemDetails.storyMode;
      return <div className="config-preset-detail">
        <p>{inspectTarget.kind === 'story_mode'
          ? '以小说式自然段落推进剧情，自动区隔旁白与对白，可与任意预设叠加使用。'
          : '在故事模式下，不输入内容直接发送时会接着上一幕继续书写。'}</p>
        <Disclosure title="查看技术细节">
          <pre className="config-preset-detail-pre">{inspectTarget.kind === 'story_mode' ? promptText : autoContinuePromptText}</pre>
        </Disclosure>
      </div>;
    }
    if (inspectTarget.kind === 'guardrails') {
      return <div className="config-preset-detail">
        <p>控制空间连续、信息差、表达鲜活度、情绪推进与着装边界等一致性守则。</p>
        <Disclosure title="查看技术细节">
          <pre className="config-preset-detail-pre">{systemDetails.guardrails.intro}</pre>
        </Disclosure>
      </div>;
    }
    if (inspectTarget.kind === 'guardrail') {
      const index = Object.keys(GUARDRAIL_LABELS).indexOf(inspectTarget.key);
      return <div className="config-preset-detail">
        <p>{systemDetails.guardrails.rules[index]}</p>
      </div>;
    }
    if (inspectTarget.kind === 'builtin_group') {
      const detail = systemDetails.builtinGroups[inspectTarget.key];
      return <div className="config-preset-detail">
        <p>{detail.summary}</p>
        {(detail.fields.length > 0 || detail.promptSample) && (
          <Disclosure title="查看技术细节">
            <div className="config-preset-detail">
              {detail.fields.length > 0 && (
                <ul className="config-preset-detail-list">
                  {detail.fields.map(fieldText => <li key={fieldText}>{fieldText}</li>)}
                </ul>
              )}
              {detail.promptSample && (
                <pre className="config-preset-detail-pre" data-code="true">{formatJsonSample(detail.promptSample)}</pre>
              )}
            </div>
          </Disclosure>
        )}
      </div>;
    }
    if (inspectTarget.kind !== 'preset_item') return null;
    const { item } = inspectTarget;
    return <div className="config-preset-detail">
      <p>{ITEM_KIND_LABEL[item.kind]}{item.customSchema?.description ? ` · ${item.customSchema.description}` : ''}</p>
      <pre className="config-preset-detail-pre">{item.text}</pre>
      {(item.customSchema || item.captureTags) && (
        <Disclosure title="查看技术细节">
          <dl className="config-preset-detail-kv">
            {item.customSchema && <>
              <div><dt>字段键名</dt><dd><code>{item.customSchema.key}</code></dd></div>
              <div><dt>值格式</dt><dd>{CUSTOM_VALUE_KIND_LABEL[item.customSchema.valueKind]}</dd></div>
              {item.customSchema.description && <div><dt>字段说明</dt><dd>{item.customSchema.description}</dd></div>}
            </>}
            {item.captureTags && <>
              <div><dt>起始标签</dt><dd><code>{item.captureTags.open}</code></dd></div>
              <div><dt>结束标签</dt><dd><code>{item.captureTags.close}</code></dd></div>
            </>}
          </dl>
        </Disclosure>
      )}
    </div>;
  };

  const exitEditor = async () => {
    if (templateDirty && !await confirm({
      title: '放弃预设修改？', description: '模板还没有保存。',
      confirmLabel: '放弃修改', cancelLabel: '继续编辑', tone: 'danger',
    })) return;
    if (!templateEditor?.editingId) setShowItems(false);
    setTemplateEditor(null);
    setShowTplErrors(false);
    setTplError('');
  };
  const cancelRoleEdits = async () => {
    if (await confirm({
      title: '放弃预设改动？', description: '未保存的角色对话预设改动将被放弃。',
      confirmLabel: '放弃修改', tone: 'danger',
    })) discard();
  };
  const footer = document.getElementById('config-leaf-actions');
  const footerNode = templateEditor ? (
    <div className="config-sheet-actions config-role-save-actions">
      <div className="config-sheet-spacer" role={tplError ? 'alert' : undefined}>
        {tplError || (showTplErrors && tplIssues.length > 0 ? FORM_INVALID_HINT : '')}
      </div>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void exitEditor()}>返回预设</Button>
      <Button size="sm" variant="primary" busy={busy} disabled={busy} onClick={() => void saveTemplateForm()}>
        {templateEditor.editingId ? '保存模板' : '创建预设'}
      </Button>
    </div>
  ) : (
    <RoleSaveActions count={dirtyCount} pause={false} busy={busy} invalid={conflict} error={writeError}
      onSave={() => void saveRolePreset()} onCancel={() => void cancelRoleEdits()} />
  );

  const goBack = () => {
    setShowItems(false);
    setSceneOpen(false);
    setPreview(null);
    requestAnimationFrame(() => {
      const list = presetList.current;
      const target = list?.querySelector<HTMLButtonElement>(`[data-preset-id="${CSS.escape(lastOpenedPreset.current)}"]`)
        ?? list?.querySelector('button');
      target?.focus();
    });
  };

  const hasTemplateDefaultsErrors = Boolean(
    showTplErrors && templateEditor && tplIssues.length > 0 && tplIssues.some(issue => issue.field === 'name'),
  );
  const templateDefaultsConfigured = Boolean(
    templateEditor && (
      templateEditor.defaultDialogueMode !== undefined
      || templateEditor.defaultGuardrailsEnabled !== undefined
      || templateEditor.defaultStoryAutoContinue !== undefined
      || templateEditor.defaultBuiltinGroups !== undefined
      || templateEditor.defaultSampling !== undefined
    ),
  );
  const targetRoleLabel = roleName || '此角色';

  return <div className="config-preset-page" {...fileDropProps(chooseSource, busy || dirtyCount > 0)}>
    <header className="config-sec-head">
      <h2 tabIndex={-1}>预设</h2>
      {!showItems && !templateEditor && <>
        <Button size="sm" disabled={busy || dirtyCount > 0} icon="folder" title="选择或拖入文件、文件夹" onClick={() => void chooseSource()}>导入预设</Button>
        <Button size="sm" disabled={busy} onClick={() => {
          if (choosingSource) return;
          setTplError('');
          setShowTplErrors(false);
          setTplTouched(new Set());
          startEditor(createTemplateEditorDraft(null));
          setShowItems(true);
        }}>新建预设</Button>
      </>}
    </header>
    {notice && <p className="config-sheet-note" role={notice === '已保存对话预设' ? undefined : 'status'}>{notice}</p>}
    {(readError || (writeError && !dirtyCount)) && <p className="config-sheet-note" role="alert">{readError || writeError}</p>}
    {templateEditor ? (
      <form className="config-preset-template-form" noValidate onSubmit={event => { event.preventDefault(); void saveTemplateForm(); }}>
        <div className="config-actions config-material-header config-preset-editor-bar">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void exitEditor()}>
            <Icon name="chev-left" size={14} /> 返回预设
          </Button>
          <h3>{templateEditor.editingId ? '编辑全局模板' : '新建全局模板'}</h3>
        </div>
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
        <Disclosure title="高级：模板默认值" defaultOpen={templateDefaultsConfigured && !hasTemplateDefaultsErrors}>
          <div className="config-preset-item-subgrid">
            <Field label="对话模式"><Select disabled={busy} value={templateEditor.defaultDialogueMode ?? ''}
              onChange={event => setTemplateEditor(previous => previous ? { ...previous,
                defaultDialogueMode: (event.target.value || undefined) as TemplateEditorDraft['defaultDialogueMode'],
              } : previous)}>
              <option value="">沿用角色</option><option value="chat">对话</option><option value="story">故事</option>
            </Select></Field>
            {([
              ['defaultGuardrailsEnabled', '一致性守则'],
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
        </Disclosure>
        <MediaGroup title="模板条目">
          <div className="config-preset-items-editor">
            {templateEditor.items.map((item, index) => {
              const techOpen = openTechItems.has(item.id)
                || (item.kind === 'custom_scene' && !item.customKey.trim())
                || (item.kind === 'tag_capture' && (!item.captureOpen.trim() || !item.captureClose.trim()));
              const setTechOpen = (nextOpen: boolean) => {
                setOpenTechItems(prev => {
                  const next = new Set(prev);
                  if (nextOpen) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                });
              };
              return (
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
                        <option value="custom_scene">自定义场景记录（高级）</option>
                        <option value="tag_capture">隐藏标签抓取（高级）</option>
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
                    <Disclosure title="高级：自定义字段配置" open={techOpen} onOpenChange={setTechOpen}>
                      <div className="config-preset-item-subgrid">
                        <Field label="字段英文标识" hint="用于记录的内部名称，例如 level、hp、inventory" error={tplFieldError(`item:${item.id}:customKey`)}>
                          <Input
                            value={item.customKey}
                            maxLength={80}
                            disabled={busy}
                            onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:customKey`))}
                            onChange={event => updateTemplateItem(item.id, { customKey: event.target.value })}
                          />
                        </Field>
                        <Field label="记录格式">
                          <Select
                            value={item.customValueKind}
                            disabled={busy}
                            onChange={event => updateTemplateItem(item.id, { customValueKind: event.target.value as 'text' | 'kv' | 'list' })}
                          >
                            <option value="text">单行/短文本</option>
                            <option value="kv">键值对</option>
                            <option value="list">列表清单</option>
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
                    </Disclosure>
                  )}
                  {item.kind === 'tag_capture' && (
                    <Disclosure title="高级：标签抓取规则" open={techOpen} onOpenChange={setTechOpen}>
                      <div className="config-preset-item-subgrid">
                        <Field label="开始标记" hint="如 <thought>" error={tplFieldError(`item:${item.id}:captureOpen`)}>
                          <Input
                            value={item.captureOpen}
                            maxLength={64}
                            disabled={busy}
                            onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:captureOpen`))}
                            onChange={event => updateTemplateItem(item.id, { captureOpen: event.target.value })}
                          />
                        </Field>
                        <Field label="结束标记" hint="如 </thought>" error={tplFieldError(`item:${item.id}:captureClose`)}>
                          <Input
                            value={item.captureClose}
                            maxLength={64}
                            disabled={busy}
                            onBlur={() => setTplTouched(prev => new Set(prev).add(`item:${item.id}:captureClose`))}
                            onChange={event => updateTemplateItem(item.id, { captureClose: event.target.value })}
                          />
                        </Field>
                      </div>
                    </Disclosure>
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
                      <Switch
                        label="默认启用"
                        hideValue
                        checked={item.enabled}
                        disabled={busy}
                        onCheckedChange={enabled => updateTemplateItem(item.id, { enabled, showInDialogue: isScenePresetItem(item.kind) })}
                      />
                    </div>
                    <div className="config-preset-item-order">
                      <Button size="sm" variant="ghost" disabled={busy || index === 0} onClick={() => moveTemplateItem(index, -1)}>上移</Button>
                      <Button size="sm" variant="ghost" disabled={busy || index === templateEditor.items.length - 1} onClick={() => moveTemplateItem(index, 1)}>下移</Button>
                      <Button size="sm" variant="danger" disabled={busy || templateEditor.items.length <= 1} onClick={() => void removeTemplateItem(item, index)}>删除</Button>
                    </div>
                  </div>
                </fieldset>
              );
            })}
            <div className="config-actions">
              <Button size="sm" disabled={busy} onClick={() => setTemplateEditor(prev => prev ? { ...prev, items: [...prev.items, createEmptyTemplateItem('prompt')] } : prev)}>
                <Icon name="plus" size={14} /> 添加普通提示词
              </Button>
              <Button size="sm" disabled={busy} onClick={() => setTemplateEditor(prev => prev ? { ...prev, items: [...prev.items, createEmptyTemplateItem('custom_scene')] } : prev)}>
                <Icon name="plus" size={14} /> 添加自定义场景记录
              </Button>
              <Button size="sm" disabled={busy} onClick={() => setTemplateEditor(prev => prev ? { ...prev, items: [...prev.items, createEmptyTemplateItem('tag_capture')] } : prev)}>
                <Icon name="plus" size={14} /> 添加隐藏标签抓取
              </Button>
            </div>
          </div>
        </MediaGroup>
      </form>
    ) : !showItems ? (
      <>
        <ul ref={presetList} className="config-material-list" aria-label="预设列表">
          {availableTemplates.map(template => <li key={template.id}>
            <ControlButton className="config-material-row-trigger" aria-current={template.id === saved.presetId || undefined} data-preset-id={template.id} disabled={busy}
              onClick={() => void selectTemplate(template.id)}>
              <strong>{template.name}</strong>
              {template.id === saved.presetId && <small>当前使用</small>}
              {template.id === roleDraft?.presetId && template.id !== saved.presetId && <small>待保存</small>}
              <Icon name="chev-right" size={16} />
            </ControlButton>
          </li>)}
        </ul>
      </>
    ) : (
      <div className="config-preset-items">
        <div className="config-actions config-material-header">
          <Button size="sm" variant="ghost" disabled={busy} onClick={goBack}><Icon name="chev-left" size={14} /> 返回预设列表</Button>
          <h3 ref={itemsHeading} tabIndex={-1}>{draft.presetName}</h3>
          <DropdownMenu label="管理全局模板" items={[
            { id: 'copy', label: '复制模板', disabled: busy, onSelect: () => void duplicateCurrentTemplate() },
            ...(isCustomTemplate ? [
              { id: 'edit', label: '编辑模板', disabled: busy, onSelect: () => void openEditTemplate() },
              { id: 'delete', label: '删除模板', disabled: busy, onSelect: () => void deleteSelectedTemplate() },
            ] : []),
          ]} />
        </div>
        {preview && (
          <div className="config-preset-preview-banner" role="status">
            <span>正在预览模板（只读），如需编辑请先点「用于{targetRoleLabel}」。</span>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => {
              setDraft(preview);
              setPreview(null);
              setNotice('已切换草稿，点击底部保存后生效。');
            }}>用于{targetRoleLabel}</Button>
          </div>
        )}
        {saved.migratedFromMixedWindows && <p className="config-sheet-note" role="status">已合并该角色原多个对话窗口的配置，保存后消除本提示。</p>}
        {saved.templateUpdateAvailable && saved.presetId === draft.presetId && (
          <div className="config-preset-sync-banner" role="status">
            <span>全局模板已更新至 v{saved.latestTemplateVersion}（当前副本 v{saved.templateVersion}）。</span>
            <Button size="sm" disabled={busy || dirtyCount > 0} onClick={() => void syncRolePreset()}>同步模板更新</Button>
          </div>
        )}
        {saved.latestTemplateDeleted && saved.presetId === draft.presetId &&
          <p className="config-sheet-note" role="status">原全局模板已删除，当前角色继续使用已保存副本。</p>}
        {conflict && <Button size="sm" disabled={busy} onClick={() => void loadAll()}>载入最新配置</Button>}
        {hasTemplateDefaults && <div className="config-template-review">
          <span>模板思考等级 · {templateLevel ? effortLabel(templateLevel) : '未指定'}　角色当前 · {effortLabel(roleLevel)}</span>
          <span>{templateChanges.length ? '将修改' + templateChanges.join('、') : '已指定的设置与角色一致。'}</span>
          {templateLevel && !reasoningProfileForRole?.levels.includes(templateLevel) &&
            <span>当前对话模型无法使用模板档位。应用后会保留此偏好，暂不发送。</span>}
          {!preview && <Button size="sm" disabled={busy} onClick={applyDefaults}>应用模板默认值</Button>}
        </div>}
        <section className="config-material-group">
          <h4>回复方式与篇幅</h4>
          <PresetToggleRow title={systemDetails.storyMode.title} switchLabel="故事模式"
            checked={draft.dialogueMode === 'story'} disabled={!!preview || busy}
            onInspect={trigger => openInspect(systemDetails.storyMode.title, { kind: 'story_mode' }, trigger)}
            onToggle={enabled => setDraft(prev => {
              if (!prev) return prev;
              const nextGroups = prev.builtinGroupsFollowMode
                ? Object.fromEntries(BUILTIN_SCENE_GROUP_KEYS.map(key => [key, { enabled, showInDialogue: enabled }])) as RolePresetDraft['builtinGroups']
                : prev.builtinGroups;
              return { ...prev, dialogueMode: enabled ? 'story' : 'chat', storyAutoContinue: enabled && prev.storyAutoContinue, builtinGroups: nextGroups };
            })}
          />
          <PresetToggleRow title="留空发送时续写" switchLabel="留空发送时续写"
            checked={draft.storyAutoContinue} disabled={!!preview || busy || draft.dialogueMode !== 'story'}
            onInspect={trigger => openInspect('留空发送时续写', { kind: 'story_continue' }, trigger)}
            onToggle={storyAutoContinue => setDraft(prev => prev ? { ...prev, storyAutoContinue } : prev)}
          />
          <div className="config-preset-item-subgrid config-preset-pacing-row">
            <Field label="回复篇幅">
              <Select value={draft.replyPacing ?? 'auto'} disabled={!!preview || busy}
                onChange={event => {
                  const replyPacing = event.target.value as ReplyPacing;
                  setDraft(previous => previous ? { ...previous, replyPacing } : previous);
                }}>
                <option value="auto">自动（角色卡优先）</option><option value="concise">简短</option>
                <option value="balanced">适中</option><option value="rich">丰富</option>
              </Select>
            </Field>
            <div className="config-preset-effort">
              <span>对话思考等级 · {effortLabel(roleLevel)}{roleLevel && !reasoningProfileForRole?.levels.includes(roleLevel) ? '（暂不生效）' : ''}</span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onOpenModel}>去模型设置</Button>
            </div>
          </div>
        </section>
        <RestoreRoleVoiceButton hasWriting={!!draft.writing} preview={!!preview} busy={busy} conflict={conflict}
          onRestore={() => {
            setDraft(previous => previous && restoreRoleVoice(previous));
            setNotice('已恢复角色原声，保存后生效。');
          }} />
        <WritingPicker roleId={roleId} value={draft.writing} disabled={!!preview || busy} mode="scene"
          onChange={writing => setDraft(prev => prev ? { ...prev, writing } : prev)} />
        {draft.presetSnapshot && <section className="config-material-group">
          <h4>自定义条目开关</h4>
          {draft.presetSnapshot.items.map(item => <PresetToggleRow
            key={item.id}
            title={item.title}
            switchLabel={item.title}
            checked={effectivePresetItemFlags(draft, item).enabled}
            disabled={!!preview || busy}
            onInspect={trigger => openInspect(item.title, { kind: 'preset_item', item }, trigger)}
            onToggle={enabled => setDraft(prev => prev
              ? setPresetItemFlags(prev, item, { enabled, showInDialogue: isScenePresetItem(item.kind) && enabled })
              : prev)}
          />)}
        </section>}
        <Disclosure title="一致性守则">
          <PresetToggleRow title="启用一致性守则" switchLabel="启用一致性守则"
            checked={draft.guardrailsEnabled} disabled={!!preview || busy}
            onInspect={trigger => openInspect('一致性守则', { kind: 'guardrails' }, trigger)}
            onToggle={guardrailsEnabled => setDraft(prev => prev ? { ...prev, guardrailsEnabled } : prev)}
          />
          {(Object.keys(GUARDRAIL_LABELS) as Array<keyof GuardrailRules>).map(key => <PresetToggleRow key={key}
            title={GUARDRAIL_LABELS[key]} switchLabel={GUARDRAIL_LABELS[key]}
            checked={(draft.guardrailRules ?? DEFAULT_GUARDRAIL_RULES)[key]}
            disabled={!!preview || busy || !draft.guardrailsEnabled}
            onInspect={trigger => openInspect(GUARDRAIL_LABELS[key], { kind: 'guardrail', key }, trigger)}
            onToggle={next => setDraft(prev => prev ? {
              ...prev, guardrailRules: { ...(prev.guardrailRules ?? DEFAULT_GUARDRAIL_RULES), [key]: next },
            } : prev)}
          />)}
        </Disclosure>
        <div ref={sceneGroup}>
          <Disclosure title="场景记录" open={sceneOpen} onOpenChange={setSceneOpen}>
            {BUILTIN_SCENE_GROUP_KEYS.map(key => {
              const label = BUILTIN_SCENE_GROUP_LABELS[key];
              return <PresetToggleRow key={key} title={label} switchLabel={'启用 ' + label}
                checked={draft.builtinGroups[key].enabled} disabled={!!preview || busy}
                onInspect={trigger => openInspect(label, { kind: 'builtin_group', key }, trigger)}
                onToggle={enabled => setDraft(prev => prev ? updateBuiltinGroupSetting(prev, key, { enabled, showInDialogue: enabled }) : prev)}
              />;
            })}
          </Disclosure>
        </div>
        <Disclosure title="高级参数（模型采样）">
          <p className="config-sheet-note">留空则沿用所选模型服务的默认设置。</p>
          <SamplingFields showReasoning={false} value={draft.sampling} disabled={!!preview || busy}
            onChange={sampling => setDraft(previous => previous ? { ...previous, sampling, samplingEdited: true } : previous)} />
        </Disclosure>
      </div>
    )}
    {footer && ((dirtyCount > 0 && !preview) || templateEditor) && createPortal(footerNode, footer)}
    <Sheet idPrefix="dialogue-preset-detail" enabled={active} footer={null}>
      <div className="config-preset-detail-content">{renderInspect()}</div>
    </Sheet>
    {importSource !== null && <RoleModuleImportModal key={roleId} entry="presets" initialSource={importSource}
      role={{ roleId, displayName: roleName ?? '' }} onClose={closeImport}
      confirmWrite={action => guardWrite(action, '导入预设', false)}
      onImported={async () => { await loadAll(); setNotice('已导入预设'); }}/>}
  </div>;
}
