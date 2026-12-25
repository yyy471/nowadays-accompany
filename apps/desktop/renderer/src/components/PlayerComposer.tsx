import { useRef, useState, type ClipboardEventHandler, type RefObject } from 'react';
import { ControlButton, IconButton, Select, Textarea } from '../ui';
import { publicPlayerText, scanPlayerInput, type PlayerKind, type PlayerPart } from '../../../../backend/src/domain/player-input';
import './player-composer.css';

const labels = { speech: '言语', action: '动作', thought: '心理', scene: '场景' };
const hints = { speech: '说出口的话', action: '做了什么，或想尝试什么', thought: '只留给自己的想法', scene: '时间、地点或周围的变化' };
const kinds = Object.keys(labels) as PlayerKind[];
type Line = PlayerPart & { id: number };
type Note = { at: number; text: string };
type Draft = { scope: string; enabled: boolean; value: string; lines: Line[]; notes: Note[]; showNotes: boolean; error: string };

function linesOf(value: string): Line[] {
  const parts = scanPlayerInput(value).map(({ kind, text }, id) => ({ kind, text, id }));
  return parts.length ? parts : [{ id: 0, kind: 'speech', text: '' }];
}

function load(scope: string, value: string): Draft {
  let enabled = false;
  let notes: Note[] = [];
  let lines = linesOf(value);
  try {
    enabled = localStorage.getItem(scope) === '1';
    const history = JSON.parse(localStorage.getItem(scope + ':notes') ?? '[]');
    if (Array.isArray(history)) notes = history.filter(n => Number.isFinite(n?.at) && typeof n.text === 'string');
    const pending = JSON.parse(sessionStorage.getItem(scope) ?? 'null');
    if (pending?.value === value && Array.isArray(pending.lines) && pending.lines.length &&
        pending.lines.every((p: Line) => kinds.includes(p?.kind) && typeof p.text === 'string' && Number.isInteger(p.id))) {
      lines = pending.lines;
    }
  } catch { /* 不可用时仍能输入公开内容。 */ }
  return { scope, enabled, value, lines, notes, showNotes: false, error: '' };
}

/** 私人段只在桌面编辑器和本机笔记中出现。会话草稿、书签、引用、重试共用公开稿。 */
export function usePlayerComposer(key: string, value: string, change: (text: string) => void, limit: number) {
  const scope = 'nowadays:player:' + key;
  const [state, setState] = useState(() => load(scope, value));
  const active = state.scope === scope && state.value === value ? state : load(scope, value);
  if (active !== state) setState(active);
  const { lines, enabled, notes } = active;
  const thoughts = lines.filter(p => p.kind === 'thought' && p.text.trim());
  const privateOnly = thoughts.length > 0 && !value.trim();
  const over = value.length > limit;
  function update(next: Draft) {
    setState(next);
    try {
      localStorage.setItem(scope, next.enabled ? '1' : '0');
      if (next.lines.some(p => p.text && (next.enabled || p.kind === 'thought'))) {
        sessionStorage.setItem(scope, JSON.stringify({value: next.value, lines: next.lines}));
      }
      else sessionStorage.removeItem(scope);
    } catch { /* 当前窗口保留尚未提交的内容。 */ }
  }
  function edit(parts: Line[], split = enabled, raw?: string) {
    const text = raw ?? publicPlayerText(parts);
    if (text.length > limit) {
      setState({ ...active, error: '公开内容超出 ' + limit + ' 字，未应用本次修改。' });
      return;
    }
    update({ ...active, enabled: split, lines: parts, value: text, error: '' });
    change(text);
  }
  function free(text: string) {
    // 自由输入中的普通括号和引语原样保留。仅明确的内心独白改为私密段供本人核对。
    const parsed = linesOf(text);
    const kept = thoughts.map((p, i) => ({ ...p, id: parsed.length + i }));
    const privatePart = parsed.some(p => p.kind === 'thought');
    edit([...parsed, ...kept], privatePart, privatePart ? undefined : text);
  }
  function toggle() {
    if (enabled) update({ ...active, enabled: false });
    else edit(lines, true);
  }
  function store(next: Note[]) {
    try { localStorage.setItem(scope + ':notes', JSON.stringify(next)); }
    catch {
      setState({ ...active, error: '本机记录保存失败，心理内容仍留在草稿中。' });
      return false;
    }
    return true;
  }
  function remember() {
    if (over) return false;
    if (!thoughts.length) return true;
    const next = [...notes, { at: Date.now(), text: thoughts.map(p => p.text).join('\n') }];
    if (!store(next)) return false;
    update({ ...active, lines: lines.filter(p => p.kind !== 'thought'), notes: next, error: '' });
    return true;
  }
  function clear() {
    const next = load(scope, '');
    update({ ...next, enabled, lines: linesOf(''), showNotes: privateOnly });
    if (privateOnly) change('');
  }
  function remove(index: number) {
    const next = notes.filter((_, i) => i !== index);
    if (store(next)) update({ ...active, notes: next });
  }
  return { ...active, edit, free, remember, clear, remove, toggle, privateOnly, over,
    hasThought: !!thoughts.length, show: () => setState({ ...active, showNotes: !active.showNotes }) };
}

type Composer = ReturnType<typeof usePlayerComposer>;
export function PlayerToggle({ editor }: { editor: Composer }) {
  return <ControlButton type="button" className="player-toggle" aria-pressed={editor.enabled} onClick={editor.toggle}
    title={editor.enabled ? '收起分段，心理仍只保存在本机' : '分开填写言语、动作、心理和场景'}>
    {editor.enabled ? '自由输入' : editor.hasThought ? '分段 · 含心理' : '分段输入'}
  </ControlButton>;
}

export function PlayerSegments({ editor, first, send, onPaste }: {
  editor: Composer; first: RefObject<HTMLTextAreaElement | null>; send: () => void;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
}) {
  const { lines, edit } = editor;
  const box = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState(false);
  const [self, setSelf] = useState(false);
  function focus(i: number) {
    requestAnimationFrame(() => box.current?.querySelectorAll('textarea')[i]?.focus());
  }
  function append(kind: PlayerKind) {
    const id = Math.max(-1, ...lines.map(p => p.id)) + 1;
    const next = lines.length === 1 && !lines[0].text ? [] : lines;
    edit([...next, { id, kind, text: '' }]);
    focus(next.length);
  }
  function move(i: number, step: number) {
    const copy = lines.slice();
    const [line] = copy.splice(i, 1);
    if (step) copy.splice(i + step, 0, line);
    edit(copy.length ? copy : linesOf(''));
    focus(Math.max(0, Math.min(i + step, copy.length - 1)));
  }
  const visible = lines.filter(p => p.text.trim() && (self || p.kind !== 'thought'));
  return <div className="player-segments" ref={box}>
    <div className="player-lines">
      {lines.map(({ kind, id, text }, i) => {
        const name = '第' + (i + 1) + '段';
        const patch = (value: Partial<PlayerPart>) => edit(lines.map(p => p.id === id ? { ...p, ...value } : p));
        return <div key={id} data-kind={kind} className="player-line">
          <Select aria-label={name + '类型'} value={kind} onChange={e => patch({ kind: e.target.value as PlayerKind })}>
            {kinds.map(k => <option key={k} value={k}>{labels[k]}</option>)}
          </Select>
          <Textarea ref={i === 0 ? first : undefined} variant="inline" rows={1} aria-label={name + labels[kind]}
            placeholder={hints[kind]} value={text} onChange={e => patch({ text: e.target.value })}
            onPaste={kind === 'thought' ? undefined : onPaste}
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat) send();
            }} />
          <div className="player-tools">
            <IconButton type="button" variant="ghost" icon="down" className="player-up" label={'上移' + name} disabled={!i} onClick={() => move(i,-1)} />
            <IconButton type="button" variant="ghost" icon="down" label={'下移' + name} disabled={i === lines.length - 1} onClick={() => move(i,1)} />
            <IconButton type="button" variant="ghost" icon="close" label={'移除' + name} onClick={() => move(i,0)} />
          </div>
        </div>;
      })}
    </div>
    <div className="player-add">
      {kinds.map(k => <ControlButton key={k} type="button" data-kind={k} onClick={() => append(k)}>＋{labels[k]}</ControlButton>)}
      <ControlButton type="button" aria-expanded={preview} onClick={() => setPreview(!preview)}>预览</ControlButton>
      <ControlButton type="button" aria-expanded={editor.showNotes} onClick={editor.show}>本机记录</ControlButton>
      {editor.hasThought && <span>心理仅存本机</span>}
    </div>
    {preview && <div className="player-preview">
      <ControlButton type="button" aria-pressed={!self} onClick={() => setSelf(false)}>对方可见</ControlButton>
      <ControlButton type="button" aria-pressed={self} onClick={() => setSelf(true)}>我的记录</ControlButton>
      <p>{visible.length ? visible.map(p => <span key={p.id} data-kind={p.kind}>{p.kind === 'thought' ? '〔心理 · ' + p.text + '〕' : publicPlayerText([p])}</span>) : '没有可发送的内容'}</p>
    </div>}
    {editor.showNotes && <div className="player-preview">
      {!editor.notes.length && <span>还没有保存在本机的心理记录</span>}
      {editor.notes.map((n, i) => <p key={n.at}><time>{new Date(n.at).toLocaleString()}</time>
        <IconButton type="button" variant="ghost" icon="close" label="移除本机记录" onClick={() => editor.remove(i)} />{n.text}</p>).reverse()}
    </div>}
  </div>;
}
