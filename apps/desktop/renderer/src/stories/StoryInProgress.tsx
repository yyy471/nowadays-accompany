import { useState } from 'react';
import { Button, Field, IconButton, Select } from '../ui';
import flight from './art/flight.webp';
import type { PublicPreview } from './story-api';
import { Elapsed } from './StorySettings';

export function StoryInProgress({ progress, idea, stop }: { progress: PublicPreview; idea: string; stop: () => void }) {
  const [index, choose] = useState(0);
  const items = progress.samples ?? [];
  const current = items[index];
  const world = items.filter(item => item.kind === 'world').length;
  const people = items.length - world;
  const done = (progress.articles ?? 0) + (progress.characters ?? 0);
  const goal = Math.max(items.length, done);
  const status = progress.stage || '正在构思';
  return <>
    <div className="story-stop-project">
      <Elapsed label={status} />
      <Button onClick={stop}>停止生成</Button>
    </div>
    <article className="story-draft-pages" aria-label="企划预览">
      <section className="story-draft-copy">
        <div className="story-work-title">
          <span className="story-bookmark" aria-hidden="true" />
          <h1>{progress.title || '正在铺开故事…'}</h1>
        </div>
        {progress.volume && <h2>{progress.volume}</h2>}
        <p>{progress.premise || idea}</p>
        {progress.protagonist && <>
          <h2>主角</h2>
          <p>{progress.protagonist}</p>
        </>}
      </section>
      <section className="story-draft-index" aria-label="世界与人物">
        {current ? <>
          <div className="story-work-title">
            <h2>世界与人物</h2>
            <small aria-live="polite">已写 {done} / {goal}</small>
          </div>
          <p className="story-draft-count">
            {Math.max(world, progress.articles ?? 0)} 条世界设定　·　{Math.max(people, progress.characters ?? 0)} 位人物
          </p>
          <div className="story-sample-nav">
            <Field label="试读草稿">
              <Select truncateLabel value={index} onChange={e => choose(Number(e.target.value))}>
                {items.map((item, i) => <option key={i} value={i}>{item.group} · {item.title}</option>)}
              </Select>
            </Field>
            <IconButton icon="chev-left" label="上一篇草稿" disabled={!index} onClick={() => choose(index - 1)} />
            <IconButton icon="chev-right" label="下一篇草稿" disabled={index + 1 === items.length} onClick={() => choose(index + 1)} />
          </div>
          <p className="story-excerpt" key={index}>{current.excerpt}</p>
        </> : <img alt="" src={flight} />}
      </section>
    </article>
  </>;
}
