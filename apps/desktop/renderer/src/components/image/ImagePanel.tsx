import { Disclosure, Field, Select, useConfirm } from '../../ui';
import { errorText } from '../../lib/error-text';
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type SetStateAction } from 'react';
import { api, ApiError } from '../../api';
import type { Outfit } from '../../types';
import { announceLive } from '../../ui/live-announcer';
import type { ConfigDraftState } from '../config-draft';
import { MediaGroup, MediaRow, MediaSheet, MediaStateRow, RoleSaveActions, type MediaSummaryStatus } from '../config/MediaSheet';
import { useSheet } from '../config/sheet/sheet-context';
import {
  createImageForm,
  describeImageFailure,
  imageFieldErrors,
  imageServiceSnapshotKey,
  savedImageModelOf,
  syncImageFormServices,
  toImagePayload,
  toSceneImagePreviewPayload,
  validateImageForm,
  withOutfitPrompt,
  type ImageForm,
  type ImagePreview,
  type ImageSettingsViewPayload,
} from '../../image-config';
import { ImageParametersSection } from './ImageParametersSection';
import { ImagePreviewSection } from './ImagePreviewSection';
import { ImagePromptSettings } from './ImagePromptSettings';
import { ImageServiceSection, type ServiceItem } from './ImageServiceSection';
import { imageServiceCacheKey } from './image-cache';
import { useImageProbe } from './use-image-probe';

type Props = {
  roleId: string;
  active?: boolean;
  serviceRefreshVersion?: number;
  createdServiceId?: string;
  onServiceSelected?: () => void;
  focusOutfitId?: string;
  serviceEpochs?: Record<string, number>;
  outfitRefreshVersion?: number;
  onOpenImageSettings?: (target?: { serviceId?: string; createNew?: boolean }) => void;
  onChanged?: () => void;
  onDraftStateChange?: (state: ConfigDraftState) => void;
  onSummaryStatus?: (status: MediaSummaryStatus) => void;
  guardWrite?: <T>(action: () => Promise<T>, verb?: string, announceSuccess?: boolean) => Promise<T>;
  guardDelete?: <T>(action: () => Promise<T>, verb?: string) => Promise<T>;
  pausedWrite?: boolean;
};

interface AnchorPromptResponse {
  target: 'base' | 'outfit' | 'style' | 'base-style' | 'appearance';
  style?: string;
  outfitId: string | null;
  prompt: string;
  source: {
    kind: 'uploaded' | 'outfit_asset';
    fileName: string;
    outfitId: string | null;
    outfitName: string | null;
  };
}

interface TaggedPreview {
  serviceId: string;
  snapshotKey: string;
  sequence: number;
  result: ImagePreview;
}

type NoticeKind = '' | 'anchor' | 'preview' | 'save';

const DEFAULT_PREVIEW_PROMPT = '半身肖像，柔和自然光，背景简洁，细节清晰';

/** DL-205：字段所属的纸笺分组与表单顺序，用于提交时展开并聚焦首错。 */
const FIELD_GROUP: Record<string, string> = {
  serviceId: '服务', workflow: '服务', modelPath: '服务',
  basePrompt: '提示词', negativePrompt: '提示词',
  width: '参数', height: '参数', steps: '参数', cfg: '参数',
  sampler: '参数', scheduler: '参数', seed: '参数', autoCooldownMinutes: '参数',
};
const FIELD_ORDER = ['serviceId', 'workflow', 'modelPath', 'basePrompt', 'negativePrompt',
  'width', 'height', 'steps', 'cfg', 'sampler', 'scheduler', 'seed', 'autoCooldownMinutes'];

function failureText(reason: unknown): string {
  if (reason instanceof ApiError) return describeImageFailure(reason.code, errorText(reason));
  return errorText(reason);
}

function outfitPromptConflict(reason: unknown): { outfitId: string; currentPrompt: string | null } | null {
  if (!(reason instanceof ApiError) || reason.code !== 'OUTFIT_PROMPT_CHANGED' ||
      reason.details === null || typeof reason.details !== 'object') return null;
  const { outfitId, currentPrompt } = reason.details as Record<string, unknown>;
  return typeof outfitId === 'string' && (currentPrompt === null || typeof currentPrompt === 'string')
    ? { outfitId, currentPrompt } : null;
}

export function ImagePanel({
  roleId,
  active = true,
  serviceRefreshVersion = 0,
  createdServiceId, onServiceSelected, focusOutfitId,
  serviceEpochs = {},
  outfitRefreshVersion = 0,
  onOpenImageSettings,
  onChanged,
  onDraftStateChange,
  onSummaryStatus,
  guardWrite = action => action(),
  guardDelete,
  pausedWrite = false,
}: Props) {
  const { sheet, open: openSheet, closeNow } = useSheet();
  const editing = active && sheet?.id === 'media:image';
  const [view, setView] = useState<ImageSettingsViewPayload | null>(null);
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [outfits, setOutfits] = useState<Outfit[]>([]);
  const [{ form, savedForm }, setForms] = useState<{ form: ImageForm; savedForm: ImageForm | null }>(
    () => ({ form: createImageForm(null), savedForm: null }),
  );
  const setForm = useCallback((update: SetStateAction<ImageForm>) => {
    setForms(previous => {
      const next = typeof update === 'function' ? update(previous.form) : update;
      return next === previous.form ? previous : { ...previous, form: next };
    });
  }, []);
  const draftStateRef = useRef<ConfigDraftState>({ dirty: false, busy: false, discard: () => {} });
  const draftCallback = useRef(onDraftStateChange);
  draftCallback.current = onDraftStateChange;
  const [preview, setPreview] = useState<TaggedPreview | null>(null);
  const [previewPrompt, setPreviewPrompt] = useState(DEFAULT_PREVIEW_PROMPT);
  const [previewOutfitId, setPreviewOutfitId] = useState('');
  const [loading, setLoading] = useState(true);
  const [readRetry, setReadRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewStage, setPreviewStage] = useState('');
  const [previewLayer, setPreviewLayer] = useState<'background' | 'full_scene'>('full_scene');
  const [previewElapsed, setPreviewElapsed] = useState(0);
  const confirmArt = useConfirm();
  const [anchorBusyKey, setAnchorBusyKey] = useState('');
  const [anchorNotes, setAnchorNotes] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [noticeKind, setNoticeKind] = useState<NoticeKind>('');
  const [error, setError] = useState('');
  // DL-205：显式提交后才在字段内标错，修正后即时消失。
  const [showFieldErrors, setShowFieldErrors] = useState(false);

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const pendingUploadRef = useRef<{ target: 'base' | 'outfit' | 'style'; outfitId?: string } | null>(null);

  // 角色切换与草稿变更令牌：晚到的试生图与提示词生成响应不写回过时草稿或其他角色。
  const roleToken = useRef(0);
  const previewSeq = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const anchorSeq = useRef(0);
  const anchorAbortRef = useRef<AbortController | null>(null);
  const lastRole = useRef(roleId);
  if (lastRole.current !== roleId) {
    lastRole.current = roleId;
    roleToken.current += 1;
    previewSeq.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    anchorSeq.current += 1;
    anchorAbortRef.current?.abort();
    anchorAbortRef.current = null;
  }
  const mounted = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = editing;
  const servicesRef = useRef(services);
  servicesRef.current = services;
  const serviceEpochsRef = useRef(serviceEpochs);
  serviceEpochsRef.current = serviceEpochs;
  const formRef = useRef(form);
  formRef.current = form;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const previewOutfitRef = useRef(previewOutfitId);
  previewOutfitRef.current = previewOutfitId;
  const noticeKindRef = useRef(noticeKind);
  noticeKindRef.current = noticeKind;
  const serviceSyncSeq = useRef(0);
  const syncedState = useRef<{ roleId: string; version: number; active: boolean } | null>(null);
  const initialOutfitSync = useRef(true);
  const isStale = (token: number) => !mounted.current || roleToken.current !== token;

  const selectedService = services.find(service => service.serviceId === form.serviceId);
  // DL-205：保存前按字段拆分校验结果；有效字段修正后即时清除错误。
  const fieldIssues = validateImageForm(form);
  const fieldErrors = imageFieldErrors(fieldIssues);
  const fieldInvalid = fieldIssues.length > 0;
  const fieldError = (field: string) => showFieldErrors ? fieldErrors[field] : undefined;
  const revealFirstIssue = () => {
    setShowFieldErrors(true);
    setError('');
    const firstField = FIELD_ORDER.find(field => fieldErrors[field] !== undefined) ?? fieldIssues[0]?.field;
    // 冷却时间只在开启自动生成时渲染；字段不可见时改在页脚就近说明原因。
    const rendered = firstField !== 'autoCooldownMinutes' || form.autoGenerateEnabled;
    const group = firstField && rendered ? FIELD_GROUP[firstField] : undefined;
    // 无法归到当前面板输入项时就近说明，避免只剩通用汇总。
    if (firstField && group === undefined) {
      setShowFieldErrors(false);
      setError(fieldErrors[firstField] ?? '');
      return;
    }
    // 首错不在当前紧凑分组时展开完整表单，保证能聚焦到对应输入项。
    if (sheet?.id === 'media:image' && sheet.shape === 'compact' && sheet.group !== group) {
      openSheet({ id: 'media:image', title: group ? `生图 · ${group}` : '编辑生图', shape: 'full' });
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
    }));
  };
  // 修正后即时解除；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!fieldInvalid) setShowFieldErrors(false); }, [fieldInvalid]);
  const probeCacheKey =
    selectedService && selectedService.enabled
      ? imageServiceCacheKey(selectedService)
      : '';
  const imageProbe = useImageProbe(probeCacheKey, {
    shared: probeCacheKey !== '',
    onBeforeProbe: () => setError(''),
  });

  useEffect(() => { if (editing && imageProbe.notice?.source === 'test') announceLive(imageProbe.notice.text); }, [editing, imageProbe.notice]);

  const snapshotKeyFor = (serviceId: string, list: ServiceItem[] = servicesRef.current): string => {
    const matched = list.find(item => item.serviceId === serviceId);
    if (!matched) return '';
    return imageServiceSnapshotKey(matched, serviceEpochsRef.current[serviceId] ?? 0);
  };

  const invalidatePreview = (clearResult: boolean) => {
    previewSeq.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewBusy(false);
    setPreviewError('');
    if (clearResult) {
      setPreview(null);
      if (noticeKindRef.current === 'preview') { setNotice(''); setNoticeKind(''); }
    }
  };

  const invalidateAnchor = (clearNotes: boolean) => {
    anchorSeq.current += 1;
    anchorAbortRef.current?.abort();
    anchorAbortRef.current = null;
    setAnchorBusyKey('');
    if (clearNotes) {
      setAnchorNotes({});
      if (noticeKindRef.current === 'anchor') { setNotice(''); setNoticeKind(''); }
    }
  };

  useEffect(() => {
    draftStateRef.current = {
      dirty: savedForm !== null && JSON.stringify(form) !== JSON.stringify(savedForm),
      busy: busy || imageProbe.listBusy || imageProbe.testBusy || previewBusy || anchorBusyKey !== '',
      discard: () => {
        imageProbe.clearLog();
        invalidatePreview(true);
        invalidateAnchor(true);
        if (savedForm) setForm(savedForm);
        setError(''); setNotice(''); setNoticeKind('');
        setShowFieldErrors(false);
      },
    };
    draftCallback.current?.(draftStateRef.current);
    // imageProbe.clearLog 是稳定回调，无需触发额外草稿上报。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, savedForm, busy, imageProbe.listBusy, imageProbe.testBusy, previewBusy, anchorBusyKey]);

  useEffect(() => {
    if (!editing) {
      imageProbe.reset();
      invalidatePreview(false);
      invalidateAnchor(false);
    }
  }, [editing, imageProbe.reset]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      previewAbortRef.current?.abort();
      anchorAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!previewBusy) {
      setPreviewElapsed(0);
      return;
    }
    setPreviewElapsed(0);
    const timer = window.setInterval(() => setPreviewElapsed(seconds => seconds + 1), 1000);
    return () => window.clearInterval(timer);
  }, [previewBusy]);

  useEffect(() => {
    let activeLoad = true;
    const token = roleToken.current;
    const syncSeq = ++serviceSyncSeq.current;
    syncedState.current = { roleId, version: serviceRefreshVersion, active };
    imageProbe.clearLog();
    invalidatePreview(true);
    invalidateAnchor(true);
    setLoading(true); setError(''); setNotice(''); setNoticeKind(''); setView(null);
    setShowFieldErrors(false);
    setForms({ form: createImageForm(null), savedForm: null });
    if (!roleId) { setLoading(false); return; }
    Promise.all([
      api<ImageSettingsViewPayload>(`/v1/roles/${encodeURIComponent(roleId)}/scene-image`),
      api<{ items: ServiceItem[] }>('/v1/image-services'),
      api<{ items: Outfit[] }>(`/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits`),
    ]).then(([config, available, wardrobe]) => {
      if (!activeLoad || isStale(token)) return;
      setOutfits(wardrobe.items);
      setPreviewOutfitId(prev => prev && !wardrobe.items.some(item => item.outfitId === prev) ? '' : prev);
      const baseForm = createImageForm(config.settings, config.defaultNegativePrompt);
      if (!config.settings) {
        for (const outfit of wardrobe.items) {
          if (outfit.imagePrompt) baseForm.outfitPrompts[outfit.outfitId] = outfit.imagePrompt;
        }
      }
      if (syncSeq === serviceSyncSeq.current) {
        setView(config);
        servicesRef.current = available.items;
        setServices(available.items);
        const next = syncImageFormServices(baseForm, available.items);
        setForms({ form: next, savedForm: next });
      } else {
        setForms(previous => previous.savedForm === null ? { form: baseForm, savedForm: baseForm } : previous);
      }
      setLoading(false);
    }).catch(reason => {
      if (!activeLoad || isStale(token)) return;
      setError(failureText(reason));
      setLoading(false);
    });
    return () => {
      activeLoad = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roleId, readRetry]);

  useEffect(() => {
    const previousSync = syncedState.current;
    if (!previousSync || previousSync.roleId !== roleId) {
      syncedState.current = { roleId, version: serviceRefreshVersion, active };
      return;
    }
    const versionChanged = previousSync.version !== serviceRefreshVersion;
    const becameActive = active && !previousSync.active;
    syncedState.current = { roleId, version: serviceRefreshVersion, active };
    if (!versionChanged && !becameActive) return;
    if (!roleId) return;
    const token = roleToken.current;
    const syncSeq = ++serviceSyncSeq.current;
    Promise.all([
      api<ImageSettingsViewPayload>(`/v1/roles/${encodeURIComponent(roleId)}/scene-image`),
      api<{ items: ServiceItem[] }>('/v1/image-services'),
    ])
      .then(([config, available]) => {
        if (isStale(token) || syncSeq !== serviceSyncSeq.current) return;
        setView(config);
        servicesRef.current = available.items;
        setServices(available.items);
        const currentServiceId = formRef.current.serviceId;
        const nextKey = snapshotKeyFor(currentServiceId, available.items);
        const currentService = available.items.find(item => item.serviceId === currentServiceId);
        const serviceInvalidated = !currentService || !currentService.enabled || nextKey === '';
        if (previewRef.current && (
          previewRef.current.serviceId !== currentServiceId ||
          serviceInvalidated ||
          previewRef.current.snapshotKey !== nextKey
        )) {
          invalidatePreview(true);
        } else if (serviceInvalidated) {
          invalidatePreview(false);
        }
        setForms(previous => {
          const { form: draft, savedForm: baseline } = previous;
          if (baseline === null) {
            const initial = syncImageFormServices(createImageForm(config.settings, config.defaultNegativePrompt), available.items);
            return { form: initial, savedForm: initial };
          }
          if (draft.serviceId !== baseline.serviceId) return previous;
          // 只补齐草稿和基线中还相同的字段，保留用户录入或清空的模型。
          const defaults = syncImageFormServices(baseline, available.items);
          if (defaults === baseline) return previous;
          const sameModel = draft.modelPath === baseline.modelPath;
          const serviceId = defaults.serviceId;
          return {
            form: { ...draft, serviceId, modelPath: sameModel ? defaults.modelPath : draft.modelPath },
            savedForm: { ...baseline, serviceId, modelPath: sameModel ? defaults.modelPath : baseline.modelPath },
          };
        });
      })
      .catch(() => { /* 从设置返回同步失败时保留现有草稿，保存时会触发正式校验 */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roleId, serviceRefreshVersion, active]);

  useEffect(() => {
    if (initialOutfitSync.current) {
      initialOutfitSync.current = false;
      return;
    }
    if (!roleId) return;
    const token = roleToken.current;
    api<{ items: Outfit[] }>(`/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits`)
      .then(wardrobe => {
        if (isStale(token)) return;
        setOutfits(wardrobe.items);
        setForms(({ form, savedForm }) => {
          if (!savedForm) return { form, savedForm };
          const outfitPrompts: Record<string, string> = {};
          const draftPrompts: Record<string, string> = {};
          for (const { outfitId, imagePrompt } of wardrobe.items) {
            const original = savedForm.outfitPrompts[outfitId];
            const latest = imagePrompt === undefined ? original : imagePrompt;
            const edited = form.outfitPrompts[outfitId];
            if ((edited?.trim() ?? '') !== (original?.trim() ?? '')) {
              if (original) outfitPrompts[outfitId] = original;
              if (edited !== undefined) draftPrompts[outfitId] = edited;
            } else if (latest) {
              outfitPrompts[outfitId] = latest;
              draftPrompts[outfitId] = latest;
            }
          }
          return {
            form: { ...form, outfitPrompts: draftPrompts },
            savedForm: { ...savedForm, outfitPrompts },
          };
        });
        const selectedOutfitId = previewOutfitRef.current;
        if (selectedOutfitId && !wardrobe.items.some(item => item.outfitId === selectedOutfitId)) {
          setPreviewOutfitId('');
          invalidatePreview(true);
        }
      })
      .catch(() => { /* 外观列表刷新失败时不覆盖已有选择 */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roleId, outfitRefreshVersion]);

  const updateForm = (updater: (previous: ImageForm) => ImageForm) => {
    imageProbe.clearLog();
    invalidatePreview(false);
    setForm(previous => updater(previous));
  };

  const patch = (next: Partial<ImageForm>) => {
    if (next.serviceId !== undefined && next.serviceId !== form.serviceId) {
      invalidatePreview(true);
    }
    updateForm(previous => ({ ...previous, ...next }));
  };

  const selectService = (serviceId: string) => {
    const picked = services.find(item => item.serviceId === serviceId);
    patch({
      serviceId,
      modelPath: picked ? savedImageModelOf(picked) || (picked.config.protocol === "openai-images" ? "gpt-image-1" : "") : "",
      ...(picked?.config.protocol === "openai-images" && { workflow: null, workflows: null, outputNodeId: null, modelType: "text2img" }),
    });
  };

  // 新增成功仅选中刚添加的服务，仍由用户确认角色配置。
  useEffect(() => {
    if (!editing || !createdServiceId || !services.some(item => item.serviceId === createdServiceId)) return;
    if (form.serviceId !== createdServiceId) selectService(createdServiceId);
    onServiceSelected?.();
  }, [editing, createdServiceId, services, form.serviceId, onServiceSelected]);

  const handleWorkflowFile = async (file: File) => {
    const token = roleToken.current;
    try {
      const workflow = JSON.parse(await file.text());
      if (isStale(token)) return;
      if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow) || !Object.keys(workflow).length ||
        !Object.values(workflow).every(node => node && typeof node === 'object' && 'class_type' in node && 'inputs' in node)) throw Error('请选择 ComfyUI 导出的 API 格式工作流 JSON。');
      patch({ workflow, outputNodeId: null }); setError('');
    } catch (reason) {
      if (!isStale(token)) setError(reason instanceof SyntaxError ? '工作流 JSON 格式有误，请检查文件后重新选择。' : errorText(reason));
    }
  };

  const runAnchorGeneration = async (
    target: 'base' | 'outfit' | 'style',
    outfitId?: string,
    file?: File,
  ) => {
    if (anchorBusyKey !== '') return;
    if (target === 'outfit' && !outfitId) return;
    const token = roleToken.current;
    const key = target === 'outfit' ? outfitId! : target;
    const original = formRef.current.artStyle;
    const together = target === 'base' && original?.preset === 'portrait' && !original.detail?.trim();
    if (target === 'style' || together) {
      const approved = await confirmArt({
        title: together ? '同时提取外貌与画风？' : '只提取画风？',
        description: '将' + (file ? '所选图片' : '角色代表立绘') + '发给当前角色的对话模型，调用一次，可能计费。' +
          (together ? '外貌与画风分别填入草稿。' : '仅更新画风草稿，外貌保持原样。') + '这张图不会自动随绘影发送。',
        confirmLabel: '发送并提取',
      });
      if (!approved || isStale(token)) return;
    }
    const seq = ++anchorSeq.current;
    const controller = new AbortController();
    anchorAbortRef.current = controller;
    const previousPrompt =
      target === 'style' ? '' : target === 'base'
        ? formRef.current.basePrompt
        : (formRef.current.outfitPrompts[outfitId!] ?? '');

    setAnchorBusyKey(key);
    setError('');
    if (noticeKindRef.current === 'anchor') {
      setNotice('');
      setNoticeKind('');
    }

    try {
      const payload = {
        target: together ? 'base-style' : target === 'base' && original ? 'appearance' : target,
        modelType: formRef.current.modelType,
        ...(target === 'outfit' ? { outfitId } : {}),
        ...(previousPrompt.trim() ? { previousPrompt } : {}),
      };
      let body: unknown;
      if (file) {
        const formData = new FormData();
        formData.append('payload', JSON.stringify(payload));
        formData.append('image', file);
        body = formData;
      } else {
        body = payload;
      }
      const result = await api<AnchorPromptResponse>(
        `/v1/roles/${encodeURIComponent(roleId)}/scene-image/anchor-prompts`,
        { method: 'POST', body, signal: controller.signal },
      );
      if (isStale(token) || anchorSeq.current !== seq) return;
      if (target === 'style' || target === 'base') {
        const detail = target === 'style' ? result.prompt : result.style;
        updateForm(previous => ({
          ...previous,
          ...(target === 'base' && previous.basePrompt === previousPrompt && { basePrompt: result.prompt }),
          ...(detail && previous.artStyle === original && { artStyle: { preset: 'portrait', detail } }),
        }));
      } else {
        updateForm(previous => withOutfitPrompt(previous, outfitId!, result.prompt));
      }
      const sourceText =
        result.source.kind === 'uploaded'
          ? `参考图「${result.source.fileName}」`
          : `「${result.source.outfitName || result.source.fileName}」的立绘（${result.source.fileName}）`;
      setAnchorNotes(previous => ({
        ...previous,
        [key]: `提示词参考了${sourceText}，可以调整后保存。`,
      }));
      setNoticeKind('anchor');
      setNotice(
        target === 'style' ? '画风已填入草稿。' : together ? '外貌与画风已分别填入草稿。' : target === 'base'
          ? '基础提示词已更新到草稿。'
          : '服饰提示词已更新到草稿。',
      );
    } catch (reason) {
      if (controller.signal.aborted || isStale(token) || anchorSeq.current !== seq) {
        return;
      }
      setError(failureText(reason));
    } finally {
      if (anchorSeq.current === seq) {
        anchorAbortRef.current = null;
        setAnchorBusyKey('');
      }
    }
  };

  const triggerUploadPrompt = (target: 'base' | 'outfit' | 'style', outfitId?: string) => {
    if (anchorBusyKey !== '') return;
    pendingUploadRef.current = { target, outfitId };
    uploadInputRef.current?.click();
  };

  const handleUploadChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    const pending = pendingUploadRef.current;
    pendingUploadRef.current = null;
    if (!file || !pending) return;
    void runAnchorGeneration(pending.target, pending.outfitId, file);
  };

  const save = async () => {
    if (busy) return;
    if (fieldInvalid) { revealFirstIssue(); return; }
    const currentLocal = services.find(service => service.serviceId === form.serviceId);
    if (!currentLocal) {
      setError('当前所选生图服务已不存在，请重新选择或前往设置新建。');
      return;
    }
    const retainService = view?.settings?.serviceId === form.serviceId;
    if (!currentLocal.enabled && !retainService) {
      setError(describeImageFailure('IMAGE_SERVICE_DISABLED', ''));
      return;
    }
    const token = roleToken.current;
    const submittedForm = form;
    setBusy(true); setError(''); setNotice(''); setNoticeKind('');
    try {
      const available = await api<{ items: ServiceItem[] }>('/v1/image-services');
      if (isStale(token)) return;
      servicesRef.current = available.items;
      setServices(available.items);
      const latest = available.items.find(service => service.serviceId === submittedForm.serviceId);
      if (!latest) {
        setError('当前所选生图服务已不存在，请重新选择或前往设置新建。');
        return;
      }
      if (!latest.enabled && !retainService) {
        setError(describeImageFailure('IMAGE_SERVICE_DISABLED', ''));
        return;
      }
      const saved = await guardWrite(() => api<ImageSettingsViewPayload>(
        `/v1/roles/${encodeURIComponent(roleId)}/scene-image`,
        {
          method: 'PUT',
          body: { ...toImagePayload(submittedForm), baseOutfitPrompts: savedForm?.outfitPrompts ?? {} },
        },
      ), '保存生图配置', false);
      if (isStale(token)) return;
      setView(saved);
      const persisted = createImageForm(saved.settings, saved.defaultNegativePrompt);
      setForms(previous => ({
        form: previous.form === submittedForm ? persisted : { ...previous.form, outfitPrompts: persisted.outfitPrompts },
        savedForm: persisted,
      }));
      setShowFieldErrors(false);
      closeNow(undefined, '已保存生图配置');
      onChanged?.();
    } catch (reason) {
      if (isStale(token)) return;
      const conflict = outfitPromptConflict(reason);
      if (conflict) {
        const outfitName = outfits.find(outfit => outfit.outfitId === conflict.outfitId)?.name ?? '该服饰';
        setForms(previous => ({
          ...previous,
          savedForm: previous.savedForm && withOutfitPrompt(previous.savedForm, conflict.outfitId, conflict.currentPrompt ?? ''),
        }));
        setError(`「${outfitName}」的提示词已更新。当前内容为${conflict.currentPrompt ? `「${conflict.currentPrompt}」` : '空白'}。草稿已保留，确认替换后可再次保存。`);
      } else {
        setError(failureText(reason));
      }
    } finally {
      if (!isStale(token)) setBusy(false);
    }
  };

  const runPreview = async () => {
    if (previewAbortRef.current) return;
    const issues = validateImageForm(form);
    if (issues.length > 0) { setPreviewError(issues[0]!.message); return; }
    const currentLocal = services.find(service => service.serviceId === form.serviceId);
    if (!currentLocal) {
      setPreviewError('当前所选生图服务已不存在，请重新选择或前往设置新建。');
      return;
    }
    if (!currentLocal.enabled) {
      setPreviewError(describeImageFailure('IMAGE_SERVICE_DISABLED', ''));
      return;
    }
    const targetServiceId = currentLocal.serviceId;
    const requestKey = snapshotKeyFor(targetServiceId);
    const token = roleToken.current;
    const seq = ++previewSeq.current;
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const previewId = crypto.randomUUID();
    const progress = '/v1/roles/' + encodeURIComponent(roleId) + '/scene-image/preview/' + previewId;
    setPreviewStage('准备出图');
    const cancel = () => { void api(progress, { method: 'DELETE' }).catch(() => {}); };
    controller.signal.addEventListener('abort', cancel, { once: true });
    const poll = window.setInterval(() => {
      void api<{ stage: string | null }>(progress, { signal: controller.signal }).then(result => {
        if (result.stage && previewAbortRef.current === controller) setPreviewStage(result.stage);
      }).catch(() => {});
    }, 1500);
    setPreviewBusy(true); setPreviewError(''); setError(''); setNotice(''); setNoticeKind('');
    const isCurrent = () => !controller.signal.aborted && !isStale(token) && previewSeq.current === seq && activeRef.current
      && formRef.current.serviceId === targetServiceId && snapshotKeyFor(targetServiceId) === requestKey;
    try {
      const result = await api<ImagePreview>(
        `/v1/roles/${encodeURIComponent(roleId)}/scene-image/preview`,
        {
          method: 'POST',
          body: { previewId, layer: form.workflows?.background ? previewLayer : "full_scene", ...toSceneImagePreviewPayload(form, {
            prompt: previewPrompt,
            outfitId: previewOutfitId,
          }) },
          signal: controller.signal,
        },
      );
      if (!isCurrent()) return;
      const photo = new Image();
      photo.src = `data:${result.mediaType};base64,${result.dataBase64}`;
      await photo.decode().catch(() => { throw new Error('返回的样图无法解码。'); });
      if (!isCurrent()) return;
      setPreview({ serviceId: targetServiceId, snapshotKey: requestKey, sequence: seq, result });
      setNoticeKind('preview');
      setNotice(`已用当前草稿生成 ${result.width}×${result.height} 的样图。`);
    } catch (reason) {
      if (isCurrent()) setPreviewError(failureText(reason));
    } finally {
      window.clearInterval(poll);
      controller.signal.removeEventListener('abort', cancel);
      if (previewAbortRef.current === controller) previewAbortRef.current = null;
      if (!isStale(token) && previewSeq.current === seq) setPreviewBusy(false);
    }
  };

  const cancelPreview = () => {
    previewSeq.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewBusy(false);
    setNoticeKind('preview');
    setNotice('本地已取消。远端是否已停止请查看服务队列。');
  };

  const changePreviewPrompt = (value: string) => {
    invalidatePreview(false);
    setPreviewPrompt(value);
  };

  const changePreviewOutfit = (value: string) => {
    invalidatePreview(false);
    setPreviewOutfitId(value);
  };

  const missingSelectedService = form.serviceId !== '' && !selectedService;
  const hasAvailableService = services.some(service => service.enabled);
  const disabledSelectedService = Boolean(selectedService && !selectedService.enabled);
  const currentSnapshotKey = selectedService
    ? imageServiceSnapshotKey(selectedService, serviceEpochs[selectedService.serviceId] ?? 0)
    : '';
  const previewValid =
    preview !== null &&
    preview.serviceId === form.serviceId &&
    selectedService !== undefined &&
    selectedService.enabled &&
    preview.snapshotKey !== '' &&
    preview.snapshotKey === currentSnapshotKey;

  useEffect(() => {
    if (preview !== null && !previewValid) invalidatePreview(true);
  }, [preview, previewValid]);


  const activePreview = previewValid ? preview.result : null;
  const count = savedForm ? (Object.keys(form) as (keyof ImageForm)[]).filter(key => JSON.stringify(form[key]) !== JSON.stringify(savedForm[key])).length : 0;
  const dirty = count > 0;
  const state: ConfigDraftState = { dirty, count, busy, discard: () => draftStateRef.current.discard() };
  const unset = view?.settings === null && !dirty;
  // 保留已绑定但停用或移除的服务所对应的本地草稿，换服务后可继续编辑。
  const canEditSettings = selectedService?.enabled || (!!form.serviceId && form.serviceId === view?.settings?.serviceId);
  const allowDefaults = unset && !!selectedService?.enabled && !fieldInvalid;
  const [showPrompts, setShowPrompts] = useState(false);
  const focusOutfit = !!focusOutfitId && outfits.some(outfit => outfit.outfitId === focusOutfitId);
  const showPromptErrors = !!(fieldError('basePrompt') || fieldError('negativePrompt'));
  useEffect(() => {
    if (!editing) { setShowPrompts(false); return; }
    if (!focusOutfit || !focusOutfitId || !selectedService?.enabled) return;
    setShowPrompts(true);
    const frame = requestAnimationFrame(() => {
      const field = document.querySelector<HTMLElement>(`.config-sheet [data-image-outfit="${CSS.escape(focusOutfitId)}"] :is(textarea, input)`);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [editing, focusOutfit, focusOutfitId, selectedService?.enabled, form.modelType]);
  const status = unset ? 'off' : dirty ? 'dirty' : !form.serviceId ? 'off' : !selectedService ? 'error' : !selectedService.enabled ? 'off' : 'ok';
  const statusText = unset ? '未设置' : dirty ? '有改动未保存' : !form.serviceId ? '未设置' : !selectedService ? '原服务已删除' : !selectedService.enabled ? '服务已停用' : '生效中';
  useEffect(() => {
    if (loading) { onSummaryStatus?.({ status: 'none', label: '正在读取…' }); return; }
    if (!savedForm && error) { onSummaryStatus?.({ status: 'error', label: '读取失败' }); return; }
    onSummaryStatus?.({ status, label: statusText, imageMode: form.modelType });
  }, [status, statusText, form.modelType, loading, Boolean(savedForm), Boolean(error), onSummaryStatus]);
  if (loading || (!savedForm && error)) return <MediaStateRow label="生图" loading={loading} error={error} onRetry={() => setReadRetry(value => value + 1)}/>;

  const roleProbeTarget =
    selectedService && !disabledSelectedService
      ? {
          kind: 'role' as const,
          roleId,
          cacheKey: probeCacheKey,
          form,
        }
      : null;

  return <>
    <MediaRow id="image" label="生图" value={unset || !form.serviceId ? '未选择' : !selectedService ? '原服务已删除，请重新选择' : `${selectedService.name} · ${(form.workflows?.[form.modelType === "img2img" ? "reference" : "person"]?.name || form.modelPath || '未设置模型').replace(/\.safetensors$/, '')}`} status={status} statusText={statusText} keys={!unset && selectedService?.enabled ? form.workflows ? [
      { label: '人物', value: form.workflows.person?.name ?? '未绑定', group: '服务' },
      { label: '背景', value: form.workflows.background?.name ?? '未绑定', group: '服务' },
      { label: '参考图', value: form.workflows.reference?.name ?? '未绑定', group: '服务' },
    ] : [
      {label:'尺寸', value:`${form.width}×${form.height}`, group:'参数'},
      {label:'步数', value:`${form.steps} 步 · CFG ${form.cfg}`, group:'参数'},
      {label:'采样', value:`${form.sampler} / ${form.scheduler}`, group:'参数'},
    ] : []}/>
    <MediaSheet id="image" active={active} state={state} footer={<RoleSaveActions allowDefaults={allowDefaults} saveLabel={allowDefaults ? '使用这些默认值' : undefined} count={count} pause={pausedWrite} busy={busy} invalid={showFieldErrors && fieldInvalid} error={error} onInvalidSubmit={showFieldErrors && fieldInvalid ? revealFirstIssue : undefined} onSave={() => void save()}/>}>
    {group => <div className="nd-image">
    <input
      ref={uploadInputRef}
      type="file"
      accept="image/png,image/jpeg,image/webp"
      hidden
      onChange={handleUploadChange}
    />

    <MediaGroup title="服务" group={canEditSettings ? group : undefined}>
      <ImageServiceSection
        form={form}
        services={services}
        busy={busy}
        fieldError={fieldError}
        missingSelectedService={missingSelectedService}
        disabledSelectedService={disabledSelectedService}
        hasAvailableService={hasAvailableService}
        selectedService={selectedService}
        onOpenImageSettings={onOpenImageSettings}
        onSelectService={selectService}
        onPatch={patch}
        onWorkflowFile={file => void handleWorkflowFile(file)}
        models={roleProbeTarget ? imageProbe.models : []}
        listBusy={imageProbe.listBusy}
        testBusy={imageProbe.testBusy}
        notice={imageProbe.notice}
        onRefreshModels={() => { if (roleProbeTarget) void imageProbe.refresh(roleProbeTarget); }}
        onTestModel={() => { if (roleProbeTarget) void imageProbe.test(roleProbeTarget, form.modelPath); }}
        probeDisabled={!roleProbeTarget}
      />

    </MediaGroup>
    {canEditSettings && <>
    <MediaGroup title="提示词" group={group}>
      <Disclosure title="画面描述" open={showPrompts || showPromptErrors} onOpenChange={setShowPrompts}>
      <ImagePromptSettings
        roleId={roleId}
        form={form}
        defaultNegativePrompt={view?.defaultNegativePrompt ?? ''}
        outfits={outfits}
        busy={busy}
        anchorBusyKey={anchorBusyKey}
        anchorNotes={anchorNotes}
        fieldError={fieldError}
        guardWrite={guardWrite}
        guardDelete={guardDelete}
        onPatch={patch}
        onUpdateForm={updateForm}
        onGenerateAnchor={(target, outfitId) => void runAnchorGeneration(target, outfitId)}
        onUploadPrompt={triggerUploadPrompt}
        onOutfitsChanged={() => invalidatePreview(true)}
      />

      </Disclosure>
    </MediaGroup><MediaGroup title="参数" group={group}>
      {form.workflows && <p className="nd-appearance-hint">仅修改已映射的参数。种子映射后，留空表示每次随机。</p>}
      <ImageParametersSection compact={group === '参数'} cloud={selectedService?.config.protocol === 'openai-images'} form={form} busy={busy} fieldError={fieldError} onPatch={patch} />
    </MediaGroup>{selectedService?.enabled && <MediaGroup title="试生图" group={group}>
      {form.workflows?.background && <Field label="试画用途"><Select disabled={previewBusy} value={previewLayer} onChange={event => { setPreviewLayer(event.target.value as typeof previewLayer); invalidatePreview(true); }}>
        <option value="full_scene">{form.modelType === 'img2img' ? '参考图' : '人物'}</option><option value="background">背景</option>
      </Select></Field>}
      {previewBusy && <p className="nd-appearance-hint" role="status">{previewStage} · 最长 {Math.round((selectedService?.config.timeoutMs ?? 180000) / 1000)} 秒</p>}
      <ImagePreviewSection
        form={form}
        outfits={outfits}
        previewBusy={previewBusy}
        previewError={previewError}
        previewElapsed={previewElapsed}
        previewSequence={preview?.sequence}
        activePreview={activePreview}
        previewPrompt={previewPrompt}
        previewOutfitId={previewOutfitId}
        busy={busy}
        onPromptChange={changePreviewPrompt}
        onOutfitChange={changePreviewOutfit}
        onRun={() => void runPreview()}
        onCancel={cancelPreview}
      />

    </MediaGroup>}
    </>}
    {(notice || error) && <p role={error ? 'alert' : 'status'} className={`nd-appearance-hint${error ? ' nd-image-warn' : ''}`}>{error || notice}</p>}
  </div>}
    </MediaSheet>
  </>;
}
