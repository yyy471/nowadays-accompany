import { modelOption } from '../../../../backend/src/domain/model-directory';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Modal, Select, Switch, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { artPath, type LibraryData } from './story-api';
import { StorySettings, Usage } from './StorySettings';
import { allowsStyleImage } from '../../../../backend/src/domain/illustration-style';
import { referenceConsent, StoryArtStyle } from './StoryArtStyle';
import { imageOf } from './art';
import { validOptions } from './preferences';
import { People, WorldBook } from './StoryRecords';
import { Records, Threads, Volumes } from './StoryArchives';
import type { Book, Shelf } from './story';
import type { Reading } from './useReading';
import type { Panel } from './ReaderPanel';

interface Props {
  panel: Panel;
  term: string;
  session: Reading;
  models: LibraryData['models'];
  shelf: Shelf;
  change: (value: Partial<Shelf>) => void;
  patch: (value: Partial<Book>) => void;
  end: number;
  complete: boolean;
  open: (panel: Panel, name?: string) => void;
  close: () => void;
}

function Settings({ session, models, shelf, patch, change, close }: Props) {
  const { story, book, pending } = session;
  const [options, update] = useState(story.options);
  const [data, upload] = useState('');
  const [problem, report] = useState('');
  const confirm = useConfirm();
  const latest = story.turns.at(-1)!;
  const undoable = !pending && !story.finished && latest.sequence > 1 && latest.volume === story.volumes.length;
  const changed = !!data || JSON.stringify(story.options) !== JSON.stringify(options);
  async function save() {
    try { await session.edit({ kind: 'settings', options, ...(data && { referenceData: data }) }); close(); }
    catch (error) { report(errorText(error)); }
  }
  async function undo() {
    if (!await confirm({ title: '撤回最新一轮？', description: '将撤回这一轮的正文、后果和相关绘影，保留手改内容与实际消耗。', tone: 'danger', confirmLabel: '撤回本轮' })) return;
    try { await session.edit({ kind: 'undo' }); close(); }
    catch (error) { report(errorText(error)); }
  }
  return <>
    <Field label="自动播放间隔" hint="只改变分镜停留时间，到本轮末尾停止。">
      <Select value={book.speed} onChange={e => patch({ speed: Number(e.target.value) })}>
        <option value="0.7">慢速</option><option value="1">标准</option><option value="1.5">快速</option>
      </Select>
    </Field>
    <Switch label="旁白逐句淡入，对白逐字显示" checked={book.reveal} onCheckedChange={reveal => patch({ reveal })} />
    <Switch label="夜间模式" checked={shelf.night} onCheckedChange={night => change({ night })} />
    <Switch label="界面动效" checked={shelf.motion} onCheckedChange={motion => change({ motion })} />
    <Switch label="翻书音效" checked={shelf.sound} onCheckedChange={sound => change({ sound })} />
    <StoryArtStyle models={models} options={options} change={update} live={{ id: story.id, data, upload }} />
    <StorySettings models={models} options={options} change={next => {
      if (next.painter?.endpoint !== options.painter?.endpoint || next.painter?.resourceId !== options.painter?.resourceId || next.painter?.modelName !== options.painter?.modelName) upload('');
      update(next);
    }} />
    {changed && <Button disabled={!!pending || !validOptions(options, models)} busy={session.saving}
      variant="primary" onClick={save}>保存故事设置</Button>}
    {problem && <p role="alert">{problem}</p>}
    <Disclosure title="本部用量" description={'绘影 ' + story.costs.images + ' 次'}><Usage story={story} /></Disclosure>
    {undoable && <div className="story-row">
      <Button onClick={undo} busy={session.saving}>撤回本轮</Button>
      <Button icon="refresh" onClick={() => { close(); void session.turn('rewrite'); }}>重新生成本轮</Button>
    </div>}
    <p>空格补全或翻页，直接打字接管。Enter 发送，Shift + Enter 换行。Esc 收起输入或唤出工具栏。</p>
  </>;
}

function Gallery({ session, shelf, open, models }: Props) {
  const confirm = useConfirm();
  const { story, book, progress } = session;
  const [problem, report] = useState('');
  const [busy, wait] = useState(false);
  const positions = new Map(story.turns.map(t => [t.id, t.sequence]));
  const current = positions.get(progress.turnId) ?? Infinity;
  const exact = story.artwork.find(a => a.kind === 'scene' && a.turnId === progress.turnId &&
    a.frame === progress.frame && !story.retired?.includes(a.id));
  const list = story.artwork.filter(a => {
    if (a.kind === 'portrait' || a === exact || story.retired?.includes(a.id)) return false;
    const n = positions.get(a.turnId) ?? -1;
    return n < current || (n === current && a.frame <= progress.frame);
  });
  // 当前帧只有阅读底色时，打开画册先看最近已读的本卷插画。迟到的图不能夺走手选位置。
  const [selection, view] = useState(() => {
    if (book.picture) return '';
    const recent = list.filter(a => a.kind === 'scene' && a.volume === book.volumeNumber && positions.has(a.turnId));
    recent.sort((a, b) => positions.get(b.turnId)! - positions.get(a.turnId)! || b.frame - a.frame);
    return recent[0]?.id ?? '';
  });
  const item = list.find(a => a.id === selection);
  const image = item ? artPath(story.id, item.id) : imageOf(book, shelf);
  const index = item ? list.indexOf(item) + 1 : 0;
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = strip.current;
    const tile = node?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!node || !tile) return;
    const box = node.getBoundingClientRect();
    const active = tile.getBoundingClientRect();
    if (active.left < box.left || active.right > box.right) {
      node.scrollLeft += active.left - box.left - (node.clientWidth - active.width) / 2;
    }
  }, [index, list.length]);
  function step(delta: number) {
    const next = (index + delta + list.length + 1) % (list.length + 1);
    view(list[next - 1]?.id ?? '');
  }
  useEffect(() => {
    function handle(e: KeyboardEvent) {
      if (!strip.current || strip.current.closest('[inert]') || e.altKey || e.metaKey || e.ctrlKey || e.isComposing) return;
      if (e.defaultPrevented || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault(); step(e.key === 'ArrowLeft' ? -1 : 1);
    }
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });
  async function request(work: () => Promise<void>) {
    wait(true); report('');
    try { await work(); } catch (error) { report(errorText(error)); }
    finally { wait(false); }
  }
  const scene = !!item && item.kind === 'scene';
  const candidate = item ?? exact;
  const painter = story.options.painter;
  const [selected, mark] = useState('');
  return <>
    <img className="story-picture" src={image} alt={item ? '故事插画' : '本幕画面'} />
    {list.length > 0 && <div className="story-film story-strip" ref={strip}>
      <ControlButton className="story-tile" aria-pressed={!item} onClick={() => view('')}>
        <img src={imageOf(book, shelf)} alt="" />当前分镜
      </ControlButton>
      {list.map(a => <ControlButton key={a.id} className="story-tile" aria-pressed={a.id === item?.id} onClick={() => view(a.id)}>
        <img src={artPath(story.id, a.id)} loading="lazy" alt="" />
        卷 {a.volume} · {a.kind === 'cover' ? '封面' : '场景'}
      </ControlButton>)}
    </div>}
    <div className="story-row story-wrap">
      {list.length > 0 && <>
        <Button size="sm" icon="chev-left" onClick={() => step(-1)}>上一张</Button>
        <Button size="sm" onClick={() => step(1)}>下一张</Button>
      </>}
      {candidate && candidate.volume === story.volumes.length && story.volumes.at(-1)?.cover !== candidate.id &&
        <Button size="sm" disabled={!!session.pending} busy={busy} onClick={() => request(() => session.edit({ kind: 'cover', asset: candidate.id }))}>
          设为封面</Button>}
      {candidate && painter && allowsStyleImage(modelOption(models, 'image', painter)) &&
        <Button size="sm" disabled={!!session.pending || selected === candidate.id} busy={busy} onClick={async () => {
          if (!await confirm(referenceConsent(models, painter))) return;
          await request(async () => {
            await session.edit({ kind: 'settings', options: { ...story.options, artReference: { asset: candidate.id, painter } } });
            mark(candidate.id);
          });
        }}>{selected === candidate.id ? '已设为参考' : '设为画风参考'}</Button>}
      {!item && !exact && story.options.painter && !story.volumes.at(-1)?.cover &&
        <Button busy={busy} disabled={!!session.pending || story.painting > 0}
          onClick={() => request(() => session.paint({ kind: 'cover' }))}>绘制本卷封面</Button>}
      {!story.options.painter ? <Button icon="settings" onClick={() => open('阅读设置')}>选择绘影服务</Button>
        : <Button icon="image" variant="primary" busy={busy} disabled={!!session.pending || story.painting > 0}
          onClick={() => request(async () => {
            if (item?.kind === 'cover') await session.paint({ kind: 'cover' });
            else await session.paint(scene ? { kind: 'scene', frame: item.frame, turnId: item.turnId } : { kind: 'scene' });
            view('');
          })}>{item?.kind === 'cover' ? '重绘当前卷封面' : scene || exact ? '重绘此画面' : '绘制当前分镜'}</Button>}
    </div>
    {story.painting > 0 && <div className="story-row"><small role="status">后台绘影中 · 共 {story.painting} 张，关闭画册后继续</small>
      <Button size="sm" onClick={() => request(session.stopPainting)}>停止绘影</Button></div>}
    {(problem || story.imageError) && <p role="alert">{problem || story.imageError}</p>}
    <Usage story={story} />
  </>;
}

export function StoryPanel(props: Props) {
  const { panel, term, open, close, session, end, complete } = props;
  const { story, book } = session;
  const [wide, expand] = useState(false);
  const [at, target] = useState<{ number: number; turn?: string }>();
  const history = panel === '历史记录';
  const gallery = panel === '画册';
  const canExpand = gallery || history;
  const editable = !session.pending && complete && book.index === book.end && end === book.frames[book.index].text.length;
  const world = editable || session.pending ? story.world : story.previousWorld ?? story.world;
  const info = { session, world, editable, term };
  const read = (number: number, turn?: string) => { target({ number, turn }); open('历史记录'); };
  const columns = ['人物', '世界书', '卷册'].includes(panel);
  return <Modal open headerClassName="story-archive-header" title={panel} onClose={close} eyebrow={book.title}
    backdropClassName={history && !wide ? 'story-drawer' : ''}
    className={canExpand && wide ? 'story-wide' : columns || gallery ? 'story-records' : ''}
    headerExtra={canExpand && <Button size="sm" icon="expand" onClick={() => expand(!wide)}>{wide ? '收起' : '展开'}</Button>}>
    <div className={gallery ? "ui-modal-content story-stack story-gallery" : "ui-modal-content story-stack"}>
      {!editable && (columns || panel === '脉络') && <small>显示已读经历。读完本轮后可编辑资料。</small>}
      {history && <Records session={session} end={end} number={at?.number ?? story.volumes.length} target={at?.turn}
        lookup={name => open(book.people?.includes(name) ? '人物速览' : '世界书', name)} />}
      {(panel === '人物' || panel === '人物速览') && <People {...info} quick={panel === '人物速览'} details={name => open('人物', name)} />}
      {panel === '世界书' && <WorldBook {...info} />}
      {panel === '脉络' && <Threads {...info} read={read} />}
      {panel === '卷册' && <Volumes {...info} read={read} />}
      {gallery && <Gallery {...props} />}
      {panel === '阅读设置' && <Settings {...props} />}
    </div>
  </Modal>;
}
