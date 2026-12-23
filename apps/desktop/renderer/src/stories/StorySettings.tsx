import { createContext, useContext, useEffect, useState } from 'react';
import { Button, Disclosure, Field, Input, Select, Switch, Textarea } from '../ui';
import type { LibraryData, StoryDetail, StoryOptions } from './story-api';
import { drawingNames, optionsSummary, paceNames, voiceNames } from './preferences';

import { identity, modelOption, storyImageLimit } from '../../../../backend/src/domain/model-directory';

export const StoryConfiguration = createContext<(() => void) | undefined>(undefined);

interface Props {
  models: LibraryData['models'];
  options: StoryOptions;
  change: (next: StoryOptions) => void;
}

export function ModelFields({ slot, label, models, options, change, trial }: Props & {
  slot: 'writer' | 'director' | 'painter' | 'visualDirector'; label: string; trial?: boolean;
}) {
  const image = slot === 'painter';
  const visual = slot === 'visualDirector';
  const selected = options[slot];
  const legacy = visual && selected === undefined && options.useVisualDirector;
  const use = image ? 'image' : 'text';
  const candidates = models.filter(m => m.kind === use && m.enabled);
  const choice = modelOption(candidates, use, selected);
  const missing = !!selected && !choice;
  return <Field label={label + '型号'} error={missing && !visual ? '服务停用、连接已变更或型号已移除，请重新选择。' : undefined}
    hint={trial ? '只发送文字，不改变作品的绘影型号。' :
      visual ? (missing ? '原型号不可用，暂由本部执笔规划画面。' : '只在自动绘影时规划分镜，另计文字用量。') :
      choice && image ? (storyImageLimit(choice) ? '最多参考 ' + choice.referenceLimit + ' 张已授权图片' : '仅文生图') : undefined}>
    <Select truncateLabel value={choice ? String(candidates.indexOf(choice)) : missing ? 'missing' : legacy ? 'legacy' : ''} onChange={e => {
      const row = e.target.value === '' ? undefined : candidates[Number(e.target.value)];
      change({ ...options, [slot]: row ? identity(row) : null, ...(visual && { useVisualDirector: undefined }) });
    }}>
      <option value="" disabled={slot === 'writer'}>{image ? '不使用生图' : slot === 'writer' ? '请选择' : '与执笔共用'}</option>
      {legacy && <option value="legacy" disabled>沿用原指定模型（不可用时跟随执笔）</option>}
      {missing && <option value="missing" disabled>{selected.modelName} · 不可用</option>}
      {candidates.map((row, i) => <option value={i} key={row.resourceId + '/' + row.modelName}>
        {row.name} · {row.modelName}</option>)}
    </Select>
  </Field>;
}

export function StorySettings(props: Props & { expanded?: boolean }) {
  const { options: o, models, change } = props;
  const configure = useContext(StoryConfiguration);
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
      <section className="story-stack story-models" aria-label="本部模型">
        <div className="story-row">
          <h3>本部模型</h3>
          {configure && <Button size="sm" variant="ghost" onClick={configure}>管理模型服务</Button>}
        </div>
        {!models.some(m => m.enabled && m.kind === 'text') &&
          <p role="status">请在「设置 → 模型服务」添加并启用文字型号。返回后可以继续编辑这份构想。</p>}
        <ModelFields {...props} slot="writer" label="执笔" />
        <ModelFields {...props} slot="director" label="剧情导演" />
        {o.director && <>
          <p>每次续写额外请求一次剧情导演，会增加等待与消耗。</p>
          <Switch label="导演临时超时或限流时由执笔模型接替" checked={o.fallback} onCheckedChange={fallback => patch({ fallback })} />
        </>}
        <ModelFields {...props} slot="painter" label="绘影" />
        <ModelFields {...props} slot="visualDirector" label="画面导演" />
      </section>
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
          已发出的自动图片请求计次，手动绘影另计。次数不能保证金额。</p>
      </>}
      <div className="story-pair">{choice('perspective', '叙述视角', voiceNames)}{choice('pace', '叙事节奏', paceNames)}</div>
      {choice('background', '世界动态', { pause: '暂停远方主线', natural: '自然发展', active: '各方主动行动' })}
      <Field label="写作偏好" hint="选填，会持续影响后续文风。">
        <Textarea rows={2} maxLength={3000} value={o.style} placeholder="例如，少些解释，让人物用行动表达。"
          onChange={e => patch({ style: e.target.value })} />
      </Field>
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
  const elapsed = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
  return <span className="story-elapsed">{label} · {elapsed}</span>;
}
