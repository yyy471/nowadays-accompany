import { Field, Select } from '../../ui';
import { MediaGroup } from '../config/MediaSheet';
import type { VoiceForm, VoiceSpeedRange } from '../../voice-config';

export function VoicePerformanceFields({
  group,
  busy,
  fieldError,
  form,
  onPatch,
  languages,
  speedRange,
}: {
  group?: string;
  busy: boolean;
  fieldError: (field: string) => string | undefined;
  form: VoiceForm;
  onPatch: (next: Partial<VoiceForm>) => void;
  languages: string[];
  speedRange: VoiceSpeedRange | null;
}) {
  return <MediaGroup title="表现" group={group}><div className="config-media-performance"><Field label="语言" error={fieldError('language')}>
    <Select aria-label="语言" disabled={busy} value={form.language} onChange={event => onPatch({ language: event.target.value })}>
      {[...new Set([...(languages.length ? languages : ['auto', 'zh', 'ja', 'en']), form.language])].map(code => (
        <option key={code} value={code}>{({ auto: '自动判断', zh: '中文', ja: '日语', en: '英语' } as Record<string, string>)[code] ?? code}</option>
      ))}
    </Select>
  </Field>

  <Field label="语速" error={fieldError('speed')}><div className="config-media-range">
    <input
      aria-label="语速"
      aria-invalid={fieldError('speed') ? true : undefined}
      type="range"
      step="0.1"
      min={speedRange?.min ?? Math.min(0.5, form.speed)}
      max={speedRange?.max ?? Math.max(2, form.speed)}
      disabled={busy}
      value={String(form.speed)}
      onChange={event => onPatch({ speed: Number(event.target.value) })}
    /><output>{Number(form.speed).toFixed(1)}×</output></div>
  </Field></div>

  <Field label="情感强度"><div className="config-media-range">
    <input
      aria-label="情感强度"
      type="range"
      step="0.1"
      min="0"
      max="1"
      disabled={busy}
      value={String(form.emoAlpha)}
      onChange={event => onPatch({ emoAlpha: Number(event.target.value) })}
    /><output>{Number(form.emoAlpha).toFixed(1)}</output></div>
  </Field>

  </MediaGroup>;
}
