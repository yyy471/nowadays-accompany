import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, ControlButton, Disclosure, Field, Icon, Input, Modal, Select, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { covers } from './art';
import { stories, studioImage, type LibraryData, type PublicPreview, type ProofPreview, type StoryDetail, type StoryPlan, type StoryProject } from './story-api';
import { newProject, validOptions } from './preferences';
import { StorySettings } from './StorySettings';
import { StoryInProgress } from './StoryInProgress';
import { StoryArtStyle, styleExample } from './StoryArtStyle';
import { StoryBrand } from './StoryImprint';
import { StoryWorkshop } from './StoryWorkshop';
import { StoryImage } from './StoryImage';
import { StoryVisuals } from './StoryVisuals';
import { SourceList, StorySources } from './StorySources';
import { WorldReviewPanel } from './WorldReviewPanel';
import { PlanRecords } from './Dossier';
import { PlanCover, planSections } from './PlanCover';
import { prepareFirstPlan } from '../../../../backend/src/domain/story';

interface Props {
  library: LibraryData;
  back: () => void;
  start: (story: StoryDetail) => void;
}

function Review({ plan, update }: { plan: StoryPlan; update: (change: Partial<StoryPlan>) => void }) {
  const { world } = plan;
  const changeWorld = (patch: Partial<typeof world>) => update({ world: { ...world, ...patch } });
  function field(key: 'title' | 'genre' | 'premise' | 'volume' | 'protagonist' | 'outline', label: string, rows?: number) {
    return <Field label={label}>
      {rows ? <Textarea rows={rows} maxLength={3000} value={plan[key]} onChange={e => update({ [key]: e.target.value })} />
        : <Input maxLength={160} value={plan[key]} onChange={e => update({ [key]: e.target.value })} />}
    </Field>;
  }
  return <>
    <div className="story-pair">{field('title', '片名')}{field('genre', '题材')}</div>
    {field('premise', '故事简介', 3)}
    <Disclosure title="主角与首卷" description={plan.volume}>
      <div className="story-stack">
        {field('protagonist', '主角', 3)}{field('volume', '第一卷卷名')}{field('outline', '可变的近期规划', 2)}
        <Field label="当前方向"><Textarea rows={2} value={world.focus} maxLength={3000}
          onChange={e => changeWorld({ focus: e.target.value })} /></Field>
        <div className="story-pair">
          <Field label="开篇地点"><Input maxLength={360} value={world.place} onChange={e => changeWorld({ place: e.target.value })} /></Field>
          <Field label="故事时间"><Input maxLength={360} value={world.clock} onChange={e => changeWorld({ clock: e.target.value })} /></Field>
        </div>
        <Field label="艺术封面"><Select value={plan.motif} onChange={e => update({ motif: e.target.value as StoryPlan['motif'] })}>
          {Object.entries(covers).map(([id, art]) => <option key={id} value={id}>{art.label}</option>)}
        </Select></Field>
      </div>
    </Disclosure>
    <Disclosure title="开篇已发生的永久变化" description={world.facts.length ? world.facts.length + ' 条 · 用于后文和绘影' : '按需补充'}>
      <div className="story-stack">
        <small>只记已经发生且长期生效的变化。修改后请核对已有的人物档案、正文和试画。</small>
        {world.facts.map((fact, i) => <div className="story-stack story-frame-editor" key={i}>
          <div className="story-row">
            <Field label={'人物或事物 ' + (i + 1)}><Input value={fact.subject} maxLength={160}
              onChange={e => changeWorld({ facts: world.facts.map((f, j) => i === j ? { ...f, subject: e.target.value } : f) })} /></Field>
            <Button size="sm" variant="ghost" aria-label={'移除永久变化 ' + (i + 1)}
              onClick={() => changeWorld({ facts: world.facts.filter((_, j) => i !== j) })}>移除</Button>
          </div>
          <Field label={'变化与限制 ' + (i + 1)}><Textarea rows={2} value={fact.detail} maxLength={1800}
            onChange={e => changeWorld({ facts: world.facts.map((f, j) => i === j ? { ...f, detail: e.target.value } : f) })} /></Field>
        </div>)}
        <Button size="sm" icon="plus" disabled={world.facts.length >= 1000}
          onClick={() => changeWorld({ facts: [...world.facts, { subject: '', detail: '' }] })}>添加永久变化</Button>
      </div>
    </Disclosure>
    <Disclosure title="开篇正文" description={plan.opening[0]?.text.slice(0, 36)}>
      <div className="story-stack">
        {plan.opening.map((frame, i) => <div className="story-stack story-frame-editor" key={i}>
          <div className="story-row">
            <Field label={'分镜 ' + (i + 1)}><Input placeholder="旁白" maxLength={160} value={frame.speaker}
              onChange={e => update({ opening: plan.opening.map((f, j) => j !== i ? f : { ...f, speaker: e.target.value }) })} /></Field>
            <Button size="sm" variant="ghost" disabled={plan.opening.length <= 1} onClick={() =>
              update({ opening: plan.opening.filter((_, j) => i !== j) })}>移除</Button>
          </div>
          <Textarea aria-label={'分镜正文 ' + (i + 1)} rows={2} value={frame.text}
            onChange={e => update({ opening: plan.opening.map((f, j) => j !== i ? f : { ...f, text: e.target.value }) })} />
        </div>)}
        <Button size="sm" icon="plus" onClick={() => update({ opening: [...plan.opening, { speaker: '', text: '' }] })}>增加分镜</Button>
      </div>
    </Disclosure>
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
  const [candidate, propose] = useState<StoryPlan>();
  const [progress, preview] = useState<PublicPreview>();
  const [instruction, instruct] = useState('');
  const [pending, respond] = useState<{ user: string; reply: string }>();
  const [agent, talk] = useState(false);
  const [problem, report] = useState('');
  const [status, setStatus] = useState(library.project.draft ? '草稿已保存' : '');
  const [busy, wait] = useState(false);
  const [review, inspect] = useState(!!draft.plan);
  const [section, showSection] = useState<keyof typeof planSections>('opening');
  const planNav = useRef<HTMLElement>(null);
  const scrollSection = useRef(false);
  useLayoutEffect(() => {
    if (!scrollSection.current) return;
    scrollSection.current = false;
    planNav.current?.scrollIntoView({ block: 'start' });
  }, [section]);
  const confirm = useConfirm();
  const revision = useRef(library.project.revision);
  const saved = useRef(library.project.draft);
  const current = useRef(draft);
  const writing = useRef(Promise.resolve());
  const request = useRef<AbortController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const modelReady = validOptions(draft.options, library.models);
  const plan = candidate ?? draft.plan;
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
  const valid = canSave(candidate ? { ...draft, plan: candidate } : draft);
  const creating = progress !== undefined;
  const hasWork = draft.options !== initialOptions.current || draft.research || draft.message || draft.dialogue?.length || draft.idea || draft.plan || library.project.draft;
  const error = (cause: unknown) => report(errorText(cause));
  function persist(value: StoryProject | null) {
    window.clearTimeout(timer.current);
    const task = writing.current.then(async () => {
      if (value && !canSave(value)) throw new Error('请补全型号、片名、题材、主角、卷名与空白分镜。');
      if (saved.current !== value) {
        const result = await stories.draft(revision.current, value);
        revision.current = result.revision;
        saved.current = value;
      }
      if (current.current === value) setStatus('草稿已保存');
    });
    writing.current = task.catch(() => {});
    return task;
  }
  function patch(p: Partial<StoryProject>) {
    const previous = current.current.options;
    const value = { ...current.current, ...p };
    current.current = value;
    display(value);
    report('');
    setStatus(canSave(value) ? '保存中…' : '还有空白必填项');
    window.clearTimeout(timer.current);
    if (!canSave(value)) return;
    // 选完型号可能立即跳到服务设置，页面隐藏会清除文本编辑的防抖计时器。
    if (p.options && (['writer', 'director', 'painter', 'visualDirector'] as const).some(slot => previous[slot] !== value.options[slot])) {
      void persist(value).catch(error);
    } else timer.current = window.setTimeout(() => { void persist(value).catch(error); }, 400);
  }
  useEffect(() => () => {
    window.clearTimeout(timer.current);
    request.current?.abort();
  }, []);

  async function leave(discard: boolean) {
    if (busy || pending) return;
    if (discard && !await confirm({ title: '放弃创作草稿？', description: '本机这份未开演的构想和企划将直接删除。',
      confirmLabel: '放弃草稿', tone: 'danger' })) return;
    if (!discard && candidate && !await confirm({ title: '离开本次审阅？', description: '未采用的修订将丢弃，原企划保留。',
      confirmLabel: '保留原企划' })) return;
    if (!discard && !valid && !await confirm({ title: '保留最后一次有效草稿？', description: '未填完的字段无法保存。',
      confirmLabel: '返回选书' })) return;
    if (request.current) request.current.abort();
    wait(true);
    try {
      window.clearTimeout(timer.current);
      if (discard) await persist(null);
      else if (canSave(draft) && hasWork) await persist(draft);
      back();
    } catch (cause) { error(cause); wait(false); }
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
  async function generate() {
    if (request.current || !draft.idea.trim() || !modelReady) return;
    const controller = request.current = new AbortController();
    report(''); preview({}); talk(false);
    try {
      await persist(draft);
      if (controller.signal.aborted) return;
      let research = draft.research;
      const result = await stories.propose(draft, agent ? instruction : '', controller.signal, event => {
        if (event.research) research = event.research;
        preview(event);
      });
      if (controller.signal.aborted) return;
      if (draft.plan) propose(result);
      else { patch({ ...prepareFirstPlan(result, current.current.options), research }); await persist(current.current); }
      showSection('opening');
      inspect(true);
      instruct('');
    } catch (cause) { if (!controller.signal.aborted) error(cause); }
    finally { preview(undefined); request.current = null; }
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
      setStatus('草稿已保存');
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
    if (!draft.plan || busy || creating || candidate) return;
    wait(true);
    try { await persist(draft); start(await stories.publish(revision.current)); }
    catch (cause) { error(cause); wait(false); }
  }
  const visuals = (initial?: { target: 'person' | 'lore'; subject: string }) => {
    if (!plan || candidate) return null;
    const image = initial && draft.visuals?.find(v => v.target === initial.target && v.subject === initial.subject && v.current);
    const button = <StoryVisuals world={plan.world} list={draft.visuals} sources={draft.research?.sources}
      disabled={busy || !valid} {...(initial && { initial })} apply={async edit => {
        await persist(current.current);
        const project = await stories.visual(revision.current, edit);
        if (!project.draft) return;
        revision.current = project.revision;
        current.current = saved.current = project.draft;
        display(project.draft); setStatus('视觉资料已保存');
      }} />;
    if (!initial) return button;
    return <div className="story-reference">
      {image && <StoryImage src={studioImage(image.id)} alt={initial.subject + '当前参考图'} />}
      {button}
    </div>;
  };
  const style = !candidate && <StoryArtStyle options={draft.options} models={library.models} change={options => patch({ options })}
    studio={{ proof: draft.proof, costs, ready: valid, sample, cover: asCover => {
      if (draft.proof) patch({ proof: { ...draft.proof, asCover } });
    } }} />;
  const header = (actions?: ReactNode) => <header className="story-mast">
    <StoryBrand title={creating ? '故事构思' : review ? '首卷企划' : '故事共创'}
      label="返回选书" back={() => leave(false)} disabled={busy || !!pending} />
    <div className="story-work-actions">
      {status && <span className="story-status" role="status">{status}</span>}
      {!!hasWork && !creating &&
        <ControlButton className="story-link story-discard" disabled={busy || !!pending} onClick={() => leave(true)}>放弃草稿</ControlButton>}
      {actions}
    </div>
  </header>;
  return <main className="story-stage story-studio" aria-label="创作故事">
    {(progress || review) && header()}
    {!progress && !review ? <StoryWorkshop header={header} searches={library.searches} draft={draft} patch={patch} models={library.models} ready={modelReady && valid}
      pending={pending} busy={busy} error={problem} send={discuss} stop={() => request.current?.abort()}
      generate={generate} review={() => inspect(true)} />
    : <div className={creating ? 'story-canvas' : 'story-review-frame'} key={creating ? 'progress' : candidate ? 'candidate' : String(review)}>
      <section className={creating ? 'story-sheet story-progress' : 'story-sheet story-review'}>
        {progress ? <StoryInProgress progress={progress} idea={draft.idea} stop={() => request.current?.abort()} />
          : plan && <>
          <div className="story-plan-scroll">
            {candidate && draft.plan && <p className="story-plan-revision" role="status">修订预览 · 将调整{difference(draft.plan, candidate) || '部分细节'}。采用后才会替换当前草稿。</p>}
            <div className="story-plan-lead">
              <div className="story-stack story-plan-cover">
                <PlanCover plan={plan} sample={styleExample(draft.options)} proof={candidate ? undefined : draft.proof} />
              </div>
              <div className="story-stack story-plan-summary">
                <small>{plan.genre}　·　第一卷　{plan.volume}</small>
                <h1>{plan.title || '首卷企划'}</h1>
                {plan.premise && <p>{plan.premise}</p>}
                <div className="story-statline">
                  <span>{plan.world.people.length} 位人物</span><span>{plan.world.lore.length} 条世界设定</span>
                  {!candidate && <span>{draft.visuals?.length ?? 0} 张关联图</span>}
                  <span>{draft.research?.sources.length ?? 0} 份资料</span>
                </div>
                {!candidate && <div className="story-row story-wrap">
                  <Button icon="edit" size="sm" disabled={busy || !modelReady || !valid} onClick={() => talk(true)}>局部修订</Button>
                  {visuals()}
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
                {section !== 'production' && style}
              </div>
            </div>
            <nav ref={planNav} className="story-plan-nav" aria-label="企划内容">
              {(Object.keys(planSections) as (keyof typeof planSections)[]).map(id =>
                (id !== 'production' || !candidate) && <ControlButton key={id} className="story-plan-select" aria-pressed={section === id}
                  onClick={() => {
                    if (id === section) planNav.current?.scrollIntoView({ block: 'start' });
                    else { scrollSection.current = true; showSection(id); }
                  }}>{planSections[id]}</ControlButton>)}
            </nav>
            <div key={section} className="story-plan-body story-stack">
              {section === 'opening' && <Review plan={plan} update={updatePlan} />}
              {(section === 'people' || section === 'world') &&
                <PlanRecords world={plan.world} sources={draft.research?.sources} people={section === 'people'}
                  picture={(target, subject) => visuals({ target, subject })}
                  save={change => updatePlan({ world: { ...plan.world, ...change } })} />}
              {section === 'sources' && <>
                <div className="story-row"><h2>创作资料</h2>
                  {!candidate && <StorySources research={draft.research} searches={library.searches}
                    change={research => patch({ research })} disabled={busy} />}
                </div>
                {draft.research?.sources.length ? <SourceList sources={draft.research.sources} /> : <p>尚未收录创作资料。</p>}
                <h2>搭档审读记录</h2>
                {plan.review?.length ? plan.review.map((note, i) => <p key={i}>{note}</p>) : <p>本次企划暂无审读记录。</p>}
              </>}
              {section === 'production' && !candidate && <>
                <h2>作品画风</h2>{style}
                <h2>模型与演出设置</h2>
                <StorySettings expanded models={library.models} options={draft.options} change={options => patch({ options })} />
              </>}
            </div>
          </div>
          <footer className="story-commit">
            {(problem || !valid || !modelReady) && <p role="alert">{problem || (!valid ? plan.world.facts.some(f => !f.subject.trim() || !f.detail.trim())
              ? '请补全或移除空白的永久变化。' : '请补全型号、片名、题材、主角、卷名和分镜正文再保存。'
              : '请到「制作与画风」选择可用的模型。')}</p>}
            <div className="story-row">
              {!candidate && <Button variant="ghost" disabled={busy || !valid} onClick={() => inspect(false)}>继续共创</Button>}
              {candidate ? <>
                <Button onClick={() => propose(undefined)}>保留原稿</Button>
                <Button variant="primary" disabled={!valid} onClick={() => { patch({ plan: candidate }); propose(undefined); }}>采用修订</Button>
              </> : <>
                <small>{draft.proof?.asCover ? '试画已选作首卷封面，不再重复绘制。' : draft.options.painter && ['keyframes', 'cinema'].includes(draft.options.drawing) && draft.options.imageLimit !== 0
                  ? '开演后会自动绘制封面。' : '可随时调整阅读与绘影。'}</small>
                <ControlButton className="story-cta" disabled={!modelReady || !valid || busy} onClick={publish}>{busy ? '正在开篇…' : '开始故事'}<Icon name="arrow-right" /></ControlButton>
              </>}
            </div>
          </footer>
        </>}
      </section>
    </div>}
    <Modal open={agent} title="调整企划" eyebrow={draft.plan?.title} backdropClassName="story-drawer" onClose={() => talk(false)}>
      <div className="ui-modal-content story-stack">
        <Field label="希望如何修改？" hint="可以指定一项，也可以调整整体方向。已保护的条目会保留。">
          <Textarea rows={6} maxLength={6000} value={instruction} onChange={e => instruct(e.target.value)} />
        </Field>
        <Button variant="primary" onClick={generate} disabled={!valid || !modelReady || !instruction.trim()}>查看修订</Button>
      </div>
    </Modal>
  </main>;
}
