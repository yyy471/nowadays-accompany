import { memo, useMemo, useState } from 'react';
import { Button, ControlButton, Field, Icon, Modal, ReadingArea, Select, Switch, Textarea } from '../ui';
import { artCover, imageOf } from './art';
import type { Book, Shelf } from './story';

export type Panel = '人物' | '人物速览' | '世界书' | '脉络' | '卷册' | '画册' | '历史记录' | '阅读设置';

interface PassageProps { book: Book; end: number; onPerson: (name: string) => void; inline?: string; }

function paragraph(value: string, known: string[], onPerson: PassageProps['onPerson']) {
  const hits = known.filter(name => value.includes(name));
  if (!hits.length) return value;
  const parts = [];
  let from = 0;
  while (from < value.length) {
    let pos = value.length;
    let word = '';
    for (const key of hits) {
      const next = value.indexOf(key, from);
      if (next >= 0 && next < pos) { pos = next; word = key; }
    }
    parts.push(value.slice(from, pos));
    if (!word) break;
    const name = word;
    parts.push(<ControlButton key={pos} className="story-name" onClick={() => onPerson(name)}>{name}</ControlButton>);
    from = pos + word.length;
  }
  return parts;
}

const Line = memo(function Line({ text, speaker, known, onPerson }: {
  text: string; speaker?: string; known: string[]; onPerson: PassageProps['onPerson'];
}) {
  return <p>
    {speaker && <><b title={speaker}>{paragraph(speaker, known, onPerson)}</b>　</>}
    {paragraph(text, known, onPerson)}
  </p>;
});

/** 只取已打开的公开片段。输入草稿时复用已排好的正文，翻页只重排可见范围变化的行。 */
export function Passage({ book, end, onPerson, inline }: PassageProps) {
  const { people, person, terms, frames, index } = book;
  const known = useMemo(() => [...new Set([...(people ?? [person]), ...(terms ?? [])])]
    .filter(Boolean).sort((a, b) => b.length - a.length), [people, person, terms]);
  const content = useMemo(() => inline !== undefined ? paragraph(inline, known, onPerson) :
    frames.slice(0, index + 1).map((frame, i) => <Line key={i} speaker={frame.speaker} known={known}
      onPerson={onPerson} text={i === index ? frame.text.slice(0, end) : frame.text} />),
  [inline, known, onPerson, frames, index, end]);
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
  const canExpand = history || gallery;
  return <Modal open title={panel} onClose={close} eyebrow={book.title}
    backdropClassName={history && !wide ? 'story-drawer' : ''}
    className={canExpand && wide ? 'story-wide' : ''}
    headerExtra={canExpand && <Button size="sm" icon="expand" onClick={() => expand(!wide)}>{wide ? '收起' : '展开'}</Button>}>
    <div className="ui-modal-content story-stack">
      {history && <Passage book={book} end={end} onPerson={() => open('人物速览')} />}
      {(panel === '人物' || panel === '人物速览') && (book.person ? <>
        <div className="story-person">
          {panel === '人物' && <Icon name="user" size={76} />}
          <div><h2>{book.person}</h2><p>{book.bond || '关系待补充'}</p><p>{book.place}</p></div>
        </div>
        {panel === '人物速览' ? <Button onClick={() => open('人物')}>查看档案</Button>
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
        <Field label="自动播放间隔" hint="只影响分镜停留时间，到本轮末尾自动停止。">
          <Select value={book.speed} onChange={e => patch({ speed: Number(e.target.value) })}>
            <option value="0.7">慢速</option><option value="1">标准</option><option value="1.5">快速</option>
          </Select>
        </Field>
        <Switch label="旁白逐句淡入，对白逐字显示" checked={book.reveal} onCheckedChange={reveal => patch({ reveal })} />
        <Switch label="晚风主题" checked={shelf.night} onCheckedChange={night => change({ night })} />
        <Switch label="界面动效" checked={shelf.motion} onCheckedChange={motion => change({ motion })} />
        <Switch label="选书音效" checked={shelf.sound} onCheckedChange={sound => change({ sound })} />
        <p>空格补全或翻页，直接打字接管。Enter 发送，Shift + Enter 换行。Esc 收起输入或唤出工具栏。</p>
        <p>离线试阅仅含本机样文。发送会将原文插入记录，继续故事会翻开预写片段。未连接模型、绘影或陪伴聊天。</p>
      </>}
    </div>
  </Modal>;
}
