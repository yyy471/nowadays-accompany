import { Button, Checkbox, Field, Select } from '../../ui';
import { MediaGroup, MediaServiceStart } from '../config/MediaSheet';
import { T25, T33, T34 } from '../config/config-texts';
import {
  pickPresetVoiceForEngine,
  type VoiceConfigView,
  type VoiceEngineStatus,
  type VoiceForm,
  type VoicePresetVoice,
  type VoiceProbeResult,
  type VoiceServiceItem,
} from '../../voice-config';
import { formatVoiceEngineLabel, VoiceProbeFeedback, VoiceProbeSummaryBox } from './VoiceProbeView';
import type { VoiceProbeNotice } from './use-voice-probe';

export function VoiceServiceFields({
  group,
  config,
  busy,
  toggleBusy,
  disabledSelectedService,
  missingSelectedService,
  onToggleEnabled,
  fieldError,
  selectedService,
  services,
  onSelectService,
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
  form,
}: {
  group?: string;
  config: VoiceConfigView | null;
  busy: boolean;
  toggleBusy: boolean;
  disabledSelectedService: boolean;
  missingSelectedService: boolean;
  onToggleEnabled: (next: boolean) => void;
  fieldError: (field: string) => string | undefined;
  selectedService: VoiceServiceItem | null;
  services: VoiceServiceItem[];
  onSelectService: (serviceId: string) => void;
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
  form: VoiceForm;
}) {
  return <MediaGroup title="服务" group={group}>

    {config && <label className="nd-voice-toggle">
      <Checkbox checked={config.enabled !== false}
        disabled={busy || toggleBusy || (config.enabled === false && (disabledSelectedService || missingSelectedService))}
        onChange={event => void onToggleEnabled(event.target.checked)}/>
      <span>启用角色语音</span>
      <small>{config.enabled === false ? '保留配置，暂停朗读。' : '对话会按句合成语音。'}</small>
    </label>}
    {!hasAvailableService && !(!form.serviceId && form.baseUrl) ?
      <MediaServiceStart kind="语音" services={services} missing={missingSelectedService} onOpen={onOpenVoiceSettings}/> : <>
    <Field
      label="语音服务"
      error={fieldError('serviceId')}
      hint={
        selectedService
          ? `${selectedService.config.speech ? '云端预置语音 · ' + selectedService.config.speech.model : selectedService.config.protocol === 'indextts' ? '旧 IndexTTS 协议（仅试听验证）' : '统一语音协议'} · ${selectedService.config.baseUrl}`
          : config !== null && !config.serviceId && config.baseUrl
            ? `当前沿用直连地址 ${config.baseUrl}；建议改为选择设置中维护的全局语音服务。`
            : '在「设置 → 模型 → 语音」管理服务。'
      }
    >
      <div className="nd-voice-service-row">
        <Select truncateLabel
          aria-label="语音服务"
          disabled={busy}
          value={form.serviceId}
          onChange={event => onSelectService(event.target.value)}
        >
          {services.length === 0 ? <option value="">还没有语音服务</option> : null}
          {services.length > 0 && form.serviceId === '' ? (
            <option value="">请选择语音服务</option>
          ) : null}
          {missingSelectedService ? (
            <option value={form.serviceId} disabled>{T34.option}</option>
          ) : null}
          {services.map(service => (
            <option key={service.serviceId} value={service.serviceId} disabled={!service.enabled}>
              {service.name}
              {service.enabled ? '' : T33.optionSuffix}
            </option>
          ))}
        </Select>
        {selectedService && !isLegacy ? (
          <Button
            busy={probeBusy}
            disabled={busy || disabledSelectedService}
            onClick={() => void onRunProbe()}
          >
            {probeBusy ? '正在测试…' : '测试连接'}
          </Button>
        ) : null}
        {onOpenVoiceSettings ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              onOpenVoiceSettings(
                !hasAvailableService ? { createNew: true } : selectedService
                  ? { serviceId: selectedService.serviceId }
                  : undefined,
              )
            }
          >
            {disabledSelectedService && selectedService ? `去启用「${selectedService.name}」` : hasAvailableService ? T25.manage : '添加语音服务'}
          </Button>
        ) : null}
      </div>
      {missingSelectedService ? (
        <p role="alert" className="nd-appearance-hint nd-voice-warn">
          当前所选语音服务已不存在，请重新选择或前往设置新建。
        </p>
      ) : null}
      {disabledSelectedService ? (
        <p role="alert" className="nd-appearance-hint nd-voice-warn">
          {T33.selectedNote}
        </p>
      ) : null}
      {isLegacy && selectedService ? (
        <small className="nd-voice-note">旧 IndexTTS 协议没有探测接口，请直接用下方试听验证连接。</small>
      ) : null}
    </Field>

    <VoiceProbeFeedback busy={probeBusy} notice={probeNotice}/>
    <VoiceProbeSummaryBox probe={probe} />

    {selectedService?.enabled && !isLegacy && (availableEngineEntries.length > 0 || form.ttsEngine.length > 0 || activeDefaultEngine) ? (
      <Field
        label="语音引擎"
        error={fieldError('ttsEngine')}
        hint={
          activeDefaultEngine
            ? `服务默认使用 ${activeDefaultEngine}，可以单独为角色选择。`
            : '由当前服务探测声明；留空则使用服务端默认引擎。'
        }
      >
        <Select
          aria-label="语音引擎"
          disabled={busy}
          value={form.ttsEngine}
          onChange={event => {
            const nextEngine = event.target.value;
            const mappedVoiceId =
              form.sourceKind === 'preset' && voices
                ? pickPresetVoiceForEngine(voices, form.voiceId, nextEngine)
                : form.voiceId;
            onPatch({ ttsEngine: nextEngine, voiceId: mappedVoiceId });
          }}
        >
          <option value="">
            {activeDefaultEngine ? `跟随服务默认（${activeDefaultEngine}）` : '跟随服务默认'}
          </option>
          {availableEngineEntries.map(([id, status]) => (
            <option key={id} value={id}>
              {formatVoiceEngineLabel(id, status, activeDefaultEngine)}
            </option>
          ))}
          {form.ttsEngine.length > 0 && !availableEngineEntries.some(([id]) => id === form.ttsEngine) ? (
            <option value={form.ttsEngine}>{form.ttsEngine}（未在当前探测列表）</option>
          ) : null}
        </Select>
      </Field>
    ) : null}

    </>}
  </MediaGroup>;
}
