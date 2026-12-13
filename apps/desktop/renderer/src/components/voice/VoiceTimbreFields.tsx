import type { RefObject } from 'react';
import { Button, Field, Input, Select, Textarea } from '../../ui';
import { VoiceWave } from '../../ui/voice-wave';
import { MediaGroup } from '../config/MediaSheet';
import { T3 } from '../config/config-texts';
import type {
  VoiceCapabilities,
  VoiceForm,
  VoicePresetVoice,
  VoiceReferenceItem,
  VoiceReferenceMode,
} from '../../voice-config';
import type { PlaybackSource } from './voice-panel-shared';

export function VoiceTimbreFields({
  group,
  presetOnly,
  isLegacy,
  form,
  fieldError,
  busy,
  onPatch,
  usePreset,
  capabilities,
  voices,
  references,
  pendingFile,
  playback,
  previewBusy,
  referenceError,
  onReferenceChange,
  fileInput,
  onSelectPendingReference,
  onClearPendingReference,
  onStopPreview,
  playBlob,
  onSetReferenceError,
  onSetNotice,
  onRemoveReference,
  modes,
  selectedMode,
}: {
  group?: string;
  presetOnly: boolean;
  isLegacy: boolean;
  form: VoiceForm;
  fieldError: (field: string) => string | undefined;
  busy: boolean;
  onPatch: (next: Partial<VoiceForm>) => void;
  usePreset: boolean;
  capabilities: VoiceCapabilities | null;
  voices: VoicePresetVoice[] | null;
  references: VoiceReferenceItem[];
  pendingFile: File | null;
  playback: { source: PlaybackSource; playing: boolean } | null;
  previewBusy: boolean;
  referenceError: string;
  onReferenceChange: (assetId: string) => void;
  fileInput: RefObject<HTMLInputElement | null>;
  onSelectPendingReference: (files: FileList | null) => void;
  onClearPendingReference: () => void;
  onStopPreview: () => void;
  playBlob: (blob: Blob, source: PlaybackSource) => void;
  onSetReferenceError: (value: string) => void;
  onSetNotice: (value: string) => void;
  onRemoveReference: (item: VoiceReferenceItem) => void;
  modes: VoiceReferenceMode[];
  selectedMode: VoiceReferenceMode | null;
}) {
  return <MediaGroup title="音色" group={group}>{!isLegacy ? (
    <Field label="音色来源" error={fieldError('sourceKind')}>
      <Select
        aria-label="音色来源"
        disabled={busy || presetOnly}
        value={form.sourceKind}
        onChange={event => onPatch({ sourceKind: event.target.value as VoiceForm['sourceKind'] })}
      >
        {!presetOnly && <option value="reference">参考音频</option>}
        <option value="preset">预置音色</option>
      </Select>
    </Field>
  ) : null}

  {usePreset ? (
    <Field
      label="预置音色"
      error={fieldError('voiceId')}
      hint={
        capabilities !== null && capabilities.presetVoices === false
          ? T3
          : voices && voices.length > 0
            ? undefined
            : '可手填音色 ID，或测试连接以获取音色列表。'
      }
    >
      {voices && voices.length > 0 ? (
        <Select
          aria-label="预置音色"
          disabled={busy}
          value={form.voiceId}
          onChange={event => onPatch({ voiceId: event.target.value })}
        >
          <option value="">请选择音色</option>
          {voices.map(voice => (
            <option key={voice.id} value={voice.id}>
              {voice.label || voice.id}
            </option>
          ))}
          {form.voiceId.length > 0 && !voices.some(voice => voice.id === form.voiceId) ? (
            <option value={form.voiceId}>{form.voiceId}（不在服务端列表）</option>
          ) : null}
        </Select>
      ) : (
        <Input
          aria-label="预置音色"
          disabled={busy}
          placeholder="音色 ID"
          value={form.voiceId}
          onChange={event => onPatch({ voiceId: event.target.value })}
        />
      )}
    </Field>
  ) : (
    <>
      <Field label="参考音频" error={fieldError('referenceAssetId')} hint="新录音可先试听，点击「保存」后才写入角色目录。使用中的录音不能删除。">
        <Select
          aria-label="参考音频"
          disabled={busy}
          value={form.referenceAssetId}
          onChange={event => onReferenceChange(event.target.value)}
        >
          <option value="">{pendingFile ? `待上传：${pendingFile.name}` : '请选择参考音频'}</option>
          {references.map(item => (
            <option key={item.assetId} value={item.assetId}>
              {item.fileName}
              {item.inUse ? '（使用中）' : ''}
            </option>
          ))}
          {form.referenceAssetId.length > 0 && !references.some(item => item.assetId === form.referenceAssetId) ? (
            <option value={form.referenceAssetId}>已选音频（列表里没有）</option>
          ) : null}
        </Select>
      </Field>
      <div className="nd-appearance-actions">
        <input
          ref={fileInput}
          type="file"
          accept="audio/wav,audio/mpeg,audio/flac,audio/ogg"
          className="nd-visually-hidden"
          onChange={event => onSelectPendingReference(event.target.files)}
        />
        <Button disabled={busy} onClick={() => fileInput.current?.click()}>
          选择参考音频
        </Button>
        {pendingFile ? (
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClearPendingReference}>
            取消待上传
          </Button>
        ) : null}
        <small className="nd-voice-note">支持 WAV、MP3、FLAC、OGG，单个不超过 32 MiB。</small>
      </div>
      {pendingFile ? (
        <div className="nd-voice-probe nd-voice-reference-playback">
          <small role="status">
            待上传：{pendingFile.name}（{(pendingFile.size / 1024).toFixed(1)} KiB）· 点击「保存」后正式写入
          </small>
          <Button size="sm" className="nd-voice-playback" disabled={busy || previewBusy}
            aria-busy={playback?.source === 'reference' && !playback.playing || undefined}
            onClick={() => {
              if (playback?.source === 'reference') { onStopPreview(); return; }
              onSetReferenceError(''); onSetNotice('');
              playBlob(pendingFile, 'reference');
            }}>
            {playback?.source === 'reference' ? <>
              <VoiceWave state={playback.playing ? 'playing' : 'synthesizing'} />
              {playback.playing ? '停止参考录音' : '取消载入录音'}
            </> : '播放参考录音'}
          </Button>
          {referenceError && <small role="alert" className="nd-appearance-error">{referenceError}</small>}
        </div>
      ) : null}
      {references.length > 0 ? (
        <ul className="nd-voice-references">
          {references.map(item => (
            <li key={item.assetId}>
              <span>
                {item.fileName}
                {item.inUse ? <em>使用中</em> : null}
              </span>
              <button type="button" disabled={busy || item.inUse} onClick={() => void onRemoveReference(item)}>
                删除
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="nd-appearance-empty">还没有上传参考音频。</p>
      )}
      {modes.length > 0 ? (
        <Field label="参考模式" error={fieldError('referenceMode')} hint="模式由当前服务声明，换服务后需要重新选择。">
          <Select
            aria-label="参考模式"
            disabled={busy}
            value={form.referenceMode}
            onChange={event => onPatch({ referenceMode: event.target.value })}
          >
            <option value="">请选择参考模式</option>
            {modes.map(mode => (
              <option key={mode.id} value={mode.id}>
                {mode.label}
                {mode.requiresReferenceText ? '（需参考文本）' : ''}
              </option>
            ))}
          </Select>
        </Field>
      ) : isLegacy ? null : (
        <p className="nd-appearance-hint">
          {capabilities === null
            ? '测试连接后可选择参考模式。'
            : '当前服务未声明参考音频模式，不能使用参考音频音色，请改用预置音色。'}
        </p>
      )}
      {selectedMode?.requiresReferenceText ? (
        <Field label="参考文本" error={fieldError('referenceText')} hint="服务要求与参考音频对应的文本，用于对齐音色。换录音后需要重新填写。">
          <Textarea
            aria-label="参考文本"
            rows={3}
            disabled={busy}
            value={form.referenceText}
            onChange={event => onPatch({ referenceText: event.target.value })}
          />
        </Field>
      ) : null}
    </>
  )}

  </MediaGroup>;
}
