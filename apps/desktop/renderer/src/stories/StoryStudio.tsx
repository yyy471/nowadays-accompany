import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, ControlButton, Field, Icon, IconButton, Input, Modal, Select, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { defaultStoryPreset, storyPresetNames } from '../../../../backend/src/domain/illustration-style';
import { covers } from './art';
import { stories, type LibraryData, type PublicPreview, type ProofPreview, type StoryDetail, type StoryPlan, type StoryProject } from './story-api';
import { newProject, validOptions } from './preferences';
import { StorySettings } from './StorySettings';
import { BookImport, type Adoption } from '../writing/BookImport';
import { writing as styleLibrary } from '../writing/api';
import { StoryInProgress } from './StoryInProgress';
import { StoryArtStyle, styleExample } from './StoryArtStyle';
import { StoryBrand } from './StoryImprint';
import { StoryWorkshopChat, StoryWorkshopNotes, StoryWorkshopNotesBody, useIdeaEditor, type ChatMode } from './StoryWorkshop';
import { InlineVisuals } from './StoryVisuals';
import { SourceList, StorySources } from './StorySources';
import { WorldReviewPanel } from './WorldReviewPanel';
import { StoryEdits, useEditGate } from './StoryEdits';
import { PlanRecords } from './Dossier';
import { PlanCover, planSections } from './PlanCover';
import { prepareFirstPlan } from '../../../../backend/src/domain/story';

interface Props {
  library: LibraryData;
  back: () => void;
  start: (story: StoryDetail) => void;
}

type MissingKey = 'title' | 'genre' | 'volume' | 'protagonist' | 'facts' | 'opening' | 'model';
interface MissingItem { key: MissingKey; label: string; }

function missingFields(draft: StoryProject, modelReady: boolean): MissingItem[] {
  const items: MissingItem[] = [];
  const p = draft.plan;
  if (p) {
    if (!p.title.trim()) items.push({ key: 'title', label: '片名' });
    if (!p.genre.trim()) items.push({ key: 'genre', label: '题材' });
    if (!p.volume.trim()) items.push({ key: 'volume', label: '第一卷卷名' });
    if (!p.protagonist.trim()) items.push({ key: 'protagonist', label: '主角' });
    if (p.world.facts.some(f => !f.subject.trim() || !f.detail.trim())) items.push({ key: 'facts', label: '永久变化' });
    if (p.opening.some(f => !f.text.trim())) items.push({ key: 'opening', label: '开篇正文' });
  }
  const modelsBad = [draft.options.writer, draft.options.director, draft.options.painter, draft.options.visualDirector]
    .some(m => m && !m.modelName.trim());
  if (modelsBad || !modelReady) items.push({ key: 'model', label: '可用模型' });
  return items;
}

interface ReviewProps {
  plan: StoryPlan;
  update: (change: Partial<StoryPlan>) => void;
  heroVisuals: ReactNode;
  readOnly?: boolean;
  editingMeta: boolean;
  setEditingMeta: (v: boolean) => void;
  editingProtagonist: boolean;
  setEditingProtagonist: (v: boolean) => void;
  editingOutline: boolean;
  setEditingOutline: (v: boolean) => void;
  editingOpening: boolean;
  setEditingOpening: (v: boolean) => void;
}

function Review({
  plan, update, heroVisuals, readOnly = false,
  editingMeta, setEditingMeta,
  editingProtagonist, setEditingProtagonist,
  editingOutline, setEditingOutline,
  editingOpening, setEditingOpening,
}: ReviewProps) {
  const { world } = plan;
  const changeWorld = (patch: Partial<typeof world>) => update({ world: { ...world, ...patch } });
  const showMetaForm = !readOnly && (editingMeta || !plan.volume.trim());
  const showProtagonistForm = !readOnly && (editingProtagonist || !plan.protagonist.trim());
  const showOutlineForm = !readOnly && editingOutline;
  const showOpeningForm = !readOnly && (editingOpening || plan.opening.some(f => !f.text.trim()));

  return <>
    <section className="story-plan-section story-stack" aria-label="主角与开篇现场">
      <div className="story-plan-section-head">
        <div>
          <h2>开篇现场</h2>
          <small>点击任一区块即可就地编辑</small>
        </div>
        {!readOnly && (
          <Button size="sm" variant="ghost" icon={showMetaForm ? 'check' : 'edit'}
            onClick={() => setEditingMeta(!editingMeta)}>
            {showMetaForm ? '完成' : '编辑信息'}
          </Button>
        )}
      </div>

      {showMetaForm ? (
        <div className="story-stack story-plan-inline-form">
          <div className="story-pair">
            <Field label="第一卷卷名">
              <Input data-plan-field="volume" maxLength={160} value={plan.volume}
                onChange={e => update({ volume: e.target.value })} />
            </Field>
            <Field label="开篇地点">
              <Input maxLength={360} value={world.place} onChange={e => changeWorld({ place: e.target.value })} />
            </Field>
          </div>
          <div className="story-pair">
            <Field label="故事时间">
              <Input maxLength={360} value={world.clock} onChange={e => changeWorld({ clock: e.target.value })} />
            </Field>
            <Field label="当前方向">
              <Input maxLength={3000} value={world.focus} onChange={e => changeWorld({ focus: e.target.value })} />
            </Field>
          </div>
        </div>
      ) : (
        <div className="story-plan-meta-grid">
          <ControlButton className="story-plan-meta-cell" disabled={readOnly} onClick={() => setEditingMeta(true)}
            aria-label="编辑第一卷卷名">
            <small>第一卷卷名</small>
            <strong>{plan.volume || '未填写'}</strong>
          </ControlButton>
          <ControlButton className="story-plan-meta-cell" disabled={readOnly} onClick={() => setEditingMeta(true)}
            aria-label="编辑开篇地点">
            <small>开篇地点</small>
            <strong>{world.place || '未设定'}</strong>
          </ControlButton>
          <ControlButton className="story-plan-meta-cell" disabled={readOnly} onClick={() => setEditingMeta(true)}
            aria-label="编辑故事时间">
            <small>故事时间</small>
            <strong>{world.clock || '未设定'}</strong>
          </ControlButton>
          <ControlButton className="story-plan-meta-cell" disabled={readOnly} onClick={() => setEditingMeta(true)}
            aria-label="编辑当前方向">
            <small>当前方向</small>
            <strong>{world.focus || '未设定'}</strong>
          </ControlButton>
        </div>
      )}

      <div className="story-plan-prose-block">
        <div className="story-plan-prose-head">
          <h3>主角</h3>
          {!readOnly && (
            <Button size="sm" variant="ghost" onClick={() => setEditingProtagonist(!editingProtagonist)}>
              {showProtagonistForm ? '完成' : '编辑'}
            </Button>
          )}
        </div>
        {showProtagonistForm ? (
          <Textarea data-plan-field="protagonist" rows={3} maxLength={3000} value={plan.protagonist}
            onChange={e => update({ protagonist: e.target.value })} />
        ) : (
          <ControlButton className="story-plan-prose-text" disabled={readOnly}
            aria-label="编辑主角" onClick={() => setEditingProtagonist(true)}>
            <p>{plan.protagonist || '点击补充主角定位'}</p>
          </ControlButton>
        )}
      </div>

      <div className="story-plan-prose-block">
        <div className="story-plan-prose-head">
          <h3>可变的近期规划</h3>
          {!readOnly && (
            <Button size="sm" variant="ghost" onClick={() => setEditingOutline(!editingOutline)}>
              {showOutlineForm ? '完成' : '编辑'}
            </Button>
          )}
        </div>
        {showOutlineForm ? (
          <Textarea rows={3} maxLength={3000} value={plan.outline}
            onChange={e => update({ outline: e.target.value })} />
        ) : (
          <ControlButton className="story-plan-prose-text" disabled={readOnly}
            aria-label="编辑近期规划" onClick={() => setEditingOutline(true)}>
            <p className={plan.outline ? undefined : 'story-plan-muted'}>{plan.outline || '暂无近期规划，点击可补充。'}</p>
          </ControlButton>
        )}
      </div>

      {heroVisuals}
    </section>

    <section className="story-plan-section story-stack" aria-label="开篇正文与分镜" data-plan-field="opening">
      <div className="story-plan-section-head">
        <div>
          <h2>开篇正文与分镜</h2>
          <small>{plan.opening.length} 个分镜</small>
        </div>
        {!readOnly && (
          <Button size="sm" variant="ghost" icon={showOpeningForm ? 'check' : 'edit'}
            onClick={() => setEditingOpening(!editingOpening)}>
            {showOpeningForm ? '完成' : '编辑分镜'}
          </Button>
        )}
      </div>
      {showOpeningForm ? (
        <div className="story-stack">
          {plan.opening.map((frame, i) => <div className="story-stack story-frame-editor" key={i}>
            <div className="story-row">
              <Field label={'分镜 ' + (i + 1)}><Input placeholder="旁白" maxLength={160} value={frame.speaker}
                onChange={e => update({ opening: plan.opening.map((f, j) => j !== i ? f : { ...f, speaker: e.target.value }) })} /></Field>
              <Button size="sm" variant="ghost" disabled={plan.opening.length <= 1} onClick={() =>
                update({ opening: plan.opening.filter((_, j) => i !== j) })}>移除</Button>
            </div>
            <Textarea data-plan-empty={!frame.text.trim() || undefined} aria-label={'分镜正文 ' + (i + 1)} rows={2} value={frame.text}
              onChange={e => update({ opening: plan.opening.map((f, j) => j !== i ? f : { ...f, text: e.target.value }) })} />
          </div>)}
          <div>
            <Button size="sm" icon="plus" onClick={() => update({ opening: [...plan.opening, { speaker: '', text: '' }] })}>增加分镜</Button>
          </div>
        </div>
      ) : (
        <ControlButton className="story-plan-opening-read" disabled={readOnly}
          aria-label="编辑开篇正文与分镜" onClick={() => setEditingOpening(true)}>
          {plan.opening.map((frame, i) => (
            <div className="story-plan-frame-line" key={i}>
              <span className="story-plan-frame-index">{String(i + 1).padStart(2, '0')}</span>
              <div className="story-plan-frame-body">
                {frame.speaker && <strong>{frame.speaker}</strong>}
                <p>{frame.text}</p>
              </div>
            </div>
          ))}
        </ControlButton>
      )}
    </section>

    <section className="story-plan-section story-stack" aria-label="开篇已发生的永久变化" data-plan-field="facts">
      {world.facts.length === 0 ? (
        <div className="story-plan-inline-bar">
          <div>
            <h2>开篇永久变化</h2>
            <small>暂无记录 · 仅记录已经发生且长期生效的变化</small>
          </div>
          <Button size="sm" icon="plus" disabled={readOnly || world.facts.length >= 1000}
            onClick={() => changeWorld({ facts: [...world.facts, { subject: '', detail: '' }] })}>添加永久变化</Button>
        </div>
      ) : <>
        <div className="story-plan-section-head">
          <h2>开篇永久变化</h2>
          <small>{world.facts.length} 条 · 只记已经发生且长期生效的变化</small>
        </div>
        <div className="story-stack">
          {world.facts.map((fact, i) => <div className="story-stack story-frame-editor" key={i}>
            <div className="story-row">
              <Field label={'人物或事物 ' + (i + 1)}><Input data-plan-empty={!fact.subject.trim() || undefined} value={fact.subject} maxLength={160}
                onChange={e => changeWorld({ facts: world.facts.map((f, j) => i === j ? { ...f, subject: e.target.value } : f) })} /></Field>
              <Button size="sm" variant="ghost" aria-label={'移除永久变化 ' + (i + 1)}
                onClick={() => changeWorld({ facts: world.facts.filter((_, j) => i !== j) })}>移除</Button>
            </div>
            <Field label={'变化与限制 ' + (i + 1)}><Textarea data-plan-empty={!fact.detail.trim() || undefined} rows={2} value={fact.detail} maxLength={1800}
              onChange={e => changeWorld({ facts: world.facts.map((f, j) => i === j ? { ...f, detail: e.target.value } : f) })} /></Field>
          </div>)}
          <div>
            <Button size="sm" icon="plus" disabled={readOnly || world.facts.length >= 1000}
              onClick={() => changeWorld({ facts: [...world.facts, { subject: '', detail: '' }] })}>添加永久变化</Button>
          </div>
        </div>
      </>}
    </section>
  </>;
}

function difference(a: StoryPlan, b: StoryPlan) {
  return [
    ['片名与简介', [a.title, a.genre, a.premise, a.motif], [b.title, b.genre, b.premise, b.motif]],
    ['主角', a.protagonist, b.protagonist], ['人物', a.world.people, b.world.people], ['世界书', a.world.lore, b.world.lore],
    ['开篇现场', [a.world.place, a.world.clock, a.world.party, a.world.focus, a.world.background],
      [b.world.place, b.world.clock, b.world.party, b.world.focus, b.world.background]],
    ['永久变化', a.world.facts, b.world.facts],
    ['首卷规划', [a.volume, a.outline], [b.volume, b.outline]], ['开篇正文', a.opening, b.opening],
  ].filter(([, left, right]) => JSON.stringify(left) !== JSON.stringify(right)).map(([name]) => name).join('、');
}

function canSave(draft: StoryProject) {
  const p = draft.plan;
  return [draft.options.writer, draft.options.director, draft.options.painter, draft.options.visualDirector].every(m => !m || m.modelName.trim()) &&
    (!p || !!(p.title.trim() && p.genre.trim() && p.volume.trim() && p.protagonist.trim() &&
      p.world.facts.every(f => f.subject.trim() && f.detail.trim()) && p.opening.every(f => f.text.trim())));
}

export function StoryStudio({ library, back, start }: Props) {
  const [draft, display] = useState(() => library.project.draft ?? newProject(library.models));
  const initialOptions = useRef(draft.options);
  const [costs, setCosts] = useState(library.project.proofCosts);
  const edits = useEditGate();
  const [candidate, setCandidate] = useState<StoryPlan>();
  const proposal = useRef<StoryPlan | undefined>(undefined);
  function propose(next: StoryPlan | undefined) {
    proposal.current = next;
    setCandidate(next);
  }
  const [progress, preview] = useState<PublicPreview>();
  const [instruction, instruct] = useState('');
  const [pending, respond] = useState<{ user: string; reply: string }>();
  const [chatMode, setChatMode] = useState<ChatMode>(() => draft.plan ? 'revise' : 'discuss');
  const [chatOpen, setChatOpen] = useState(true);
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [editingBasic, setEditingBasic] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [editingProtagonist, setEditingProtagonist] = useState(false);
  const [editingOutline, setEditingOutline] = useState(false);
  const [editingOpening, setEditingOpening] = useState(false);
  const [problem, report] = useState('');
  const [status, setStatus] = useState('');
  const [busy, wait] = useState(false);
  const [importing, showImport] = useState(false);
  const [readingFile, setReadingFile] = useState(false);
  const [section, showSection] = useState<keyof typeof planSections>('opening');

  const planNav = useRef<HTMLElement>(null);
  const planLead = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const styleHostRef = useRef<HTMLDivElement>(null);
  const pendingOpenStyle = useRef(false);
  const scrollSection = useRef(false);
  const pendingFocus = useRef<MissingKey | undefined>(undefined);

  useLayoutEffect(() => {
    if (pendingOpenStyle.current && section === 'production') {
      pendingOpenStyle.current = false;
      const trigger = styleHostRef.current?.querySelector<HTMLButtonElement>('.story-style-link');
      trigger?.click();
      return;
    }
    if (scrollSection.current) {
      scrollSection.current = false;
      planNav.current?.scrollIntoView({ block: 'start' });
    }
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = undefined;
    if (target === 'title' || target === 'genre') {
      planLead.current?.scrollIntoView({ block: 'start' });
      const el = planLead.current?.querySelector<HTMLElement>(`[data-plan-field="${target}"]`);
      el?.focus({ preventScroll: true });
      return;
    }
    if (target === 'volume' || target === 'protagonist') {
      const el = document.querySelector<HTMLElement>(`[data-plan-field="${target}"]`);
      el?.scrollIntoView({ block: 'center' });
      el?.focus({ preventScroll: true });
      return;
    }
    if (target === 'facts' || target === 'opening') {
      const block = document.querySelector<HTMLElement>(`[data-plan-field="${target}"]`);
      const empty = block?.querySelector<HTMLElement>('[data-plan-empty="true"]');
      (empty ?? block)?.scrollIntoView({ block: 'center' });
      empty?.focus({ preventScroll: true });
    }
  }, [section, editingBasic, editingMeta, editingProtagonist, editingOpening]);

  const confirm = useConfirm();
  const revision = useRef(library.project.revision);
  const saved = useRef(library.project.draft);
  const current = useRef(draft);
  const writing = useRef(Promise.resolve());
  const request = useRef<AbortController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const modelReady = validOptions(draft.options, library.models);
  const activeDraft = candidate ? { ...draft, plan: candidate } : draft;
  const plan = candidate ?? draft.plan;
  const hasPlan = !!draft.plan;
  const creating = progress !== undefined;
  const valid = canSave(activeDraft);
  const missing = missingFields(activeDraft, modelReady);
  const hasWork = Boolean(draft.options !== initialOptions.current || draft.research || draft.message || draft.dialogue?.length || draft.idea || draft.plan || saved.current);
  const artPresetName = storyPresetNames[draft.options.artStyle?.preset ?? defaultStoryPreset];
  const error = (cause: unknown) => report(errorText(cause));

  const updatePlan = (patches: Partial<StoryPlan>) => {
    if (candidate) propose({ ...candidate, ...patches });
    else if (draft.plan) {
      const prior = draft.plan.world;
      // 编辑器原位修改档案，关联组随条目改名，已选图片保留原标识。
      const visuals = patches.world && draft.visuals?.map(v => {
        const name = v.target === 'person' ? patches.world!.people[prior.people.findIndex(p => p.name === v.subject)]?.name :
          v.target === 'lore' ? patches.world!.lore[prior.lore.findIndex(a => a.title === v.subject)]?.title : undefined;
        return name ? { ...v, subject: name } : v;
      });
      patch({ plan: { ...draft.plan, ...patches }, ...(visuals && { visuals }) });
    }
  };

  async function jumpToMissing(key: MissingKey) {
    if (!await edits.check()) return;
    if (key === 'title' || key === 'genre') {
      pendingFocus.current = key;
      if (editingBasic) {
        planLead.current?.scrollIntoView({ block: 'start' });
        planLead.current?.querySelector<HTMLElement>(`[data-plan-field="${key}"]`)?.focus({ preventScroll: true });
        pendingFocus.current = undefined;
      } else {
        setEditingBasic(true);
      }
      return;
    }
    if (key === 'model') {
      scrollSection.current = true;
      showSection('production');
      return;
    }
    if (key === 'volume') setEditingMeta(true);
    if (key === 'protagonist') setEditingProtagonist(true);
    if (key === 'opening') setEditingOpening(true);
    pendingFocus.current = key;
    if (section === 'opening') {
      window.setTimeout(() => {
        const target = document.querySelector<HTMLElement>(`[data-plan-field="${key}"]`);
        const empty = target?.querySelector<HTMLElement>('[data-plan-empty="true"]');
        (empty ?? target)?.scrollIntoView({ block: 'center' });
        (empty ?? target)?.focus({ preventScroll: true });
        pendingFocus.current = undefined;
      }, 0);
    } else {
      showSection('opening');
    }
  }

  function cancelAutosave() {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }

  function persist(value: StoryProject | null) {
    cancelAutosave();
    const task = writing.current.then(async () => {
      if (value && !canSave(value)) throw new Error('请补全型号、片名、题材、主角、卷名与空白分镜。');
      if (saved.current !== value) {
        const result = await stories.draft(revision.current, value);
        revision.current = result.revision;
        saved.current = value;
      }
      if (current.current === value) setStatus('');
    });
    writing.current = task.catch(() => {});
    return task;
  }

  function patch(p: Partial<StoryProject>) {
    const value: StoryProject = { ...current.current, ...p };
    if ('proof' in p && p.proof === undefined) delete value.proof;
    current.current = value;
    display(value);
    report('');
    const valid = canSave(value);
    setStatus(valid ? '' : '还有空白必填项');
    cancelAutosave();
    if (valid) timer.current = window.setTimeout(() => { void persist(value).catch(error); }, 400);
  }

  useEffect(() => () => {
    // 前往模型服务时共创页会隐藏。把还在防抖中的有效编辑交给原保存队列。
    if (timer.current !== undefined) void persist(current.current).catch(error);
    request.current?.abort();
  }, []);

  const ideaEditor = useIdeaEditor(draft, patch);

  async function takeNovel({ story, card }: Adoption) {
    if ((draft.plan || draft.idea.trim() || draft.dialogue?.length || draft.research || draft.message?.trim()) &&
      !await confirm({ title: '用导入结果替换当前共创？', description: '将替换当前构想、讨论、企划和资料。保留模型与创作设置，已开演的作品不受影响。',
        confirmLabel: '替换并审阅', tone: 'danger' })) return;
    const next: StoryProject = {
      idea: story.ref.title + ' · ' + story.ref.entry.role + '\n' + story.plan.premise,
      options: { ...draft.options, ...(card && { writing: { card, extra: draft.options.writing?.extra ?? '' } }) },
      plan: story.plan, novel: story.ref,
    };
    await persist(next);
    current.current = next; display(next); report(''); propose(undefined); preview(undefined);
    instruct(''); setChatMode('revise'); setChatOpen(true); showImport(false); showSection('opening');
    setStatus('已保存导入企划');
  }

  async function leave() {
    if (busy || pending || !await edits.check()) return;
    if (candidate && !await confirm({ title: '离开本次审阅？', description: '未采用的修订将丢弃，原企划保留。',
      confirmLabel: '保留原企划' })) return;
    if (!valid && !await confirm({ title: '保留最后一次有效草稿？', description: '未填完的字段无法保存。',
      confirmLabel: '返回选书' })) return;
    if (request.current) request.current.abort();
    wait(true);
    try {
      cancelAutosave();
      if (canSave(current.current) && hasWork) await persist(current.current);
      back();
    } catch (cause) { error(cause); wait(false); }
  }

  async function resetDraft() {
    if (busy || pending) return;
    if (!await confirm({
      title: '重置当前共创？',
      description: '将清空当前对话、构想和未开演企划，保留当前模型设置并留在共创页重新开始。',
      confirmLabel: '重置',
      tone: 'danger',
    })) return;
    if (request.current) request.current.abort();
    const { artReference: _ref, artStyle, ...keptOptions } = current.current.options;
    const fresh: StoryProject = {
      idea: '',
      plan: null,
      options: { ...keptOptions, ...(artStyle && !artStyle.suggested ? { artStyle } : {}) },
    };
    wait(true);
    try {
      request.current = null;
      await persist(null);
      initialOptions.current = fresh.options;
      current.current = fresh;
      display(fresh);
      propose(undefined);
      preview(undefined);
      instruct('');
      setChatMode('discuss');
      setChatOpen(true);
      setMobileChatOpen(false);
      setNotesOpen(false);
      setEditingBasic(false);
      setEditingMeta(false);
      setEditingProtagonist(false);
      setEditingOutline(false);
      setEditingOpening(false);
      showSection('opening');
      setCosts(undefined);
      report('');
      setStatus('');
    } catch (cause) { error(cause); }
    finally { wait(false); }
  }

  async function discuss(text: string) {
    if (request.current || !text.trim() || !modelReady || busy) return;
    const user = text.trim();
    const controller = request.current = new AbortController();
    patch({ message: text });
    const submitted = current.current;
    respond({ user, reply: '' });
    try {
      await persist(submitted);
      if (controller.signal.aborted) return;
      const result = await stories.discuss(submitted, controller.signal, reply => {
        if (!controller.signal.aborted) respond({ user, reply });
      });
      if (controller.signal.aborted) return;
      const { options } = current.current;
      const automatic = !options.artStyle || options.artStyle.suggested;
      patch({ message: '', idea: result.idea, ...(result.research && { research: result.research }), dialogue: [...(submitted.dialogue ?? []), { user, reply: result.reply }],
        ...(automatic && (result.artStyle || !result.idea) && { options: { ...options, artStyle: result.artStyle } }) });
      await persist(current.current);
    } catch (cause) { if (!controller.signal.aborted) error(cause); }
    finally { respond(undefined); request.current = null; }
  }

  async function generate(customInstruction?: string) {
    if (request.current || !draft.idea.trim() || !modelReady || !await edits.check()) return;
    const submitted = current.current;
    const text = customInstruction ?? '';
    const controller = request.current = new AbortController();
    report('');
    preview({});
    setNotesOpen(false);
    setMobileChatOpen(false);
    setEditingBasic(false);
    setEditingMeta(false);
    setEditingProtagonist(false);
    setEditingOutline(false);
    setEditingOpening(false);
    try {
      await persist(submitted);
      if (controller.signal.aborted) return;
      let research = submitted.research;
      const result = await stories.propose(submitted, text, controller.signal, event => {
        if (event.research) research = event.research;
        preview(event);
      });
      if (controller.signal.aborted) return;
      if (draft.plan) {
        propose(result);
        setStatus('已生成修订预览');
      } else {
        patch({ ...prepareFirstPlan(result, current.current.options), research });
        await persist(current.current);
        setChatMode('revise');
      }
      showSection('opening');
      instruct('');
    } catch (cause) { if (!controller.signal.aborted) error(cause); }
    finally { preview(undefined); request.current = null; }
  }

  function focusChat(mode: ChatMode) {
    setChatMode(mode);
    if (window.innerWidth < 960) {
      setMobileChatOpen(true);
    } else {
      setChatOpen(true);
      window.setTimeout(() => composerRef.current?.focus({ preventScroll: true }), 0);
    }
  }

  async function openTrial() {
    if (!await edits.check()) return;
    if (section === 'production') {
      styleHostRef.current?.querySelector<HTMLButtonElement>('.story-style-link')?.click();
    } else {
      pendingOpenStyle.current = true;
      showSection('production');
    }
  }

  async function deleteProof() {
    if (!draft.proof || busy) return;
    if (!await confirm({
      title: '删除首卷试画？',
      description: '将清除当前的试画预览并恢复为本地艺术封面，已产生的费用记录保留。',
      confirmLabel: '删除试画',
      tone: 'danger',
    })) return;
    patch({ proof: undefined });
    setStatus('已删除试画');
  }

  // 先等草稿写入，再按版本请求。停止或断线后只核对本地记录，不重发试画。
  async function sample(signal: AbortSignal, data?: string, approve?: (preview: ProofPreview) => Promise<boolean>) {
    if (request.current || busy) return;
    const controller = request.current = new AbortController();
    const lifetime = AbortSignal.any([controller.signal, signal]);
    const snapshot = current.current;
    wait(true);
    function receive(project: LibraryData['project']) {
      if (controller.signal.aborted || current.current !== snapshot || !project.draft) return;
      setCosts(project.proofCosts);
      if (project.revision <= revision.current) return;
      revision.current = project.revision;
      current.current = saved.current = project.draft;
      display(project.draft);
      setStatus('');
    }
    try {
      await persist(snapshot);
      lifetime.throwIfAborted();
      try {
        if (data) receive(await stories.reference(revision.current, data, lifetime));
        else {
          const version = revision.current;
          const proof = await stories.proofPreview(version, lifetime);
          lifetime.throwIfAborted();
          if (!approve || !await approve(proof)) return;
          lifetime.throwIfAborted();
          receive(await stories.proof(version, lifetime, proof.attachments.map(a => a.id)));
        }
      } catch (cause) {
        if (!controller.signal.aborted) await stories.list().then(result => receive(result.project)).catch(() => {});
        throw cause;
      }
    } finally { wait(false); request.current = null; }
  }

  async function publish() {
    if (!draft.plan || busy || creating || candidate || !await edits.check()) return;
    wait(true);
    try { await persist(current.current); start(await stories.publish(revision.current)); }
    catch (cause) { error(cause); wait(false); }
  }

  const inlineVisual = (target: 'hero' | 'person' | 'lore', subject: string, title?: string) => {
    if (!plan || candidate) return null;
    return <InlineVisuals target={target} subject={subject} title={title}
      list={draft.visuals} sources={draft.research?.sources} disabled={busy || !valid}
      apply={async edit => {
        await persist(current.current);
        const project = await stories.visual(revision.current, edit);
        if (!project.draft) return;
        revision.current = project.revision;
        current.current = saved.current = project.draft;
        display(project.draft); setStatus('视觉资料已保存');
      }} />;
  };

  const style = !candidate && <div ref={styleHostRef}>
    <StoryArtStyle options={draft.options} models={library.models} change={options => patch({ options })}
      studio={{ proof: draft.proof, costs, ready: valid, sample, cover: asCover => {
        if (draft.proof) patch({ proof: { ...draft.proof, asCover } });
      } }} />
  </div>;

  const workspaceClass = [
    'story-studio-workspace',
    creating ? 'is-progress' : plan ? 'is-plan' : 'is-workshop',
    plan && !creating && !chatOpen ? 'is-collapsed' : '',
  ].filter(Boolean).join(' ');

  const notesProps = {
    draft,
    models: library.models,
    patch,
    ready: modelReady && valid,
    disabled: !!pending || busy,
    generate: () => generate(''),
    onEdit: ideaEditor.openEditor,
    onSettings: ideaEditor.openSettings,
  };

  const chatPaused = creating || ideaEditor.panelOpen || notesOpen || importing;
  const chatElement = (inModal: boolean) => (
    <StoryWorkshopChat
      draft={draft}
      searches={library.searches}
      patch={patch}
      pending={pending}
      ready={modelReady && valid}
      busy={busy || creating}
      paused={inModal ? !mobileChatOpen || creating || ideaEditor.panelOpen : chatPaused}
      error={problem}
      hasPlan={hasPlan && !creating}
      mode={chatMode}
      onModeChange={setChatMode}
      reviseText={instruction}
      onReviseTextChange={instruct}
      onRevise={text => generate(text)}
      send={discuss}
      stop={() => request.current?.abort()}
      openSettings={ideaEditor.openSettings}
      composerRef={inModal ? undefined : composerRef}
      className={inModal ? 'is-modal' : undefined}
    />
  );

  return <main className="story-stage story-studio" aria-label="创作故事">
    {importing && <Modal open title="从小说开始" className="writing-modal writing-import" closeDisabled={readingFile} onClose={() => showImport(false)}
      description="可分别选择提取和执笔模型。先审阅开场，再决定是否采用。">
      <div className="ui-modal-content">
        <BookImport models={library.models} model={draft.options.writer} selection={draft.options.writing} adopt={takeNovel} onBusy={setReadingFile}
          save={async cards => {
            const pool = await styleLibrary.list();
            await styleLibrary.edit({ action: 'save', revision: pool.revision, cards });
          }} />
      </div>
    </Modal>}

    <header className="story-mast">
      <StoryBrand
        title={creating ? '正在生成企划' : plan ? '首卷企划' : '故事共创'}
        label="返回选书"
        back={() => leave()}
        disabled={busy || !!pending}
      />
      <div className="story-work-actions">
        {status && <span className="story-status" role="status">{status}</span>}
        {!plan && !creating && (
          <div className="story-work-compact">
            <ControlButton className="story-link" onClick={() => setNotesOpen(true)}>
              {draft.idea ? '查看构想并生成' : '故事构想'}
            </ControlButton>
          </div>
        )}
        {plan && !creating && <>
          <ControlButton
            className="story-link story-chat-toggle"
            aria-pressed={chatOpen}
            disabled={busy || !!pending}
            onClick={() => setChatOpen(open => !open)}
          >
            {chatOpen ? '展开企划' : '显示对话'}
          </ControlButton>
          <div className="story-work-compact">
            <ControlButton className="story-link" onClick={() => setMobileChatOpen(true)}>
              切换对话
            </ControlButton>
          </div>
        </>}
        {!plan && !creating && <ControlButton className="story-link" disabled={busy || !!pending}
          onClick={() => showImport(true)}>导入小说</ControlButton>}
        {!!hasWork && !creating &&
          <ControlButton className="story-link story-discard" disabled={busy || !!pending} onClick={resetDraft}>重置</ControlButton>}
      </div>
    </header>

    <section className={workspaceClass} aria-label={creating ? '正在生成企划' : plan ? '首卷企划' : '故事共创'}>
      {(creating || !plan || chatOpen) && (
        <div className="story-studio-chat-pane">
          {chatElement(false)}
        </div>
      )}

      {!creating && !plan && (
        <StoryWorkshopNotes {...notesProps} />
      )}

      {creating && (
        <section className="story-sheet story-progress story-studio-folio" aria-label="生成进度">
          <StoryInProgress progress={progress} idea={draft.idea} stop={() => request.current?.abort()} />
        </section>
      )}

      {!creating && plan && (
        <section className="story-sheet story-review story-studio-folio" key={candidate ? 'candidate' : 'plan'} aria-label="企划审阅">
          <div className="story-plan-scroll">
            {candidate && draft.plan && (
              <p className="story-plan-revision" role="status">
                修订预览 · 将调整{difference(draft.plan, candidate) || '部分细节'}。采用后才会替换当前草稿。
              </p>
            )}
            <div className="story-plan-lead" ref={planLead}>
              <div className="story-stack story-plan-cover">
                <PlanCover
                  plan={plan}
                  sample={styleExample(draft.options)}
                  proof={candidate ? undefined : draft.proof}
                  disabled={busy}
                  onTrial={!candidate ? openTrial : undefined}
                  onDeleteProof={!candidate && draft.proof ? deleteProof : undefined}
                />
              </div>
              <div className="story-stack story-plan-summary">
                {editingBasic && !candidate ? (
                  <div className="story-plan-basic-editor story-stack">
                    <div className="story-plan-section-head">
                      <h2>编辑基本信息</h2>
                      <Button size="sm" variant="primary" onClick={() => setEditingBasic(false)}>完成</Button>
                    </div>
                    <div className="story-pair">
                      <Field label="片名">
                        <Input data-plan-field="title" maxLength={160} value={plan.title}
                          onChange={e => updatePlan({ title: e.target.value })} />
                      </Field>
                      <Field label="题材">
                        <Input data-plan-field="genre" maxLength={160} value={plan.genre}
                          onChange={e => updatePlan({ genre: e.target.value })} />
                      </Field>
                    </div>
                    <Field label="故事简介">
                      <Textarea rows={3} maxLength={3000} value={plan.premise}
                        onChange={e => updatePlan({ premise: e.target.value })} />
                    </Field>
                    <Field label="艺术封面">
                      <Select value={plan.motif} onChange={e => updatePlan({ motif: e.target.value as StoryPlan['motif'] })}>
                        {Object.entries(covers).map(([id, art]) => <option key={id} value={id}>{art.label}</option>)}
                      </Select>
                    </Field>
                  </div>
                ) : <>
                  <small>{plan.genre || '未填题材'}　·　第一卷　{plan.volume || '未命名'}</small>
                  <h1>{plan.title || '未命名企划'}</h1>
                  {plan.premise && <p>{plan.premise}</p>}
                  <div className="story-statline">
                    <span>{plan.world.people.length} 位人物</span>
                    <span>{plan.world.lore.length} 条世界设定</span>
                    {!candidate && <span>{draft.visuals?.length ?? 0} 张关联图</span>}
                    <span>{draft.research?.sources.length ?? 0} 份资料</span>
                    <span>画风 · {artPresetName}</span>
                    {draft.options.writing && <span>文风 · {draft.options.writing.card.name}</span>}
                    {draft.novel && <span>第 {draft.novel.entry.start} 章切入 · {draft.novel.events} 个后台节点</span>}
                  </div>
                  {!candidate && <div className="story-row story-wrap story-plan-lead-actions">
                    <Button icon="edit" size="sm" disabled={busy} onClick={() => setEditingBasic(true)}>编辑基本信息</Button>
                    <Button icon="spark" size="sm" disabled={busy || !modelReady || !valid} onClick={() => focusChat('revise')}>局部修订</Button>
                  </div>}
                </>}
              </div>
            </div>
            <nav ref={planNav} className="story-plan-nav" aria-label="企划内容">
              {(Object.keys(planSections) as (keyof typeof planSections)[]).map(id =>
                (id !== 'production' || !candidate) && <ControlButton key={id} className="story-plan-select" aria-pressed={section === id}
                  onClick={async () => {
                    if (id === section) planNav.current?.scrollIntoView({ block: 'start' });
                    else if (await edits.check()) { scrollSection.current = true; showSection(id); }
                  }}>{planSections[id]}</ControlButton>)}
            </nav>
            <div key={section} className="story-plan-body story-stack">
              {section === 'opening' && (
                <Review
                  plan={plan}
                  update={updatePlan}
                  readOnly={!!candidate}
                  editingMeta={editingMeta}
                  setEditingMeta={setEditingMeta}
                  editingProtagonist={editingProtagonist}
                  setEditingProtagonist={setEditingProtagonist}
                  editingOutline={editingOutline}
                  setEditingOutline={setEditingOutline}
                  editingOpening={editingOpening}
                  setEditingOpening={setEditingOpening}
                  heroVisuals={inlineVisual('hero', '主角', '主角参考图')}
                />
              )}
              {(section === 'people' || section === 'world') &&
                <StoryEdits.Provider value={edits.slot}>
                  <PlanRecords check={edits.check} world={plan.world} sources={draft.research?.sources} people={section === 'people'}
                    picture={(target, subject) => inlineVisual(target, subject, target === 'person' ? '人物参考图' : '场景参考图')}
                    save={change => updatePlan({ world: { ...plan.world, ...change } })} />
                </StoryEdits.Provider>}
              {section === 'sources' && <>
                <div className="story-row story-wrap story-sources-toolbar">
                  <h2>创作资料与核对</h2>
                  {!candidate && <div className="story-row story-wrap">
                    <StorySources research={draft.research} searches={library.searches}
                      change={research => patch({ research })} disabled={busy} />
                    <WorldReviewPanel world={plan.world} disabled={busy || !valid || !modelReady}
                      prepare={async () => { await persist(current.current); return revision.current; }}
                      accept={async (version, changes) => {
                        const project = await stories.supplement(version, changes);
                        if (!project.draft) return;
                        revision.current = project.revision;
                        current.current = saved.current = project.draft;
                        display(project.draft); setStatus('补充已保存');
                      }} />
                  </div>}
                </div>
                {draft.research?.sources.length ? <SourceList sources={draft.research.sources} /> : <p>尚未收录创作资料。</p>}
                <h2>搭档审读记录</h2>
                {plan.review?.length ? plan.review.map((note, i) => <p key={i}>{note}</p>) : <p>本次企划暂无审读记录。</p>}
              </>}
              {section === 'production' && !candidate && <>
                <h2>作品画风</h2>{style}
                <h2>模型与演出设置</h2>
                <StorySettings expanded creation imported={!!draft.novel} models={library.models} options={draft.options} change={options => patch({ options })} />
              </>}
            </div>
          </div>
          <footer className="story-commit">
            {(problem || missing.length > 0) && <div className="story-commit-issues" role="alert">
              {problem ? <span>{problem}</span> : <>
                <span>请先补全：</span>
                {missing.map(item => (
                  <ControlButton key={item.key} className="story-missing-chip" onClick={() => jumpToMissing(item.key)}>
                    {item.label}
                  </ControlButton>
                ))}
              </>}
            </div>}
            <div className="story-row story-commit-actions">
              {!candidate && <Button variant="ghost" disabled={busy || !valid} onClick={() => focusChat('discuss')}>继续共创</Button>}
              {candidate ? <>
                <Button onClick={async () => { if (await edits.check()) { propose(undefined); showSection('opening'); } }}>保留原稿</Button>
                <Button variant="primary" disabled={!valid} onClick={async () => {
                  if (await edits.check() && proposal.current) { patch({ plan: proposal.current }); propose(undefined); }
                }}>采用修订</Button>
              </> : <>
                <small>{draft.proof?.asCover ? '试画已选作首卷封面，不再重复绘制。' : draft.options.painter && ['keyframes', 'cinema'].includes(draft.options.drawing) && draft.options.imageLimit !== 0
                  ? '开演后会自动绘制封面。' : '可随时调整阅读与绘影。'}</small>
                <ControlButton className="story-cta" disabled={!modelReady || !valid || busy} onClick={publish}>{busy ? '正在开篇…' : '开始故事'}<Icon name="arrow-right" /></ControlButton>
              </>}
            </div>
          </footer>
        </section>
      )}
    </section>

    <Modal open={notesOpen && !plan && !creating} title="故事构想"
      headerExtra={<IconButton size={24} icon="edit" label="编辑故事构想" variant="ghost"
        disabled={!!pending || busy} onClick={() => ideaEditor.openEditor()} />}
      onClose={() => setNotesOpen(false)}>
      <div className="ui-modal-content story-stack story-notes-compact">
        <StoryWorkshopNotesBody {...notesProps} compact />
      </div>
    </Modal>

    <Modal open={mobileChatOpen && !!plan && !creating} title="创作对话"
      backdropClassName="story-drawer"
      onClose={() => setMobileChatOpen(false)}>
      <div className="ui-modal-content story-mobile-chat-modal">
        {chatElement(true)}
      </div>
    </Modal>

    {ideaEditor.modals(library.models)}
    {edits.dialog}
  </main>;
}
