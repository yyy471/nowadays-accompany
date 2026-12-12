import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import type { NowadaysStageCardSet } from '../../types';
import { Button, Empty, Field, ListDetailLayout, Modal, ReadingArea, SearchInput, Select } from '../../ui';
import { StageCardPreview } from './StageCardPreview';
import '../../styles/official-skill.css';
import '../../styles/role-transfer-workspace.css';

type Publication = {
  roleId: string; author: string; id: string; revision: number; digest: string;
  release: number; name: string; stages: number; books: string[]; files: string[];
};
type Topic = { file: string; title: string; content: string; publication?: Publication };
const endpoint = '/v1/builtin-skills/nowadays';

function identity({ roleId, id, revision, digest }: Publication) {
  return { roleId, id, revision, digest };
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

function describe(work: Publication): Topic {
  return {
    file: work.author + ' / ' + work.id + '-r' + work.release,
    title: work.name + ' · 第 ' + work.release + ' 版',
    content: [
      '由' + work.author + '制作，保存后可继续编辑。',
      work.stages > 0 && work.stages + ' 份阶段原稿及 1 份整卡 JSON',
      work.books.length > 0 && work.books.length + ' 本世界书（' + work.books.join('、') + '）',
      '另含制作计划和导入清单。导入时选择其中的 nowadays-files 目录。',
    ].filter(Boolean).join('\n\n'),
    publication: work,
  };
}

export function OfficialSkillGuide() {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" onClick={() => setOpen(true)}>官方手册与导出</Button>
    {open && <GuideDialog onClose={() => setOpen(false)}/>}
  </>;
}

type DeliveredWork = Pick<Publication, 'roleId' | 'id' | 'revision'>;

export function PublicationLink({ work }: { work: DeliveredWork }) {
  const [open, setOpen] = useState(false);
  return <div>
    <Button size="sm" onClick={() => setOpen(true)}>查看整套作品</Button>
    {open && <GuideDialog delivered={work} onClose={() => setOpen(false)}/>}
  </div>;
}

function GuideDialog({ onClose, delivered }: { onClose: () => void; delivered?: DeliveredWork }) {
  const [works, setWorks] = useState(Boolean(delivered));
  const { roleId, id, revision } = delivered ?? {};
  const [topics, setTopics] = useState<Topic[]>();
  const [selected, setSelected] = useState<Topic>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    operation.current = controller;
    const request = works
      ? api<{ works: Publication[] }>(endpoint + '/works', { signal: controller.signal }).then(result =>
        result.works.filter(work => !roleId || work.roleId === roleId && work.id === id && work.revision === revision).map(describe))
      : api<{ topics: Topic[] }>(endpoint, { signal: controller.signal }).then(result => result.topics);
    void request.then(items => {
      if (controller.signal.aborted) return;
      setTopics(items);
      setSelected(items.find(t => t.file === 'SKILL.md') ?? items[0]);
    }).catch(reason => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [works, roleId, id, revision]);
  function switchView() {
    setWorks(!works);
    setSelected(undefined);
    setTopics(undefined);
    setQuery('');
    setError('');
    setSaved('');
  }
  async function exportGuide(topic?: Topic) {
    const signal = operation.current?.signal;
    if (busy || !signal || signal.aborted) return;
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const picker = window.nowadaysDesk?.chooseRoleExportDirectory;
      if (!picker) throw new Error('请在桌面应用内导出。');
      const destination = await picker();
      if (!destination || signal.aborted) return;
      const work = topic?.publication;
      if (works && !work) return;
      const body = work ? { destination, ...identity(work) } : { destination };
      const result = await api<{ directory: string; count: number }>(endpoint + (work ? '/works/export' : '/export'), { method: 'POST', body, signal });
      if (!signal.aborted) setSaved(`已导出 ${result.count} 个文件至 ${result.directory}`);
    } catch (reason) {
      if (!signal.aborted) setError(errorText(reason));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  const search = query.trim().toLowerCase();
  const matches = topics?.filter(t => (t.title + '\n' + t.file + '\n' + t.content).toLowerCase().includes(search));
  const active = selected && matches?.includes(selected) ? selected : matches?.[0];
  return <Modal open title={delivered ? active?.title ?? '已交付作品' : works ? '已发行作品' : 'Nowadays 官方手册'}
    description={delivered ? active?.file : works ? '选择版本，查看阶段、原稿和世界书，或保存整套导入文件。' : '随应用更新。导出的 nowadays 文件夹含完整 Skill、样例和本地校验程序。'}
    className="official-skill-dialog" closeDisabled={busy} onClose={onClose}>
    {delivered && topics ? active?.publication
      ? <WorkReader work={active.publication} summary={active.content}/>
      : <Empty title="找不到这版作品" description="可返回对话查看当时的附件。"/> :
    works && topics?.length === 0 ? <Empty title="暂无已发行作品" description="在对话中让角色制作并发行作品后，可在这里保存。"/> :
    matches ? <ListDetailLayout className="official-skill-reader" listTitle={works ? '选择作品' : '手册目录'}
      listTools={<SearchInput value={query} label={works ? '搜索作品' : '搜索手册'} placeholder={works ? '搜索作品与作者' : '搜索标题与正文'} onChange={event => setQuery(event.target.value)}
        clear={{ label: '清除搜索', onClear: () => setQuery('') }}/>}
      list={openDetail => matches.length ? <div className="official-skill-topics">
        {matches.map(topic => <Button key={topic.publication ? topic.publication.roleId + topic.file : topic.file} variant={topic === active ? 'primary' : 'ghost'}
          aria-current={topic === active ? 'true' : undefined} onClick={event => {
            setSelected(topic);
            openDetail(event.currentTarget);
          }}>{topic.title}</Button>)}
      </div> : <Empty title={works ? '没有匹配的作品' : '没有匹配的章节'}/>}
      detail={active && { key: active.file, title: active.title, description: active.file,
        content: active.publication
          ? <WorkReader key={active.publication.roleId + active.publication.digest} work={active.publication} summary={active.content}/>
          : <ReadingArea><p className="official-skill-source">{active.content}</p></ReadingArea>,
        footer: works && <Button variant="primary" busy={busy} onClick={() => void exportGuide(active)}>保存整套作品</Button> }}
    /> : !error && <p role="status">正在读取…</p>}
    {error && <p role="alert" className="official-skill-message">{error}</p>}
    {saved && <p role="status" className="official-skill-message">{saved}</p>}
    <footer className="ui-dialog-actions">
      <Button variant="ghost" onClick={onClose} disabled={busy}>关闭</Button>
      {delivered ? active && <Button variant="primary" busy={busy} onClick={() => void exportGuide(active)}>保存整套作品</Button>
        : <Button disabled={busy} onClick={switchView}>{works ? '查看手册' : '已发行作品'}</Button>}
      {!works && <Button variant="primary" busy={busy} disabled={!topics} onClick={() => void exportGuide()}>导出完整 Skill</Button>}
    </footer>
  </Modal>;
}
