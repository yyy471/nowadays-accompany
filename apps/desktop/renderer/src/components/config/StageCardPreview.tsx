import { useState } from 'react';
import type { NowadaysStageCardSet } from '../../types';
import { Button, Field, IconButton, ReadingArea, Select } from '../../ui';

function Passage({ label, text }: { label: string; text?: string }) {
  if (!text) return null;
  return <div className="stage-preview-passage"><strong>{label}</strong><p>{text}</p></div>;
}

const povLabels = { auto: '跟随角色预设', first_person: '第一人称', third_person: '第三人称' };

/** 浏览阶段只影响预览，不改写卡上的默认起始阶段。 */
export function StageCardPreview({ card, reader = false }: { card: NowadaysStageCardSet; reader?: boolean }) {
  const [browsing, setBrowsing] = useState('');
  const stages = [...card.stages].sort((left, right) => left.order - right.order);
  const initial = stages.find(item => item.stageId === card.defaultStageId) ?? stages[0];
  const stage = stages.find(item => item.stageId === browsing) ?? initial;
  if (!stage) return null;
  const greetings = card.greetings.filter(item => (item.stageId ?? card.defaultStageId) === stage.stageId);
  const pov = stage.pov ?? card.defaultPov;
  const position = stages.indexOf(stage);
  // 结构化文档缺少单独的设定段时，解析器会用阶段标题占位，正文保存在其他分节。
  const titleOnly = reader && stage.profile.trim() === stage.title.trim();
  const previous = stages[position - 1];
  const next = stages[position + 1];
  const compact = reader && (stages.length > 5 || stages.some(item => item.title.length > 10));

  return <section className="stage-card-preview" aria-label="角色卡内容">
    <header className="role-card-preview-head">
      <h3 title={card.name}>{card.name}{card.englishName && `（${card.englishName}）`}</h3>
      <small>共 {stages.length} 个阶段 · {card.greetings.length} 条开场白</small>
    </header>
    {!reader && card.bio && <p>{card.bio}</p>}
    {stages.length > 1 ? <div className="stage-preview-nav">
      {!compact && <div className="stage-preview-stages" role="group" aria-label="查看阶段">
        {stages.map(item => <Button key={item.stageId} size="sm" aria-pressed={item.stageId === stage.stageId}
          variant={item.stageId === stage.stageId ? 'primary' : 'ghost'} onClick={() => setBrowsing(item.stageId)}>
          {reader ? item.title : `${item.order}. ${item.title}${item === initial ? '（默认）' : ''}`}
        </Button>)}
      </div>}
      {reader && <div className="stage-preview-picker">
        <IconButton icon="chev-left" label="上一阶段" disabled={!previous} onClick={() => previous && setBrowsing(previous.stageId)}/>
        <Field label="查看阶段">
          <Select value={stage.stageId} onChange={event => setBrowsing(event.target.value)}>
            {stages.map(item => <option key={item.stageId} value={item.stageId}>
              {item.order}. {item.title}{item.stageId === card.defaultStageId ? '（默认）' : ''}
            </option>)}
          </Select>
        </Field>
        <IconButton icon="chev-right" label="下一阶段" disabled={!next} onClick={() => next && setBrowsing(next.stageId)}/>
      </div>}
    </div> : !reader && <strong>{stage.order}. {stage.title}</strong>}
    <div key={stage.stageId} className="stage-preview-scroll" tabIndex={reader ? 0 : undefined}
      role={reader ? 'region' : undefined} aria-label={reader ? `阶段正文 · ${stage.title}` : undefined}>
      {reader && <div className="stage-preview-title">
        <h3>{stages.length > 1 && `${position + 1}. `}{stage.title}</h3>
        {stages.length > 1 && initial && <small>{initial === stage ? '默认起始阶段' : `起始阶段 · ${initial.title}`}</small>}
      </div>}
      <ReadingArea className="stage-preview-body" aria-label={stage.title}>
        {!titleOnly && <Passage label="核心设定与关系定位" text={stage.profile}/>}
        {(stage.appearance || stage.behavior || stage.boundary || stage.style || stage.phoneVoiceHint || pov ||
          stage.extraSections?.length || stage.terminalNote || stage.authorNotes) ? <details open={titleOnly}>
          <summary>{titleOnly ? '阶段设定' : '更多阶段设定'}</summary>
          <Passage label="外貌与状态描写" text={stage.appearance}/>
          <Passage label="行为准则与性格侧写" text={stage.behavior}/>
          <Passage label="互动边界" text={stage.boundary}/>
          <Passage label="现场文风与演出要求" text={stage.style}/>
          <Passage label="电话与自主通道口吻" text={stage.phoneVoiceHint}/>
          {pov && <Passage label="叙事人称" text={povLabels[pov]}/>}
          {stage.extraSections?.map((part, index) => <Passage key={index} label={part.title} text={part.content}/>)}
          <Passage label="终局说明" text={stage.terminalNote}/>
          <Passage label="作者备注" text={stage.authorNotes}/>
        </details> : null}
        {stage.examples.length > 0 && <details>
          <summary>示范对白（{stage.examples.length} 组）</summary>
          {stage.examples.map((example, index) => <div className="stage-preview-item" key={index}>
            <strong>{example.title || `示范 ${index + 1}`}{example.category && ` · ${example.category}`}</strong>
            <Passage label="本阶段的人物反应" text={example.reaction}/>
            {(example.turns?.length ? example.turns : [
              { speaker: 'user', content: example.user }, { speaker: 'assistant', content: example.assistant },
            ]).map((turn, position) => <Passage key={position} label={turn.speaker === 'user' ? '用户' : '角色'} text={turn.content}/>)}
          </div>)}
        </details>}
        {stage.transitions.length > 0 && <details>
          <summary>阶段流转（{stage.transitions.length} 条）</summary>
          {stage.transitions.map((rule, index) => <div className="stage-preview-item" key={index}>
            <strong>转到「{stages.find(item => item.stageId === rule.toStageId)?.title ?? rule.toStageId}」</strong>
            <Passage label="触发条件" text={rule.trigger}/><Passage label="排除条件" text={rule.exclude}/>
          </div>)}
        </details>}
        {greetings.length > 0 && <details>
          <summary>开场白（{greetings.length} 条）</summary>
          {greetings.map(item => <Passage key={item.id} label={item.title} text={item.content}/>)}
        </details>}
        {reader && <Passage label="角色简介" text={card.bio}/>}
      </ReadingArea>
    </div>
  </section>;
}
