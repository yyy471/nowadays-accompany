import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, ControlButton, Disclosure, Field, Icon, Input, Modal, Select } from '../ui';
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

export function StorySources({ research, searches = [], change, disabled, mast }: Props) {
  const [opened, show] = useState(false);
  const [link, type] = useState('');
  const [problem, report] = useState('');
  const [busy, wait] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const source = research ?? { online: true, sources: [] };
  const work = source.work ?? '';
  useEffect(() => () => request.current?.abort(), []);
  function close() {
    request.current?.abort();
    request.current = null;
    show(false); wait(false); report('');
  }
  async function read(file?: File) {
    if (request.current) return;
    const op = request.current = new AbortController();
    wait(true); report('');
    try {
      const docs = file ? await textDocuments(file, work) : [await stories.source(link.trim(), work, op.signal)];
      if (op.signal.aborted) return;
      if (source.sources.length + docs.length > 12) throw new Error('一部作品可放 12 份资料，请缩短文档或移除不再需要的内容。');
      if (source.sources.some(s => docs.some(d => s.url && s.url === d.url))) throw new Error('该网页已经收录。');
      change({ ...source, sources: [...source.sources, ...docs], status: '已收录 ' + docs.length + ' 份资料。' });
      if (!file) type('');
    } catch (e) { if (!op.signal.aborted) report(errorText(e)); }
    finally { if (request.current === op) { request.current = null; wait(false); } }
  }
  return <>
    {mast ? <ControlButton className="story-link" aria-label="创作资料" title="创作资料" disabled={disabled} onClick={() => show(true)}>
      <Icon name="folder" /><span>创作资料{source.sources.length ? ' · ' + source.sources.length : ''}</span>
    </ControlButton> : <Button size="sm" variant="ghost" disabled={disabled} onClick={() => show(true)}>
      创作资料{source.sources.length ? ' · ' + source.sources.length : ''}
    </Button>}
    <Modal open={opened} title="创作资料" onClose={close}>
      <div className="ui-modal-content story-stack">
        <label><Checkbox checked={source.online} disabled={busy} onChange={e => change({ ...source, online: e.target.checked })} />
          明确使用原作世界时，优先查阅公开资料</label>
        <small>检索只用作品名和通用关键词。收录的正文可供本作执笔模型查阅，开演后留在本部世界书。</small>
        <Field label="原作名称" hint="可选。借鉴画风的原创故事请留空。">
          <Input maxLength={60} disabled={busy} value={work} onChange={e => change({ ...source, work: e.target.value, status: undefined })} />
        </Field>
        {source.online && <>
          {!!searches.length && <Field label="授权检索服务" hint="只使用提供公开网页搜索的工具，其他工具不会开放给搭档。">
            <Select disabled={busy} value={source.search ?? ''} onChange={e => change({ ...source, search: e.target.value || undefined })}>
              <option value="">公开网页</option>
              {searches.map(r => <option key={r.resourceId} value={r.resourceId}>{r.name}</option>)}
            </Select>
          </Field>}
          <Field label="指定网页"><Input type="url" value={link} disabled={busy} placeholder="https://…" onChange={e => type(e.target.value)} /></Field>
        </>}
        <div className="story-row story-wrap">
          <input ref={input} type="file" hidden accept=".txt,.md,.json" onChange={e => {
            const file = e.target.files?.[0]; e.target.value = ''; if (file) void read(file);
          }} />
          <Button disabled={busy} onClick={() => input.current?.click()}>导入文档或世界书</Button>
          {source.online && <Button disabled={busy || !link.trim()} onClick={() => read()}>读取网页</Button>}
        </div>
        {busy && <Elapsed label="读取资料" />}
        {problem && <p role="alert">{problem}</p>}
        {source.status && <small role="status">{source.status}</small>}
        <SourceList sources={source.sources} remove={id => {
          if (!busy) change({ ...source, sources: source.sources.filter(s => s.id !== id), status: undefined });
        }} />
      </div>
    </Modal>
  </>;
}
