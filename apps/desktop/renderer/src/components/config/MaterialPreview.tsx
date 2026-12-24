import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { spriteMotionLabels } from '../../conversation/sprite-motion';
import type { SpriteMotion } from '../../types';
import { AsyncBoundary, Button, Field, ReadingArea, SearchInput, Select } from '../../ui';

type Props = { source: string; entry: string; roleId?: string; module: string; id: string; homeKey?: string; mergeIds?: string[] };
type Section = {
  title: string; content: string; keywords?: string[]; enabled?: boolean; motion?: SpriteMotion; index?: number;
  visibility?: 'known' | 'author_only'; channelScope?: 'scene' | 'phone' | 'all';
};
const channels = { scene: '现场', phone: '手机', all: '现场与手机' };
type Detail = { name: string; enabled?: boolean; image?: string; description?: string; sections: Section[];
  hasHome?: boolean; hasReference?: boolean; prompt?: string; total?: number;
  audio?: { type: string; size: number; data: string };
};
const labels: Record<string, string> = { worldbooks: '世界书', presets: '预设', outfits: '服装', voice: '语音参考', diaries: '日记', memory: '记忆', conversations: '对话记录' };

export function MaterialPreview({ source, entry, roleId, module, id, homeKey, mergeIds }: Props) {
  const [picture, setPicture] = useState('');
  const [shown, setShown] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const label = labels[module] ?? '资料';
  const mergeKey = mergeIds?.join(',');
  useEffect(() => {
    setError('');
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ preview: Detail }>('/v1/role-module-imports/item-preview', {
      method: 'POST', signal, body: { source, entry, roleId, module, id, homeKey,
        mergeIds: mergeKey === undefined ? undefined : mergeKey ? mergeKey.split(',') : [],
        picture: picture === '' ? undefined : picture === 'reference' ? picture : Number(picture) },
    }).then(result => {
      if (!signal.aborted) { setDetail(result.preview); setShown(picture); }
    }).catch(reason => {
      if (!signal.aborted) setError(errorText(reason));
    });
    return () => controller.abort();
  }, [source, entry, roleId, module, id, retry, homeKey, mergeKey, picture]);

  return <AsyncBoundary hasData={Boolean(detail)} loading={!detail && !error} error={error}
    loadingText={`正在读取${label}…`} errorPrefix={`无法读取${label}`} onRetry={() => {
      setError('');
      setRetry(attempt => attempt + 1);
    }}>
    {detail && <MaterialContents detail={detail} label={label} picture={picture} loading={shown !== picture} choose={setPicture}/>}
  </AsyncBoundary>;
}

export function MaterialContents({ detail, label, picture = '', loading = false, choose }: {
  detail: Detail; label: string; picture?: string; loading?: boolean; choose?: (key: string) => void;
}) {
  const [query, setQuery] = useState('');
  const outfit = choose && detail.hasHome !== undefined;
  const selected = picture !== '' && picture !== 'reference' ? detail.sections[Number(picture)] : undefined;
  const term = query.trim().toLowerCase();
  const rows = detail.sections.filter(row => !term ||
    [row.title, row.content, ...(row.keywords ?? [])].some(value => value.toLowerCase().includes(term)));
  return <section className="role-material-preview" aria-label={`${label}内容`}>
    <header className="role-card-preview-head">
      <h3>{detail.name}</h3>
      <small>{label} · {detail.audio ? `${(detail.audio.size / 1048576).toFixed(2)} MiB` : detail.total !== undefined ?
        `共 ${detail.total} 条，节选 ${rows.length} 条` : `${term ? rows.length + ' / ' : ''}${detail.sections.length} ${outfit ? '张差分' : '个条目'}`}</small>
    </header>
    {outfit && <Field label="查看立绘">
      <Select value={picture} onChange={event => choose(event.target.value)}>
        <option value="">{detail.hasHome ? '主页立绘' : '缺主页图，展示首张差分'}</option>
        {detail.hasReference && <option value="reference">生图参考</option>}
        {detail.sections.map((row, index) => <option key={index} value={String(index)}>{index + 1} · {row.title}</option>)}
      </Select>
    </Field>}
    {!outfit && detail.sections.length > 5 && <SearchInput label="筛选预览内容" placeholder="搜索条目、关键词或正文"
      value={query} onChange={event => setQuery(event.target.value)} clear={{ label: '清空筛选', onClear: () => setQuery('') }}/>}
    <div className="stage-preview-scroll" key={picture} tabIndex={0} role="region" aria-label={detail.name}>
      <ReadingArea className={outfit ? 'role-outfit-art' : undefined}>
        {detail.enabled === false && <p>整本世界书已停用</p>}
        {detail.description && <p>{detail.description}</p>}
        {loading ? <span role="status">正在读取立绘…</span> : detail.image && <img src={detail.image} alt={selected?.title ?? (picture === 'reference' ? '生图参考图' : detail.name)}/>}
        {detail.audio && <AudioSample audio={detail.audio}/>}
        {!loading && selected && <section><strong>{selected.title}</strong>
          <p>{selected.content || '沿用台词语气'} · {selected.motion ? spriteMotionLabels[selected.motion] : '无动作'}</p>
        </section>}
        {detail.prompt && <section><strong>服饰提示词</strong><p>{detail.prompt}</p></section>}
        {!outfit && rows.map((row, index) => <section key={index}>
          <strong>{row.title}</strong>
          {(row.visibility || row.channelScope) && <small>
            {row.channelScope ? channels[row.channelScope] : row.visibility === 'known' ? '角色知道' : '仅作者可见'}
            {row.enabled === false && ' · 已停用'}
          </small>}
          {row.keywords && <small>关键词 · {row.keywords.join('、')}</small>}
          {row.content && <p>{row.content}</p>}
        </section>)}
        {!outfit && !detail.audio && !rows.length && (term || !detail.image) && <p>{term ? '没有匹配的条目。' : '没有可展示的条目。'}</p>}
      </ReadingArea>
    </div>
  </section>;
}

function AudioSample({ audio }: { audio: NonNullable<Detail['audio']> }) {
  const player = useRef<HTMLAudioElement | null>(null);
  const [duration, setDuration] = useState('');
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    setDuration('');
    setPlaying(false);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const binary = atob(audio.data);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    } catch {
      setFailed(true);
      return;
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: audio.type }));
    const sample = new Audio();
    sample.preload = 'metadata';
    sample.onloadedmetadata = () => { if (Number.isFinite(sample.duration)) setDuration(sample.duration.toFixed(1) + ' 秒'); };
    sample.onplay = () => setPlaying(true);
    sample.onpause = () => setPlaying(false);
    sample.onerror = () => setFailed(true);
    sample.src = url;
    player.current = sample;
    return () => {
      player.current = null;
      sample.onplay = sample.onpause = sample.onerror = sample.onloadedmetadata = null;
      sample.pause();
      URL.revokeObjectURL(url);
    };
  }, [audio]);

  return <section>
    <p>{audio.type.split('/').at(-1)?.toUpperCase()} {duration} · 确认导入后将切换参考音频。</p>
    <Button size="sm" disabled={failed} onClick={() => {
      const sample = player.current;
      if (!sample) return;
      if (!sample.paused) sample.pause();
      else void sample.play().catch(() => { if (player.current === sample) setFailed(true); });
    }}>{failed ? '此音频无法试听' : playing ? '暂停试听' : '试听参考音频'}</Button>
  </section>;
}
