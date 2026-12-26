import { Fragment, useEffect, useRef, useState, type RefObject } from 'react';
import { BrandMark, Button, ControlButton, Icon, IconButton, Input, Modal, Textarea } from '../ui';
import { optionsSummary, voiceNames } from './preferences';
import { ComposerSourceChips, useComposerSources } from './StorySources';
import { StoryArtStyle } from './StoryArtStyle';
import { Elapsed, StorySettings } from './StorySettings';
import type { LibraryData, StoryProject } from './story-api';
import './workshop.css';

export type ChatMode = 'discuss' | 'revise';

const DEFAULT_IDEA_SECTIONS = ['世界与地点', '主角与视角', '开篇起点'];

interface IdeaSection {
  title: string;
  content: string;
}

function parseIdeaSections(idea: string): IdeaSection[] {
  const trimmed = idea.trim();
  if (!trimmed) return DEFAULT_IDEA_SECTIONS.map(title => ({ title, content: '' }));
  const parsed: IdeaSection[] = [];
  for (const block of trimmed.split(/\n(?=【)/u)) {
    const match = /^【([^】\n]{1,30})】\s*/u.exec(block);
    if (match) {
      parsed.push({ title: match[1]!.trim(), content: block.slice(match[0].length).trim() });
    } else if (block.trim()) {
      parsed.push({ title: parsed.length === 0 ? '故事梗概' : '补充设定', content: block.trim() });
    }
  }
  return parsed.length ? parsed : DEFAULT_IDEA_SECTIONS.map(title => ({ title, content: '' }));
}

function serializeIdeaSections(sections: IdeaSection[]): string {
  return sections
    .map(({ title, content }) => ({ title: title.trim(), content: content.trim() }))
    .filter(({ content }) => content.length > 0)
    .map(({ title, content }) => (title ? `【${title}】\n${content}` : content))
    .join('\n\n');
}

function Notes({ draft, disabled, onEdit }: { draft: StoryProject; disabled: boolean; onEdit: (index?: number) => void }) {
  const { idea } = draft;
  if (!idea.trim()) {
    return <ControlButton className="story-note-guidance" disabled={disabled} onClick={() => onEdit(0)}
      aria-label="编辑故事构想">
      <div className="story-note-guidance-head">
        <h3>等待整理构想</h3>
        <span className="story-note-voice">{voiceNames[draft.options.perspective]}</span>
      </div>
      <p>在左侧聊聊你想写的世界、主角或开篇场景，确定下来的内容会按分节整理在这里。</p>
      <small>也可以直接点这里手动填写。</small>
    </ControlButton>;
  }
  const items = parseIdeaSections(idea);
  return <div className="story-notes story-notes-typographic">{items.map((section, i) => (
    <ControlButton key={i} className="story-note-section" disabled={disabled} onClick={() => onEdit(i)}
      aria-label={`编辑${section.title || '故事构想'}`}>
      {section.title && <h3>{section.title}</h3>}
      <p>{section.content}</p>
    </ControlButton>
  ))}</div>;
}

export interface WorkshopChatProps {
  draft: StoryProject;
  searches: LibraryData['searches'];
  patch: (value: Partial<StoryProject>) => void;
  pending: { user: string; reply: string } | undefined;
  ready: boolean;
  busy: boolean;
  paused?: boolean;
  error: string;
  hasPlan?: boolean;
  mode?: ChatMode;
  onModeChange?: (mode: ChatMode) => void;
  reviseText?: string;
  onReviseTextChange?: (text: string) => void;
  onRevise?: (text: string) => void;
  send: (text: string) => void;
  stop: () => void;
  openSettings?: () => void;
  composerRef?: RefObject<HTMLTextAreaElement | null>;
  className?: string;
}

export function StoryWorkshopChat({
  draft, searches: _searches, patch, pending, ready, busy, paused = false, error,
  hasPlan = false, mode = 'discuss', onModeChange,
  reviseText = '', onReviseTextChange, onRevise,
  send, stop, openSettings, composerRef, className,
}: WorkshopChatProps) {
  const localInput = useRef<HTMLTextAreaElement>(null);
  const input = composerRef ?? localInput;
  const log = useRef<HTMLDivElement>(null);
  const turnRefs = useRef<Array<HTMLParagraphElement | null>>([]);
  const follow = useRef(true);
  const [activeTurn, setActiveTurn] = useState(0);
  const [hoveredTurn, setHoveredTurn] = useState<number>();
  const message = draft.message ?? '';
  const history = draft.dialogue ?? [];
  const turns = [
    ...history.map((item, i) => ({ index: i, user: item.user, reply: item.reply })),
    ...(pending ? [{ index: history.length, user: pending.user, reply: pending.reply || '正在思考…' }] : []),
  ];
  const opening = !history.length && !pending;
  const disabled = !!pending || busy;
  const revising = hasPlan && mode === 'revise';
  const activeText = revising ? reviseText : message;
  const changeResearch = (research: NonNullable<StoryProject['research']>) => patch({ research });
  const sourceCtrl = useComposerSources(draft.research, changeResearch);

  const syncActiveTurn = (box: HTMLDivElement) => {
    if (!turns.length) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    follow.current = atBottom;
    if (atBottom) {
      setActiveTurn(turns.length - 1);
      return;
    }
    const anchor = box.scrollTop + box.clientHeight * 0.32;
    let current = 0;
    for (let i = 0; i < turns.length; i++) {
      const node = turnRefs.current[i];
      if (node && node.offsetTop <= anchor) current = i;
    }
    setActiveTurn(current);
  };

  const jumpToTurn = (index: number) => {
    const box = log.current;
    const node = turnRefs.current[index];
    if (!box || !node) return;
    follow.current = index === turns.length - 1;
    setActiveTurn(index);
    const top = Math.max(0, node.offsetTop - 16);
    box.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };

  const submit = (text: string) => {
    if (!ready || disabled || !text.trim()) return;
    follow.current = true;
    sourceCtrl.setNotice('');
    sourceCtrl.setProblem('');
    if (revising) onRevise?.(text);
    else send(text);
  };

  // 追到新回复，向上翻阅时不抢滚动位置。
  useEffect(() => {
    const box = log.current;
    if (box && follow.current) {
      box.scrollTop = box.scrollHeight;
      if (turns.length) setActiveTurn(turns.length - 1);
    }
  }, [pending, history.length, turns.length]);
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
    if (!waiting && !paused && !busy && !sourceCtrl.inspecting) {
      input.current?.focus({ preventScroll: true });
    }
  }, [waiting, paused, busy, sourceCtrl.inspecting, input]);

  const sourceCount = sourceCtrl.source.sources.length;
  return <div className={className ? 'story-work-chat ' + className : 'story-work-chat'}>
    {hasPlan && (
      <div className="story-chat-rail-head">
        <h2>创作对话</h2>
        <small>{revising ? '修改当前企划' : '继续整理构想'}</small>
      </div>
    )}
    <div className="story-discussion-wrap">
      <div className="story-discussion" role="log" aria-label="共创对话" ref={log}
        onScroll={e => syncActiveTurn(e.currentTarget)}>
        {opening && <div className="story-welcome">
          <div className="story-brand-emblem" aria-hidden="true">
            <div className="story-brand-seal-row">
              <span className="story-brand-rule" />
              <span className="story-brand-mark-wrap"><BrandMark /></span>
              <span className="story-brand-rule is-right" />
            </div>
            <div className="story-brand-wordmark">
              <span>NOWADAYS</span>
              <span className="story-brand-dot" />
              <span>互动故事</span>
            </div>
          </div>
          <h2>{draft.idea ? '想再聊聊哪一部分？' : '你想走进怎样的故事？'}</h2>
          {draft.idea && <p>之前的构想还在。可以接着聊，也可以直接确认。</p>}
          <Button size="sm" icon="spark" disabled={!ready || disabled || !!message.trim()}
            onClick={() => submit('我还没有方向，给我几个不同的故事灵感吧。')}>给我几个灵感</Button>
        </div>}
        {history.map(({ user, reply }, index) => <Fragment key={index}>
          <p className="story-user-line" ref={el => { turnRefs.current[index] = el; }}>{user}</p>
          <div className="story-agent-line"><span className="story-author">创作搭档</span><p>{reply}</p></div>
        </Fragment>)}
        {pending && <>
          <p className="story-user-line" ref={el => { turnRefs.current[history.length] = el; }}>{pending.user}</p>
          <div className="story-agent-line" aria-busy="true"><span className="story-author">创作搭档</span>
            {pending.reply && <p>{pending.reply}</p>}
            <Elapsed label={pending.reply ? '整理构想中' : '正在想'} /></div>
        </>}
      </div>
      {turns.length > 0 && (
        <nav className="story-chat-progress" aria-label="对话进度"
          onMouseLeave={() => setHoveredTurn(undefined)}>
          <div className="story-chat-ticks">
            {turns.map(turn => {
              const active = turn.index === Math.min(activeTurn, turns.length - 1);
              return (
                <ControlButton key={turn.index} className="story-chat-tick"
                  aria-label={`跳至第 ${turn.index + 1} 轮对话`}
                  aria-current={active ? 'location' : undefined}
                  onMouseEnter={() => setHoveredTurn(turn.index)}
                  onFocus={() => setHoveredTurn(turn.index)}
                  onBlur={() => setHoveredTurn(undefined)}
                  onClick={() => jumpToTurn(turn.index)}>
                  <span className="story-chat-tick-bar" aria-hidden="true" />
                </ControlButton>
              );
            })}
          </div>
          {hoveredTurn !== undefined && turns[hoveredTurn] && (
            <div className="story-chat-tick-preview" role="tooltip">
              <div className="story-chat-tick-meta">
                <span>第 {hoveredTurn + 1} 轮</span>
                <span>{hoveredTurn + 1} / {turns.length}</span>
              </div>
              <strong>{turns[hoveredTurn].user}</strong>
              <p>{turns[hoveredTurn].reply}</p>
            </div>
          )}
        </nav>
      )}
    </div>
    <div className="story-work-footer">
      {error && <p role="alert">{error}</p>}
      {!ready && openSettings && <div className="story-work-compact">
        <Button size="sm" onClick={openSettings}>先选择执笔模型</Button>
      </div>}
      <ComposerSourceChips controller={sourceCtrl} disabled={disabled} />
      <div className="story-work-composer">
        {hasPlan && onModeChange && (
          <div className="story-composer-modes" role="group" aria-label="对话模式">
            <ControlButton className="story-mode-tab" aria-pressed={mode === 'revise'} disabled={disabled}
              onClick={() => onModeChange('revise')}>修改企划</ControlButton>
            <ControlButton className="story-mode-tab" aria-pressed={mode === 'discuss'} disabled={disabled}
              onClick={() => onModeChange('discuss')}>继续构想</ControlButton>
          </div>
        )}
        <Textarea aria-label="与创作搭档对话" ref={input} variant="manuscript" rows={hasPlan ? 2 : 2} disabled={disabled}
          placeholder={revising ? '说说想怎么修改当前企划…' : '说说你的想法，也可以让我推荐…'}
          value={pending ? '' : activeText} maxLength={revising ? 6000 : 32000}
          onChange={e => revising ? onReviseTextChange?.(e.target.value) : patch({ message: e.target.value })}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            if (!e.repeat) submit(activeText);
          }} />
        <div className="story-composer-bar">
          <div className="story-composer-tools">
            <input ref={sourceCtrl.input} type="file" hidden multiple accept=".txt,.md,.json"
              onChange={e => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                if (files.length) void sourceCtrl.readFiles(files);
              }} />
            <Button size="sm" variant="ghost" icon="plus" disabled={disabled || sourceCtrl.busy}
              aria-label="添加创作资料" title="上传本地资料 (.txt / .md / .json)"
              onClick={() => sourceCtrl.input.current?.click()}>
              资料{sourceCount ? ' · ' + sourceCount : ''}
            </Button>
            <span className="story-hints">Enter 发送 · Shift + Enter 换行</span>
          </div>
          {pending ? <Button icon="stop" onClick={stop}>停止</Button>
            : <ControlButton className="story-new" title="Enter 发送，Shift + Enter 换行"
                disabled={!activeText.trim() || !ready || disabled}
                onClick={() => submit(activeText)}>
                <Icon name={revising ? 'spark' : 'paper-plane'} />
                {revising ? '查看修订' : '发送'}
              </ControlButton>}
        </div>
      </div>
    </div>
  </div>;
}

export interface WorkshopNotesProps {
  draft: StoryProject;
  models: LibraryData['models'];
  patch: (value: Partial<StoryProject>) => void;
  ready: boolean;
  disabled: boolean;
  generate: () => void;
  onEdit: (index?: number) => void;
  onSettings: () => void;
  compact?: boolean;
}

export function StoryWorkshopNotesBody({
  draft, models, patch, ready, disabled, generate, onEdit, onSettings, compact = false,
}: WorkshopNotesProps) {
  const message = draft.message ?? '';
  const mayGenerate = ready && !!draft.idea.trim() && !disabled && !message.trim();
  return <>
    <div className="story-notes-scroll">
      <div className="story-notes-body"><Notes draft={draft} disabled={disabled} onEdit={onEdit} /></div>
      <div className="story-notes-links">
        <StoryArtStyle options={draft.options} models={models} change={options => patch({ options })} disabled={disabled} hidePreview />
        <ControlButton className="story-model-link story-production" disabled={disabled} onClick={onSettings}>
          <span>制作摘要<small title={optionsSummary(draft.options)}>{optionsSummary(draft.options)}</small></span><Icon name="chev-right" />
        </ControlButton>
      </div>
    </div>
    <div className="story-notes-actions">
      {message.trim() && draft.idea && !disabled && <small>还有未发送的想法。发送或清空后可以生成。</small>}
      {!ready && <small role="status">请在制作摘要里选择可用的执笔模型。</small>}
      {compact ? <Button variant="primary" disabled={!mayGenerate} onClick={generate}>
        {draft.plan ? '确认并重新构思' : '确认并生成企划'}
      </Button> : <ControlButton className="story-cta" disabled={!mayGenerate} onClick={generate}>
        {draft.plan ? '确认并重新构思' : '确认并生成企划'}<Icon name="arrow-right" />
      </ControlButton>}
    </div>
  </>;
}

export function StoryWorkshopNotes(props: WorkshopNotesProps) {
  const pencil = <IconButton size={24} icon="edit" label="编辑故事构想" variant="ghost" disabled={props.disabled}
    onClick={() => props.onEdit()} />;
  return <aside className="story-work-notes" aria-label="当前故事构想">
    <div className="story-work-title">
      <h2>故事构想</h2>
      <small>{props.draft.idea ? '可调整' : '待定稿'}</small>
      {pencil}
    </div>
    <StoryWorkshopNotesBody {...props} />
  </aside>;
}

export function useIdeaEditor(draft: StoryProject, patch: (value: Partial<StoryProject>) => void) {
  const [panel, show] = useState<'edit' | 'settings'>();
  const [sections, setSections] = useState<IdeaSection[]>([]);
  const [focusSection, setFocusSection] = useState<number>();
  const sectionRefs = useRef<Array<HTMLTextAreaElement | null>>([]);
  const serializedIdea = serializeIdeaSections(sections);

  const openEditor = (index?: number) => {
    setSections(parseIdeaSections(draft.idea));
    setFocusSection(index);
    show('edit');
  };
  const openSettings = () => show('settings');

  useEffect(() => {
    if (panel === 'edit' && focusSection !== undefined) {
      sectionRefs.current[focusSection]?.focus({ preventScroll: false });
      setFocusSection(undefined);
    }
  }, [panel, focusSection]);

  const modals = (models: LibraryData['models']) => <>
    <Modal open={panel === 'edit'} onClose={() => show(undefined)} title="编辑故事构想">
      <div className="ui-modal-content story-stack story-idea-editor">
        {sections.map((section, i) => <div className="story-idea-section" key={i}>
          <div className="story-idea-section-head">
            <Input aria-label={'分节标题 ' + (i + 1)} placeholder="分节名（例如：世界与地点）"
              maxLength={30} value={section.title}
              onChange={e => setSections(prev => prev.map((item, idx) => idx === i ? { ...item, title: e.target.value } : item))} />
            <IconButton size={16} icon="trash" variant="ghost" label={'移除分节 ' + (section.title || i + 1)}
              disabled={sections.length <= 1}
              onClick={() => setSections(prev => prev.filter((_, idx) => idx !== i))} />
          </div>
          <Textarea ref={el => { sectionRefs.current[i] = el; }} rows={3} maxLength={12000}
            aria-label={section.title || '分节内容 ' + (i + 1)}
            placeholder="填写这一部分的内容…" value={section.content}
            onChange={e => setSections(prev => prev.map((item, idx) => idx === i ? { ...item, content: e.target.value } : item))} />
        </div>)}
        <div className="story-row">
          <Button size="sm" icon="plus" onClick={() => {
            const nextIndex = sections.length;
            setSections(prev => [...prev, { title: '', content: '' }]);
            setFocusSection(nextIndex);
          }}>新增分节</Button>
          <small>空白分节保存时会自动跳过。</small>
        </div>
      </div>
      <footer className="ui-dialog-actions">
        <Button onClick={() => show(undefined)}>取消</Button>
        <Button variant="primary" disabled={!serializedIdea} onClick={() => {
          patch({ idea: serializedIdea });
          show(undefined);
        }}>保存构想</Button>
      </footer>
    </Modal>
    <Modal open={panel === 'settings'} onClose={() => show(undefined)} title="创作设置">
      <div className="ui-modal-content story-stack">
        <StorySettings expanded creation imported={!!draft.novel} models={models} options={draft.options} change={options => patch({ options })} />
      </div>
    </Modal>
  </>;

  return { panelOpen: !!panel, openEditor, openSettings, modals };
}
