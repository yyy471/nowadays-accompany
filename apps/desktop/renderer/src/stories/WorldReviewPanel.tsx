import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Field, Modal, Textarea } from '../ui';
import { errorText } from '../lib/error-text';
import { stories, type StoryWorld, type Supplement, type WorldReview } from './story-api';
import { Elapsed } from './StorySettings';

interface Props {
  id?: string;
  world: StoryWorld;
  disabled: boolean;
  prepare: () => Promise<number>;
  accept: (revision: number, changes: Supplement) => Promise<void>;
}

export function WorldReviewPanel({ id, world, disabled, prepare, accept }: Props) {
  const [open, show] = useState(false);
  const [focus, change] = useState('');
  const [problem, report] = useState('');
  const [waiting, wait] = useState(false);
  const [saving, save] = useState(false);
  const [proposal, preview] = useState<{ review: WorldReview; revision: number }>();
  const [excluded, exclude] = useState<string[]>([]);
  const flight = useRef<AbortController | null>(null);
  useEffect(() => () => flight.current?.abort(), []);
  const review = proposal?.review;
  const rows = [
    ...(review?.lore.map(a => ({ key: 'l' + a.title, title: a.title, content: a.text,
      tag: world.lore.some(b => b.title === a.title) ? '补充设定' : '新增设定' })) ?? []),
    ...(review?.people.map(p => ({ key: 'p' + p.name, title: p.name, content: [p.identity, p.appearance, p.nature].filter(Boolean).join('\n'),
      tag: world.people.some(b => b.name === p.name) ? '补充人物' : '新增人物' })) ?? []),
  ];

  function close() {
    if (saving) return;
    flight.current?.abort();
    flight.current = null;
    wait(false); show(false); preview(undefined); report('');
  }

  async function inspect() {
    if (flight.current) return;
    const controller = flight.current = new AbortController();
    wait(true); report('');
    try {
      const revision = await prepare();
      if (controller.signal.aborted) return;
      const result = await stories.review(id, revision, focus, controller.signal);
      if (controller.signal.aborted) return;
      preview({ revision, review: result });
      exclude([]);
    } catch (cause) {
      if (!controller.signal.aborted) report(errorText(cause));
    } finally {
      if (flight.current === controller) { wait(false); flight.current = null; }
    }
  }

  async function apply() {
    if (!proposal || saving) return;
    save(true); report('');
    try {
      await accept(proposal.revision, {
        lore: proposal.review.lore.filter(a => !excluded.includes('l' + a.title)),
        people: proposal.review.people.filter(p => !excluded.includes('p' + p.name)),
      });
      change(''); preview(undefined); show(false);
    } catch (cause) { report(errorText(cause)); }
    finally { save(false); }
  }

  return <>
    <Button size="sm" disabled={disabled} onClick={() => show(true)}>检查与补充</Button>
    <Modal open={open} title="检查与补充" onClose={close}>
      <div className="ui-modal-content story-stack">
        {review ? <>
          {review.findings.map((item, i) => <p key={i}>{item}</p>)}
          {rows.length ? <small>只会把勾选的段落追加到档案，已有文字和关系保持原样。</small> : <p>本次没有可直接追加的内容。</p>}
          {rows.map(row => <div key={row.key} className="story-thread">
            <label className="story-row">
              <Checkbox checked={!excluded.includes(row.key)} disabled={saving} onChange={e => exclude(e.target.checked
                ? excluded.filter(k => k !== row.key) : [...excluded, row.key])} />
              <strong>{row.title}</strong><small>{row.tag}</small>
            </label>
            <p>{row.content}</p>
          </div>)}
          <div className="story-row">
            <Button disabled={saving} onClick={close}>保留原稿</Button>
            {!!rows.length && <Button variant="primary" busy={saving} disabled={rows.length === excluded.length}
              onClick={apply}>采纳 {rows.length - excluded.length} 项</Button>}
          </div>
        </> : <>
          <p>检查 {world.lore.length} 条设定与 {world.people.length} 位人物之间的联系，找出影响后续故事的缺口。</p>
          <Field label="想重点检查什么" hint="可留空。接下来会调用执笔模型，先给你看建议，已保护的条目不会改动。">
            <Textarea disabled={waiting} rows={3} maxLength={3000} value={focus} onChange={e => change(e.target.value)} />
          </Field>
          {waiting ? <div className="story-row" role="status"><Elapsed label="正在交叉核对" /><Button onClick={close}>停止检查</Button></div>
            : <Button variant="primary" onClick={inspect}>开始检查</Button>}
        </>}
        {problem && <p role="alert">{problem}</p>}
      </div>
    </Modal>
  </>;
}
