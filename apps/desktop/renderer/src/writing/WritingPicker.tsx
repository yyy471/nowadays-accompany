import { useEffect, useRef, useState } from 'react';
import type { ModelIdentity } from '../../../../backend/src/domain/model-directory';
import { builtinWritingStyles, writingStyle, type WritingMode, type WritingSelection, type WritingStyle } from '../../../../backend/src/domain/writing-style';
import { Button, ControlButton, Field, Modal, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { writing, type Pool } from './api';
import { BookImport } from './BookImport';
import { StyleEditor } from './StyleEditor';
import { Overview } from './Direction';
import { Trial } from './Trial';
import { blankStyle, exportStyle, parseStyleText } from './text';
import './writing.css';

interface Props {
  roleId?: string;
  value?: WritingSelection;
  mode: WritingMode;
  model?: ModelIdentity | null;
  disabled?: boolean;
  onChange: (value: WritingSelection | undefined) => void;
}
type Page = 'select' | 'edit' | 'books' | 'trial';
const system = (card: WritingStyle) => builtinWritingStyles.some(c => c.id === card.id);
const same = (a?: WritingStyle, b?: WritingStyle) => JSON.stringify(a) === JSON.stringify(b);
function Library({ value, mode, model, onChange, close, roleId }: Props & { close: () => void }) {
  const confirm = useConfirm();
  const [direction, showDirection] = useState(mode);
  const [data, set] = useState<Pool>();
  const [page, navigate] = useState<Page>('select');
  const [current, choose] = useState(value?.card ?? builtinWritingStyles[0]!);
  const [extra, specify] = useState(value?.extra ?? '');
  const [draft, edit] = useState<WritingStyle>();
  const [busy, wait] = useState(false);
  const [problem, report] = useState('');
  const upload = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const cards = data?.cards ?? builtinWritingStyles;
  const custom = cards.filter(c => !system(c));
  const selected = cards.find(c => c.id === current.id);
  useEffect(() => {
    const controller = new AbortController();
    void writing.list(controller.signal).then(set).catch(e => { if (!controller.signal.aborted) report(errorText(e)); });
    return () => controller.abort();
  }, []);
  useEffect(() => { if (content.current) content.current.scrollTop = 0; }, [page, current]);
  async function leave(done: () => void) {
    if (busy) return;
    if (draft && !await confirm({ title: '放弃本次编辑？', description: '尚未保存的文风改动会丢失。', confirmLabel: '放弃编辑', tone: 'danger' })) return;
    edit(undefined); report(''); done();
  }
  function pick(c: WritingStyle) { choose(c); report(''); navigate('select'); }
  function begin(c: WritingStyle) { edit(c); report(''); navigate('edit'); }
  async function save(newCards: WritingStyle[]) {
    if (!data) return;
    const result = await writing.edit({ revision: data.revision, action: 'save', cards: newCards });
    set(result); edit(undefined); pick(newCards[0]!);
  }
  async function guarded(task: () => Promise<void>) {
    wait(true); report('');
    try { await task(); } catch (e) { report(errorText(e)); } finally { wait(false); }
  }
  function saveDraft() {
    if (!draft) return;
    const parsed = writingStyle.safeParse(draft);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      report(issue.path[0] === 'techniques' ? '请检查第 ' + (Number(issue.path[1]) + 1) + ' 条手法的情境、写法和触发词。' : '请填写文风名称和总则。');
      return;
    }
    void guarded(() => save([parsed.data]));
  }
  async function remove() {
    if (!data || !await confirm({ title: '删除「' + current.name + '」？', description: '已选用它的角色和作品会保留各自的副本。',
      confirmLabel: '删除', tone: 'danger' })) return;
    void guarded(async () => {
      set(await writing.edit({ action: 'remove', revision: data.revision, id: current.id }));
      pick(builtinWritingStyles[0]!);
    });
  }
  const list = (name: string, items: WritingStyle[]) => <div className="writing-shelf">
    <small>{name}</small>
    {items.map(c => <ControlButton key={c.id} disabled={busy} aria-pressed={same(c, current)}
      className="writing-option" onClick={() => void leave(() => pick(c))}>{c.name}{c.id === builtinWritingStyles[0]?.id && <small className="writing-default">默认</small>}</ControlButton>)}
    {!items.length && <small>从新建或提取开始</small>}
  </div>;
  return <Modal open title="文风库" className="writing-modal" closeDisabled={busy} onClose={() => void leave(close)}
    description="选用一整套文风，短对白、情景和故事会随当前模式自动切换。">
    <div className="writing-layout">
      <aside aria-label="文风分类">
        {value && !cards.some(c => same(c, value.card)) && list('已用副本', [value.card])}
        {list('系统预置', cards.filter(system))}
        {list('我的文风', custom)}
        <div className="writing-actions">
          <Button size="sm" icon="plus" disabled={!data || busy} onClick={() => void leave(() => begin(blankStyle()))}>新建</Button>
          <Button size="sm" disabled={!data || busy} onClick={() => upload.current?.click()}>导入</Button>
          <input ref={upload} hidden type="file" accept=".txt,.md,.json" onChange={e => {
            const file = e.target.files?.[0]; e.target.value = '';
            if (file) void leave(() => void guarded(async () => {
              if (file.size > 512000) throw new Error('文风文件须小于 500 KB。提取小说请使用“从书中提取”。');
              begin(parseStyleText(await file.text(), file.name));
            }));
          }} />
          <Button size="sm" disabled={!data || busy} onClick={() => void leave(() => navigate('books'))}>从书中提取</Button>
        </div>
      </aside>
      <div className="writing-main">
        {page === 'trial' ? <Trial selection={{ card: current, extra }} models={data?.models ?? []} initial={model}
          cards={cards} defaultMode={direction} roleId={roleId} onBusy={wait} back={() => navigate('select')} /> : <>
          <div ref={content} className="writing-stack writing-scroll">
            {page === 'edit' && draft ? <StyleEditor initial={direction} card={draft} update={edit} key={draft.id} /> :
              page === 'books' ? <BookImport models={data?.models ?? []} model={model} save={save} onBusy={wait} /> :
              <>
                <div className="writing-line">
                  <h3>{current.name}</h3>
                  <div className="writing-actions">
                    {selected && same(current, selected) && !system(current) && <>
                      <Button size="sm" variant="ghost" onClick={() => void remove()} disabled={busy}>删除</Button>
                      <Button size="sm" onClick={() => begin(current)}>编辑</Button>
                    </>}
                    <Button size="sm" disabled={!data} onClick={() => begin({ ...current, id: crypto.randomUUID(), name: current.name.slice(0, 44) + ' 副本' })}>复制编辑</Button>
                  </div>
                </div>
                <Overview card={current} mode={direction} choose={showDirection} />
                <Field label={mode === 'story' ? '这部作品的额外要求' : '这个角色的额外要求'}
                  hint="优先于所选写法，只跟随当前角色或作品保存。">
                  <Textarea rows={2} value={extra} maxLength={1200} placeholder="例如，禁止模糊描写，交代清楚动作、对象和结果。"
                    onChange={e => specify(e.target.value)} />
                </Field>
                <div className="writing-actions">
                  <Button variant="ghost" size="sm" onClick={() => exportStyle(current)}>导出 TXT</Button>
                  <Button variant="ghost" size="sm" onClick={() => exportStyle(current, true)}>导出 JSON</Button>
                </div>
              </>}
          </div>
          <div className="writing-foot">
            {problem && <div className="writing-line"><small role="alert" className="writing-problem">{problem}</small>
              <Button size="sm" onClick={() => void guarded(async () => set(await writing.list()))}>刷新文风库</Button></div>}
            <div className="writing-line">
              {page === 'select' ? <>
                <Button size="sm" variant="ghost" disabled={!value || busy} onClick={() => { onChange(undefined); close(); }}>
                  {mode === 'story' ? '不加文风' : '恢复旧版角色卡写法'}
                </Button>
                <div className="writing-actions">
                  <Button size="sm" disabled={busy || !data} onClick={() => navigate('trial')}>对照试写</Button>
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => { onChange({ card: current, extra: extra.trim() }); close(); }}>应用整套文风</Button>
                </div>
              </> : <>
                <Button size="sm" disabled={busy} onClick={() => void leave(() => navigate('select'))}>返回文风库</Button>
                {draft && <Button size="sm" variant="primary" disabled={busy} onClick={saveDraft}>保存到文风库</Button>}
              </>}
            </div>
          </div>
        </>}
      </div>
    </div>
  </Modal>;
}

export function WritingPicker(props: Props) {
  const [open, show] = useState(false);
  return <div className="writing-picker">
    <div><strong>文风</strong><span>{props.value?.card.name ?? (props.mode === 'story' ? '不加文风' : '旧版角色卡写法')}</span></div>
    <Button size="sm" disabled={props.disabled} onClick={() => show(true)}>文风库与试写</Button>
    {open && <Library {...props} close={() => show(false)} />}
  </div>;
}
