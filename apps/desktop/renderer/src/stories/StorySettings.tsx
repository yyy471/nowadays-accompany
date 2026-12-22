import { useEffect, useState } from 'react';
import { Disclosure, EditableCombobox, Field, Input, Select, Switch, Textarea } from '../ui';
import type { LibraryData, StoryDetail, StoryOptions } from './story-api';
import { drawingNames, optionsSummary, paceNames, voiceNames } from './preferences';

interface Props {
  models: LibraryData['models'];
  options: StoryOptions;
  change: (next: StoryOptions) => void;
}

export function ModelFields({ slot, label, models, options, change }: Props & { slot: 'writer' | 'director' | 'painter'; label: string }) {
  const image = slot === 'painter';
  const optional = slot !== 'writer';
  const selected = options[slot];
  const candidates = models.filter(m => !image || m.protocol === 'openai-chat' || m.protocol === 'openai-responses');
  const missing = !!selected && !candidates.some(m => m.resourceId === selected.resourceId);
  const names = image ? ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2'] :
    candidates.filter(c => c.resourceId === selected?.resourceId).map(c => c.modelName).filter(Boolean);
  return <div className="story-pair">
    <Field label={label + '服务'} error={missing ? '未启用或已移除' : undefined}>
      <Select value={selected?.resourceId ?? ''} onChange={e => {
        const row = candidates.find(m => m.resourceId === e.target.value);
        change({ ...options, [slot]: row ? { resourceId: row.resourceId, modelName: image ? names[0] : row.modelName } : null });
      }}>
        <option value="" disabled={!optional}>{image ? '不使用生图' : optional ? '与执笔共用' : '请选择'}</option>
        {missing && <option value={selected.resourceId} disabled>服务不可用</option>}
        {candidates.map(row => <option value={row.resourceId} key={row.resourceId}>{row.name}</option>)}
      </Select>
    </Field>
    {selected && <Field label={label + '型号'}>
      <EditableCombobox listLabel={label + '型号建议'} value={selected.modelName} options={names} maxLength={300}
        onChange={modelName => change({ ...options, [slot]: { ...selected, modelName } })} />
    </Field>}
  </div>;
}

export function StorySettings(props: Props & { expanded?: boolean }) {
  const { options: o, models, change } = props;
  function patch(next: Partial<StoryOptions>) { change({ ...o, ...next }); }
  function choice<K extends 'pace' | 'background' | 'perspective' | 'drawing'>(key: K, label: string,
    names: Record<StoryOptions[K], string>) {
    return <Field label={label}>
      <Select value={o[key]} onChange={e => patch({ [key]: e.target.value })}>
        {Object.entries<string>(names).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </Select>
    </Field>;
  }
  const fields = (
    <div className="story-stack story-options">
      {!models.length && <p role="status">请先在「设置 → 模型」添加并启用文字服务。构想会保留在本机。</p>}
      <ModelFields {...props} slot="writer" label="执笔" />
      <div className="story-pair">{choice('perspective', '叙述视角', voiceNames)}{choice('pace', '叙事节奏', paceNames)}</div>
      {choice('background', '世界动态', { pause: '暂停远方主线', natural: '自然发展', active: '各方主动行动' })}
      <Field label="写作偏好" hint="选填，会持续影响后续文风。">
        <Textarea rows={2} maxLength={3000} value={o.style} placeholder="例如，少些解释，让人物用行动表达。"
          onChange={e => patch({ style: e.target.value })} />
      </Field>
      <Disclosure title="独立导演" description={o.director?.modelName || '执笔模型同时把握节奏'} defaultOpen={!!o.director}>
        <div className="story-stack">
          <ModelFields {...props} slot="director" label="导演" />
          {o.director && <>
            <p>每次续写额外请求一次导演模型，会增加等待与消耗。</p>
            <Switch label="导演临时超时或限流时由执笔模型接替" checked={o.fallback} onCheckedChange={fallback => patch({ fallback })} />
          </>}
        </div>
      </Disclosure>
      <ModelFields {...props} slot="painter" label="绘影" />
      {o.painter && <>
        <div className="story-pair">
          {choice('drawing', '自动绘影', drawingNames)}
          <Field label="每卷自动绘影上限" hint="留空不限，填 0 暂停。">
            <Input type="number" min={0} max={10000} step={1} value={o.imageLimit ?? ''} placeholder="不限次数"
              onChange={e => patch({ imageLimit: e.target.value === '' ? null : Math.min(10000, Math.max(0, Math.floor(Number(e.target.value)))) })} />
          </Field>
        </div>
        <p>{o.drawing === 'manual' ? '仅在手动请求时出图。'
          : o.drawing === 'places' ? '只在首次到达新地点时自动绘制，开卷不另画封面。'
          : '自动出图包含卷首封面，图片在后台生成。'}
          {o.drawing === 'cinema' && '电影全帧会为多个分镜分别生成高精图片，费用较高。'}
          {o.drawing !== 'manual' && '有自动场景图时，执笔模型在后台为本轮规划一次，文字用量另计。'}
          已发出的自动图片请求计次，手动绘影另计。次数不能保证金额。</p>
      </>}
    </div>
  );
  return props.expanded ? fields : <Disclosure title="故事设置" description={optionsSummary(o)} defaultOpen={!o.writer}>
    {fields}
  </Disclosure>;
}

export function Usage({ story }: { story: StoryDetail }) {
  const c = story.costs;
  const limit = story.options.imageLimit;
  return <div className="story-stack story-usage">
    <p>本部共请求 {c.requests} 次，含试画在内的绘影共 {c.images} 次。本卷自动绘影 {c.automatic}{limit === null ? '' : ' / ' + limit} 次。
      {limit !== null && c.automatic >= limit && '已暂停自动绘影。'}</p>
    <p>已报告输入 {c.input}，输出 {c.output} 个 token。
      {c.actualUsd !== null && '服务回报 $' + c.actualUsd.toFixed(4) + '。'}
      {c.estimatedUsd !== null && '按公开单价估算 $' + c.estimatedUsd.toFixed(4) + '。'}
      {c.unknown > 0 && c.unknown + ' 次费用未知。'}以服务商账单为准。</p>
  </div>;
}

/** 耗时只在本地计时，不轮询模型。 */
export function Elapsed({ label, since }: { label: string; since?: number }) {
  const [opened] = useState(Date.now);
  const start = since ?? opened;
  const [seconds, setSeconds] = useState(() => Math.floor((Date.now() - start) / 1000));
  useEffect(() => {
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [start]);
  return <span className="story-elapsed">{label} · {seconds} 秒</span>;
}
