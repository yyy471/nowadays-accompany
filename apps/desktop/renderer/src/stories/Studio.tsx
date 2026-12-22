import { useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Icon, Input, Select, Textarea, useConfirm } from '../ui';
import { covers, emptyPlan, samples } from './samples';
import { startBook, type Book, type Plan } from './story';

interface StudioProps {
  draft: Plan | null;
  save: (plan: Plan | null) => void;
  start: (book: Book) => void;
  back: () => void;
}

export function Studio({ draft, save, start, back }: StudioProps) {
  const [review, setReview] = useState(!!draft?.title);
  const [ideas, setIdeas] = useState(false);
  const confirm = useConfirm();
  const plan = draft ?? emptyPlan;
  const update = (value: Partial<Plan>) => save({ ...plan, ...value });
  const field = (key: keyof Omit<Plan, 'motif'>, label: string, rows?: number) => (
    <Field label={label}>{rows
      ? <Textarea rows={rows} value={plan[key]} onChange={e => update({ [key]: e.target.value })} />
      : <Input value={plan[key]} onChange={e => update({ [key]: e.target.value })} />}</Field>
  );

  function preview() {
    update({
      title: plan.title || '未命名的故事', genre: plan.genre || '自由故事',
      scene: plan.scene || '序幕', opening: plan.opening || plan.premise,
    });
    setReview(true);
  }

  async function discard() {
    if (await confirm({ title: '放弃创作草稿？', description: '这份尚未开演的企划会被删除。',
      confirmLabel: '放弃草稿', tone: 'danger' })) { save(null); back(); }
  }

  return <main className="story-stage story-studio">
    <img className="story-art" src={covers[plan.motif].graphic} alt="" />
    <header className="story-mast">
      <ControlButton className="story-link" onClick={back}><Icon name="chev-left" />返回选书</ControlButton>
      {draft && <ControlButton className="story-link" onClick={discard}>放弃草稿</ControlButton>}
    </header>
    <div className="story-canvas" key={String(review)}>
      <section className="story-sheet story-stack">
        <div className="story-intro">
          <span>互动故事　／　{review ? '首卷企划' : '新建故事'}</span>
          <h1>{review ? plan.title || '故事企划' : '想走进怎样的故事？'}</h1>
          <p>{review ? '离线试阅会按这里的文字开演。未接入导演、绘影与 Agent。'
            : '写下一句构想，或选一则灵感试读。草稿仅保存在本机。'}</p>
        </div>
        {!review ? <>
          <Field label="故事构想"><Textarea rows={4} value={plan.premise}
            placeholder="例如，我在一列开往夏天的慢车上，遇见了十年前的自己。"
            onChange={e => update({ premise: e.target.value, opening: plan.opening === plan.premise ? '' : plan.opening })} /></Field>
          <div className="story-row">
            <Button variant="ghost" icon="bolt" aria-expanded={ideas} onClick={() => setIdeas(!ideas)}>寻找灵感</Button>
            <Button variant="primary" disabled={!plan.premise.trim()} onClick={preview}>预览企划</Button>
          </div>
          {ideas && <div className="story-stack">
            {samples.map(({ start: _start, follow: _follow, ...sample }) =>
              <ControlButton key={sample.motif} className="story-idea" onClick={() => {
                save({ ...sample, volume: '第一卷' });
                setIdeas(false);
              }}>
                <img src={covers[sample.motif].graphic} alt="" />
                <span><b>{sample.genre}</b>{sample.premise}</span>
              </ControlButton>)}
          </div>}
        </> : <>
          <div className="story-pair">{field('title', '片名')}{field('genre', '题材')}</div>
          {field('premise', '首卷简介', 2)}
          {field('opening', '开篇正文', 4)}
          <Disclosure title="人物与世界" description={[plan.person, plan.place].filter(Boolean).join(' · ') || '选填'}>
            <div className="story-stack">
              <div className="story-pair">{field('person', '同行人物')}{field('bond', '初始关系')}</div>
              {field('place', '初始场景')}{field('fact', '世界书条目', 2)}{field('goal', '当前方向')}
            </div>
          </Disclosure>
          <Disclosure title="开演设置" description={'第一卷 · ' + plan.scene + '　／　手动播放'}>
            <div className="story-stack">
              {field('scene', '第一卷卷名')}
              <Field label="艺术封面"><Select value={plan.motif}
                onChange={e => update({ motif: e.target.value as Plan['motif'] })}>
                {Object.entries(covers).map(([id, art]) => <option key={id} value={id}>{art.label}</option>)}
              </Select></Field>
              <p>使用本地艺术封面与手写开篇，暂无自动续写和绘影消耗。</p>
            </div>
          </Disclosure>
          <div className="story-row">
            <Button variant="ghost" onClick={() => setReview(false)}>返回构想</Button>
            <Button variant="primary" icon="play" disabled={!plan.title.trim() || !plan.opening.trim()}
              onClick={() => start(startBook({ ...plan, title: plan.title.trim(), genre: plan.genre.trim() || '自由故事',
                scene: plan.scene.trim() || '序幕' }, crypto.randomUUID()))}>开始故事</Button>
          </div>
        </>}
      </section>
    </div>
  </main>;
}
