import { memo, useMemo, useRef, useState } from 'react';
import { Button, ControlButton, Field, Icon, Modal, ReadingArea, Select, Switch, Textarea } from '../ui';
import { artCover, imageOf } from './art';
import type { Book, Shelf } from './story';

export type Panel = '人物' | '人物速览' | '世界书' | '脉络' | '卷册' | '画册' | '历史记录' | '阅读设置';

export const drawerTabs: readonly { id: Panel; label: string }[] = [
  { id: '人物', label: '人物' },
  { id: '世界书', label: '世界书' },
  { id: '脉络', label: '脉络' },
  { id: '卷册', label: '卷册' },
  { id: '画册', label: '画册' },
  { id: '历史记录', label: '历史' },
  { id: '阅读设置', label: '设置' },
];

export function DrawerTabs({ active, onSelect }: { active: Panel; onSelect: (panel: Panel) => void }) {
  const current = active === '人物速览' ? '人物' : active;
  const listRef = useRef<HTMLDivElement>(null);
  function moveFocus(nextIndex: number) {
    const tab = drawerTabs[nextIndex];
    if (!tab) return;
    onSelect(tab.id);
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  }
  return <div className="story-drawer-tabs" role="tablist" aria-label="故事资料切换" ref={listRef}>
    {drawerTabs.map((tab, index) => {
      const selected = tab.id === current;
      return <ControlButton key={tab.id} role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
        className="story-drawer-tab" onClick={() => onSelect(tab.id)}
        onKeyDown={e => {
          if (e.key === 'ArrowRight') { e.preventDefault(); moveFocus((index + 1) % drawerTabs.length); }
          else if (e.key === 'ArrowLeft') { e.preventDefault(); moveFocus((index - 1 + drawerTabs.length) % drawerTabs.length); }
          else if (e.key === 'Home') { e.preventDefault(); moveFocus(0); }
          else if (e.key === 'End') { e.preventDefault(); moveFocus(drawerTabs.length - 1); }
        }}>{tab.label}</ControlButton>;
    })}
  </div>;
}

interface PassageProps { book: Book; end: number; onPerson: (name: string) => void; inline?: string; visibleEnd?: number; highlight?: string | undefined; }

export function usePassageNames({ people, person, terms }: Book) {
  return useMemo(() => [...new Set([...(people ?? [person]), ...(terms ?? [])])]
    .filter(Boolean).sort((a, b) => b.length - a.length), [people, person, terms]);
}

// 测量与阅读都按整页定位名称，避免名字刚写全时整词跳行或挤出最后一行。
export function passageParts(value: string, known: string[]) {
  const hits = known.filter(name => value.includes(name));
  const parts: { start: number; end: number; name?: string }[] = [];
  let from = 0;
  while (from < value.length) {
    let pos = value.length;
    let word = '';
    for (const key of hits) {
      const next = value.indexOf(key, from);
      if (next >= 0 && next < pos) { pos = next; word = key; }
    }
    if (pos > from) parts.push({ start: from, end: pos });
    if (!word) break;
    from = pos + word.length;
    parts.push({ start: pos, end: from, name: word });
  }
  return parts;
}

export function markedText(text: string, keyword?: string) {
  if (!keyword) return text;
  const value = text.toLowerCase(), term = keyword.toLowerCase();
  const parts = [];
  let start = 0;
  for (let match = value.indexOf(term); match >= 0; match = value.indexOf(term, start)) {
    parts.push(text.slice(start, match), <mark key={match}>{text.slice(match, match + term.length)}</mark>);
    start = match + term.length;
  }
  return [...parts, text.slice(start)];
}

function paragraph(value: string, known: string[], onPerson: PassageProps['onPerson'], visibleEnd = value.length, highlight?: string) {
  return passageParts(value, known).map(({ start, end, name }) => {
    const split = Math.max(start, visibleEnd);
    const text = end <= visibleEnd ? markedText(value.slice(start, end), highlight) :
      <span key={start}>{value.slice(start, split)}<span className="story-unread" aria-hidden="true">{value.slice(split, end)}</span></span>;
    return name ? <ControlButton key={start} className="story-name" disabled={end > visibleEnd}
      aria-hidden={start >= visibleEnd || undefined} onClick={() => onPerson(name)}>{text}</ControlButton> : text;
  });
}

const Line = memo(function Line({ text, speaker, turnId, known, onPerson, highlight }: {
  text: string; speaker?: string; turnId?: string; highlight?: string | undefined; known: string[]; onPerson: PassageProps['onPerson'];
}) {
  return <p data-turn={turnId}>
    {speaker && <><b title={speaker}>{paragraph(speaker, known, onPerson, undefined, highlight)}</b>　</>}
    {paragraph(text, known, onPerson, undefined, highlight)}
  </p>;
});

/** 只取已打开的公开片段。输入草稿时复用已排好的正文，翻页只重排可见范围变化的行。 */
export function Passage({ book, end, onPerson, inline, visibleEnd, highlight }: PassageProps) {
  const { frames, index } = book;
  const known = usePassageNames(book);
  const content = useMemo(() => inline !== undefined ? paragraph(inline, known, onPerson, visibleEnd) :
    frames.slice(0, index + 1).map((frame, i) => <Line highlight={highlight} key={frame.turnId ? frame.turnId + '/' + frame.frame : i} turnId={frame.turnId} speaker={frame.speaker} known={known}
      onPerson={onPerson} text={i === index ? frame.text.slice(0, end) : frame.text} />),
  [inline, visibleEnd, known, onPerson, frames, index, end, highlight]);
  if (inline !== undefined) return content;
  return <ReadingArea className="story-passage">
    <small><span title={book.title}>{book.title}</span>　／　{book.volume}</small>
    <h2 title={book.scene}>{book.scene}</h2>
    {content}
  </ReadingArea>;
}

interface Props {
  panel: Panel;
  shelf: Shelf;
  change: (data: Partial<Shelf>) => void;
  patch: (data: Partial<Book>) => void;
  end: number;
  open: (panel: Panel) => void;
  close: () => void;
}

export function ReaderPanel({ panel, shelf, change, patch, end, open, close }: Props) {
  const book = shelf.books[0];
  const [wide, expand] = useState(false);
  const [fact, edit] = useState(book.fact);
  const [scene, select] = useState(true);
  const art = imageOf(book, shelf);
  const cover = artCover(book, shelf);
  const history = panel === '历史记录';
  const gallery = panel === '画册';
  const displayTitle = panel === '人物速览' ? '人物' : panel === '历史记录' ? '历史' : panel === '阅读设置' ? '设置' : panel;
  return <Modal open headerClassName="story-archive-header" title={displayTitle} onClose={close} eyebrow={book.title}
    backdropClassName="story-drawer"
    className={wide ? 'story-drawer-panel story-wide' : 'story-drawer-panel'}
    headerExtra={<Button size="sm" icon="expand" onClick={() => expand(!wide)}>{wide ? '收起' : '展开'}</Button>}>
    <DrawerTabs active={panel} onSelect={open} />
    <div key={panel} className={'ui-modal-content story-drawer-body story-stack' + (gallery ? ' story-gallery' : '')}>
      {history && <Passage book={book} end={end} onPerson={() => open('人物速览')} />}
      {(panel === '人物' || panel === '人物速览') && (book.person ? <>
        {panel === '人物速览' && <div className="story-row">
          <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => open('人物')}>查看全部人物</Button>
        </div>}
        <div className="story-person">
          <Icon name="user" size={panel === '人物' ? 76 : 64} />
          <div><h2>{book.person}</h2><p>{book.bond || '关系待补充'}</p><p>{book.place}</p></div>
        </div>
        {panel === '人物速览' ? <Button size="sm" onClick={() => open('人物')}>查看档案</Button>
          : <p>试阅仅展示已知资料，尚无定妆图。</p>}
      </> : <p>还没有登场人物。</p>)}
      {panel === '世界书' && <>
        <h3>{book.place || '世界设定'}</h3>
        <Field label="已知设定" hint="手动保存后自动保护这条设定。">
          <Textarea rows={5} value={fact} onChange={e => edit(e.target.value)} />
        </Field>
        <div className="story-row">
          <Switch label="保护条目" checked={book.locked} onCheckedChange={locked => patch({ locked })} />
          <Button variant="primary" disabled={!fact.trim() || fact === book.fact}
            onClick={() => { patch({ fact, locked: true }); close(); }}>保存设定</Button>
        </div>
      </>}
      {panel === '脉络' && <>
        <div className="story-thread">
          <small>当前方向</small><h3>{book.goal || book.scene}</h3>
          <p>{book.place}</p>
          {book.person && <ControlButton className="story-name" onClick={() => open('人物')}>{book.person} · {book.bond}</ControlButton>}
        </div>
        <Button onClick={() => open('历史记录')}>回看原文</Button>
      </>}
      {panel === '卷册' && <div className="story-volume">
        <img src={cover} alt="本卷封面" />
        <div className="story-stack"><small>{book.volume}　·　连载中</small><h2>{book.scene}</h2>
          <p>{book.premise}</p><Button onClick={() => open('历史记录')}>回看原文</Button>
        </div>
      </div>}
      {gallery && <>
        <img className="story-picture" src={scene ? art : cover} alt={scene ? '本幕画面' : '本卷封面'} />
        <div className="story-film">
          <ControlButton aria-pressed={scene} className="story-tile" onClick={() => select(true)}>
            <img src={art} alt="" />{book.artOnly ? '意象' : '场景'}
          </ControlButton>
          {cover !== art && <ControlButton aria-pressed={!scene} className="story-tile" onClick={() => select(false)}>
            <img src={cover} alt="" />封面
          </ControlButton>}
        </div>
      </>}
      {panel === '阅读设置' && <>
        <section className="story-settings-group" aria-label="阅读偏好">
          <div className="story-row"><h3>阅读偏好</h3><small>即时生效</small></div>
          <Field label="自动播放间隔" hint="只影响分镜停留时间，到本轮末尾自动停止。">
            <Select value={book.speed} onChange={e => patch({ speed: Number(e.target.value) })}>
              <option value="0.7">慢速</option><option value="1">标准</option><option value="1.5">快速</option>
            </Select>
          </Field>
          <Switch label="旁白和对白逐字显示" checked={book.reveal} onCheckedChange={reveal => patch({ reveal })} />
          <Switch label="界面动效" checked={shelf.motion} onCheckedChange={motion => change({ motion })} />
          <Switch label="翻书音效" checked={shelf.sound} onCheckedChange={sound => change({ sound })} />
        </section>
        <p className="story-shortcut-line">空格翻页 · 直接打字接管 · Enter 发送 · Shift+Enter 换行 · Esc 收起</p>
        <small>离线试阅仅含本机样文，未连接模型、绘影或陪伴聊天。</small>
      </>}
    </div>
  </Modal>;
}
