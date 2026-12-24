import { useRef, useState } from 'react';
import { identity, modelOption, type ModelChoice, type ModelIdentity } from '../../../../backend/src/domain/model-directory';
import type { Focus, NovelSummary } from '../../../../backend/src/domain/novel';
import type { EntryPoint } from '../../../../backend/src/domain/novel-events';
import type { WritingSelection, WritingStyle } from '../../../../backend/src/domain/writing-style';
import type { Extraction, Metered, ReadingOptions } from '../../../../backend/src/domain/writing-workshop';
import { Button, Field, Input, Select, Switch, Textarea, useConfirm } from '../ui';
import { writing } from './api';
import { Costs, ModelSelect, useWritingJob, useResultTop } from './WorkControls';
import { exportStyle } from './text';

export type Adoption = { story: NonNullable<Extraction['story']>; card?: WritingStyle };
type Props = {
  onBusy: (busy: boolean) => void;
  models: ModelChoice[]; model?: ModelIdentity | null; selection?: WritingSelection;
  adopt?: (data: Adoption) => Promise<void>;
  save: (cards: WritingStyle[]) => Promise<void>;
};
const focuses = { all: '综合', dialogue: '对白与关系', narrative: '叙事与心理', action: '动作与场面' };
const origin: EntryPoint = { from: 1, start: 1, through: 1, identity: 'native', role: '', background: '' };

function Scope({ entry, count, change }: { entry: EntryPoint; count: number; change: (v: EntryPoint) => void }) {
  function number(key: 'from' | 'start' | 'through', label: string) {
    return <Field label={label}><Input type="number" value={entry[key]} min={key === 'through' ? 0 : 1} max={count}
      onChange={e => change({ ...entry, [key]: Number(e.target.value) })} /></Field>;
  }
  return <>
    <div className="writing-grid writing-third">
      {number('from', '从第几章读取')}{number('start', '从哪章开头进入')}{number('through', '最多读至')}
    </div>
    <small>按正文顺序计数。起点前整理前情，起始章开头最多 240 字用于定位开场，后续情节存入后台。仅读前情时，上限设为起点减一。</small>
    <div className="writing-grid">
      <Field label="身份"><Select value={entry.identity} onChange={e => change({ ...entry, identity: e.target.value as EntryPoint['identity'] })}>
        <option value="native">扮演原著角色</option><option value="visitor">穿越者</option><option value="original">当地新角色</option>
      </Select></Field>
      <Field label="扮演谁"><Input value={entry.role} maxLength={100} onChange={e => change({ ...entry, role: e.target.value })}
        placeholder="姓名或当地称呼" /></Field>
    </div>
    <Field label="开场处境（选填）" hint="仅填起点前已知的事。不要把后续答案写进公开人物设定。">
      <Textarea rows={2} maxLength={800} value={entry.background} onChange={e => change({ ...entry, background: e.target.value })}
        placeholder="你在哪儿，属于哪一方，和谁在一起。" />
    </Field>
  </>;
}

export function BookImport({ models, model: initial, selection, adopt, save, onBusy }: Props) {
  const job = useWritingJob(onBusy);
  const choose = useRef<HTMLInputElement>(null);
  const confirm = useConfirm();
  const [files, pick] = useState<File[]>([]);
  const [books, describe] = useState<NovelSummary[]>([]);
  const [focus, assign] = useState<Focus[]>([]);
  const [mode, setMode] = useState<ReadingOptions['mode']>('separate');
  const [entry, position] = useState(origin);
  const [whole, broaden] = useState(false);
  const [model, setModel] = useState(() => {
    const first = modelOption(models, 'text', initial) || models.find(m => m.enabled && m.kind === 'text');
    return first && identity(first);
  });
  const [result, show] = useState<Metered<Extraction>>();
  const top = useResultTop(!!result);
  const last = useRef<string | null>(null);
  const [retry, markRetry] = useState(false);
  const [saved, setSaved] = useState(false);
  async function read(list: File[]) {
    if (!list.length) return;
    last.current = null;
    show(undefined);
    markRetry(false);
    setSaved(false);
    pick([]);
    describe([]);
    await job.run(async signal => {
      const inspection = await writing.inspect(list, undefined, signal);
      pick(list);
      describe(inspection.books);
      assign(list.map(() => 'all'));
      setMode('separate');
      broaden(false);
      const book = inspection.books[0]!;
      const start = Math.min(2, book.count);
      position({ ...origin, start, through: Math.min(book.count, start + 2) });
    });
  }
  function extract() {
    if (!model) return;
    void job.run(async (signal, update) => {
      const options: ReadingOptions = { mode, focus, ...(adopt && { entry }), wholeStyle: !!adopt && whole && mode !== 'none' };
      const settings = { ...options, model, ...(selection && { writing: selection }) };
      const checked = await writing.inspect(files, settings, signal);
      const { resume } = checked;
      const detail = adopt ? '设定与事件只读第 ' + entry.from + ' 至 ' + entry.through + ' 章。' : '';
      const scope = mode === 'none' ? '' : adopt && !whole ? '文风只在授权范围内抽样。' : '文风会从所选各书全文分段抽样。';
      const remaining = Math.max(0, checked.calls - (resume?.completed ?? 0));
      const cost = '由 ' + model.modelName + ' 处理，' + (resume ? '复用本机已完成的 ' + resume.completed + ' 步，预计再' : '预计') +
        '调用 ' + remaining + ' 次，按模型服务计费。';
      if (!await confirm(resume?.ready
        ? { title: '恢复上次提取？', description: '书籍和设置相同，已在本机找到完整结果。不会再次调用模型。', confirmLabel: '恢复结果' }
        : { title: '确认发送给提取模型？', description: detail + scope + cost, confirmLabel: resume ? '继续提取' : '开始提取' })) return;
      const id = resume?.id ?? crypto.randomUUID();
      last.current = id;
      markRetry(true);
      const output = await writing.extract(files, { ...settings, calls: checked.calls, requestId: id }, signal, update);
      show(output);
      markRetry(false);
    });
  }
  const story = result?.story;
  const range = !adopt || (entry.from >= 1 && entry.from <= entry.start && entry.through >= entry.start - 1 && entry.start <= (books[0]?.count ?? 0)
    && entry.through <= (books[0]?.count ?? 0) && entry.role.trim() && (entry.from <= entry.through) &&
    [entry.start, entry.from, entry.through].every(Number.isInteger) && !books[0]?.missing.includes(entry.start));
  return <div className="writing-stack" ref={top}>
    {!result ? <>
      <div className="writing-line">
        <div><strong>{adopt ? '选择一本小说' : '从作品里提取文风'}</strong>
          <small>TXT、MD、EPUB · {adopt ? '先在本地识别章节' : '一次最多八本，先在本地识别'}</small></div>
        <input type="file" hidden ref={choose} accept=".txt,.md,.epub" multiple={!adopt}
          onChange={e => { void read(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        <Button size="sm" icon="plus" disabled={job.busy} onClick={() => choose.current?.click()}>{books.length ? '重新选择' : '选择文件'}</Button>
      </div>
      {!!books.length && <fieldset className="writing-stack" disabled={job.busy}>
        {books.map((book, i) => <div key={i} className="writing-book">
          <div><strong>{book.title}</strong>
            <small>{book.encoding.toUpperCase()} · {book.count} {book.numbered ? '章' : '段'} · {book.characters.toLocaleString()} 字
              {book.extra > 0 && ' · 排除 ' + book.extra + ' 段附文'}</small>
            {!book.numbered && <small>未识别到章名，按正文分段选择范围。</small>}
            {book.missing.length > 0 && <small>正文缺失的序号 {book.missing.slice(0, 15).join('、')}{book.missing.length > 15 && ' 等'}</small>}
          </div>
          {mode !== 'none' && <Select aria-label={book.title + '的提取侧重'} value={focus[i]}
            onChange={e => assign(focus.map((v, j) => i === j ? e.target.value as Focus : v))}>
            {Object.entries(focuses).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
          </Select>}
        </div>)}
        {adopt && <Scope entry={entry} count={books[0]!.count} change={position} />}
        <div className="writing-grid">
          {(adopt || books.length > 1) && <Field label="提取内容"><Select value={mode}
            onChange={e => setMode(e.target.value as ReadingOptions['mode'])}>
            <option value="separate">{adopt ? '设定、事件与文风' : '每本各提取一份'}</option>
            {adopt ? <option value="none">只提取设定与事件</option> : <option value="blend">按各书侧重融合成一份</option>}
          </Select></Field>}
          <ModelSelect model={model} models={models} change={setModel} label="提取模型" />
        </div>
        {adopt && mode !== 'none' && <Switch checked={whole} label="额外允许文风从全书抽样" onCheckedChange={broaden} />}
        {!range && <small>请填写身份并核对范围，切入点不能是缺失章节。</small>}
        {!job.busy && <Button variant="primary" disabled={!model || !range} onClick={extract}>{retry ? '核对并继续' : '核对范围与调用次数'}</Button>}
      </fieldset>}
      <small>文风只保存提炼的写法和新例句。最近八次提取进度暂存本机。中断或关窗后，重新选择相同文件、模型与提取设置可继续。</small>
    </> : <>
      <Costs value={result.costs} />
      {story && <article className="writing-excerpt">
        <strong>{story.plan.title} · {story.ref.entry.role}</strong>
        <small>从第 {story.ref.entry.start} 章切入 · 后台 {story.ref.events} 个节点</small>
        <p>{story.plan.premise}</p>
        <p>{story.plan.protagonist}</p>
        {story.plan.opening.map((f, i) => <p key={i}>{f.text}</p>)}
      </article>}
      {result.cards.map(c => <div className="writing-excerpt" key={c.id}>
        <div className="writing-line"><strong>{c.name}</strong><Button variant="ghost" size="sm" onClick={() => exportStyle(c)}>导出 TXT</Button></div>
        <p>{c.core}</p><small>{c.dialogue}</small>
        <small>包含 {c.techniques.length} 条写作手法，可存入文风库后编辑。</small>
      </div>)}
      <div className="writing-line">
        <Button size="sm" disabled={job.busy} onClick={() => void job.run(async () => {
          if (last.current) await writing.discard(last.current);
          last.current = null; show(undefined); setSaved(false);
        })}>重新提取</Button>
        {result.cards.length > 0 && <Button size="sm" disabled={job.busy || saved} onClick={() => void job.run(async () => {
          await save(result.cards); setSaved(true);
        })}>{saved ? '已存入文风库' : '存入文风库'}</Button>}
        {story && adopt && <Button variant="primary" disabled={job.busy} onClick={() => void job.run(async () => {
          await adopt({ story, card: result.cards[0] });
        })}>采用并审阅企划</Button>}
      </div>
    </>}
    {job.status}
  </div>;
}
