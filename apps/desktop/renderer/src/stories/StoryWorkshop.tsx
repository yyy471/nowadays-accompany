import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, ControlButton, Icon, IconButton, Input, Modal, Textarea } from '../ui';
import desk from './art/workshop-desk.webp';
import { optionsSummary, voiceNames } from './preferences';
import { ComposerSourceChips, ComposerSourceTray, useComposerSources } from './StorySources';
import { StoryArtStyle } from './StoryArtStyle';
import { Elapsed, StorySettings } from './StorySettings';
import type { LibraryData, StoryProject } from './story-api';
import './workshop.css';

interface WorkshopProps {
  header: (actions: ReactNode) => ReactNode;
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

function Notes({ draft, disabled, onEdit }: { draft: StoryProject; disabled: boolean; onEdit: (index: number) => void }) {
  const { idea } = draft;
  const items = idea.trim()
    ? parseIdeaSections(idea).map(sec => ({ ...sec, empty: false }))
    : [
        { title: '世界与地点', content: '聊起世界后，确定的设定会记在这里。', empty: true },
        { title: '主角与视角', content: `${voiceNames[draft.options.perspective]} · 主角待定`, empty: true },
        { title: '开篇起点', content: '还没有确定第一幕。', empty: true },
      ];
  return <div className="story-notes">{items.map((section, i) => (
    <ControlButton key={i} className="story-note-card" disabled={disabled} onClick={() => onEdit(i)}
      aria-label={`编辑${section.title || '故事构想'}`}>
      {section.title && <h3>{section.title}</h3>}
      <p className={section.empty ? 'story-note-placeholder' : undefined}>{section.content}</p>
    </ControlButton>
  ))}</div>;
}

export function StoryWorkshop({ header, draft, patch, models, searches, pending, ready, busy, error, send, stop, generate, review }: WorkshopProps) {
  const [notesOpen, setNotesOpen] = useState(false);
  const [panel, show] = useState<'edit' | 'settings'>();
  const [sections, setSections] = useState<IdeaSection[]>([]);
  const [focusSection, setFocusSection] = useState<number>();
  const input = useRef<HTMLTextAreaElement>(null);
  const sectionRefs = useRef<Array<HTMLTextAreaElement | null>>([]);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const message = draft.message ?? '';
  const history = draft.dialogue ?? [];
  const opening = !history.length && !pending;
  const disabled = !!pending || busy;
  const mayGenerate = ready && !!draft.idea.trim() && !disabled && !message.trim();
  const serializedIdea = serializeIdeaSections(sections);
  const changeResearch = (research: NonNullable<StoryProject['research']>) => patch({ research });
  const sourceCtrl = useComposerSources(draft.research, changeResearch);
  const begin = (text: string) => {
    if (!ready || disabled || !text.trim()) return;
    follow.current = true;
    sourceCtrl.setNotice('');
    sourceCtrl.closeTray();
    send(text);
  };
  const openEditor = (index?: number) => {
    setSections(parseIdeaSections(draft.idea));
    setFocusSection(index);
    show('edit');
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
    if (!waiting && !panel && !notesOpen && !busy && !sourceCtrl.trayOpen && !sourceCtrl.inspecting) {
      input.current?.focus({ preventScroll: true });
    }
  }, [waiting, panel, notesOpen, busy, sourceCtrl.trayOpen, sourceCtrl.inspecting]);
  useEffect(() => {
    if (panel === 'edit' && focusSection !== undefined) {
      sectionRefs.current[focusSection]?.focus({ preventScroll: false });
      setFocusSection(undefined);
    }
  }, [panel, focusSection]);

  const notes = (compact: boolean) => <>
    <div className="story-notes-scroll">
      <div className="story-notes-body"><Notes draft={draft} disabled={disabled} onEdit={openEditor} /></div>
      <StoryArtStyle options={draft.options} models={models} change={options => patch({ options })} disabled={disabled} />
      <ControlButton className="story-model-link story-production" disabled={disabled} onClick={() => show('settings')}>
        <span>制作摘要<small title={optionsSummary(draft.options)}>{optionsSummary(draft.options)}</small></span><Icon name="chev-right" />
      </ControlButton>
    </div>
    <div className="story-notes-actions">
      {message.trim() && draft.idea && !pending && <small>还有未发送的想法。发送或清空后可以生成。</small>}
      {!ready && <small role="status">请在制作摘要里选择可用的执笔模型。</small>}
      {compact ? <Button variant="primary" disabled={!mayGenerate} onClick={generate}>
        {draft.plan ? '确认并重新构思' : '确认并生成企划'}
      </Button> : <ControlButton className="story-cta" disabled={!mayGenerate} onClick={generate}>
        {draft.plan ? '确认并重新构思' : '确认并生成企划'}<Icon name="arrow-right" />
      </ControlButton>}
    </div>
  </>;
  const pencil = <IconButton size={24} icon="edit" label="编辑故事构想" variant="ghost" disabled={disabled}
    onClick={() => openEditor()} />;
  const sourceCount = sourceCtrl.source.sources.length;
  return <>
    {header(<>
      {draft.plan && <ControlButton className="story-link" disabled={disabled} onClick={review}>回到企划</ControlButton>}
      <div className="story-work-compact">
        <ControlButton className="story-link" onClick={() => setNotesOpen(true)}>
          {draft.idea ? '查看构想并生成' : '故事构想'}
        </ControlButton>
      </div>
    </>)}
    <section className="story-workshop" aria-label="故事共创">
      <div className="story-work-chat">
        <div className="story-discussion" role="log" aria-label="共创对话" ref={log}
          onScroll={e => {
            const box = e.currentTarget;
            follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
          }}>
          {opening && <div className="story-welcome">
            <img className="story-desk-art" src={desk} alt="" draggable={false} />
            <h2>{draft.idea ? '想再聊聊哪一部分？' : '你想走进怎样的故事？'}</h2>
            <p>{draft.idea ? '之前的构想还在。可以接着聊，也可以直接确认。'
              : '从一个人、一处风景，或一句没想完的话开始。'}</p>
            <Button size="sm" icon="spark" disabled={!ready || disabled || !!message.trim()}
              onClick={() => begin('我还没有方向，给我几个不同的故事灵感吧。')}>给我几个灵感</Button>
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
          {!ready && <div className="story-work-compact"><Button size="sm" onClick={() => show('settings')}>先选择执笔模型</Button></div>}
          <ComposerSourceChips controller={sourceCtrl} disabled={disabled} />
          <ComposerSourceTray controller={sourceCtrl} searches={searches} change={changeResearch} disabled={disabled} />
          <div className="story-work-composer">
            <Textarea aria-label="与创作搭档对话" ref={input} variant="manuscript" rows={2} disabled={disabled}
              placeholder="说说你的想法，也可以让我推荐…" value={pending ? '' : message} maxLength={32000}
              onChange={e => patch({ message: e.target.value })} onKeyDown={e => {
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                if (!e.repeat) begin(message);
              }} />
            <div className="story-composer-bar">
              <div className="story-composer-tools">
                <Button size="sm" variant="ghost" icon="plus" disabled={disabled}
                  aria-expanded={sourceCtrl.trayOpen} aria-label="添加创作资料"
                  onClick={sourceCtrl.toggleTray}>
                  资料{sourceCount ? ' · ' + sourceCount : ''}
                </Button>
                <span className="story-hints">Enter 发送 · Shift + Enter 换行</span>
              </div>
              {pending ? <Button icon="stop" onClick={stop}>停止</Button>
                : <ControlButton className="story-new" title="Enter 发送，Shift + Enter 换行"
                    disabled={!message.trim() || !ready || disabled} onClick={() => begin(message)}><Icon name="paper-plane" />发送</ControlButton>}
            </div>
          </div>
        </div>
      </div>
      <aside className="story-work-notes" aria-label="当前故事构想">
        <div className="story-work-title"><h2>故事构想</h2><small>{draft.idea ? '可调整' : '待定稿'}</small>{pencil}</div>
        {notes(false)}
      </aside>
    </section>
    <Modal open={notesOpen} title="故事构想" headerExtra={pencil} onClose={() => setNotesOpen(false)}>
      <div className="ui-modal-content story-stack story-notes-compact">{notes(true)}</div>
    </Modal>
    <Modal open={!!panel} onClose={() => show(undefined)} title={panel === 'settings' ? '创作设置' : '编辑故事构想'}>
      {panel === 'settings' ? <div className="ui-modal-content story-stack">
        <StorySettings expanded imported={!!draft.novel} models={models} options={draft.options} change={options => patch({ options })} />
      </div> : panel === 'edit' ? <>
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
      </> : null}
    </Modal>
  </>;
}
