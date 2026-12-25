import { useState } from 'react';
import { Button, ControlButton, Icon, IconButton, StatusDot } from '../ui';
import type { PublicPreview } from './story-api';
import { Elapsed } from './StorySettings';

export function StoryInProgress({ progress, idea, stop }: { progress: PublicPreview; idea: string; stop: () => void }) {
  const [index, choose] = useState(0);
  const items = progress.samples ?? [];
  const safeIndex = items.length ? Math.min(index, items.length - 1) : 0;
  const current = items[safeIndex];
  const worldCount = Math.max(items.filter(item => item.kind === 'world').length, progress.articles ?? 0);
  const peopleCount = Math.max(items.filter(item => item.kind !== 'world').length, progress.characters ?? 0);
  const done = (progress.articles ?? 0) + (progress.characters ?? 0);
  const goal = Math.max(items.length, done);
  const status = progress.stage || '正在构思';
  const ratio = goal > 0 ? Math.min(100, Math.round((done / goal) * 100)) : undefined;

  return <div className="story-progress-inner">
    <div className="story-stop-project">
      <div className="story-progress-status" role="status" aria-live="polite">
        <StatusDot status="ok" label={status} />
        <Elapsed label="已用时" />
        {goal > 0 && <span className="story-progress-count">已写 {done} / {goal}</span>}
      </div>
      <div className="story-progress-bar" aria-hidden="true">
        <span className={ratio !== undefined ? 'story-progress-fill' : 'story-progress-fill is-indeterminate'}
          style={ratio !== undefined ? { width: ratio + '%' } : undefined} />
      </div>
      <Button size="sm" icon="stop" onClick={stop}>停止生成</Button>
    </div>
    <article className="story-draft-pages" aria-label="企划预览">
      <section className="story-draft-card story-draft-copy">
        <div className="story-draft-head">
          <span className="story-draft-eyebrow story-draft-slot-eyebrow">{progress.volume || '首卷企划'}</span>
          <h1 className="story-draft-slot-title">{progress.title || '正在构思片名…'}</h1>
        </div>
        <div className="story-draft-section story-draft-slot-premise">
          <h2>故事简介</h2>
          <p className={progress.premise ? undefined : 'story-draft-muted'}>{progress.premise || idea || '正在整理故事主线与氛围…'}</p>
        </div>
        <div className="story-draft-section story-draft-slot-protagonist">
          <h2>主角概览</h2>
          {progress.protagonist
            ? <p>{progress.protagonist}</p>
            : <div className="story-draft-skeleton" aria-label="主角设定生成中">
                <span className="story-skeleton-line" />
                <span className="story-skeleton-line is-short" />
              </div>}
        </div>
      </section>
      <section className="story-draft-card story-draft-index" aria-label="世界与人物">
        <div className="story-draft-index-head">
          <h2>已生成条目</h2>
          <div className="story-draft-stats">
            <span>{worldCount} 条世界设定</span>
            <span>{peopleCount} 位人物</span>
          </div>
        </div>
        {current ? <>
          <div className="story-draft-chips" role="group" aria-label="切换草稿节选">
            {items.map((item, i) => (
              <ControlButton key={i} className="story-draft-chip" aria-pressed={i === safeIndex}
                onClick={() => choose(i)}>
                <span className="story-draft-chip-kind" aria-hidden="true">{item.kind === 'world' ? '设' : '人'}</span>
                <span className="story-draft-chip-title">{item.title}</span>
              </ControlButton>
            ))}
          </div>
          <div className="story-draft-excerpt-card" key={safeIndex}>
            <div className="story-draft-excerpt-head">
              <div>
                <small>{current.group}</small>
                <h3>{current.title}</h3>
              </div>
              <div className="story-draft-pager">
                <IconButton size={16} icon="chev-left" label="上一篇草稿" disabled={safeIndex === 0}
                  onClick={() => choose(safeIndex - 1)} />
                <span className="story-draft-page-num">{safeIndex + 1} / {items.length}</span>
                <IconButton size={16} icon="chev-right" label="下一篇草稿" disabled={safeIndex + 1 >= items.length}
                  onClick={() => choose(safeIndex + 1)} />
              </div>
            </div>
            <p className="story-excerpt">{current.excerpt}</p>
          </div>
        </> : <div className="story-draft-waiting">
          <Icon name="book" size={32} />
          <strong>世界与人物正在陆续写出</strong>
          <small>条目生成后，可在这里点选浏览节选内容。</small>
        </div>}
      </section>
    </article>
  </div>;
}
