import { Button, Field, Input, Select, Textarea } from '../../ui';
import { VoiceWave } from '../../ui/voice-wave';
import { MediaGroup } from '../config/MediaSheet';
import { PREVIEW_EMOTION_PRESETS, type PlaybackSource } from './voice-panel-shared';

export function VoicePreviewFields({
  group,
  isLegacy,
  busy,
  previewBusy,
  previewEmotion,
  onPreviewEmotionChange,
  previewText,
  onPreviewTextChange,
  playback,
  previewElapsed,
  onRunPreview,
  onCancelPreview,
  onStopPreview,
  previewError,
  onSetNotice,
}: {
  group?: string;
  isLegacy: boolean;
  busy: boolean;
  previewBusy: boolean;
  previewEmotion: string;
  onPreviewEmotionChange: (value: string) => void;
  previewText: string;
  onPreviewTextChange: (value: string) => void;
  playback: { source: PlaybackSource; playing: boolean } | null;
  previewElapsed: number;
  onRunPreview: () => void;
  onCancelPreview: () => void;
  onStopPreview: () => void;
  previewError: string;
  onSetNotice: (value: string) => void;
}) {
  return <MediaGroup title="试听" group={group}>{!isLegacy ? (
    <Field
      label="试听情绪指令"
      hint="可选；留空由服务自动判断。CosyVoice 支持自然语言语气，IndexTTS 支持情绪词（对话中会由模型按语境自动标注）。"
    >
      <div className="nd-voice">
        <Select
          aria-label="预设试听情绪"
          disabled={busy || previewBusy}
          value={PREVIEW_EMOTION_PRESETS.includes(previewEmotion) ? previewEmotion : ''}
          onChange={event => onPreviewEmotionChange(event.target.value)}
        >
          <option value="">自动判断 / 自定义输入</option>
          {PREVIEW_EMOTION_PRESETS.map(item => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </Select>
        <Input
          aria-label="试听情绪指令"
          disabled={busy || previewBusy}
          maxLength={100}
          placeholder="例如：温柔轻声哄人、傲娇嘴硬（留空自动）"
          value={previewEmotion}
          onChange={event => onPreviewEmotionChange(event.target.value)}
        />
      </div>
    </Field>
  ) : null}

  <Field label="试听文本">
    <Textarea
      aria-label="试听文本"
      rows={2}
      disabled={busy || previewBusy}
      maxLength={4000}
      value={previewText}
      onChange={event => onPreviewTextChange(event.target.value)}
    />
  </Field>

  <div className="nd-appearance-actions nd-voice-preview-actions">
    <Button className="nd-voice-playback" disabled={busy} aria-busy={previewBusy || undefined} aria-disabled={previewBusy || undefined} onClick={() => void onRunPreview()}>
      {previewBusy ? <><VoiceWave state="synthesizing" />{`正在合成（${previewElapsed}s）…`}</> : '生成试听'}
    </Button>
    {previewBusy && <Button variant="ghost" onClick={onCancelPreview}>取消</Button>}
    <Button className="nd-voice-playback" disabled={playback?.source !== 'preview'} onClick={() => { onStopPreview(); onSetNotice('已停止试听。'); }}>
      {playback?.source === 'preview' && <VoiceWave state={playback.playing ? 'playing' : 'synthesizing'} />}停止播放
    </Button>
  </div>
  {previewError && <p role="alert" className="nd-appearance-error">{previewError}</p>}
  </MediaGroup>;
}
