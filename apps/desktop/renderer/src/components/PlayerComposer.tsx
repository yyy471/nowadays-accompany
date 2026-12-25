import { useLayoutEffect, useRef, useState, type ClipboardEventHandler, type ComponentProps, type RefObject } from 'react';
import { ControlButton, Icon, IconButton, Textarea, useConfirm, type IconName } from '../ui';
import { publicPlayerText, type PlayerKind } from '../../../../backend/src/domain/player-input';
import { kinds, labels, linesOf, usePlayerComposer, type Line } from './use-player-composer';
import './player-composer.css';

export { usePlayerComposer };
type Composer = ReturnType<typeof usePlayerComposer>;
const icons: Record<PlayerKind, IconName> = { speech: 'messages', action: 'pen', thought: 'lock', scene: 'image' };
const hints = { speech: '说出口的话', action: '做了什么，或想尝试什么', thought: '只留给自己的想法', scene: '时间、地点或周围的变化' };

/** 输入法仍在组字时保留原文，避免提前拆出心声导致光标跳走。 */
export function PlayerFree({ editor, ...props }: Omit<ComponentProps<typeof Textarea>, 'value' | 'onChange'> & { editor: Composer }) {
  const composing = useRef(false);
  const [pending, setPending] = useState<string>();
  return <Textarea {...props} value={pending ?? editor.value}
    onCompositionStart={e => {
      composing.current = true;
      props.onCompositionStart?.(e);
    }}
    onChange={e => {
      if (composing.current) setPending(e.target.value);
      else editor.free(e.target.value);
    }}
    onCompositionEnd={e => {
      composing.current = false;
      setPending(undefined);
      editor.free(e.currentTarget.value);
      props.onCompositionEnd?.(e);
    }}/>;
}

export function PlayerToggle({ editor }: { editor: Composer }) {
  const preview = editor.panel === 'public' || editor.panel === 'self';
  return <>
    <ControlButton type="button" className="player-toggle" aria-label="分段输入" aria-pressed={editor.enabled}
      onClick={editor.toggle} title={editor.enabled ? '收起分段，心理仍只保存在本机' : '分开填写言语、动作、心理和场景'}>
      <Icon name={editor.enabled ? 'check' : 'slots'} size={15}/>分段
      {!editor.enabled && editor.hasThought && <span className="player-private"><Icon name="lock" size={13}/>心理 {editor.privateCount}</span>}
    </ControlButton>
    {editor.enabled && <span className="player-add">
      <ControlButton type="button" aria-label="加一段" title="加一段" aria-expanded={editor.panel === 'add'} onClick={() => editor.show('add')}>
        <Icon name="plus" size={16}/><span>加一段</span>
      </ControlButton>
      <ControlButton type="button" aria-label="本机记录" title="查看本机心理记录（未加密）" aria-expanded={editor.panel === 'notes'} onClick={() => editor.show('notes')}>
        <Icon name="lock" size={15}/><span>本机记录</span>
      </ControlButton>
      <ControlButton type="button" aria-label="预览" title="预览" aria-expanded={preview} onClick={() => editor.show(preview ? undefined : 'public')}>
        <Icon name="eye" size={16}/><span>预览</span>
      </ControlButton>
    </span>}
  </>;
}

function Kinds({ choose, current }: { choose: (kind: PlayerKind) => void; current?: PlayerKind }) {
  return <div className="player-options" role="group" aria-label={current ? '更改类型' : '选择新段类型'}>
    {kinds.map(k => <ControlButton key={k} type="button" data-kind={k} aria-pressed={current ? k === current : undefined} onClick={() => choose(k)}>
      <Icon name={icons[k]} size={14}/>{labels[k]}
    </ControlButton>)}
  </div>;
}

function Preview({ editor }: { editor: Composer }) {
  const { panel, notes, lines } = editor;
  const self = panel === 'self';
  const history = panel === 'notes';
  return <div className="player-preview">
    <div className="player-options">
      {history ? <small>仅存本机 · 未加密</small> : <>
        <ControlButton type="button" aria-pressed={!self} onClick={() => editor.show('public')}>对方可见</ControlButton>
        <ControlButton type="button" aria-pressed={self} onClick={() => editor.show('self')}><Icon name="lock" size={14}/>我的记录</ControlButton>
      </>}
      <IconButton type="button" variant="ghost" icon="close" label={history ? '收起本机记录' : '收起预览'} onClick={() => editor.show()}/>
    </div>
    {history ? <>
      {!notes.length && <p>还没有保存在本机的心理记录</p>}
      {notes.map((n, i) => <p key={n.at}><time>{new Date(n.at).toLocaleString()}</time>
        <IconButton type="button" variant="ghost" icon="close" label="移除本机记录" onClick={() => editor.remove(i)} />{n.text}</p>).reverse()}
    </> : <p>{self && editor.hasThought ? lines.map(p => p.text.trim() && <span key={p.id} data-kind={p.kind}>
      {p.kind === 'thought' ? '〔心理 · ' + p.text + '〕' : publicPlayerText([p])}</span>) : editor.value.trim() || '没有可发送的内容'}</p>}
  </div>;
}

type Tools = { line: Line; action: 'type' | 'more' | 'insert' };
export function PlayerSegments({ editor, first, send, onPaste }: {
  editor: Composer; first: RefObject<HTMLTextAreaElement | null>; send: () => void;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
}) {
  const { lines, edit, panel, focus } = editor;
  const confirm = useConfirm();
  const [tools, setTools] = useState<Tools>();
  const [undo, setUndo] = useState<{ before: Line[]; after: Line[]; index: number }>();
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = container.current?.querySelector('.player-lines');
    if (!list) return;
    const observer = new ResizeObserver(() => {
      const field = document.activeElement;
      if (field instanceof HTMLTextAreaElement && list.contains(field)) field.scrollIntoView({ block: 'nearest' });
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const box = container.current;
    if (!box) return;
    // 末段操作常常位于滚动区底部，展开时让按钮和键盘焦点都留在可见范围内。
    if (panel) {
      const section = box.querySelector<HTMLElement>(':scope > .player-options, :scope > .player-preview');
      if (!section?.contains(document.activeElement)) section?.querySelector('button')?.focus({ preventScroll: true });
    } else if (tools) {
      const menu = box.querySelector('.player-line .player-options');
      menu?.scrollIntoView({ block: 'nearest' });
      menu?.querySelector('button')?.focus({ preventScroll: true });
    }
  }, [panel, tools]);
  function apply(next: Line[], index: number) {
    setTools(undefined);
    if (edit(next)) focus(index);
  }
  function append(kind: PlayerKind, index = lines.length) {
    const id = Math.max(-1, ...lines.map(p => p.id)) + 1;
    const next = lines.length === 1 && !lines[0].text ? [] : lines.slice();
    const i = Math.min(index, next.length);
    next.splice(i, 0, { id, kind, text: '' });
    apply(next, i);
  }
  function move(i: number, step: number) {
    const copy = lines.slice();
    const [line] = copy.splice(i, 1);
    if (step) copy.splice(i + step, 0, line);
    const next = copy.length ? copy : linesOf('');
    if (!step && line.text) setUndo({ before: lines, after: next, index: i });
    apply(next, i + step);
  }
  async function changeType(i: number, kind: PlayerKind) {
    const line = lines[i];
    if (line.kind === 'thought' && line.text.trim() && kind !== 'thought') {
      const source = container.current;
      if (!await confirm({ title: '将这段心理改为' + labels[kind] + '？', description: '改为公开后，这段文字会随下次发送交给模型。',
        confirmLabel: '改为公开', cancelLabel: '保留心理' }) || !source?.isConnected) return;
    }
    apply(lines.map(p => p === line ? { ...p, kind } : p), i);
  }
  return <div className="player-segments" ref={container} onKeyDown={e => {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing || !(tools || panel)) return;
    e.preventDefault();
    e.stopPropagation();
    setTools(undefined);
    editor.show();
  }}>
    <div className="player-lines">
      {lines.map((line, i) => {
        const { kind, id, text } = line;
        const name = '第' + (i + 1) + '段';
        const action = !panel && tools?.line === line ? tools.action : undefined;
        function open(next: Tools['action']) {
          if (panel) editor.show(undefined, false);
          setTools(next === action ? undefined : { line, action: next });
        }
        return <div key={id} data-kind={kind} className="player-line">
          <ControlButton type="button" className="player-kind" aria-label={name + '类型，' + labels[kind]}
            aria-expanded={action === 'type'} onClick={() => open('type')}>
            <Icon name={icons[kind]} size={14}/>{labels[kind]}<Icon name="chev-down" size={12}/>
          </ControlButton>
          <Textarea ref={i === 0 ? first : undefined} variant="inline" rows={1} aria-label={name + labels[kind]}
            placeholder={hints[kind]} value={text} onChange={e => edit(lines.map(p => p === line ? { ...p, text: e.target.value } : p))}
            onFocus={() => { editor.selected.current = i; setTools(undefined); }}
            onPaste={kind === 'thought' ? undefined : onPaste}
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat) send();
            }} />
          {kind === 'thought' && <span className="player-local" title="不会发送给模型，本机记录未加密">仅本机</span>}
          <ControlButton type="button" className="player-more" aria-label={name + '更多'} title="段落操作"
            aria-expanded={action === 'more' || action === 'insert'} onClick={() => open('more')}>
            <Icon name="more" size={18}/>
          </ControlButton>
          {action === 'more' && <div className="player-options">
            <ControlButton type="button" onClick={() => open('insert')}>在下方插入</ControlButton>
            <ControlButton type="button" aria-label={'上移' + name} disabled={!i} onClick={() => move(i,-1)}>上移</ControlButton>
            <ControlButton type="button" aria-label={'下移' + name} disabled={i === lines.length - 1} onClick={() => move(i,1)}>下移</ControlButton>
            <ControlButton type="button" aria-label={'移除' + name} onClick={() => move(i,0)}>移除</ControlButton>
          </div>}
          {action === 'type' && <Kinds current={kind} choose={next => void changeType(i, next)}/>}
          {action === 'insert' && <Kinds choose={next => append(next, i + 1)}/>}
        </div>;
      })}
    </div>
    {panel === 'add' ? <Kinds choose={k => append(k)}/> : panel ? <Preview editor={editor}/> :
      undo?.after === lines && <div className="player-options" role="status"><small>已移除一段</small>
        <ControlButton type="button" onClick={() => apply(undo.before, undo.index)}>撤销</ControlButton></div>}
  </div>;
}
