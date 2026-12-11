import { useEffect, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { AsyncBoundary, ReadingArea, SearchInput } from '../../ui';

type Props = { source: string; entry: string; roleId?: string; module: string; id: string };
type Section = {
  title: string; content: string; keywords?: string[]; enabled?: boolean;
  visibility?: 'known' | 'author_only'; channelScope?: 'scene' | 'phone' | 'all';
};
const channels = { scene: '现场', phone: '手机', all: '现场与手机' };
type Detail = { name: string; enabled?: boolean; image?: string; description?: string; sections: Section[] };
const labels: Record<string, string> = { worldbooks: '世界书', presets: '预设', outfits: '服装' };

export function MaterialPreview({ source, entry, roleId, module, id }: Props) {
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const label = labels[module];
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ preview: Detail }>('/v1/role-module-imports/item-preview', {
      method: 'POST', signal, body: { source, entry, roleId, module, id },
    }).then(result => {
      if (!signal.aborted) setDetail(result.preview);
    }).catch(reason => {
      if (!signal.aborted) setError(errorText(reason));
    });
    return () => controller.abort();
  }, [source, entry, roleId, module, id, retry]);

  return <AsyncBoundary hasData={Boolean(detail)} loading={!detail && !error} error={error}
    loadingText={`正在读取${label}…`} errorPrefix={`无法读取${label}`} onRetry={() => {
      setError('');
      setRetry(attempt => attempt + 1);
    }}>
    {detail && <MaterialContents detail={detail} label={label}/>}
  </AsyncBoundary>;
}

export function MaterialContents({ detail, label }: { detail: Detail; label: string }) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const rows = detail.sections.filter(row => !term ||
    [row.title, row.content, ...(row.keywords ?? [])].some(value => value.toLowerCase().includes(term)));
  return <section className="role-material-preview" aria-label={`${label}内容`}>
    <header className="role-card-preview-head">
      <h3>{detail.name}</h3>
      <small>{label} · {term && `${rows.length} / `}{detail.sections.length} {detail.image ? '张立绘' : '个条目'}</small>
    </header>
    {detail.sections.length > 5 && <SearchInput label="筛选预览内容" placeholder="搜索条目、关键词或正文"
      value={query} onChange={event => setQuery(event.target.value)} clear={{ label: '清空筛选', onClear: () => setQuery('') }}/>}
    <div className="stage-preview-scroll" key={term} tabIndex={0} role="region" aria-label={detail.name}>
      <ReadingArea>
        {detail.enabled === false && <p>整本世界书已停用</p>}
        {detail.description && <p>{detail.description}</p>}
        {detail.image && <img src={detail.image} alt={`${detail.name}主页立绘`}/>}
        {rows.map((row, index) => <section key={index}>
          <strong>{row.title}</strong>
          {(row.visibility || row.channelScope) && <small>
            {row.channelScope ? channels[row.channelScope] : row.visibility === 'known' ? '角色知道' : '仅作者可见'}
            {row.enabled === false && ' · 已停用'}
          </small>}
          {row.keywords && <small>关键词 · {row.keywords.join('、')}</small>}
          {row.content && <p>{row.content}</p>}
        </section>)}
        {!rows.length && (term || !detail.image) && <p>{term ? '没有匹配的条目。' : '没有可展示的条目。'}</p>}
      </ReadingArea>
    </div>
  </section>;
}
