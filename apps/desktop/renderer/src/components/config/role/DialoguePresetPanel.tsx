import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../../api';
import { errorText } from '../../../lib/error-text';
import {
  Button,
  ControlButton,
  Disclosure,
  Field,
  Icon,
  Input,
  Select,
  Switch,
  Textarea,
  useConfirm,
} from '../../../ui';
import type {
  DialoguePresetItemKind,
  DialoguePresetSummary,
  DialoguePresetsListResponse,
  ImportedDialoguePreset,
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
  effectivePresetItemFlags,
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

const BUILTIN_GROUP_HINTS: Record<string, string> = {
  user_locked: '模型始终只读；停用时暂停向提示词注入锁定规则与主角外观。',
};

const ITEM_KIND_LABEL: Record<DialoguePresetItemKind, string> = {
  prompt: '普通提示词',
  custom_scene: '自定义场景字段',
  tag_capture: '起止标签抓取',
};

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
  const [importedSkipped, setImportedSkipped] = useState<Array<{ title: string; reason: string }>>([]);
  const [templateEditor, setTemplateEditor] = useState<TemplateEditorDraft | null>(null);
  const [showTplErrors, setShowTplErrors] = useState(false);
  const [tplTouched, setTplTouched] = useState<Set<string>>(() => new Set());
  const [tplError, setTplError] = useState('');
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

  const selectTemplate = async (nextId: string) => {
    if (!draft || busy) return;
    setWriteError('');
    setNotice('');
    if (nextId === SYSTEM_DIALOGUE_PRESET_ID) {
      setDraft(prev => prev ? {
        ...prev,
        presetId: SYSTEM_DIALOGUE_PRESET_ID,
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
          sceneItemCount: imported.items.filter(item => item.kind !== 'prompt').length,
          templateVersion: imported.templateVersion,
          updatedAt: imported.updatedAt,
        },
        ...prev.filter(item => item.id !== imported.id),
      ]);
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
        setWriteError('原全局预设模板已删除；可先「复制」后再编辑新模板。');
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
        sceneItemCount: copy.items.filter(item => item.kind !== 'prompt').length,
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
          sceneItemCount: savedTpl.items.filter(item => item.kind !== 'prompt').length,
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
      setNotice(`全局模板「${savedTpl.name}」已保存，请确认下方角色预设开关并点击保存。`);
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

  const enabledGroupsCount = BUILTIN_SCENE_GROUP_KEYS.filter(key => saved.builtinGroups[key].enabled).length;
  const customEnabledCount = saved.presetSnapshot
    ? saved.presetSnapshot.items.filter(item => {
        const ov = saved.itemOverrides.find(o => o.presetId === saved.presetId && o.itemId === item.id);
        return ov?.enabled ?? item.enabled;
      }).length
    : 0;
  const availableTemplates =
    draft.presetId !== SYSTEM_DIALOGUE_PRESET_ID && !templates.some(item => item.id === draft.presetId)
      ? [{ id: draft.presetId, name: `${draft.presetName}（当前副本）` }, ...templates]
      : templates;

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
        saved.dialogueMode === 'story' ? '故事模式' : '普通对话',
        `内置场景 ${enabledGroupsCount} / 7`,
        ...(saved.presetSnapshot ? [`预设条目 ${customEnabledCount} / ${saved.presetSnapshot.items.length}`] : []),
        saved.guardrailsEnabled ? '4 条守则开启' : '4 条守则关闭',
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
                            showInDialogue: nextKind === 'prompt' ? false : true,
                          });
                        }}
                      >
                        <option value="prompt">普通提示词（直聊注入 Layer 2）</option>
                        <option value="custom_scene">自定义结构化场景（经 [[nd:scene]].custom 更新）</option>
                        <option value="tag_capture">起止标签抓取（&lt;tag&gt;...&lt;/tag&gt; 流式抓取）</option>
                      </Select>
                    </Field>
                  </div>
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
                    <Switch label="默认启用" checked={item.enabled} disabled={busy} onCheckedChange={enabled => updateTemplateItem(item.id, { enabled })} />
                    {item.kind !== 'prompt' && (
                      <Switch label="默认在对话页显示" checked={item.showInDialogue} disabled={busy} onCheckedChange={showInDialogue => updateTemplateItem(item.id, { showInDialogue })} />
                    )}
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
              已将该角色原多个对话窗口的配置收口为当前统一角色预设，保存后将清除本提示。
            </p>
          )}
          {saved.templateUpdateAvailable && saved.presetId === draft.presetId && (
            <div className="config-preset-sync-banner" role="status">
              <span>全局模板已更新至 v{saved.latestTemplateVersion}，当前角色仍在使用旧快照（v{saved.templateVersion}）。</span>
              <Button size="sm" disabled={busy || dirtyCount > 0} onClick={() => void syncRolePreset()}>
                同步模板更新
              </Button>
            </div>
          )}
          {saved.latestTemplateDeleted && saved.presetId === draft.presetId && (
            <p className="config-sheet-note" role="status">
              原全局预设模板已删除，当前角色继续独立使用已保存的本地副本。
            </p>
          )}
          {notice && <p className="config-sheet-note" role="status">{notice}</p>}
          {conflict && (
            <div className="config-actions">
              <Button size="sm" disabled={busy} onClick={() => void loadAll()}>载入最新配置</Button>
            </div>
          )}

          <MediaGroup title="预设模板">
            <Field label="当前角色使用预设" hint="选定全局模板后会在本角色内保存独立副本；删除或修改全局模板不会破坏当前角色已有配置。">
              <Select
                value={draft.presetId}
                disabled={busy}
                onChange={event => void selectTemplate(event.target.value)}
              >
                <option value={SYSTEM_DIALOGUE_PRESET_ID}>系统原生预设（内置）</option>
                {availableTemplates.map(tpl => (
                  <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
                ))}
              </Select>
            </Field>
            <div className="config-actions">
              <Button size="sm" busy={importing} disabled={busy} onClick={() => fileInput.current?.click()}>导入 JSON</Button>
              <Button size="sm" disabled={busy} onClick={() => { setTplError(''); setShowTplErrors(false); setTplTouched(new Set()); setTemplateEditor(createTemplateEditorDraft(null)); }}>新建模板</Button>
              <Button size="sm" disabled={busy || draft.presetId === SYSTEM_DIALOGUE_PRESET_ID} onClick={() => void openEditTemplate()}>编辑模板</Button>
              <Button size="sm" disabled={busy} onClick={() => void duplicateCurrentTemplate()}>复制模板</Button>
              <Button size="sm" variant="danger" disabled={busy || draft.presetId === SYSTEM_DIALOGUE_PRESET_ID} onClick={() => void deleteSelectedTemplate()}>删除模板</Button>
            </div>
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
              <Disclosure title={`导入时跳过了 ${importedSkipped.length} 条仅酒馆适用的项`}>
                <ul className="config-preset-skip-list">
                  {importedSkipped.map((item, idx) => (
                    <li key={`${idx}:${item.title}`}>{item.title}：{item.reason}</li>
                  ))}
                </ul>
              </Disclosure>
            )}
          </MediaGroup>

          <MediaGroup title="系统能力">
            <Switch
              label="故事模式"
              checked={draft.dialogueMode === 'story'}
              disabled={busy}
              onCheckedChange={enabled => setDraft(prev => {
                if (!prev) return prev;
                const dialogueMode = enabled ? 'story' : 'chat';
                const nextGroups = prev.builtinGroupsFollowMode
                  ? Object.fromEntries(
                      BUILTIN_SCENE_GROUP_KEYS.map(key => [key, { ...prev.builtinGroups[key], enabled }]),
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
            <p className="config-sheet-note">开启后以小说式叙述推进情节，并与所选预设自由叠加。</p>
            {draft.dialogueMode === 'story' && (
              <Switch
                label="输入为空时可推进故事"
                checked={draft.storyAutoContinue}
                disabled={busy}
                onCheckedChange={storyAutoContinue => setDraft(prev => prev ? { ...prev, storyAutoContinue } : prev)}
              />
            )}
            <Switch
              label="内置 4 条一致性守则"
              checked={draft.guardrailsEnabled}
              disabled={busy}
              onCheckedChange={guardrailsEnabled => setDraft(prev => prev ? { ...prev, guardrailsEnabled } : prev)}
            />
            <p className="config-sheet-note">当至少启用 1 项场景分组或扩展场景字段时，向提示词注入空间连贯、反全知、去复读与推进感约束。</p>
          </MediaGroup>

          <MediaGroup title="内置场景分组">
            <p className="config-sheet-note">每个角色可独立开关 7 个系统场景分组，决定模型是否读取/更新以及是否在对话页情景窗口显示。</p>
            <div className="config-preset-group-list">
              {BUILTIN_SCENE_GROUP_KEYS.map(key => {
                const setting = draft.builtinGroups[key];
                const label = BUILTIN_SCENE_GROUP_LABELS[key];
                return (
                  <div key={key} className="config-preset-group-row">
                    <div className="config-preset-group-info">
                      <strong>{label}</strong>
                      {BUILTIN_GROUP_HINTS[key] && <small>{BUILTIN_GROUP_HINTS[key]}</small>}
                    </div>
                    <div className="config-preset-group-switches">
                      <Switch
                        label="启用"
                        checked={setting.enabled}
                        disabled={busy}
                        onCheckedChange={enabled => setDraft(prev => prev ? updateBuiltinGroupSetting(prev, key, { enabled }) : prev)}
                      />
                      <Switch
                        label="对话页显示"
                        checked={setting.showInDialogue}
                        disabled={busy || !setting.enabled}
                        onCheckedChange={showInDialogue => setDraft(prev => prev ? updateBuiltinGroupSetting(prev, key, { showInDialogue }) : prev)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </MediaGroup>

          {draft.presetId !== SYSTEM_DIALOGUE_PRESET_ID && draft.presetSnapshot && (
            <MediaGroup title="预设条目">
              <div className="config-preset-group-list">
                {draft.presetSnapshot.items.map(item => {
                  const flags = effectivePresetItemFlags(draft, item);
                  return (
                    <Disclosure
                      key={item.id}
                      title={`${item.title} · ${ITEM_KIND_LABEL[item.kind]}`}
                      action={
                        <Switch
                          label={`启用 ${item.title}`}
                          className="dialogue-preset-switch"
                          checked={flags.enabled}
                          disabled={busy}
                          onCheckedChange={enabled => setDraft(prev => prev ? setPresetItemFlags(prev, item, { enabled }) : prev)}
                        />
                      }
                    >
                      <p className="dialogue-preset-text">{item.text}</p>
                      {item.customSchema && (
                        <p className="config-sheet-note">字段：{item.customSchema.key}（{item.customSchema.valueKind}）</p>
                      )}
                      {item.captureTags && (
                        <p className="config-sheet-note">抓取标签：{item.captureTags.open} ... {item.captureTags.close}</p>
                      )}
                      {item.kind !== 'prompt' && (
                        <Switch
                          label="在对话页情景中显示"
                          checked={flags.showInDialogue}
                          disabled={busy || !flags.enabled}
                          onCheckedChange={showInDialogue => setDraft(prev => prev ? setPresetItemFlags(prev, item, { showInDialogue }) : prev)}
                        />
                      )}
                    </Disclosure>
                  );
                })}
              </div>
            </MediaGroup>
          )}
        </>
      )}
    </SheetHost>
  </>;
}
