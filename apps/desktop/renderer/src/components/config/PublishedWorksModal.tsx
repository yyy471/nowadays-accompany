import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import type { NowadaysStageCardSet } from '../../types';
import { Button, ControlButton, Empty, Field, ListDetailLayout, Modal, ReadingArea, SearchInput, Select } from '../../ui';
import { StageCardPreview } from './StageCardPreview';
import '../../styles/official-skill.css';
import '../../styles/role-transfer-workspace.css';

export type Publication = {
  roleId: string; author: string; id: string; revision: number; digest: string;
  release: number; name: string; stages: number; books: string[]; files: string[];
};
export type DeliveredWork = Pick<Publication, 'roleId' | 'id' | 'revision'>;

type WorkEntry = { file: string; title: string; summary: string; publication: Publication };
const endpoint = '/v1/builtin-skills/nowadays';

function identity({ roleId, id, revision, digest }: Publication) {
  return { roleId, id, revision, digest };
}

function describeWork(work: Publication): WorkEntry {
  return {
    file: work.author + ' / ' + work.id + '-r' + work.release,
    title: work.name + ' · 第 ' + work.release + ' 版',
    summary: [
      '由' + work.author + '制作，保存后可继续编辑。',
      work.stages > 0 && work.stages + ' 份阶段原稿及 1 份整卡 JSON',
      work.books.length > 0 && work.books.length + ' 本世界书（' + work.books.join('、') + '）',
      '另含制作计划和导入清单。导入时选择其中的 nowadays-files 目录。',
    ].filter(Boolean).join('\n\n'),
    publication: work,
  };
}

function WorkReader({ work, summary }: { work: Publication; summary: string }) {
  const [file, setFile] = useState('');
  const [reading, setReading] = useState<{ card?: NowadaysStageCardSet; content?: string; error?: string }>();
  useEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ card?: NowadaysStageCardSet; content?: string }>(endpoint + '/works/read', {
      method: 'POST', body: { ...identity(work), file }, signal,
    }).then(result => { if (!signal.aborted) setReading(result); })
      .catch(reason => { if (!signal.aborted) setReading({ error: errorText(reason) }); });
    return () => controller.abort();
  }, [file, work]);
  return <div className="official-skill-work">
    <Field label="查看作品">
      <Select value={file} onChange={event => { setReading(undefined); setFile(event.target.value); }}>
        <option value="">作品概览</option>
        {work.stages > 0 && <option value="nowadays-files/card/card.json">整卡与阶段流转</option>}
        {work.files.map(path => <option value={path} key={path}>{path.replace('nowadays-files/worldbooks/', '世界书 · ').replace('stages/', '原稿 · ')}</option>)}
        <option value="project.json">制作计划</option>
        <option value="nowadays-files/manifest.json">导入清单</option>
      </Select>
    </Field>
    {reading?.error ? <p role="alert" className="official-skill-message">{reading.error}</p> :
      reading?.card ? <div className="role-import-reader"><StageCardPreview card={reading.card} reader/></div> :
      file && !reading ? <p role="status">正在读取…</p> :
      <ReadingArea><p className="official-skill-source">{file ? reading?.content : summary}</p></ReadingArea>}
  </div>;
}

export function PublishedWorksModal({ onClose, delivered }: { onClose: () => void; delivered?: DeliveredWork }) {
  const { roleId, id, revision } = delivered ?? {};
  const [entries, setEntries] = useState<WorkEntry[]>();
  const [selected, setSelected] = useState<WorkEntry>();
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
    setEntries(undefined);
    void api<{ works: Publication[] }>(endpoint + '/works', { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        const items = result.works
          .filter(work => !roleId || (work.roleId === roleId && work.id === id && work.revision === revision))
          .map(describeWork);
        setEntries(items);
        setSelected(items[0]);
      })
      .catch(reason => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [roleId, id, revision]);

  async function exportWork(entry?: WorkEntry) {
    if (busy || !entry) return;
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
      const result = await api<{ directory: string; count: number }>(endpoint + '/works/export', {
        method: 'POST',
        body: { destination, ...identity(entry.publication) },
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
  const matches = entries?.filter(entry => (entry.title + '\n' + entry.file + '\n' + entry.summary).toLowerCase().includes(search));
  const active = selected && matches?.includes(selected) ? selected : matches?.[0];

  return <Modal open title={delivered ? active?.title ?? '已交付作品' : '已发行作品'}
    description={delivered ? active?.file : '选择版本，查看阶段、原稿和世界书，或保存整套导入文件。'}
    className="official-skill-dialog" closeDisabled={busy} onClose={onClose}>
    {delivered && entries ? active
      ? <WorkReader work={active.publication} summary={active.summary}/>
      : <Empty title="找不到这版作品" description="可返回对话查看当时的附件。"/> :
    entries?.length === 0 ? <Empty title="暂无已发行作品" description="在对话中让角色制作并发行作品后，可在这里保存。"/> :
    matches ? <ListDetailLayout className="official-skill-reader" listTitle="选择作品"
      listTools={<SearchInput value={query} label="搜索作品" placeholder="搜索作品与作者" onChange={event => setQuery(event.target.value)}
        clear={{ label: '清除搜索', onClear: () => setQuery('') }}/>}
      list={openDetail => matches.length ? <nav className="official-skill-topics" aria-label="作品列表">
        {matches.map(entry => {
          const current = entry === active;
          return <ControlButton key={entry.publication.roleId + entry.file}
            className="official-skill-topic-item" aria-current={current ? 'true' : undefined}
            onClick={event => {
              setSelected(entry);
              openDetail(event.currentTarget);
            }}>{entry.title}</ControlButton>;
        })}
      </nav> : <Empty title="没有匹配的作品"/>}
      detail={active && {
        key: active.file,
        title: active.title,
        description: active.file,
        content: <WorkReader key={active.publication.roleId + active.publication.digest} work={active.publication} summary={active.summary}/>,
        footer: <Button variant="primary" busy={busy} onClick={() => void exportWork(active)}>保存整套作品</Button>,
      }}
    /> : !error && <p role="status">正在读取…</p>}
    {error && <p role="alert" className="official-skill-message">{error}</p>}
    {saved && <p role="status" className="official-skill-message">{saved}</p>}
    <footer className="ui-dialog-actions">
      <Button variant="ghost" onClick={onClose} disabled={busy}>关闭</Button>
      {delivered && active && <Button variant="primary" busy={busy} onClick={() => void exportWork(active)}>保存整套作品</Button>}
    </footer>
  </Modal>;
}

export function PublicationLink({ work }: { work: DeliveredWork }) {
  const [open, setOpen] = useState(false);
  return <div>
    <Button size="sm" onClick={() => setOpen(true)}>查看整套作品</Button>
    {open && <PublishedWorksModal delivered={work} onClose={() => setOpen(false)}/>}
  </div>;
}
