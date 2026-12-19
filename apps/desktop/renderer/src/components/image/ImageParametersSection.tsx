import { useState } from 'react';
import { Disclosure, Field, Input, Select } from '../../ui';
import type { ImageForm } from '../../image-config';

type Props = {
  form: ImageForm;
  busy: boolean;
  cloud?: boolean;
  compact?: boolean;
  fieldError: (field: string) => string | undefined;
  onPatch: (next: Partial<ImageForm>) => void;
};

/** 参数纸笺分组：尺寸、采样与自动生成过场图字段保持不变。 */
export function ImageParametersSection({ form, busy, cloud, compact, fieldError, onPatch }: Props) {
  const mapped = (key: 'width' | 'height' | 'steps' | 'cfg' | 'sampler' | 'scheduler' | 'seed') =>
    cloud ? key === 'width' || key === 'height' : !form.workflows || Object.values(form.workflows).some(slot => !!slot?.mapping[key]);
  const [advanced, setAdvanced] = useState(!!compact);
  const fields = ['width', 'height', 'steps', 'cfg', 'sampler', 'scheduler', 'seed'] as const;
  const title = cloud ? '高级 · 画面尺寸' : '高级 · 尺寸与采样';
  return <>
    {fields.some(mapped) && <Disclosure title={title} open={advanced || fields.some(key => !!fieldError(key))} onOpenChange={setAdvanced}>
    <div className="nd-image-grid">
    {mapped('width') && <Field label="宽度" error={fieldError('width')}><Input data-sheet-focus={compact || undefined} type="number" min={256} max={2048} step={16} value={form.width} onChange={event => onPatch({ width: Number(event.target.value) })} /></Field>}
    {mapped('height') && <Field label="高度" error={fieldError('height')}><Input type="number" min={256} max={2048} step={16} value={form.height} onChange={event => onPatch({ height: Number(event.target.value) })} /></Field>}
    {mapped('steps') && <Field label="步数" error={fieldError('steps')}><Input type="number" min={1} max={150} value={form.steps} onChange={event => onPatch({ steps: Number(event.target.value) })} /></Field>}
    {mapped('cfg') && <Field label="CFG" error={fieldError('cfg')}><Input type="number" min={0} max={30} step={0.5} value={form.cfg} onChange={event => onPatch({ cfg: Number(event.target.value) })} /></Field>}
    {mapped('sampler') && <Field label="采样器" error={fieldError('sampler')}><Input value={form.sampler} onChange={event => onPatch({ sampler: event.target.value })} /></Field>}
    {mapped('scheduler') && <Field label="调度器" error={fieldError('scheduler')}><Input value={form.scheduler} onChange={event => onPatch({ scheduler: event.target.value })} /></Field>}
    {mapped('seed') && <Field label="种子" error={fieldError('seed')}>
      <Input
        type="number"
        min={0}
        value={form.seed === null ? '' : form.seed}
        placeholder="留空则每次随机"
        onChange={event => onPatch({ seed: event.target.value === '' ? null : Number(event.target.value) })}
      />
    </Field>}
    </div>
    </Disclosure>}
    <Field label="自动生成过场图" hint="用于单人和群聊，按窗口或房间冷却，可能产生费用。"><Select value={form.autoGenerateEnabled ? 'on' : 'off'} disabled={busy} onChange={e => onPatch({ autoGenerateEnabled: e.target.value === 'on' })}>
      <option value="off">关闭</option><option value="on">开启</option></Select></Field>
    {form.autoGenerateEnabled && <Field label="生成间隔（分钟）" error={fieldError('autoCooldownMinutes')} hint="0 表示不限制间隔。">
      <Input type="number" min={0} max={10080} step={1} value={form.autoCooldownMinutes} disabled={busy} onChange={e => onPatch({autoCooldownMinutes: Number(e.target.value)})}/>
    </Field>}
  </>;
}
