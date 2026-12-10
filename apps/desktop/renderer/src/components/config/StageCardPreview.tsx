import { useState } from 'react';
import type { NowadaysStageCardSet } from '../../types';
import { Button } from '../../ui';

function Passage({ label, text }: { label: string; text?: string }) {
  if (!text) return null;
  return <div className="stage-preview-passage"><strong>{label}</strong><p>{text}</p></div>;
}

const povLabels = { auto: '跟随角色预设', first_person: '第一人称', third_person: '第三人称' };

/** 浏览阶段只影响预览，不改写卡上的默认起始阶段。 */
export function StageCardPreview({ card }: { card: NowadaysStageCardSet }) {
  const [browsing, setBrowsing] = useState('');
  const stages = [...card.stages].sort((left, right) => left.order - right.order);
  const stage = stages.find(item => item.stageId === browsing)
    ?? stages.find(item => item.stageId === card.defaultStageId) ?? stages[0];
  if (!stage) return null;
  const greetings = card.greetings.filter(item => (item.stageId ?? card.defaultStageId) === stage.stageId);
  const pov = stage.pov ?? card.defaultPov;

  return <section className="stage-card-preview" aria-label="角色卡内容">
    <header className="role-card-preview-head">
      <h3>{card.name}{card.englishName && `（${card.englishName}）`}</h3>
      <small>共 {stages.length} 个阶段 · {card.greetings.length} 条开场白</small>
    </header>
    {card.bio && <p>{card.bio}</p>}
    {stages.length > 1
      ? <div className="stage-preview-stages" role="group" aria-label="查看阶段">
        {stages.map(item => <Button key={item.stageId} size="sm" aria-pressed={item.stageId === stage.stageId}
          variant={item.stageId === stage.stageId ? 'primary' : 'ghost'} onClick={() => setBrowsing(item.stageId)}>
          {item.order}. {item.title}{item.stageId === card.defaultStageId ? '（默认）' : ''}
        </Button>)}
      </div>
      : <strong>{stage.order}. {stage.title}</strong>}
    <div key={stage.stageId} className="stage-preview-body">
      <Passage label="核心设定与关系定位" text={stage.profile}/>
      {(stage.appearance || stage.behavior || stage.boundary || stage.style || stage.phoneVoiceHint || pov ||
        stage.extraSections?.length || stage.terminalNote || stage.authorNotes) ? <details>
        <summary>更多阶段设定</summary>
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
    </div>
  </section>;
}
