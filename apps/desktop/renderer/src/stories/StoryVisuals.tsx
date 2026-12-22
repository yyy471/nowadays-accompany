import { useState } from 'react';
import type { StoryVisual, VisualEdit } from '../../../../backend/src/domain/visual-library';
import { VisualEditor, type VisualChoice } from '../components/image/VisualEditor';
import { Button, Field, Modal, Select } from '../ui';
import { artPath, studioImage, type StoryWorld, type StoryDetail, type SourceDocument } from './story-api';

interface Props {
  disabled?: boolean;
  world: StoryWorld;
  list: StoryVisual[] | undefined;
  sources: SourceDocument[] | undefined;
  story?: StoryDetail;
  initial?: { target: StoryVisual['target']; subject: string };
  apply: (edit: VisualEdit) => Promise<void>;
}

export function StoryVisuals({ world, story, list = [], sources = [], disabled, initial, apply }: Props) {
  const [open, show] = useState(false);
  const [index, choose] = useState(0);
  const [working, wait] = useState(false);
  const objects = [{ target: 'hero' as const, subject: '主角' },
    ...world.people.map(p => ({ target: 'person' as const, subject: p.name })),
    ...world.lore.map(a => ({ target: 'lore' as const, subject: a.title }))];
  const selected = objects[index] ?? objects[0];
  const { target, subject } = selected;
  const rows = list.filter(v => v.target === target && v.subject === subject);
  const choices: VisualChoice[] = sources.flatMap(s => s.images.map((p, i) => ({
    title: '网页 · ' + s.title + ' · ' + (p.label || '图 ' + (i + 1)), input: { from: 'page' as const, document: s.id, index: i },
  })));
  if (story) {
    const cursor = story.turns.find(t => t.id === story.progress.turnId);
    for (const a of story.artwork.slice().reverse()) {
      if (!cursor || !a.sequence || a.sequence < story.validFrom || story.retired?.includes(a.id) ||
        a.sequence > cursor.sequence || a.turnId === cursor.id && a.frame > story.progress.frame) continue;
      choices.push({ title: '画册 · 第 ' + a.volume + ' 卷第 ' + a.sequence + ' 段 · ' +
        (a.name || (a.kind === 'cover' ? '封面' : '画面 ' + (a.frame + 1))), input: { from: 'gallery', asset: a.id } });
    }
  }
  return <>
    <Button size="sm" disabled={disabled} onClick={() => {
      choose(Math.max(0, objects.findIndex(v => v.target === initial?.target && v.subject === initial.subject)));
      show(true);
    }}>视觉资料{list.length ? ' · ' + list.length : ''}</Button>
    <Modal open={open} title="视觉资料" onClose={() => { if (!working) show(false); }}>
      <div className="ui-modal-content story-stack">
        <Field label="关联对象"><Select disabled={working} value={String(index)} onChange={e => choose(Number(e.target.value))}>
          {objects.map((v, i) => <option key={i} value={String(i)}>
            {v.target === 'hero' ? '主角' : (v.target === 'person' ? '人物 · ' : '世界 · ') + v.subject}
          </option>)}
        </Select></Field>
        <VisualEditor key={target + ':' + subject} fixed={target !== 'lore'} kind={target === 'lore' ? 'place' : 'person'}
          rows={rows.map(v => ({ ...v, src: story ? artPath(story.id, v.id) : studioImage(v.id),
            expired: !!story && (v.since < story.validFrom || v.epoch !== (story.visualEpoch ?? 0)) }))}
          choices={choices} change={async edit => {
            wait(true);
            try { await apply(edit.action === 'add' ? { ...edit, target, subject } : edit); }
            finally { wait(false); }
          }} />
      </div>
    </Modal>
  </>;
}
