import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, ControlButton, Disclosure, Field, Icon, IconButton, Input, Modal, Select, Switch } from '../ui';
import { errorText } from '../lib/error-text';
import { stories, type LibraryData, type SourceDocument, type StoryResearch } from './story-api';
import { articleExcerpt } from '../../../../backend/src/domain/story-research';
import type { Article } from './story-api';
import { textDocuments } from './reference-files';
import { Elapsed } from './StorySettings';

export function SourceList({ sources, remove }: { sources: SourceDocument[]; remove?: (id: string) => void }) {
  return <div className="story-stack">
    {sources.map(s => <Disclosure key={s.id} title={s.title}
      description={[s.work, s.url ? new URL(s.url).hostname : '玩家提供', s.images.length ? s.images.length + ' 张候选图' : ''].filter(Boolean).join(' · ')}>
      <div className="story-stack">
        {s.url && <small>{s.url}</small>}
        <small>收录于 {new Date(s.retrieved).toLocaleString()}　{s.url ? '公开网页节选，来源与版本请自行核对' : '导入的文档内容'}</small>
        {!!remove && <Button size="sm" onClick={() => remove(s.id)}>移除这份资料</Button>}
        <p>{s.content}</p>
      </div>
    </Disclosure>)}
  </div>;
}

export function ArticleSource({ entry, sources }: { entry: Article; sources: SourceDocument[] | undefined }) {
  if (!sources?.length && entry.citation === undefined) return null;
  const match = articleExcerpt(entry, sources ?? []);
  if (!match) return <small>本篇设定 · 未附可核对的原文</small>;
  const { source, quote } = match;
  return <Disclosure title="对照原文" description={source.title}>
    <div className="story-stack">
      <p>「{quote}」</p>
      <small>{source.url || '玩家提供的资料'}　·　未在原文中写明的规则按本篇设定理解。</small>
    </div>
  </Disclosure>;
}

interface Props {
  research: StoryResearch | undefined;
  change: (next: StoryResearch) => void;
  searches: LibraryData['searches'];
  disabled: boolean;
  mast?: boolean;
}

function useSourceReader(research: StoryResearch | undefined, change: (next: StoryResearch) => void, onAdded?: (count: number) => void) {
  const [link, setLink] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const source = research ?? { online: true, sources: [] };
  const work = source.work ?? '';
  useEffect(() => () => request.current?.abort(), []);
  function abort() {
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setProblem('');
  }
  async function read(file?: File) {
    if (request.current) return;
    const op = request.current = new AbortController();
    setBusy(true);
    setProblem('');
    try {
      const docs = file ? await textDocuments(file, work) : [await stories.source(link.trim(), work, op.signal)];
      if (op.signal.aborted) return;
      if (source.sources.length + docs.length > 12) throw new Error('一部作品最多收录 12 份资料，请先移除不用的内容。');
      if (source.sources.some(s => docs.some(d => s.url && s.url === d.url))) throw new Error('该网页已经收录。');
      change({ ...source, sources: [...source.sources, ...docs], status: '已收录 ' + docs.length + ' 份资料。' });
      if (!file) setLink('');
      onAdded?.(docs.length);
    } catch (e) {
      if (!op.signal.aborted) setProblem(errorText(e));
    } finally {
      if (request.current === op) { request.current = null; setBusy(false); }
    }
  }
  async function readFiles(files: File[]) {
    if (request.current || !files.length) return;
    const op = request.current = new AbortController();
    setBusy(true);
    setProblem('');
    try {
      const collected: SourceDocument[] = [];
      for (const file of files) {
        const docs = await textDocuments(file, work);
        if (op.signal.aborted) return;
        if (source.sources.length + collected.length + docs.length > 12) {
          throw new Error('一部作品最多收录 12 份资料，请先移除不用的内容。');
        }
        collected.push(...docs);
      }
      change({ ...source, sources: [...source.sources, ...collected], status: '已收录 ' + collected.length + ' 份资料。' });
      onAdded?.(collected.length);
    } catch (e) {
      if (!op.signal.aborted) setProblem(errorText(e));
    } finally {
      if (request.current === op) { request.current = null; setBusy(false); }
    }
  }
  return { source, work, link, setLink, problem, setProblem, busy, input, read, readFiles, abort };
}

export function StorySources({ research, searches = [], change, disabled, mast }: Props) {
  const [opened, show] = useState(false);
  const reader = useSourceReader(research, change);
  function close() { reader.abort(); show(false); }
  return <>
    {mast ? <ControlButton className="story-link" aria-label="创作资料" title="创作资料" disabled={disabled} onClick={() => show(true)}>
      <Icon name="folder" /><span>创作资料{reader.source.sources.length ? ' · ' + reader.source.sources.length : ''}</span>
    </ControlButton> : <Button size="sm" variant="ghost" disabled={disabled} onClick={() => show(true)}>
      创作资料{reader.source.sources.length ? ' · ' + reader.source.sources.length : ''}
    </Button>}
    <Modal open={opened} title="创作资料" onClose={close}>
      <div className="ui-modal-content story-stack">
        <label><Checkbox checked={reader.source.online} disabled={reader.busy} onChange={e => change({ ...reader.source, online: e.target.checked })} />
          明确使用原作世界时，优先查阅公开资料</label>
        <small>检索只用作品名和通用关键词。收录的正文可供本作执笔模型查阅，开演后留在本部世界书。</small>
        <Field label="原作名称" hint="可选。借鉴画风的原创故事请留空。">
          <Input maxLength={60} disabled={reader.busy} value={reader.work} onChange={e => change({ ...reader.source, work: e.target.value, status: undefined })} />
        </Field>
        {reader.source.online && <>
          {!!searches.length && <Field label="授权检索服务" hint="只使用提供公开网页搜索的工具，其他工具不会开放给搭档。">
            <Select disabled={reader.busy} value={reader.source.search ?? ''} onChange={e => change({ ...reader.source, search: e.target.value || undefined })}>
              <option value="">公开网页</option>
              {searches.map(r => <option key={r.resourceId} value={r.resourceId}>{r.name}</option>)}
            </Select>
          </Field>}
          <Field label="指定网页"><Input type="url" value={reader.link} disabled={reader.busy} placeholder="https://…" onChange={e => reader.setLink(e.target.value)} /></Field>
        </>}
        <div className="story-row story-wrap">
          <input ref={reader.input} type="file" hidden accept=".txt,.md,.json" onChange={e => {
            const file = e.target.files?.[0]; e.target.value = ''; if (file) void reader.read(file);
          }} />
          <Button disabled={reader.busy} onClick={() => reader.input.current?.click()}>导入文档或世界书</Button>
          {reader.source.online && <Button disabled={reader.busy || !reader.link.trim()} onClick={() => reader.read()}>读取网页</Button>}
        </div>
        {reader.busy && <Elapsed label="读取资料" />}
        {reader.problem && <p role="alert">{reader.problem}</p>}
        {reader.source.status && <small role="status">{reader.source.status}</small>}
        <SourceList sources={reader.source.sources} remove={id => {
          if (!reader.busy) change({ ...reader.source, sources: reader.source.sources.filter(s => s.id !== id), status: undefined });
        }} />
      </div>
    </Modal>
  </>;
}

/** 共创输入框旁的资料芯片与轻量附件操作区。 */
export function useComposerSources(research: StoryResearch | undefined, change: (next: StoryResearch) => void) {
  const [trayOpen, setTrayOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [inspecting, setInspecting] = useState<SourceDocument>();
  const reader = useSourceReader(research, change, count => {
    setNotice('已收录 ' + count + ' 份资料');
  });
  const toggleTray = () => {
    if (trayOpen) reader.setProblem('');
    setTrayOpen(!trayOpen);
  };
  const closeTray = () => {
    reader.setProblem('');
    setTrayOpen(false);
  };
  const removeSource = (id: string) => {
    if (reader.busy) return;
    change({ ...reader.source, sources: reader.source.sources.filter(s => s.id !== id), status: undefined });
    if (inspecting?.id === id) setInspecting(undefined);
  };
  const clearWork = () => {
    change({ ...reader.source, work: undefined, status: undefined });
  };
  return { ...reader, trayOpen, setTrayOpen, toggleTray, closeTray, notice, setNotice, inspecting, setInspecting, removeSource, clearWork };
}

export function ComposerSourceChips({ controller, disabled }: {
  controller: ReturnType<typeof useComposerSources>;
  disabled: boolean;
}) {
  const { source, work, busy, problem, inspecting, setInspecting, removeSource, clearWork, notice, setNotice, setTrayOpen } = controller;
  const [lastInspecting, setLastInspecting] = useState<SourceDocument>();
  useEffect(() => {
    if (inspecting) setLastInspecting(inspecting);
  }, [inspecting]);
  const activeDoc = inspecting ?? lastInspecting;
  const hasChips = source.sources.length > 0 || !!work.trim();
  if (!hasChips && !notice && !busy && !problem && !activeDoc) return null;
  return <>
    {busy && <Elapsed label="读取资料" />}
    {problem && <p className="story-source-error" role="alert">{problem}</p>}
    {notice && <div className="story-source-notice" role="status">
      <span>{notice}</span>
      <IconButton size={14} icon="close" variant="ghost" label="关闭提示" onClick={() => setNotice('')} />
    </div>}
    {hasChips && <div className="story-source-chips" aria-label="已附资料">
      {work.trim() && <div className="story-source-chip" data-kind="work">
        <ControlButton className="story-source-chip-main" disabled={disabled} onClick={() => setTrayOpen(true)}>
          <Icon name="book" size={14} /><span>原作：{work.trim()}</span>
        </ControlButton>
        <IconButton size={12} icon="close" variant="ghost" label="清除原作名称" disabled={disabled} onClick={clearWork} />
      </div>}
      {source.sources.map(s => <div className="story-source-chip" key={s.id}>
        <ControlButton className="story-source-chip-main" onClick={() => setInspecting(s)}>
          <Icon name={s.url ? 'search' : 'folder'} size={14} /><span>{s.title}</span>
        </ControlButton>
        <IconButton size={12} icon="close" variant="ghost" label={'移除 ' + s.title} disabled={disabled}
          onClick={() => removeSource(s.id)} />
      </div>)}
    </div>}
    <Modal open={!!inspecting} title={activeDoc?.title ?? '资料摘要'}
      onClose={() => setInspecting(undefined)}
      onExited={() => setLastInspecting(undefined)}>
      {activeDoc && <>
        <div className="ui-modal-content story-stack">
          <small>
            {[activeDoc.work, activeDoc.url ? new URL(activeDoc.url).hostname : '导入文档',
              '收录于 ' + new Date(activeDoc.retrieved).toLocaleString()].filter(Boolean).join(' · ')}
          </small>
          {activeDoc.url && <small>{activeDoc.url}</small>}
          <p className="story-source-excerpt">{activeDoc.content}</p>
        </div>
        <footer className="ui-dialog-actions">
          <Button variant="ghost" disabled={disabled} onClick={() => removeSource(activeDoc.id)}>移除资料</Button>
          <Button variant="primary" onClick={() => setInspecting(undefined)}>关闭</Button>
        </footer>
      </>}
    </Modal>
  </>;
}

export function ComposerSourceTray({ controller, searches = [], change, disabled }: {
  controller: ReturnType<typeof useComposerSources>;
  searches: LibraryData['searches'];
  change: (next: StoryResearch) => void;
  disabled: boolean;
}) {
  const { trayOpen, closeTray, source, work, link, setLink, problem, busy, input, read } = controller;
  if (!trayOpen) return null;
  return <div className="story-source-tray" role="region" aria-label="添加创作资料">
    <div className="story-source-tray-head">
      <div className="story-row story-wrap">
        <input ref={input} type="file" hidden accept=".txt,.md,.json" onChange={e => {
          const file = e.target.files?.[0]; e.target.value = ''; if (file) void read(file);
        }} />
        <Button size="sm" icon="upload" disabled={disabled || busy} onClick={() => input.current?.click()}>
          导入文档 (.txt/.md/.json)
        </Button>
        <Switch label="联网查证原作" hideValue checked={source.online} disabled={disabled || busy}
          onCheckedChange={online => change({ ...source, online, status: undefined })} />
      </div>
      <IconButton size={16} icon="close" variant="ghost" label="收起资料面板" onClick={closeTray} />
    </div>
    {source.online && <div className="story-source-tray-row">
      <Input type="url" aria-label="网页链接" value={link} disabled={disabled || busy}
        placeholder="粘贴网页链接 https://…" onChange={e => setLink(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && link.trim() && !busy && !disabled) { e.preventDefault(); void read(); }
        }} />
      <Button size="sm" disabled={disabled || busy || !link.trim()} onClick={() => void read()}>读取</Button>
    </div>}
    <div className="story-source-tray-row">
      <Input maxLength={60} aria-label="二创原作名称" disabled={disabled || busy} value={work}
        placeholder="二创原作名（选填，原创留空）"
        onChange={e => change({ ...source, work: e.target.value, status: undefined })} />
      {source.online && !!searches.length && <Select aria-label="检索服务" disabled={disabled || busy}
        value={source.search ?? ''} onChange={e => change({ ...source, search: e.target.value || undefined })}>
        <option value="">公开网页</option>
        {searches.map(r => <option key={r.resourceId} value={r.resourceId}>{r.name}</option>)}
      </Select>}
    </div>
    {busy && <Elapsed label="读取资料" />}
    {problem && <p className="story-source-error" role="alert">{problem}</p>}
  </div>;
}
