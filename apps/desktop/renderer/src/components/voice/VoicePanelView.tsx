import { useState, type RefObject } from 'react';
import { Button, Disclosure } from '../../ui';
import { MediaRow, MediaSheet, RoleSaveActions } from '../config/MediaSheet';
import type { ConfigDraftState } from '../config-draft';
import type {
  VoiceCapabilities,
  VoiceConfigView,
  VoiceEngineStatus,
  VoiceForm,
  VoicePresetVoice,
  VoiceProbeResult,
  VoiceReferenceItem,
  VoiceReferenceMode,
  VoiceServiceItem,
  VoiceSpeedRange,
} from '../../voice-config';
import type { VoiceProbeNotice } from './use-voice-probe';
import { VoiceServiceFields } from './VoiceServiceFields';
import { VoiceTimbreFields } from './VoiceTimbreFields';
import { VoicePerformanceFields } from './VoicePerformanceFields';
import { VoicePreviewFields } from './VoicePreviewFields';
import type { PlaybackSource } from './voice-panel-shared';

type Status = 'ok' | 'off' | 'error' | 'dirty' | 'none';

export function VoicePanelView({
  active,
  state,
  count,
  busy,
  toggleBusy,
  showFieldErrors,
  fieldInvalid,
  error,
  notice,
  onSave,
  onRevealFirstIssue,
  unset,
  form,
  selectedService,
  status,
  statusText,
  tone,
  config,
  onToggleEnabled,
  fieldError,
  services,
  onSelectService,
  missingSelectedService,
  disabledSelectedService,
  isLegacy,
  probe,
  probeBusy,
  probeNotice,
  onRunProbe,
  onOpenVoiceSettings,
  hasAvailableService,
  activeDefaultEngine,
  availableEngineEntries,
  onPatch,
  voices,
  usePreset,
  capabilities,
  references,
  pendingFile,
  onReferenceChange,
  fileInput,
  onSelectPendingReference,
  onClearPendingReference,
  playback,
  previewBusy,
  onStopPreview,
  onSetNotice,
  onSetReferenceError,
  playBlob,
  referenceError,
  onRemoveReference,
  modes,
  selectedMode,
  languages,
  speedRange,
  previewEmotion,
  onPreviewEmotionChange,
  previewText,
  onPreviewTextChange,
  previewElapsed,
  onRunPreview,
  onCancelPreview,
  previewError,
}: {
  active: boolean;
  state: ConfigDraftState;
  count: number;
  busy: boolean;
  toggleBusy: boolean;
  showFieldErrors: boolean;
  fieldInvalid: boolean;
  error: string;
  notice: string;
  onSave: () => void;
  onRevealFirstIssue: () => void;
  unset: boolean;
  form: VoiceForm;
  selectedService: VoiceServiceItem | null;
  status: Status;
  statusText: string;
  tone: string;
  config: VoiceConfigView | null;
  onToggleEnabled: (next: boolean) => void;
  fieldError: (field: string) => string | undefined;
  services: VoiceServiceItem[];
  onSelectService: (serviceId: string) => void;
  missingSelectedService: boolean;
  disabledSelectedService: boolean;
  isLegacy: boolean;
  probe: VoiceProbeResult | null;
  probeBusy: boolean;
  probeNotice: VoiceProbeNotice | null;
  onRunProbe: () => void;
  onOpenVoiceSettings?: (target?: { serviceId?: string; createNew?: boolean }) => void;
  hasAvailableService: boolean;
  activeDefaultEngine: string | null;
  availableEngineEntries: Array<[string, VoiceEngineStatus]>;
  onPatch: (next: Partial<VoiceForm>) => void;
  voices: VoicePresetVoice[] | null;
  usePreset: boolean;
  capabilities: VoiceCapabilities | null;
  references: VoiceReferenceItem[];
  pendingFile: File | null;
  onReferenceChange: (assetId: string) => void;
  fileInput: RefObject<HTMLInputElement | null>;
  onSelectPendingReference: (files: FileList | null) => void;
  onClearPendingReference: () => void;
  playback: { source: PlaybackSource; playing: boolean } | null;
  previewBusy: boolean;
  onStopPreview: () => void;
  onSetNotice: (value: string) => void;
  onSetReferenceError: (value: string) => void;
  playBlob: (blob: Blob, source: PlaybackSource) => void;
  referenceError: string;
  onRemoveReference: (item: VoiceReferenceItem) => void;
  modes: VoiceReferenceMode[];
  selectedMode: VoiceReferenceMode | null;
  languages: string[];
  speedRange: VoiceSpeedRange | null;
  previewEmotion: string;
  onPreviewEmotionChange: (value: string) => void;
  previewText: string;
  onPreviewTextChange: (value: string) => void;
  previewElapsed: number;
  onRunPreview: () => void;
  onCancelPreview: () => void;
  previewError: string;
}) {
  const [tuning, setTuning] = useState(false);
  const tuningInvalid = ['language', 'speed', 'emoAlpha'].some(field => fieldError(field));
  const jump = (source: HTMLElement, title: string) => {
    const section = source.closest('.nd-voice')?.querySelector<HTMLElement>(`[data-config-group="${title}"]`);
    section?.scrollIntoView({ block: 'start' });
    section?.querySelector<HTMLElement>(title === '试听' ? '[aria-label="试听文本"]' : 'select:enabled, button:enabled')?.focus({ preventScroll: true });
  };
  const canConfigure = selectedService?.enabled || (!!selectedService && selectedService.serviceId === config?.serviceId) || (!form.serviceId && !!form.baseUrl);
  const performanceFields = <VoicePerformanceFields group="表现" busy={busy} fieldError={fieldError}
    form={form} onPatch={onPatch} languages={languages} speedRange={speedRange}/>;
  return (<>
    <MediaRow id="voice" label="语音" value={unset || !form.serviceId ? '未选择' : !selectedService ? '原服务已删除，请重新选择' : `${selectedService.name} · ${form.sourceKind === 'preset' ? '预置音色' : '参考音频'}`} status={status} statusText={statusText} keys={!unset && selectedService?.enabled ? [
      {label:'音色', value:tone || (form.sourceKind === 'preset' ? '未选音色' : '未选参考音频'), group:'音色'},
      {label:'语速', value:`${Number(form.speed).toFixed(1)}×`, group:'表现'},
      {label:'情感强度', value:`情感 ${Number(form.emoAlpha).toFixed(1)}`, group:'表现'},
    ] : []}/>
    <MediaSheet id="voice" active={active} state={state} footer={<RoleSaveActions saveLabel={config === null && canConfigure ? '保存并启用语音' : undefined} allowDefaults={config === null && !!canConfigure && !fieldInvalid} count={count} pause={false} busy={busy || toggleBusy} invalid={showFieldErrors && fieldInvalid} error={error} onInvalidSubmit={showFieldErrors && fieldInvalid ? onRevealFirstIssue : undefined} onSave={() => void onSave()}/>}>
    {group => <div className="nd-voice">
      {!group && canConfigure && <div className="nd-voice-shortcuts">
        <strong>{tone || (usePreset ? '未选音色' : '未选参考音频')}</strong>
        <Button size="sm" variant="ghost" onClick={e => jump(e.currentTarget, '音色')}>选择音色</Button>
        <Button size="sm" icon="speaker" onClick={e => jump(e.currentTarget, '试听')}>前往试听</Button>
      </div>}
      <VoiceServiceFields
        group={canConfigure ? group : undefined}
        config={config}
        busy={busy}
        toggleBusy={toggleBusy}
        disabledSelectedService={disabledSelectedService}
        missingSelectedService={missingSelectedService}
        onToggleEnabled={onToggleEnabled}
        fieldError={fieldError}
        selectedService={selectedService}
        services={services}
        onSelectService={onSelectService}
        isLegacy={isLegacy}
        probe={probe}
        probeBusy={probeBusy}
        probeNotice={probeNotice}
        onRunProbe={onRunProbe}
        onOpenVoiceSettings={onOpenVoiceSettings}
        hasAvailableService={hasAvailableService}
        activeDefaultEngine={activeDefaultEngine}
        availableEngineEntries={availableEngineEntries}
        onPatch={onPatch}
        voices={voices}
        form={form}
      />
      {canConfigure && <>
      <VoiceTimbreFields
        presetOnly={!!selectedService?.config.speech}
        group={group}
        isLegacy={isLegacy}
        form={form}
        fieldError={fieldError}
        busy={busy}
        onPatch={onPatch}
        usePreset={usePreset}
        capabilities={capabilities}
        voices={voices}
        references={references}
        pendingFile={pendingFile}
        playback={playback}
        previewBusy={previewBusy}
        referenceError={referenceError}
        onReferenceChange={onReferenceChange}
        fileInput={fileInput}
        onSelectPendingReference={onSelectPendingReference}
        onClearPendingReference={onClearPendingReference}
        onStopPreview={onStopPreview}
        playBlob={playBlob}
        onSetReferenceError={onSetReferenceError}
        onSetNotice={onSetNotice}
        onRemoveReference={onRemoveReference}
        modes={modes}
        selectedMode={selectedMode}
      />
      <VoicePreviewFields key={form.serviceId}
        group={group}
        isLegacy={isLegacy}
        busy={busy}
        previewBusy={previewBusy}
        previewEmotion={previewEmotion}
        onPreviewEmotionChange={onPreviewEmotionChange}
        previewText={previewText}
        onPreviewTextChange={onPreviewTextChange}
        playback={playback}
        previewElapsed={previewElapsed}
        onRunPreview={onRunPreview}
        onCancelPreview={onCancelPreview}
        onStopPreview={onStopPreview}
        previewError={previewError}
        onSetNotice={onSetNotice}
      />
      {group === '表现' ? performanceFields : !group && (
        <Disclosure title="语言、语速和情感强度" description={`${form.language} · ${Number(form.speed).toFixed(1)}×`}
          open={tuning || tuningInvalid} onOpenChange={setTuning}>
          {performanceFields}
        </Disclosure>
      )}
      </>}
      {notice ? (
        <p className="nd-appearance-notice" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="nd-appearance-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>}
    </MediaSheet>
  </>);
}
