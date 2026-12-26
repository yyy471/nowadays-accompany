import { storyOutputTokens } from '../../../../backend/src/domain/story';
import { ReasoningField } from '../components/model/ReasoningField';
import { createContext, useContext, useEffect, useId, useState } from 'react';
import { Button, Disclosure, Field, Input, Select, Switch, Textarea } from '../ui';
import type { LibraryData, StoryDetail, StoryOptions } from './story-api';
import { drawingNames, optionsSummary, paceNames, voiceNames } from './preferences';
import { WritingPicker } from '../writing/WritingPicker';

import { identity, modelOption, storyImageLimit } from '../../../../backend/src/domain/model-directory';

export const StoryConfiguration = createContext<(() => void) | undefined>(undefined);

interface Props {
  models: LibraryData['models'];
  options: StoryOptions;
  change: (next: StoryOptions) => void;
}

const drawingNotes: Record<StoryOptions['drawing'], string> = {
  manual: '仅在手动点击时出图。',
  places: '首次抵达新地点时后台绘制，手动绘影另计。',
  keyframes: '自动绘制封面与关键场景。续写后无可用画面时补一张环境图，计入本卷上限。手动绘影另计。',
  cinema: '后台绘制封面与多分镜高精图，消耗较高。',
};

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
  const fieldLabel = label.endsWith('模型') || label.endsWith('导演') ? label : label + '模型';
  return <Field label={fieldLabel} error={missing && !visual ? '原模型不可用，请重新选择。' : undefined}
    hint={trial ? '仅发送文字，不影响作品绘影模型。' :
      visual ? (missing ? '原模型不可用，暂由执笔规划。' : '自动绘影时规划分镜。') :
      choice && image ? (storyImageLimit(choice) ? '最多参考 ' + choice.referenceLimit + ' 张图' : '仅文生图') : undefined}>
    <Select truncateLabel value={choice ? String(candidates.indexOf(choice)) : missing ? 'missing' : legacy ? 'legacy' : ''} onChange={e => {
      const row = e.target.value === '' ? undefined : candidates[Number(e.target.value)];
      change({ ...options, [slot]: row ? identity(row) : null, ...(visual && { useVisualDirector: undefined }) });
    }}>
      <option value="" disabled={slot === 'writer'}>{image ? '不启用绘影' : slot === 'writer' ? '请选择' : '由执笔兼任'}</option>
      {legacy && <option value="legacy" disabled>跟随原指定模型</option>}
      {missing && <option value="missing" disabled>{selected.modelName} · 不可用</option>}
      {candidates.map((row, i) => <option value={i} key={row.resourceId + '/' + row.modelName}>
        {row.name} · {row.modelName}</option>)}
    </Select>
  </Field>;
}

export function StorySettings(props: Props & {
  expanded?: boolean; imported?: boolean; creation?: boolean; configureDisabledReason?: string;
}) {
  const { options: o, models, change, configureDisabledReason } = props;
  const configure = useContext(StoryConfiguration);
  const configureHint = useId();
  function patch(next: Partial<StoryOptions>) { change({ ...o, ...next }); }
  function choice<K extends 'pace' | 'background' | 'perspective' | 'drawing'>(key: K, label: string,
    names: Record<StoryOptions[K], string>) {
    return <Field label={label}>
      <Select value={o[key]} onChange={e => patch({ [key]: e.target.value })}>
        {Object.entries<string>(names).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </Select>
    </Field>;
  }
  function textModel(slot: 'writer' | 'director' | 'visualDirector', short = false) {
    const row = modelOption(models, 'text', o[slot]);
    if (!row) return;
    // 规划档也用于灵感、场记和分镜，用最短任务的输出空间筛选预算。
    return { ...row, maxOutputTokens: storyOutputTokens(short ? 'ideas' : 'write', row.maxOutputTokens, row.contextWindowTokens) };
  }
  const fields = (
    <div className="story-stack story-options">
      <section className="story-settings-group" aria-label="文字模型与思考">
        <div className="story-row">
          <h3>文字模型与思考</h3>
          {configure && <Button size="sm" variant="ghost" onClick={configure} disabled={!!configureDisabledReason}
            aria-describedby={configureDisabledReason ? configureHint : undefined}>管理模型服务</Button>}
        </div>
        {configure && configureDisabledReason && <small className="story-settings-note" id={configureHint}
          role="status">{configureDisabledReason}</small>}
        {props.creation && <small className="story-settings-note">更改会自动保存到创作草稿。</small>}
        {!models.some(m => m.enabled && m.kind === 'text') &&
          <small role="status">请先在「设置 → 模型服务」启用文字模型。</small>}
        <ModelFields {...props} slot="writer" label="执笔" />
        <div className="story-pair">
          <ReasoningField label="正文思考等级" model={textModel('writer')} value={o.writeReasoningEffort}
            onChange={writeReasoningEffort => patch({ writeReasoningEffort })} hint="开篇与正文续写。" />
          <ReasoningField label="规划与分析思考等级" model={textModel('writer', true)} value={o.analysisReasoningEffort}
            onChange={analysisReasoningEffort => patch({ analysisReasoningEffort })} hint="构思、审读、灵感、编年史和执笔承担的导演任务。" />
        </div>
        <div className={o.director ? 'story-pair' : undefined}>
          <ModelFields {...props} slot="director" label="剧情导演" />
          {o.director && <ReasoningField label="剧情导演思考等级" model={textModel('director', true)}
            value={o.directorReasoningEffort}
            onChange={directorReasoningEffort => patch({ directorReasoningEffort })} hint="剧情调度、场记和原作核对。" />}
        </div>
        {o.director && <Switch label="超时由执笔接替" checked={o.fallback} onCheckedChange={fallback => patch({ fallback })} />}
      </section>
      <section className="story-settings-group" aria-label="绘影">
        <h3>绘影</h3>
        <ModelFields {...props} slot="painter" label="绘影" />
        {o.painter && <>
          <div className="story-pair">
            {choice('drawing', '自动绘影', drawingNames)}
            <Field label="每卷上限" hint="留空不限，填 0 暂停。">
              <Input type="number" min={0} max={10000} step={1} value={o.imageLimit ?? ''} placeholder="不限"
                onChange={e => patch({ imageLimit: e.target.value === '' ? null : Math.min(10000, Math.max(0, Math.floor(Number(e.target.value)))) })} />
            </Field>
          </div>
          <small className="story-settings-note">{drawingNotes[o.drawing]}</small>
          <div className={o.visualDirector ? 'story-pair' : undefined}>
            <ModelFields {...props} slot="visualDirector" label="画面导演" />
            {o.visualDirector && <ReasoningField label="画面导演思考等级" model={textModel('visualDirector', true)}
              value={o.visualReasoningEffort}
              onChange={visualReasoningEffort => patch({ visualReasoningEffort })} />}
          </div>
        </>}
      </section>
      <section className="story-settings-group" aria-label="叙事偏好">
        <h3>叙事偏好</h3>
        <div className="story-settings-trio">
          {choice('perspective', '叙述视角', voiceNames)}
          {choice('pace', '叙事节奏', paceNames)}
          {choice('background', '世界动态', { pause: '暂停远方主线', natural: '自然发展', active: '各方主动行动' })}
        </div>
        <WritingPicker value={o.writing} mode="story" model={o.writer} onChange={writing => patch({ writing })} />
        {props.imported && <div className="story-stack">
          <Switch label="校对原作事实" checked={!!o.checkNovelFacts} onCheckedChange={checkNovelFacts => patch({ checkNovelFacts })} />
          <small>发布每轮正文前，由剧情导演或执笔模型额外核对人物见闻、时间和证据。发现冲突时最多重写一次，均按模型用量计费。</small>
        </div>}
        <Field label="写作偏好（选填）">
          <Textarea rows={2} maxLength={3000} value={o.style} placeholder="例如：克制少解释，多用动作与对白推进。"
            onChange={e => patch({ style: e.target.value })} />
        </Field>
      </section>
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
