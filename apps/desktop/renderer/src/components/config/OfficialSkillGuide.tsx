import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, ControlButton, Empty, ListDetailLayout, Modal, ReadingArea, SearchInput } from '../../ui';
import '../../styles/official-skill.css';

export { PublicationLink } from './PublishedWorksModal';

type Topic = { file: string; title: string; content: string };
const endpoint = '/v1/builtin-skills/nowadays';

/** 将手册文本拆分为标题、代码块、列表与段落，提升窄窗与桌面端的阅读层次。 */
function GuideContent({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trimStart().startsWith('```')) {
      const codeLines: string[] = [];
      const lang = line.trimStart().slice(3).trim();
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trimStart().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      i += 1;
      blocks.push(<pre key={`code-${i}`} className="official-skill-code" data-lang={lang || undefined}><code>{codeLines.join('\n')}</code></pre>);
      continue;
    }
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      if (level <= 2) blocks.push(<h4 key={`h-${i}`} className="official-skill-h">{text}</h4>);
      else blocks.push(<h5 key={`h-${i}`} className="official-skill-h-sub">{text}</h5>);
      i += 1;
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && (/^\s*[-*]\s+/.test(lines[i] ?? '') || /^\s*\d+[.)]\s+/.test(lines[i] ?? ''))) {
        items.push((lines[i] ?? '').replace(/^\s*(?:[-*]|\d+[.)])\s+/, ''));
        i += 1;
      }
      blocks.push(<ul key={`ul-${i}`} className="official-skill-list">{items.map((item, idx) => <li key={idx}>{item}</li>)}</ul>);
      continue;
    }
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !(lines[i] ?? '').trimStart().startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i] ?? '') &&
      !/^\s*[-*]\s+/.test(lines[i] ?? '') &&
      !/^\s*\d+[.)]\s+/.test(lines[i] ?? '')
    ) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push(<p key={`p-${i}`} className="official-skill-para">{paraLines.join('\n')}</p>);
  }
  return <div className="official-skill-doc">{blocks}</div>;
}

export function OfficialSkillGuide() {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" onClick={() => setOpen(true)}>官方技能手册</Button>
    {open && <GuideDialog onClose={() => setOpen(false)}/>}
  </>;
}

function GuideDialog({ onClose }: { onClose: () => void }) {
  const [topics, setTopics] = useState<Topic[]>();
  const [selected, setSelected] = useState<Topic>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const exportController = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      exportController.current?.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api<{ topics: Topic[] }>(endpoint, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setTopics(result.topics);
        setSelected(result.topics.find(t => t.file === 'SKILL.md') ?? result.topics[0]);
      })
      .catch(reason => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, []);

  async function exportGuide() {
    if (busy) return;
    exportController.current?.abort();
    const controller = new AbortController();
    exportController.current = controller;
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const picker = window.nowadaysDesk?.chooseRoleExportDirectory;
      if (!picker) throw new Error('请在桌面应用内导出。');
      const destination = await picker();
      if (!destination || controller.signal.aborted) return;
      const result = await api<{ directory: string; count: number }>(endpoint + '/export', {
        method: 'POST',
        body: { destination },
        signal: controller.signal,
      });
      if (!controller.signal.aborted && mounted.current) {
        setSaved(`已导出 ${result.count} 个文件至 ${result.directory}`);
      }
    } catch (reason) {
      if (!controller.signal.aborted && mounted.current) setError(errorText(reason));
    } finally {
      if (mounted.current && exportController.current === controller) {
        setBusy(false);
        exportController.current = null;
      }
    }
  }

  const search = query.trim().toLowerCase();
  const matches = topics?.filter(t => (t.title + '\n' + t.file + '\n' + t.content).toLowerCase().includes(search));
  const active = selected && matches?.includes(selected) ? selected : matches?.[0];

  return <Modal open title="Nowadays 官方技能手册"
    description="随应用更新。导出的 nowadays 文件夹含完整 Skill、样例和本地校验程序。"
    className="official-skill-dialog" closeDisabled={busy} onClose={onClose}>
    {matches ? <ListDetailLayout className="official-skill-reader" listTitle="手册目录"
      listTools={<SearchInput value={query} label="搜索手册" placeholder="搜索标题与正文" onChange={event => setQuery(event.target.value)}
        clear={{ label: '清除搜索', onClear: () => setQuery('') }}/>}
      list={openDetail => matches.length ? <nav className="official-skill-topics" aria-label="手册章节">
        {matches.map(topic => {
          const current = topic === active;
          return <ControlButton key={topic.file} className="official-skill-topic-item"
            aria-current={current ? 'true' : undefined}
            onClick={event => {
              setSelected(topic);
              openDetail(event.currentTarget);
            }}>{topic.title}</ControlButton>;
        })}
      </nav> : <Empty title="没有匹配的章节"/>}
      detail={active && {
        key: active.file,
        title: active.title,
        description: active.file,
        content: <ReadingArea><GuideContent content={active.content}/></ReadingArea>,
      }}
    /> : !error && <p role="status">正在读取…</p>}
    {error && <p role="alert" className="official-skill-message">{error}</p>}
    {saved && <p role="status" className="official-skill-message">{saved}</p>}
    <footer className="ui-dialog-actions">
      <Button variant="ghost" onClick={onClose} disabled={busy}>关闭</Button>
      <Button variant="primary" busy={busy} disabled={!topics} onClick={() => void exportGuide()}>导出完整 Skill</Button>
    </footer>
  </Modal>;
}
