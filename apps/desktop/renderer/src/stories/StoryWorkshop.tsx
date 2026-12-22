import { Fragment, useEffect, useRef, useState } from 'react';
import { Button, ControlButton, Field, Icon, IconButton, Modal, Textarea } from '../ui';
import { StorySources } from './StorySources';
import { StoryArtStyle } from './StoryArtStyle';
import { Elapsed, StorySettings } from './StorySettings';
import type { LibraryData, StoryProject } from './story-api';
import './workshop.css';

interface WorkshopProps {
  draft: StoryProject;
  models: LibraryData['models'];
  searches: LibraryData['searches'];
  patch: (value: Partial<StoryProject>) => void;
  pending: { user: string; reply: string } | undefined;
  ready: boolean;
  busy: boolean;
  error: string;
  send: (text: string) => void;
  stop: () => void;
  generate: () => void;
  review: () => void;
}

function Notes({ idea }: { idea: string }) {
  if (!idea.trim()) return <div className="story-brief-empty">
    <p>定下来的世界、人物和故事起点会记在这里。</p>
    <p>备选留在对话里，你可以随时改主意。</p>
  </div>;
  return <div className="story-notes">{idea.trim().split(/\n(?=【)/u).map((block, i) => {
    const match = /^【([^】\n]{1,30})】\s*/u.exec(block);
    return <section key={i}>
      {match && <h3>{match[1]}</h3>}
      <p>{block.slice(match?.[0].length ?? 0)}</p>
    </section>;
  })}</div>;
}

export function StoryWorkshop({ draft, patch, models, searches, pending, ready, busy, error, send, stop, generate, review }: WorkshopProps) {
  const [panel, show] = useState<'notes' | 'edit' | 'settings'>();
  const [edit, write] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const message = draft.message ?? '';
  const history = draft.dialogue ?? [];
  const opening = !history.length && !pending;
  const disabled = !!pending || busy;
  const mayGenerate = ready && !!draft.idea.trim() && !disabled && !message.trim();
  const begin = (text: string) => {
    if (!ready || disabled || !text.trim()) return;
    follow.current = true;
    send(text);
  };

  // 追到新回复，向上翻阅时不抢滚动位置。
  useEffect(() => {
    const box = log.current;
    if (box && follow.current) box.scrollTop = box.scrollHeight;
  }, [pending, history.length]);
  useEffect(() => {
    const box = log.current;
    if (!box) return;
    const resize = new ResizeObserver(() => {
      if (follow.current) box.scrollTop = box.scrollHeight;
    });
    resize.observe(box);
    return () => resize.disconnect();
  }, []);
  const waiting = !!pending;
  useEffect(() => {
    if (!waiting && !panel && !busy) input.current?.focus({ preventScroll: true });
  }, [waiting, panel, busy]);

  const notes = (compact: boolean) => <>
    <div className="story-notes-body"><Notes idea={draft.idea} /></div>
    <div className="story-notes-actions">
      {message.trim() && draft.idea && !pending && <small>还有未发送的想法。发送或清空后可以生成。</small>}
      {!ready && <small role="status">请在创作设置里选择可用的执笔服务和型号。</small>}
      <StoryArtStyle options={draft.options} models={models} change={options => patch({ options })} disabled={disabled} />
      {!compact && <ControlButton className="story-model-link" disabled={disabled} aria-label="创作设置" onClick={() => show('settings')}>
        <Icon name="tune" size={22} /><span><strong>创作设置</strong>
          <small>{draft.options.writer?.modelName || '选择执笔服务'}</small></span><Icon name="chev-right" />
      </ControlButton>}
      <Button variant="primary" disabled={!mayGenerate} onClick={generate}>
        {draft.plan ? '确认并重新构思' : '确认并生成企划'}
      </Button>
    </div>
  </>;
  const pencil = <IconButton icon="edit" label="编辑故事构想" variant="ghost" disabled={disabled || (!history.length && !draft.idea)}
    onClick={() => { write(draft.idea); show('edit'); }} />;
  return <section className="story-workshop" aria-label="故事共创">
    <div className="story-work-chat">
      <div className="story-work-title">
        <h1>故事共创</h1>
        <StorySources research={draft.research} searches={searches} change={research => patch({ research })} disabled={disabled} />
        {draft.plan && <Button size="sm" variant="ghost" disabled={disabled} onClick={review}>回到企划</Button>}
        <div className="story-work-compact">
          <IconButton icon="tune" label="打开创作设置" variant="ghost" disabled={disabled} onClick={() => show('settings')} />
          <Button size="sm" variant={draft.idea ? 'primary' : 'default'} onClick={() => show('notes')}>
            {draft.idea ? '查看构想并生成' : '故事构想'}</Button>
        </div>
      </div>
      <div className="story-discussion" role="log" aria-label="共创对话" ref={log}
        onScroll={e => {
          const box = e.currentTarget;
          follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
        }}>
        {opening && <div className="story-welcome">
          <span className="story-author">创作搭档</span>
          <h2>{draft.idea ? '想再聊聊哪一部分？' : '你想走进怎样的故事？'}</h2>
          <p>{draft.idea ? '之前的构想还在。可以接着聊，也可以直接确认。'
            : '从一个人、一处风景，或一句没想完的话开始。'}</p>
          <Button icon="bolt" disabled={!ready || disabled || !!message.trim()} onClick={() => begin('我还没有方向，给我几个不同的故事灵感吧。')}>给我几个灵感</Button>
        </div>}
        {history.map(({ user, reply }, index) => <Fragment key={index}>
          <p className="story-user-line">{user}</p>
          <div className="story-agent-line"><span className="story-author">创作搭档</span><p>{reply}</p></div>
        </Fragment>)}
        {pending && <>
          <p className="story-user-line">{pending.user}</p>
          <div className="story-agent-line" aria-busy="true"><span className="story-author">创作搭档</span>
            {pending.reply && <p>{pending.reply}</p>}
            <Elapsed label={pending.reply ? '整理构想中' : '正在想'} /></div>
        </>}
      </div>
      <div className="story-work-footer">
        {error && <p role="alert">{error}</p>}
        {draft.research?.status && !pending && !error && <small role="status">{draft.research.status}</small>}
        {!ready && <div className="story-work-compact"><Button size="sm" onClick={() => show('settings')}>先选择执笔模型</Button></div>}
        <div className="story-work-composer">
          <Textarea aria-label="与创作搭档对话" ref={input} variant="inline" rows={2} disabled={disabled}
            placeholder="说说你的想法，也可以让我推荐…" value={pending ? '' : message} maxLength={32000}
            onChange={e => patch({ message: e.target.value })} onKeyDown={e => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat) begin(message);
            }} />
          {pending ? <Button icon="stop" onClick={stop}>停止</Button>
            : <Button variant="primary" icon="send" title="Enter 发送，Shift + Enter 换行"
                disabled={!message.trim() || !ready || disabled} onClick={() => begin(message)}>发送</Button>}
        </div>
      </div>
    </div>
    <aside className="story-work-notes" aria-label="当前故事构想">
      <div className="story-work-title"><h2>故事构想</h2>{pencil}</div>
      {notes(false)}
    </aside>
    <Modal open={!!panel} onClose={() => show(undefined)}
      headerExtra={panel === 'notes' ? pencil : null}
      title={panel === 'settings' ? '创作设置' : panel === 'edit' ? '编辑故事构想' : '故事构想'}>
      <div className={'ui-modal-content story-stack' + (panel === 'notes' ? ' story-notes-compact' : '')}>
        {panel === 'settings' ? <StorySettings expanded models={models} options={draft.options} change={options => patch({ options })} />
          : panel === 'edit' ? <>
            <Field label="用于生成企划的内容" hint="你改过的内容会用于后续讨论，原对话不变。">
              <Textarea rows={10} maxLength={32000} value={edit} onChange={e => write(e.target.value)} />
            </Field>
            <Button variant="primary" disabled={!edit.trim()} onClick={() => { patch({ idea: edit.trim() }); show(undefined); }}>保存构想</Button>
          </> : panel === 'notes' ? notes(true) : null}
      </div>
    </Modal>
  </section>;
}
