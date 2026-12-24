import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  AsyncBoundary, Button, Checkbox, fileDropProps, Disclosure, DropdownMenu, EditableCombobox,
  EditorGroup, Empty, Field, GroupedEditorLayout, IconButton, Input, ListDetailLayout, Modal,
  ReadingArea, SearchInput, Select, SettingRow, Switch, Textarea, useConfirm
} from '../ui';

function useSampleDelay() {
  const pending = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(pending.current), []);
  return (finish: () => void) => {
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(finish, 750);
  };
}

const models = ['sample-chat', 'sample-fast', 'sample-long'];

export function EditorSample() {
  const replyInput = useRef<HTMLTextAreaElement>(null);
  const [name, setName] = useState('');
  const [model, setModel] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [limit, setLimit] = useState('256');
  const [submitted, setSubmitted] = useState(0);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(0);
  const nameInput = useRef<HTMLInputElement>(null);
  const limitInput = useRef<HTMLInputElement>(null);
  const invalidControl = useRef<HTMLInputElement | null>(null);
  const afterDelay = useSampleDelay();
  const nameError = submitted > 0 && !name.trim() ? '请输入配置名称。' : undefined;
  const invalidLimit = !/^\d+$/u.test(limit) || Number(limit) < 1;
  const limitError = submitted > 0 && invalidLimit ? '请输入大于零的整数。' : undefined;

  useLayoutEffect(() => {
    invalidControl.current?.focus();
    invalidControl.current = null;
  }, [submitted]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setSaved(0);
    if (!name.trim() || invalidLimit) {
      if (invalidLimit) setAdvanced(true);
      invalidControl.current = !name.trim() ? nameInput.current : limitInput.current;
      setSubmitted(previous => previous + 1);
      return;
    }
    setBusy(true);
    afterDelay(() => {
      setBusy(false);
      setSaved(Date.now());
    });
  }

  return <form className="lab-editor-form" onSubmit={submit} noValidate>
    <GroupedEditorLayout className="lab-paper lab-fixed-pane" title="新建示例配置"
      description="一组字段共用保存。留空提交可查看字段错误。"
      footer={<>
        <span role="status" className="lab-footer-note">{nameError || limitError ? '还有字段需要修正。' : saved ? '示例配置已保存。' : ''}</span>
        <Button type="submit" variant="primary" busy={busy} feedback={saved ? 'success' : undefined} feedbackKey={saved}>保存示例</Button>
      </>}>
      <EditorGroup title="基本信息">
        <div className="lab-field-grid">
          <Field label="配置名称" hint="Field 关联输入、提示和错误。" error={nameError}>
            <Input ref={nameInput} value={name} onChange={event => { setName(event.target.value); setSaved(0); }} required />
          </Field>
          <Field label="使用场景" hint="取值有限且必须从中选一项时，用 Select。">
            <Select truncateLabel defaultValue="dialogue">
              <option value="dialogue">直接对话</option>
              <option value="summary">整理摘要</option>
              <option value="long">长选项示例 · 收起时省略超出宽度的部分，展开可查看完整内容</option>
            </Select>
          </Field>
          <Field label="模型标识" hint="EditableCombobox 接受候选和自定义值。">
            <EditableCombobox value={model} onChange={setModel} options={models} listLabel="模型候选" placeholder="例如 sample-chat" />
          </Field>
        </div>
      </EditorGroup>
      <EditorGroup title="其他选项" description="多行内容用 Textarea。与表单一并保存的勾选项用 Checkbox。">
        <Field label="补充说明"><Textarea rows={3} /></Field>
        <Field label="创作手稿" hint="文字跟随所在版面，最多自动长到四行。">
          <Textarea variant="manuscript" rows={2} placeholder="下一站去哪里？" />
        </Field>
        <Field label="行内回复" hint="已有底色的回复栏用 inline，长句在栏内滚动。">
          <div className="lab-inline-reply">
            <Textarea ref={replyInput} variant="inline" rows={1} placeholder="写一条回复…" />
            <IconButton variant="ghost" icon="edit" label="编辑回复" onClick={() => replyInput.current?.focus()} />
          </div>
        </Field>
        <Field label="加入常用配置"><Checkbox /></Field>
        <Disclosure title="高级设置" open={advanced} onOpenChange={setAdvanced}>
          <Field label="输出上限" error={limitError} hint="单位为 token。">
            <Input ref={limitInput} inputMode="numeric" value={limit} onChange={event => { setLimit(event.target.value); setSaved(0); }} />
          </Field>
        </Disclosure>
      </EditorGroup>
    </GroupedEditorLayout>
  </form>;
}

export function FeedbackSample() {
  const [outcome, setOutcome] = useState<'success' | 'error'>('success');
  const [result, setResult] = useState<{ outcome: 'success' | 'error'; key: number }>();
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(true);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [previewModel, setPreviewModel] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState<'loading' | 'empty' | 'error' | 'data'>('empty');
  const confirm = useConfirm();
  const queueAction = useSampleDelay();
  const queueSwitch = useSampleDelay();
  const queueQuery = useSampleDelay();
  const confirmation = useRef<AbortController | null>(null);

  useEffect(() => () => confirmation.current?.abort(), []);

  function read(next: 'empty' | 'error' | 'data') {
    setQuery('loading');
    queueQuery(() => setQuery(next));
  }

  function run() {
    setBusy(true);
    setResult(undefined);
    queueAction(() => {
      setBusy(false);
      setResult({ outcome, key: Date.now() });
    });
  }

  async function removeSample(source: HTMLButtonElement) {
    const request = new AbortController();
    confirmation.current = request;
    const accepted = await confirm({
      title: '移除这条样例？', description: '确认后会显示样例移除结果。', confirmLabel: '移除', tone: 'danger', signal: request.signal,
      cancelFocus: () => source
    });
    if (request.signal.aborted) return;
    setNotice(accepted ? '已移除样例。' : '已取消移除。');
  }

  return <GroupedEditorLayout className="lab-paper lab-fixed-pane" title="操作与反馈"
    description="选择模拟结果，试用按钮、浮层和读取状态。"
    headerActions={<DropdownMenu label="样例操作" items={[
      { id: 'mark', label: '标记已查看', onSelect: () => setNotice('已标记为查看。') },
      { id: 'reset', label: '清空提示', onSelect: () => setNotice('') }
    ]} />}>
    <EditorGroup title="按钮反馈" description="Button 提交期间拦截重复操作。立即保存的二值设置用 Switch。">
      <SettingRow label="模拟提交结果" hint="单个短控件与设置说明可用 SettingRow 并列，空间不足时自动换行。">
        <Select value={outcome} onChange={event => setOutcome(event.target.value === 'error' ? 'error' : 'success')}>
          <option value="success">成功</option><option value="error">失败</option>
        </Select>
      </SettingRow>
      <div className="lab-actions">
        <Button variant="primary" busy={busy} feedback={result?.outcome} feedbackKey={result?.key} onClick={run}>提交样例</Button>
        <span role="status">{busy ? '提交中…' : result?.outcome === 'success' ? '提交成功。' : result?.outcome === 'error' ? '提交失败，可重试。' : ''}</span>
      </div>
      <div className="lab-actions">
        <Button finish="framed">精装默认</Button>
        <Button variant="primary" finish="framed">精装主色</Button>
        <Button finish="framed" disabled>精装禁用</Button>
        <Button variant="primary" finish="framed" busy>精装忙碌</Button>
      </div>
      <Switch label="同步示例" checked={checked} busy={switchBusy} onCheckedChange={next => {
        setSwitchBusy(true);
        queueSwitch(() => { setChecked(next); setSwitchBusy(false); });
      }} />
    </EditorGroup>
    <EditorGroup title="菜单、弹窗和确认" description="DropdownMenu 承接就地操作。空间有限可用有名称的图标菜单。详情用 Modal，需要决策时用 useConfirm。">
      <div className="lab-actions">
        <DropdownMenu label="更多示例操作" triggerLayout="icon" items={[
          { id: 'open', label: '查看详情', onSelect: () => setOpen(true) },
        ]} />
        <Button onClick={() => setOpen(true)}>打开详情弹窗</Button>
        <Button variant="danger" onClick={event => void removeSample(event.currentTarget)}>移除样例</Button>
      </div>
      <div role="status">{notice}</div>
      <Modal title="示例详情" description="按 Esc 逐层关闭，最后回到打开弹窗的按钮。" open={open} onClose={() => setOpen(false)}
        headerExtra={<DropdownMenu label="模型操作" items={[
          { id: 'default', label: '填入示例型号', onSelect: () => setPreviewModel(models[0]!) },
          { id: 'clear', label: '清空型号', disabled: !previewModel, onSelect: () => setPreviewModel('') }
        ]} />}>
        <div className="lab-dialog-content">
          <Field label="预览模型" hint="候选展开时，第一次按 Esc 关闭候选。">
            <EditableCombobox value={previewModel} onChange={setPreviewModel} options={models} listLabel="预览模型候选" />
          </Field>
        </div>
        <footer className="ui-dialog-actions"><Button onClick={() => setOpen(false)}>关闭详情</Button></footer>
      </Modal>
    </EditorGroup>
    <EditorGroup title="文件拖放" description="将本机文件或文件夹拖到按钮上。样例仅读取名称，不写入数据。">
      <Button {...fileDropProps(files => setNotice(files.map(file => file.name).join('、')))}
        onClick={() => setNotice('桌面应用在此处打开系统选择器。')}>导入材料</Button>
      <span role="status">{notice}</span>
    </EditorGroup>
    <EditorGroup title="读取状态" description="AsyncBoundary 承接读取进度、无结果、错误和重试。">
      <div className="lab-actions">
        <Button variant="ghost" onClick={() => read('data')}>模拟读取成功</Button>
        <Button variant="ghost" onClick={() => read('error')}>模拟读取失败</Button>
        <Button variant="ghost" onClick={() => read('empty')}>模拟无结果</Button>
      </div>
      <AsyncBoundary loading={query === 'loading'} error={query === 'error' ? '本地样例出错' : undefined} hasData={query === 'data'}
        empty={<Empty title="暂无条目" />} onRetry={() => read('data')}>
        <p>读取到 1 条样例。</p>
      </AsyncBoundary>
    </EditorGroup>
  </GroupedEditorLayout>;
}

const records = Array.from({ length: 28 }, (_, index) => ({
  id: index + 1,
  title: `索引条目 ${String(index + 1).padStart(2, '0')}`
}));

export function ListDetailSample() {
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<(typeof records)[number]>();
  const [marked, setMarked] = useState<Set<number>>(() => new Set());
  const visible = records.filter(record => record.title.includes(search.trim()));

  return <>
    <ListDetailLayout className="lab-paper lab-fixed-pane" listTitle="索引清单" listKey={search}
      listTools={<SearchInput label="搜索条目" clear={{ label: '清除搜索', onClear: () => setSearch('') }} value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索条目编号" />}
      list={openDetail => visible.length ? <ul className="lab-records">
        {visible.map(record => <li key={record.id}><Button variant={selected?.id === record.id ? 'primary' : 'ghost'}
          aria-current={selected?.id === record.id ? 'true' : undefined} onClick={event => {
            setSelected(record);
            openDetail(event.currentTarget);
          }}>{record.title}</Button></li>)}
      </ul> : <Empty title="没有匹配的条目" />}
      emptyDetail={<Empty title="请选择条目" description="选择后可阅读正文和查看标记。" />}
      detail={selected && {
        key: selected.id,
        title: selected.title,
        description: '左侧切换条目，附属操作留在页脚。窄容器内从清单进入详情。',
        content: <ReadingArea>
          <h3>阅读布局</h3>
          <p className="lab-type-caption">索引说明 · 示例资料</p>
          <p>适合静态资料、原文和历史。正文使用受控行宽并保留自然换行。标题、来源和辅助操作位于正文边缘。</p>
          <h3>专属舞台</h3>
          <p>对话、立绘或现场画面可以占据主视口。素材保持原比例，控件使用共用组件，键盘焦点与交互区保持可见。</p>
        </ReadingArea>,
        footer: <Switch label="标记此条目" checked={marked.has(selected.id)} onCheckedChange={next => setMarked(previous => {
          const updated = new Set(previous);
          if (next) updated.add(selected.id);
          else updated.delete(selected.id);
          return updated;
        })} />
      }} />
    <p className="lab-help">清单和详情各自滚动。切到窄容器，搜索并向下滚动清单，再打开条目并返回，核对搜索词、滚动位置和焦点。</p>
  </>;
}
