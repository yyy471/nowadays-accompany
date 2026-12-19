import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { api, apiBinary } from '../../api';
import { announceLive } from '../../ui/live-announcer';
import { useWrite } from '../config/write-runner';
import type { ConfigDraftState } from '../config-draft';
import { MediaStateRow, type MediaSummaryStatus } from '../config/MediaSheet';
import { useSheet } from '../config/sheet/sheet-context';
import {
  createVoiceForm,
  describeVoiceFailure,
  isPresetVoiceAvailable,
  normalizeBaseUrl,
  resolveCapabilities,
  resolveEngines,
  syncVoiceFormServices,
  toVoicePayload,
  validateVoiceForm,
  voiceFieldErrors,
  withPendingReferenceAudio,
  withReferenceAudio,
  type VoiceConfigView,
  type VoiceForm,
  type VoiceReferenceItem,
  type VoiceServiceItem,
} from '../../voice-config';
import { voiceServiceCacheKey } from './voice-cache';
import { useVoiceProbe } from './use-voice-probe';
import { VoicePanelView } from './VoicePanelView';
import { DEFAULT_PREVIEW_TEXT, failureText, VOICE_FIELD_GROUP, VOICE_FIELD_ORDER, type PlaybackSource } from './voice-panel-shared';

const MAX_REFERENCE_AUDIO_BYTES = 32 * 1024 * 1024;

type Props = {
  guardWrite?: <T>(action: () => Promise<T>, verb?: string, announceSuccess?: boolean) => Promise<T>;
  /** 由上层按角色状态传入；保存与启停已热生效，仅删除参考音频仍走停机保护。 */
  pausedWrite?: boolean;
  roleId: string;
  active?: boolean;
  serviceRefreshVersion?: number;
  createdServiceId?: string;
  onServiceSelected?: () => void;
  serviceEpochs?: Record<string, number>;
  onOpenVoiceSettings?: (target?: { serviceId?: string; createNew?: boolean }) => void;
  onChanged?: () => void;
  onDraftStateChange?: (state: ConfigDraftState) => void;
  onSummaryStatus?: (status: MediaSummaryStatus) => void;
};

export function VoicePanel({
  roleId,
  active,
  serviceRefreshVersion = 0,
  createdServiceId, onServiceSelected,
  serviceEpochs: _serviceEpochs = {},
  onOpenVoiceSettings,
  onChanged,
  onDraftStateChange,
  onSummaryStatus,
  guardWrite = action => action(),
}: Props) {
  const { sheet, open: openSheet, closeNow } = useSheet();
  const { reportResult } = useWrite();
  const editing = Boolean(active && sheet?.id === 'media:voice');
  const [config, setConfig] = useState<VoiceConfigView | null>(null);
  const [services, setServices] = useState<VoiceServiceItem[]>([]);
  const [{ form, savedForm }, setForms] = useState<{ form: VoiceForm; savedForm: VoiceForm | null }>(
    () => ({ form: createVoiceForm(null), savedForm: null }),
  );
  const setForm = useCallback((update: SetStateAction<VoiceForm>) => {
    setForms(previous => {
      const next = typeof update === 'function' ? update(previous.form) : update;
      return next === previous.form ? previous : { ...previous, form: next };
    });
  }, []);
  const draftStateRef = useRef<ConfigDraftState>({ dirty: false, busy: false, discard: () => {} });
  const draftCallback = useRef(onDraftStateChange);
  draftCallback.current = onDraftStateChange;
  const [references, setReferences] = useState<VoiceReferenceItem[]>([]);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  // 每个角色面板常驻；切换服务时暂存各自的会话草稿及未上传录音。
  const serviceDrafts = useRef(new Map<string, { form: VoiceForm; file: File | null; text: string; emotion: string }>());
  const savedServiceForms = useRef(new Map<string, VoiceForm>());
  const [previewText, setPreviewText] = useState(DEFAULT_PREVIEW_TEXT);
  const [previewEmotion, setPreviewEmotion] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [playback, setPlayback] = useState<{ source: PlaybackSource; playing: boolean } | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [referenceError, setReferenceError] = useState('');
  const [busy, setBusy] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  // 启用状态的写入序号：保存的旧响应不能用过期快照覆盖已确认的启停结果。
  const stateSeq = useRef(0);
  // 保存与启停共用一把锁。状态更新是异步的，同一帧内的两次点击靠 useState 拦不住。
  // 锁带身份，释放时比对身份：切换角色后旧请求的 finally 不能放掉新角色的锁。
  const inFlight = useRef<{ kind: 'save' | 'toggle'; seq: number } | null>(null);
  const lockSeq = useRef(0);
  const acquire = (kind: 'save' | 'toggle') => {
    const lock = { kind, seq: ++lockSeq.current };
    inFlight.current = lock;
    return lock;
  };
  const release = (lock: { seq: number }) => {
    if (inFlight.current?.seq === lock.seq) inFlight.current = null;
  };
  const [loading, setLoading] = useState(true);
  const [readRetry, setReadRetry] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  // DL-205：显式提交后才在字段内标错，修正后即时消失。
  const [showFieldErrors, setShowFieldErrors] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrl = useRef<string | null>(null);

  // 角色切换令牌：晚到的响应一律丢弃，避免写进另一个角色的页面状态。
  const roleToken = useRef(0);
  const previewToken = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const [previewElapsed, setPreviewElapsed] = useState(0);
  const lastRole = useRef(roleId);
  const lastActive = useRef(editing);
  const serviceSyncSeq = useRef(0);
  const syncedState = useRef<{ roleId: string; version: number; active: boolean | undefined } | null>(null);
  if (lastActive.current !== editing) {
    lastActive.current = editing;
    if (!editing) {
      previewToken.current += 1;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
    }
  }
  if (lastRole.current !== roleId) {
    lastRole.current = roleId;
    roleToken.current += 1;
    previewToken.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    // 换角色即放锁：旧请求已经作废，不该继续挡住新角色的保存与启停。
    inFlight.current = null;
  }
  // 卸载后挂起的请求同样作废：离开设置页不应再启动播放或写状态。
  const mounted = useRef(true);
  const isStale = (token: number) => !mounted.current || roleToken.current !== token;

  const formRef = useRef(form);
  formRef.current = form;

  const selectedService = services.find(service => service.serviceId === form.serviceId) ?? null;
  const hasAvailableService = services.some(service => service.enabled);
  const comparison = savedForm?.serviceId === form.serviceId ? savedForm : savedServiceForms.current.get(form.serviceId) ?? createVoiceForm(null);
  const count = Number(pendingFile !== null && (form.protocol === 'indextts' || form.sourceKind === 'reference')) + (savedForm
    ? Number(form.serviceId !== savedForm.serviceId) + (Object.keys(form) as (keyof VoiceForm)[]).filter(key =>
      !['serviceId', 'protocol', 'baseUrl', 'capabilities'].includes(key) && JSON.stringify(form[key]) !== JSON.stringify(comparison[key]),
    ).length
    : 0);
  const missingSelectedService = form.serviceId.length > 0 && selectedService === null;
  const disabledSelectedService = selectedService !== null && !selectedService.enabled;
  const probeCacheKey =
    selectedService &&
    selectedService.enabled &&
    selectedService.config.protocol === 'nowadays-tts-v1'
      ? voiceServiceCacheKey(selectedService)
      : '';
  const voiceProbe = useVoiceProbe(probeCacheKey, {
    shared: probeCacheKey !== '',
    onBeforeProbe: () => {
      setError('');
      setNotice('');
    },
  });

  useEffect(() => { if (editing && voiceProbe.notice) announceLive(voiceProbe.notice.text); }, [editing, voiceProbe.notice]);

  const stopPreview = () => {
    const audio = audioRef.current;
    if (audio) {
      audioRef.current = null;
      audio.onplaying = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    if (previewUrl.current !== null) {
      URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = null;
    }
    setPlayback(null);
  };

  const resetPreviewRequest = () => {
    previewToken.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewBusy(false);
    stopPreview();
  };

  useEffect(() => {
    draftStateRef.current = {
      dirty: count > 0,
      count,
      busy: busy || toggleBusy,
      discard: () => {
        serviceDrafts.current.clear();
        if (savedForm) setForm(savedForm);
        setPendingFile(null);
        if (fileInput.current) fileInput.current.value = '';
        resetPreviewRequest();
        setPreviewError(''); setReferenceError('');
        voiceProbe.clearLog();
        setPreviewEmotion('');
        setError('');
        setNotice('');
        setShowFieldErrors(false);
      },
    };
    draftCallback.current?.(draftStateRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, savedForm, busy, toggleBusy]);

  useEffect(() => {
    if (!editing) {
      resetPreviewRequest();
      setPreviewError(''); setReferenceError('');
      voiceProbe.cancelPending();
    }
  }, [editing, voiceProbe.cancelPending]);

  useEffect(() => () => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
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
    const syncSeq = ++serviceSyncSeq.current;
    syncedState.current = { roleId, version: serviceRefreshVersion, active };
    serviceDrafts.current.clear();
    savedServiceForms.current.clear();
    setConfig(null);
    setServices([]);
    setForms({ form: createVoiceForm(null), savedForm: null });
    setReferences([]);
    setPendingFile(null);
    if (fileInput.current) fileInput.current.value = '';
    setPreviewEmotion('');
    setNotice('');
    setError('');
    setShowFieldErrors(false);
    setPreviewBusy(false);
    setBusy(false);
    setToggleBusy(false);
    setLoading(true);
    setPreviewError(''); setReferenceError('');
    stopPreview();
    if (!roleId) {
      setLoading(false);
      return;
    }
    Promise.all([
      api<{ voice: VoiceConfigView | null }>(`/v1/roles/${encodeURIComponent(roleId)}/voice`),
      api<{ items: VoiceServiceItem[] }>('/v1/voice-services'),
      api<{ items: VoiceReferenceItem[] }>(`/v1/roles/${encodeURIComponent(roleId)}/voice/references`),
    ])
      .then(([voice, available, reference]) => {
        if (!activeLoad) return;
        setReferences(reference.items);
        const baseForm = createVoiceForm(voice.voice);
        if (voice.voice?.serviceId) savedServiceForms.current.set(voice.voice.serviceId, baseForm);
        if (syncSeq === serviceSyncSeq.current) {
          setConfig(voice.voice);
          setServices(available.items);
          const initial =
            syncVoiceFormServices(baseForm, available.items);
          setForms({ form: initial, savedForm: initial });
        } else {
          setForms(previous => previous.savedForm === null ? { form: baseForm, savedForm: baseForm } : previous);
        }
        setLoading(false);
      })
      .catch(reason => {
        if (!activeLoad) return;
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
    const becameActive = Boolean(active && !previousSync.active);
    syncedState.current = { roleId, version: serviceRefreshVersion, active };
    if (!versionChanged && !becameActive) return;
    if (!roleId) return;
    const token = roleToken.current;
    const syncSeq = ++serviceSyncSeq.current;
    Promise.all([
      api<{ voice: VoiceConfigView | null }>(`/v1/roles/${encodeURIComponent(roleId)}/voice`),
      api<{ items: VoiceServiceItem[] }>('/v1/voice-services'),
    ])
      .then(([voice, available]) => {
        if (isStale(token) || syncSeq !== serviceSyncSeq.current) return;
        setConfig(voice.voice);
        setServices(available.items);
        if (voice.voice?.serviceId) savedServiceForms.current.set(voice.voice.serviceId, createVoiceForm(voice.voice));
        setForms(previous => {
          const { form: draft, savedForm: baseline } = previous;
          if (baseline === null) {
            const initial = createVoiceForm(voice.voice);
            const next = syncVoiceFormServices(initial, available.items);
            return { form: next, savedForm: next };
          }
          // 目录补齐的默认服务属于基线，用户在途选中的其他服务仍属于草稿。
          const sameService = draft.serviceId === baseline.serviceId;
          const next = draft.serviceId || sameService ? syncVoiceFormServices(draft, available.items) : draft;
          const nextBaseline = sameService ? syncVoiceFormServices(baseline, available.items) : baseline;
          return next === draft && nextBaseline === baseline ? previous : { form: next, savedForm: nextBaseline };
        });
      })
      .catch(() => { /* 从设置返回同步失败时保留现有草稿，保存时会触发正式校验 */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roleId, serviceRefreshVersion, active]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopPreview();
    };
  }, []);

  const patch = (next: Partial<VoiceForm>) => setForm(previous => ({ ...previous, ...next }));

  const changeReference = (assetId: string) => {
    resetPreviewRequest();
    setReferenceError('');
    setPendingFile(null);
    setForm(previous => withReferenceAudio(previous, assetId));
  };

  const selectService = (nextServiceId: string) => {
    if (nextServiceId === form.serviceId) return;
    resetPreviewRequest();
    setPreviewError(''); setReferenceError('');
    serviceDrafts.current.set(form.serviceId, { form, file: pendingFile, text: previewText, emotion: previewEmotion });
    const picked = services.find(item => item.serviceId === nextServiceId);
    const cached = serviceDrafts.current.get(nextServiceId);
    const base = cached?.form ?? savedServiceForms.current.get(nextServiceId) ?? createVoiceForm(null);
    setForm(picked ? syncVoiceFormServices({ ...base, serviceId: picked.serviceId }, [picked]) : { ...base, serviceId: nextServiceId });
    setPendingFile(cached?.file ?? null);
    if (fileInput.current) fileInput.current.value = '';
    setPreviewText(cached?.text ?? DEFAULT_PREVIEW_TEXT);
    setPreviewEmotion(cached?.emotion ?? '');
    setError(''); setNotice('');
  };

  // 新增成功仅选中刚添加的服务，仍由用户确认角色配置。
  useEffect(() => {
    if (!editing || !createdServiceId || !services.some(item => item.serviceId === createdServiceId)) return;
    if (form.serviceId !== createdServiceId) selectService(createdServiceId);
    onServiceSelected?.();
  }, [editing, createdServiceId, services, form.serviceId, onServiceSelected]);

  const refreshReferences = async (token: number) => {
    const result = await api<{ items: VoiceReferenceItem[] }>(
      `/v1/roles/${encodeURIComponent(roleId)}/voice/references`,
    );
    if (isStale(token)) return;
    setReferences(result.items);
  };

  const runProbe = async () => {
    if (voiceProbe.busy || !selectedService || disabledSelectedService) return;
    if (selectedService.config.protocol === 'indextts') return;
    const targetId = selectedService.serviceId;
    const probed = await voiceProbe.run({
      kind: 'savedService',
      serviceId: targetId,
      cacheKey: probeCacheKey,
    });
    if (!probed) return;
    const latest = formRef.current;
    if (latest.serviceId !== targetId) return;
    patch({ capabilities: probed.capabilities });
    if (
      latest.sourceKind === 'preset' &&
      latest.voiceId.trim().length > 0 &&
      isPresetVoiceAvailable(probed.voices, latest.voiceId) === false
    ) {
      setError('当前预置音色已不在服务端列表里，请重新选择后再试听或保存。');
    }
  };

  const playBlob = (blob: Blob, source: PlaybackSource, onPlaying?: () => void) => {
    stopPreview();
    const url = URL.createObjectURL(blob);
    previewUrl.current = url;
    const audio = new Audio(url);
    audioRef.current = audio;
    setPlayback({ source, playing: false });
    audio.onplaying = () => {
      if (audioRef.current !== audio) return;
      setPlayback({ source, playing: true });
      onPlaying?.();
    };
    audio.onended = () => {
      if (audioRef.current !== audio) return;
      stopPreview();
      if (source === 'preview') setNotice('试听播放完毕。');
    };
    const fail = () => {
      if (audioRef.current !== audio) return;
      if (source === 'preview') { setPreviewError('试听音频无法播放。'); setNotice(''); }
      else setReferenceError('无法播放这段参考录音，请检查文件格式。');
      stopPreview();
    };
    audio.onerror = fail;
    void audio.play().catch(fail);
  };

  const probeSource =
    selectedService && voiceProbe.result !== null
      ? {
          baseUrl: normalizeBaseUrl(selectedService.config.baseUrl),
          protocol: selectedService.config.protocol,
        }
      : null;

  const activeCapabilities = resolveCapabilities({
    config,
    form,
    probe: voiceProbe.result,
    probeSource,
  });
  const activeEngines = resolveEngines({
    config,
    form,
    probe: voiceProbe.result,
    probeSource,
  });
  // DL-205：保存前按字段拆分校验结果；有效字段修正后即时清除错误。
  const stagedReferenceActive = pendingFile !== null && (form.protocol === 'indextts' || form.sourceKind === 'reference');
  const fieldIssues = validateVoiceForm(form, {
    capabilities: activeCapabilities,
    engines: activeEngines.engines,
    hasPendingReference: stagedReferenceActive,
    requireService: form.serviceId.length > 0 || services.length > 0,
  });
  const fieldErrors = voiceFieldErrors(fieldIssues);
  const fieldInvalid = fieldIssues.length > 0;
  const fieldError = (field: string) => showFieldErrors ? fieldErrors[field] : undefined;
  const revealFirstIssue = () => {
    setShowFieldErrors(true);
    setError('');
    const firstField = VOICE_FIELD_ORDER.find(field => fieldErrors[field] !== undefined) ?? fieldIssues[0]?.field;
    const group = firstField ? VOICE_FIELD_GROUP[firstField] : undefined;
    // 无法归到当前角色面板输入项（如直连地址）时就近说明，避免只剩通用汇总。
    if (firstField && group === undefined) {
      setShowFieldErrors(false);
      setError(fieldErrors[firstField] ?? '');
      return;
    }
    // 首错不在当前紧凑分组时展开完整表单，保证能聚焦到对应输入项。
    if (sheet?.id === 'media:voice' && sheet.shape === 'compact' && sheet.group !== group) {
      openSheet({ id: 'media:voice', title: group ? `语音 · ${group}` : '编辑语音', shape: 'full' });
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
    }));
  };
  // 修正后即时解除；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!fieldInvalid) setShowFieldErrors(false); }, [fieldInvalid]);

  const validateServiceSelectionBeforeAction = (allowRetained = false): string | null => {
    if (form.serviceId === '' && form.baseUrl.trim().length === 0) {
      return services.length === 0
        ? '还没有语音服务，请先在「设置 -> 模型 -> 语音」中添加。'
        : '请先选择一项语音服务。';
    }
    if (missingSelectedService) {
      return '当前所选语音服务已不存在，请重新选择或前往设置新建。';
    }
    if (disabledSelectedService && (!allowRetained || config?.serviceId !== form.serviceId)) {
      return describeVoiceFailure({ code: 'VOICE_SERVICE_DISABLED' });
    }
    return null;
  };

  const runPreview = async () => {
    if (previewAbortRef.current) return;
    const text = previewText.trim();
    if (text.length === 0) {
      setPreviewError('试听文本不能为空。');
      return;
    }
    const serviceProblem = validateServiceSelectionBeforeAction();
    if (serviceProblem !== null) {
      setPreviewError(serviceProblem);
      return;
    }
    const token = roleToken.current;
    const preview = previewToken.current;
    const stagedFile =
      pendingFile !== null && (form.protocol === 'indextts' || form.sourceKind === 'reference')
        ? pendingFile
        : null;
    const hasPendingReference = stagedFile !== null;
    const issues = validateVoiceForm(form, {
      capabilities: activeCapabilities,
      engines: activeEngines.engines,
      hasPendingReference,
      requireService: form.serviceId.length > 0 || services.length > 0,
    });
    if (issues.length > 0) {
      setPreviewError(issues.map(item => item.message).join('；'));
      return;
    }
    const controller = new AbortController();
    stopPreview();
    previewAbortRef.current = controller;
    setPreviewBusy(true);
    setPreviewError('');
    setError('');
    setNotice('');
    try {
      const emotion = !isLegacy ? previewEmotion.trim() : '';
      const payload = {
        text,
        ...(emotion.length > 0 ? { emotion } : {}),
        ...toVoicePayload(form, {
          capabilities: activeCapabilities,
          engines: activeEngines.engines,
          defaultEngine: selectedService?.config.defaultEngine ?? activeEngines.defaultEngine,
          hasPendingReference,
        }),
      };
      let body: unknown = payload;
      if (stagedFile !== null) {
        const formData = new FormData();
        formData.append('payload', JSON.stringify(payload));
        formData.append('file', stagedFile, stagedFile.name);
        body = formData;
      }
      const blob = await apiBinary(`/v1/roles/${encodeURIComponent(roleId)}/voice/preview`, {
        method: 'POST',
        body,
        signal: controller.signal,
      });
      // 切到别的角色或已取消后不再播放上一段试听。
      if (controller.signal.aborted || isStale(token) || preview !== previewToken.current) return;
      if (blob.size === 0) {
        setPreviewError('试听返回了空音频。');
        return;
      }
      playBlob(blob, 'preview', () => setNotice(
        stagedFile !== null
          ? `已用待上传录音「${stagedFile.name}」生成临时试听（尚未写入目录），正在播放。`
          : '已按当前表单生成试听，正在播放。',
      ));
    } catch (reason) {
      if (controller.signal.aborted || isStale(token) || preview !== previewToken.current) return;
      setPreviewError(failureText(reason));
    } finally {
      if (previewAbortRef.current === controller) previewAbortRef.current = null;
      if (!isStale(token) && preview === previewToken.current) setPreviewBusy(false);
    }
  };

  const cancelPreview = () => {
    resetPreviewRequest();
    setNotice('已取消本次试听合成。');
  };

  const selectPendingReference = (files: FileList | null) => {
    const file = files?.[0];
    if (fileInput.current) fileInput.current.value = '';
    if (!file || busy) return;
    setError('');
    if (file.size === 0) { setError('参考音频不能为空。'); return; }
    if (file.size > MAX_REFERENCE_AUDIO_BYTES) { setError('参考音频超过 32 MiB 上限。'); return; }
    resetPreviewRequest();
    setReferenceError('');
    setPendingFile(file);
    // 选定新音频必须清空上一段录音遗留的参考文本，但不提前写盘。
    setForm(previous => withPendingReferenceAudio(previous));
    setNotice(`已暂存待上传录音「${file.name}」，可直接生成试听，点保存后正式写入角色目录。`);
  };

  const clearPendingReference = () => {
    if (pendingFile === null || busy) return;
    resetPreviewRequest();
    setReferenceError('');
    setPendingFile(null);
    if (fileInput.current) fileInput.current.value = '';
    patch({ referenceText: '' });
    setNotice('已取消待上传录音。');
  };

  const removeReference = async (item: VoiceReferenceItem) => {
    if (busy) return;
    if (item.inUse) {
      setError('这段参考音频正在使用，先切换到其他音色再删除。');
      return;
    }
    const token = roleToken.current;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await guardWrite(() => api<{ deleted: boolean; fileRemoved: boolean }>(
        `/v1/roles/${encodeURIComponent(roleId)}/voice/references/${encodeURIComponent(item.assetId)}`,
        { method: 'DELETE' },
      ), '删除参考音频', false);
      if (isStale(token)) return;
      if (formRef.current.referenceAssetId === item.assetId) {
        setForm(previous => withReferenceAudio(previous, ''));
      }
      reportResult(
        result.fileRemoved
          ? `已删除参考音频「${item.fileName}」。`
          : `已删除「${item.fileName}」的记录，但文件清理失败，可稍后重试。`,
        result.fileRemoved ? 'success' : 'warning',
      );
      await refreshReferences(token);
    } catch (reason) {
      if (isStale(token)) return;
      setError(failureText(reason));
    } finally {
      if (!isStale(token)) setBusy(false);
    }
  };

  const save = async () => {
    // 保存与启停互斥：任一进行中都不接受另一个，避免旧快照覆盖已确认的启用状态。
    if (inFlight.current !== null || busy || toggleBusy) return;
    const serviceProblem = validateServiceSelectionBeforeAction(true);
    if (serviceProblem !== null) {
      setError(serviceProblem);
      return;
    }
    if (fieldInvalid) { revealFirstIssue(); return; }
    const stagedFile =
      pendingFile !== null && (form.protocol === 'indextts' || form.sourceKind === 'reference')
        ? pendingFile
        : null;
    const hasPendingReference = stagedFile !== null;
    const lock = acquire('save');
    const token = roleToken.current;
    const configSeq = stateSeq.current;
    const submittedForm = form;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (submittedForm.serviceId) {
        const available = await api<{ items: VoiceServiceItem[] }>('/v1/voice-services');
        if (isStale(token)) return;
        setServices(available.items);
        const latest = available.items.find(item => item.serviceId === submittedForm.serviceId);
        if (!latest) {
          setError('当前所选语音服务已不存在，请重新选择或前往设置新建。');
          return;
        }
        if (!latest.enabled && config?.serviceId !== submittedForm.serviceId) {
          setError(describeVoiceFailure({ code: 'VOICE_SERVICE_DISABLED' }));
          return;
        }
      }
      const payload = toVoicePayload(submittedForm, {
        capabilities: activeCapabilities,
        engines: activeEngines.engines,
        defaultEngine: selectedService?.config.defaultEngine ?? activeEngines.defaultEngine,
        hasPendingReference,
        clearEngine: config !== null && Boolean(config.ttsEngine) && submittedForm.ttsEngine.trim() === '',
      });
      let body: unknown = payload;
      if (stagedFile !== null) {
        const formData = new FormData();
        formData.append('payload', JSON.stringify(payload));
        formData.append('file', stagedFile, stagedFile.name);
        body = formData;
      }
      const result = await api<{ voice: VoiceConfigView }>(
        `/v1/roles/${encodeURIComponent(roleId)}/voice`,
        {
          method: 'PUT',
          body,
        },
      );
      if (isStale(token)) return;
      if (stateSeq.current === configSeq) setConfig(result.voice);
      setPendingFile(null);
      if (fileInput.current) fileInput.current.value = '';
      const saved = createVoiceForm(result.voice);
      serviceDrafts.current.delete(saved.serviceId);
      if (saved.serviceId) savedServiceForms.current.set(saved.serviceId, saved);
      setForms({ form: saved, savedForm: saved });
      setShowFieldErrors(false);
      closeNow(undefined, '已保存声音配置');
      void refreshReferences(token).catch(() => { /* 配置已保存；再次打开时仍可读取参考音频列表。 */ });
      onChanged?.();
    } catch (reason) {
      if (isStale(token)) return;
      setError(failureText(reason));
    } finally {
      release(lock);
      if (!isStale(token)) setBusy(false);
    }
  };

  // 启用／停用只改开关，不动这份配置：停用后再启用仍读同一份（DL-149）。
  const toggleVoiceEnabled = async (next: boolean) => {
    if (inFlight.current !== null || toggleBusy || busy) return;
    const lock = acquire('toggle');
    const token = roleToken.current;
    setToggleBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api<{ voice: VoiceConfigView }>(
        `/v1/roles/${encodeURIComponent(roleId)}/voice/enabled`,
        { method: 'PUT', body: { enabled: next } },
      );
      if (isStale(token)) return;
      setConfig(result.voice);
      stateSeq.current += 1;
      reportResult(
        result.voice.enabled
          ? '已启用角色语音，对话会按句合成。'
          : '已停用角色语音，配置已保留，随时可以再启用。',
      );
      onChanged?.();
    } catch (reason) {
      if (isStale(token)) return;
      setError(failureText(reason));
    } finally {
      release(lock);
      if (!isStale(token)) setToggleBusy(false);
    }
  };


  const activeDefaultEngine = selectedService?.config.defaultEngine ?? activeEngines.defaultEngine;
  const availableEngineEntries = activeEngines.engines ? Object.entries(activeEngines.engines) : [];
  const isLegacy = form.protocol === 'indextts';
  const usePreset = !isLegacy && form.sourceKind === 'preset';
  const capabilities = activeCapabilities;
  const modes = capabilities?.referenceModes ?? [];
  const selectedMode = modes.find(mode => mode.id === form.referenceMode) ?? null;
  const languages = capabilities?.languages ?? [];
  const speedRange = capabilities?.speed ?? null;
  const voices = probeSource !== null ? voiceProbe.result?.voices ?? null : null;

  const dirty = count > 0;
  const state: ConfigDraftState = { dirty, count, busy: busy || toggleBusy, discard: () => draftStateRef.current.discard() };
  const tone = form.sourceKind === 'preset' ? form.voiceId : pendingFile?.name || references.find(item => item.assetId === form.referenceAssetId)?.fileName || '';
  const unset = config === null && !dirty;
  const status = unset ? 'off' : dirty ? 'dirty' : !form.serviceId ? 'off' : !selectedService ? 'error' : !selectedService.enabled || !tone || config?.enabled === false ? 'off' : 'ok';
  const statusText = unset ? '未设置' : dirty ? '有改动未保存' : !form.serviceId ? '未设置' : !selectedService ? '原服务已删除' : !selectedService.enabled ? '服务已停用' : !tone ? '未选音色' : config?.enabled === false ? '角色语音已停用' : '生效中';
  useEffect(() => {
    if (loading) { onSummaryStatus?.({ status: 'none', label: '正在读取…' }); return; }
    if (!savedForm && error) { onSummaryStatus?.({ status: 'error', label: '读取失败' }); return; }
    onSummaryStatus?.({ status, label: statusText });
  }, [status, statusText, loading, Boolean(savedForm), Boolean(error), onSummaryStatus]);
  if (loading || (!savedForm && error)) return <MediaStateRow label="语音" loading={loading} error={error} onRetry={() => setReadRetry(value => value + 1)}/>;

  return <VoicePanelView
    active={Boolean(active)} state={state} count={count} busy={busy} toggleBusy={toggleBusy}
    showFieldErrors={showFieldErrors} fieldInvalid={fieldInvalid} error={error} notice={notice}
    onSave={save} onRevealFirstIssue={revealFirstIssue}
    unset={unset} form={form} selectedService={selectedService} status={status} statusText={statusText} tone={tone}
    config={config} onToggleEnabled={toggleVoiceEnabled} fieldError={fieldError} services={services}
    onSelectService={selectService} missingSelectedService={missingSelectedService} disabledSelectedService={disabledSelectedService}
    isLegacy={isLegacy} probe={probeSource !== null ? voiceProbe.result : null} probeBusy={voiceProbe.busy}
    probeNotice={voiceProbe.notice} onRunProbe={runProbe} onOpenVoiceSettings={onOpenVoiceSettings}
    hasAvailableService={hasAvailableService} activeDefaultEngine={activeDefaultEngine}
    availableEngineEntries={availableEngineEntries} onPatch={patch} voices={voices} usePreset={usePreset}
    capabilities={capabilities} references={references} pendingFile={pendingFile}
    onReferenceChange={changeReference} fileInput={fileInput}
    onSelectPendingReference={selectPendingReference} onClearPendingReference={clearPendingReference}
    playback={playback} previewBusy={previewBusy} onStopPreview={stopPreview} onSetNotice={setNotice}
    onSetReferenceError={setReferenceError} playBlob={playBlob} referenceError={referenceError}
    onRemoveReference={removeReference} modes={modes} selectedMode={selectedMode} languages={languages}
    speedRange={speedRange} previewEmotion={previewEmotion} onPreviewEmotionChange={setPreviewEmotion}
    previewText={previewText} onPreviewTextChange={setPreviewText} previewElapsed={previewElapsed}
    onRunPreview={runPreview} onCancelPreview={cancelPreview} previewError={previewError}
  />;
}
