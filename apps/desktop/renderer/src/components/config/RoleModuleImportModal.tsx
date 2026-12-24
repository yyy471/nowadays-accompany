import { useWrite } from './write-runner';
import { pickImportPath } from './import-source';
import { ImportFeedback, type RoleSource } from './RoleImportSource';
import { RoleTransferBody, RoleTransferFooter, TransferContext, useRoleTransfer } from './RoleTransferModal';
import { useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { errorText } from '../../lib/error-text';
import { AsyncBoundary, Button, Checkbox, Disclosure, fileDropProps, Field, Input, Modal, Select, Textarea } from '../../ui';
import { ImportWorkspace } from './ImportWorkspace';
import { useImportProgress } from './use-import-progress';
import { defaultChoices, experiences, itemKey, roleImportDefinition, toggleMaterial,
  type MaterialGroup as Module, type RoleImportDefinition as Definition } from './role-module-import';
import type { NowadaysStageCardSet } from '../../types';
import { StageCardPreview } from './StageCardPreview';
import { MaterialPreview } from './MaterialPreview';
import type { WorldbookBook } from './role/worldbook-validation';
import '../../styles/role-transfer-workspace.css';

type Role = { roleId: string; displayName: string };
type Entry = 'create' | 'status' | 'worldbooks' | 'presets' | 'outfits';
export type OutfitBatch = {
  id: string;
  items: { id: string; choice: { name: string; homeKey?: string; mergeIds: string[] }; done: boolean }[];
};
type Wardrobe = import('../../appearance-import').AppearanceScanResult;
type Source = { kind: 'modules'; modules: Module[]; wardrobe?: Wardrobe; batch?: OutfitBatch; createDefinition?: Definition; stageCardSet?: NowadaysStageCardSet } | { kind: 'legacy-transfer'; file: string };
type SelectedItem = { module: string; id: string; label: string; warnings?: string[] };
type Target = { kind: 'new' } | { kind: 'existing'; roleId: string };
type ConflictChoice = 'replace' | 'rename' | 'skip';
type Preview = {
  stageCardSet?: NowadaysStageCardSet;
  previewId: string | null;
  bookConflicts: Array<{ id: string; name: string }>;
  createDefinition?: Definition;
  targetDisplayName?: string;
  totalBytes?: number;
  targetActivityState?: string;
  items: SelectedItem[];
  draftBookEdits?: WorldbookBook[];
  draftBookDisabledRules?: { bookName: string; entryIndex: number; reasons: string[] }[];
};
export type WorldbookImportPreview = Pick<Preview, 'draftBookEdits' | 'draftBookDisabledRules' | 'items'>;

type Props = {
  entry: Entry;
  role?: Role;
  roles?: Role[];
  initialDefinition?: Definition;
  initialSource: string;
  onWardrobe?: (source: string, scan: Wardrobe, batch?: OutfitBatch) => void;
  onStandaloneCard?: () => void;
  onChooseSource?: (files: File[] | undefined, report: (message: string) => void) => void;
  onPickSource?: (source: RoleSource) => void;
  onClose: () => void;
  onLegacy?: (file: string) => void;
  onImported: (roleId: string, preview: Preview) => void | Promise<void>;
  draftBookIndex?: Pick<WorldbookBook, 'id' | 'name'>[];
  onAddToDraft?: (preview: Preview) => void;
  confirmWrite?: <T,>(action: () => Promise<T>) => Promise<T>;
  confirmRoleCardWrite?: <T,>(roleId: string, action: () => Promise<T>) => Promise<T>;
};

const endpoint = '/v1/role-module-imports';
const readable = new Set(['card', 'worldbooks', 'presets', 'outfits', 'voice', ...experiences]);
const staleCodes = new Set(['ROLE_MODULE_IMPORT_PREFLIGHT_STALE', 'ROLE_MODULE_IMPORT_PREVIEW_STALE', 'ROLE_MODULE_IMPORT_BOOK_CHOICE_STALE']);
const bookChoiceLabel: Record<ConflictChoice, string> = { rename: '改名后追加', replace: '替换同名世界书', skip: '跳过这本世界书' };


export function useMaterialImportSource(active: boolean, kind: 'worldbooks' | 'presets') {
  const write = useWrite();
  const [importSource, setImportSource] = useState<string | null>(null);
  const [choosingSource, setChoosingSource] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [active]);

  const chooseSource = async (dropped?: File[]) => {
    if (!active || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setChoosingSource(true);
    try {
      const picked = await pickImportPath(kind, dropped);
      if (picked && !request.signal.aborted) setImportSource(picked);
    } catch (error) {
      if (!request.signal.aborted) write.reportResult(errorText(error), 'error');
    } finally {
      pending.current = null;
      setChoosingSource(false);
    }
  };

  return { importSource, choosingSource, chooseSource, closeImport: () => setImportSource(null) };
}

export function RoleModuleImportModal({ entry, role, roles = [], initialDefinition, initialSource, onStandaloneCard, onWardrobe, onChooseSource, onPickSource, onClose, onLegacy, onImported, confirmWrite, confirmRoleCardWrite, draftBookIndex, onAddToDraft }: Props) {
  const progress = useImportProgress();
  const [path, setPath] = useState(initialSource);
  const [source, setSource] = useState<Extract<Source, { kind: 'modules' }> | null>(null);
  const [reading, setReading] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [roleId, setRoleId] = useState(role?.roleId ?? '');
  const [manualDefinition, setManualDefinition] = useState<Definition>(initialDefinition ?? { displayName: '', profile: '' });
  const [cardEdits, setCardEdits] = useState<Partial<Definition>>({});
  const [presetBindId, setPresetBindId] = useState('');
  const [outfitBindId, setOutfitBindId] = useState('');
  const [bookConflicts, setBookConflicts] = useState<Record<string, ConflictChoice>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const transfer = useContext(TransferContext);
  const [transferFile, setTransferFile] = useState('');
  const [error, setError] = useState('');
  const [errorWarnings, setErrorWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const inTransfer = Boolean(transferFile && transfer);
  const transferState = useRoleTransfer({
    active: inTransfer,
    file: transferFile,
    onImported: transfer?.onImported,
    onActivityChanged: transfer?.onActivityChanged,
  });

  useEffect(() => () => {
    const current = operation.current;
    operation.current = null;
    current?.abort();
  }, []);
  const inspectInitialSource = useEffectEvent((picked: string) => {
    void run(signal => inspect(picked, signal));
  });
  useEffect(() => {
    if (initialSource) inspectInitialSource(initialSource);
  }, [initialSource]);
  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);

  const lockedModule = entry === 'worldbooks' || entry === 'presets' || entry === 'outfits' ? entry : undefined;
  const modules = (source?.modules ?? []).filter(module => !lockedModule || module.key === lockedModule);
  const target: Target = roleId ? { kind: 'existing', roleId } : { kind: 'new' };
  const selection = modules.filter(module => !roleId || !experiences.has(module.key))
    .flatMap(module => module.items.filter(item => selected.has(itemKey(module.key, item.id)))
      .map(item => ({ module: module.key, id: item.id })));
  const cards = modules.find(module => module.key === 'card')?.items ?? [];
  const selectedCard = cards.find(item => selected.has(itemKey('card', item.id)));
  const choices = (preview?.items ?? modules.flatMap(group =>
    group.items.filter(item => !item.issue).map(item => ({ module: group.key, id: item.id, label: item.label })))).filter(item => readable.has(item.module));
  const showReader = choices.length > 0;
  const automatic = choices.filter(item => !experiences.has(item.module) && item.module !== 'voice');
  const openItem = choices.find(item => itemKey(item.module, item.id) === reading)
    ?? automatic.find(item => selected.has(itemKey(item.module, item.id))) ?? automatic[0];
  const activeKey = openItem ? itemKey(openItem.module, openItem.id) : '';
  function readButton(module: string, id: string, label: string, open: (button: HTMLElement) => void) {
    const key = itemKey(module, id);
    return <Button size="sm" variant={activeKey === key ? 'primary' : 'ghost'} aria-pressed={activeKey === key}
      title={`预览${label}`} disabled={busy} onClick={event => { setReading(key); open(event.currentTarget); }}>
      <span className="role-import-item-title">{label}</span>
    </Button>;
  }
  const cardDefinition = selectedCard && (selectedCard.createDefinition ?? source?.createDefinition);
  const definition = roleImportDefinition(manualDefinition, cardDefinition, cardEdits);
  const presetItems = modules.find(module => module.key === 'presets')?.items
    .filter(item => selection.some(chosen => chosen.module === 'presets' && chosen.id === item.id)) ?? [];
  const outfitItems = modules.find(module => module.key === 'outfits')?.items
    .filter(item => selection.some(chosen => chosen.module === 'outfits' && chosen.id === item.id)) ?? [];
  const sourceDetails = { entry, ...(role ? { roleId: role.roleId } : {}) };
  const rewritesRoleCard = target.kind === 'existing' && Boolean(preview?.items.some(item => item.module === 'card'));

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    progress.begin();
    setBusy(true);
    setError('');
    setErrorWarnings([]);
    try {
      await action(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) {
        const details = reason instanceof ApiError && reason.details && typeof reason.details === 'object' ? reason.details : null;
        const file = details && 'file' in details && typeof details.file === 'string' ? details.file : '';
        setError(file && !errorText(reason).includes(file) ? `${file} · ${errorText(reason)}` : errorText(reason));
        if (details && 'warnings' in details) {
          const warnings = details.warnings;
          if (Array.isArray(warnings)) setErrorWarnings(warnings.filter((warning): warning is string => typeof warning === 'string'));
        }
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  async function inspect(picked: string, signal: AbortSignal) {
    setTransferFile('');
    setPath(picked);
    setReading('');
    setSource(null);
    setPreview(null);
    setBookConflicts({});
    const response = await api<{ source: Source }>(`${endpoint}/inspect`, {
      method: 'POST', signal, body: { source: picked, ...sourceDetails },
    });
    if (signal.aborted) return;
    if (response.source.kind === 'legacy-transfer') {
      if (onLegacy) onLegacy(response.source.file);
      else if (transfer) setTransferFile(response.source.file);
      else throw new Error('请在角色管理中导入完整迁移文件。');
      return;
    }
    const materials = response.source;
    if (entry === 'outfits' && materials.wardrobe && onWardrobe) {
      onWardrobe(picked, materials.wardrobe, materials.batch);
      return;
    }
    if (onStandaloneCard && materials.modules.some(module => module.key === 'card')) {
      onStandaloneCard();
      return;
    }
    const available = materials.modules.filter(module => !lockedModule || module.key === lockedModule);
    if (!available.length) throw new Error(lockedModule === 'worldbooks' ? '来源中没有可导入的世界书。' :
      lockedModule === 'presets' ? '来源中没有可导入的预设。' :
        lockedModule === 'outfits' ? '来源中没有可导入的服饰。' : '来源中没有可导入的材料。');
    setSource(materials);
    setSelected(defaultChoices(available, Boolean(roleId), Boolean(lockedModule)));
    setCardEdits({});
    setPresetBindId(roleId ? '' : available.find(module => module.key === 'presets')?.defaultItemId ?? '');
    setOutfitBindId(roleId ? '' : available.find(module => module.key === 'outfits')?.defaultItemId ?? '');
  }

  function changeSource(dropped?: File[]) {
    if (onChooseSource) return onChooseSource(dropped, setError);
    if (entry !== 'presets' && entry !== 'worldbooks') return;
    void run(async signal => {
      const picked = await pickImportPath(entry, dropped);
      if (picked && !signal.aborted) await inspect(picked, signal);
    });
  }

  async function preflight(signal: AbortSignal, resolutions = bookConflicts) {
    try {
      const request = {
          source: path, ...sourceDetails, target, selection,
          ...(draftBookIndex && { draftBookIndex }),
          options: {
            ...(target.kind === 'new' ? { createDefinition: definition } : {}),
            bookConflicts: resolutions,
            ...(presetItems.some(item => item.id === presetBindId) ? { presetBindId } : {}),
            ...(outfitItems.some(item => item.id === outfitBindId) ? { outfitBindId } : {}),
          },
      };
      const response = outfitItems.length
        ? await progress.request<{ preview: Preview }>('preflight', request, signal)
        : await api<{ preview: Preview }>(`${endpoint}/preflight`, { method: 'POST', signal, body: request });
      if (!signal.aborted && !progress.stopping.current) setPreview(response.preview);
    } catch (reason) {
      if (!(reason instanceof ApiError) || reason.code !== 'ROLE_MODULE_IMPORT_BOOK_CHOICE_STALE' || !Object.keys(resolutions).length) throw reason;
      setBookConflicts({});
      await preflight(signal, {});
      if (!signal.aborted) setError('重名情况已变化，请核对更新后的预览。');
    }
  }

  async function confirm(signal: AbortSignal) {
    if (!preview?.previewId) return;
    type Response = { result: { roleId: string } };
    const send = () => outfitItems.length
      ? progress.request<Response>('confirm', { previewId: preview.previewId }, signal)
      : api<Response>(`${endpoint}/confirm`, { method: 'POST', signal, body: { previewId: preview.previewId } });
    let response: Awaited<ReturnType<typeof send>>;
    try {
      response = await (rewritesRoleCard && confirmRoleCardWrite ? confirmRoleCardWrite(target.roleId, send) :
        confirmWrite ? confirmWrite(send) : send());
    } catch (reason) {
      if (!(reason instanceof ApiError) || !reason.code || !staleCodes.has(reason.code)) throw reason;
      setPreview(null);
      setBookConflicts({});
      await preflight(signal, {});
      if (!signal.aborted) setError('导入预览已更新，请核对后重新确认。');
      return;
    }
    if (!signal.aborted) {
      await onImported(response.result.roleId, preview);
      onClose();
    }
  }

  function toggle(module: string, id: string, checked: boolean) {
    const key = itemKey(module, id);
    if (readable.has(module) && !experiences.has(module) && module !== 'voice') setReading(previous => checked ? key : previous === key ? '' : previous);
    if (module === 'card') setCardEdits({});
    setSelected(previous => toggleMaterial(modules, previous, module, id, checked));
    if (!checked && module === 'presets' && presetBindId === id) setPresetBindId('');
    if (!checked && module === 'outfits' && outfitBindId === id) setOutfitBindId('');
    setBookConflicts({});
  }

  function editDefinition(field: 'displayName' | 'profile', value: string) {
    if (cardDefinition) setCardEdits(previous => ({ ...previous, [field]: value }));
    else setManualDefinition(previous => ({ ...previous, [field]: value }));
  }

  const needsDefinition = target.kind === 'new' && (!definition.displayName.trim() || !definition.profile?.trim());
  const conflictsReady = preview?.bookConflicts.every(item => Boolean(bookConflicts[item.id]));
  const canAddToDraft = Boolean(onAddToDraft && preview?.draftBookEdits && !preview.bookConflicts.length);

  const titles: Record<Entry, string> = { create: '导入角色', status: '导入角色', worldbooks: '导入世界书', presets: '导入预设', outfits: '导入服饰' };
  // 单文件先辨别角色卡、模块和完整迁移，在同一弹窗外壳内平滑流转。
  const resolvingFile = Boolean(onStandaloneCard && !source && !inTransfer && !error);
  const origin = <section className="role-transfer-file-actions role-import-source-bar" aria-label="材料来源">
    <strong className="role-import-source" title={path}>{showReader && <span>来源 · </span>}{path.split(/[\\/]/).filter(Boolean).at(-1)}</strong>
    <Button size="sm" disabled={busy} icon="folder" title="选择或拖入文件、文件夹"
      {...fileDropProps(changeSource, busy)} onClick={() => changeSource()}>更换来源</Button>
  </section>;
  const handleTransferPick = (picked: RoleSource) => {
    if (picked.path) {
      void run(signal => inspect(picked.path!, signal));
      return;
    }
    if (onPickSource) {
      onPickSource(picked);
      return;
    }
    transferState.setError('请选择一个文件或文件夹。');
  };
  const nameField = target.kind === 'new' && <Field label="名字">
    <Input value={definition.displayName} maxLength={200} disabled={busy}
      onChange={event => editDefinition('displayName', event.target.value)}/>
  </Field>;
  const profile = <Field label={cardDefinition ? '角色设定摘要' : '角色设定'}
    hint={cardDefinition ? '编辑摘要不会改动各阶段正文。' : undefined}>
    <Textarea value={definition.profile ?? ''} rows={4} disabled={busy}
      onChange={event => editDefinition('profile', event.target.value)}/>
  </Field>;
  const feedback = <ImportFeedback error={error} warnings={errorWarnings} hint={progress.working ? progress.message
    : busy && !source ? '正在读取材料…'
    : preview ? `已选 ${selection.length} 项${preview.totalBytes ? ' · 图片 ' + (preview.totalBytes / 1048576).toFixed(1) + ' MiB' : ''}。确认后才会写入。`
    : cardDefinition && target.kind === 'new' && !definition.profile?.trim() ? '请展开「编辑设定摘要」填写摘要。'
    : openItem && !selected.has(activeKey) ? `已选 ${selection.length} 项。当前仅预览「${openItem.label}」，勾选后才会导入。`
    : selectedCard && openItem?.module === 'card' ? `已选 ${selection.length} 项，将导入整张角色卡。浏览阶段不影响起始阶段。`
    : source ? `已选 ${selection.length} 项。${showReader ? '点击名称查看内容，勾选后导入。' : '预览后再确认导入。'}` : undefined}/>;
  return <Modal open={!resolvingFile} title={inTransfer ? '导入角色' : titles[entry]}
    headerExtra={!inTransfer && showReader && !preview ? origin : undefined}
    description={inTransfer ? '先检查迁移内容，再确认对话进度与服务对应关系。'
      : (role?.displayName || (lockedModule === 'worldbooks' ? '当前角色的世界书' : lockedModule === 'presets' ? '当前角色的预设' :
        lockedModule === 'outfits' ? '只导入当前角色的服饰' : undefined))}
    headerClassName="role-import-header"
    className={`role-transfer-modal role-transfer-import role-module-import${!inTransfer && showReader ? ' role-import-with-reader' : ''}`}
    closeDisabled={inTransfer ? (transferState.phase === 'apply' || transferState.phase === 'stop') : busy} onClose={onClose}>
    {inTransfer && transfer ? <>
      <RoleTransferBody state={transferState} file={transferFile} onPick={handleTransferPick}
        resources={transfer.resources} voiceServices={transfer.voiceServices} imageServices={transfer.imageServices}/>
      <RoleTransferFooter state={transferState} onClose={onClose}/>
    </> : <>
    <div className="role-transfer-body" data-autofocus tabIndex={-1}
      {...fileDropProps(changeSource, busy || Boolean(preview))}>
      <ImportWorkspace key={path} listTitle={preview ? '核对改动' : '选择材料'} split={showReader}
        title={modules.find(group => group.key === openItem?.module)?.label ?? '材料详情'} detailKey={activeKey}
        list={open => preview ? <section className="role-transfer-section">
        <h3 ref={previewHeading} tabIndex={-1}>导入预览</h3>
        <strong>{target.kind === 'new' ? `新角色 · ${preview.createDefinition?.displayName ?? definition.displayName}` : preview.targetDisplayName || role?.displayName}</strong>
        {draftBookIndex && <p>当前有未保存的编辑。加入草稿后，可在编辑页一起保存。</p>}
        {rewritesRoleCard &&
          <p>角色卡将更新目标角色的名字和角色设定。{preview.targetActivityState === 'stopped' ?
            '目标角色已停止活动。' : '确认时会先停止该角色的活动。'}导入后可在「角色管理」中恢复活动。</p>}
        <ul className="role-export-tree" aria-label="待导入内容">
          {preview.items.map(item => <li key={itemKey(item.module, item.id)}>
            {modules.find(module => module.key === item.module)?.label ?? item.module} · {readable.has(item.module) ?
              readButton(item.module, item.id, item.label, open) : item.label}
            {item.module === 'presets' && item.id === presetBindId ? '（当前角色使用）' : item.module === 'presets' ? '（加入模板库）' : ''}
            {item.module === 'voice' && '（将切换参考音频）'}
            {item.module === 'outfits' && item.id === outfitBindId && '（设为当前服装）'}
            {(preview.previewId || canAddToDraft) && item.module === 'worldbooks' && bookConflicts[item.id] && `（${bookChoiceLabel[bookConflicts[item.id]]}）`}
            {item.warnings && item.warnings.length > 0 && <details>
              <summary>查看导入处理明细（{item.warnings.length} 项）</summary>
              <ul>{item.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
            </details>}
          </li>)}
        </ul>
        {!preview.previewId && preview.bookConflicts.map(item => <Field key={item.id} label={`同名世界书 · ${item.name}`}>
          <Select value={bookConflicts[item.id] ?? ''} disabled={busy} onChange={event => {
            const value = event.target.value as ConflictChoice;
            setBookConflicts(previous => ({ ...previous, [item.id]: value }));
          }}>
            <option value="">选择处理方式</option>
            {Object.entries(bookChoiceLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </Field>)}
      </section> : <>
        {!showReader && origin}
        {source && <section className="role-import-choices">
          {entry === 'status' && <Field label="导入目标">
            <Select value={roleId} disabled={busy} onChange={event => {
              setRoleId(event.target.value);
              setCardEdits({});
              setReading('');
              setSelected(defaultChoices(modules, Boolean(event.target.value), false));
              setPresetBindId(event.target.value ? '' : source.modules.find(module => module.key === 'presets')?.defaultItemId ?? '');
              setOutfitBindId(event.target.value ? '' : source.modules.find(module => module.key === 'outfits')?.defaultItemId ?? '');
              setBookConflicts({});
            }}>
              <option value="">创建新角色</option>
              {roles.map(item => <option key={item.roleId} value={item.roleId}>{item.displayName}</option>)}
            </Select>
          </Field>}
          {showReader && nameField}
          <div className="role-import-modules">
            {modules.map(module => {
              const compatible = (item: Module['items'][number]) => !item.issue &&
                (!item.parentCardId || !selectedCard || item.parentCardId === selectedCard.id);
              const allowed = module.items.filter(compatible);
              const chosen = allowed.filter(item => selected.has(itemKey(module.key, item.id))).length;
              return <fieldset key={module.key} className="role-transfer-section role-export-modules"
              disabled={busy || Boolean(roleId && experiences.has(module.key))} aria-label={module.label}>
              <legend>{module.label}{module.items.length > 1 && ` · ${chosen}/${module.items.length}`}</legend>
              {module.key === 'card' && roleId && <small>勾选后将替换该角色整张卡，保留已有经历。</small>}
              {module.key !== 'card' && allowed.length > 1 && !experiences.has(module.key) && <label>
                <Checkbox checked={chosen === allowed.length} ref={node => {
                  if (node) node.indeterminate = chosen > 0 && chosen < allowed.length;
                }} onChange={event => {
                  const checked = event.target.checked;
                  setSelected(previous => {
                    const next = new Set(previous);
                    for (const item of allowed) {
                      const key = itemKey(module.key, item.id);
                      if (checked) next.add(key); else next.delete(key);
                    }
                    return next;
                  });
                  if (!checked && module.key === 'presets') setPresetBindId('');
                  if (!checked && module.key === 'outfits') setOutfitBindId('');
                  setBookConflicts({});
                }}/>全选可导入的{module.label}
              </label>}
              {module.items.map(item => {
                const checkbox = <Checkbox disabled={!compatible(item)} aria-label={`导入${item.label}`}
                  checked={selection.some(chosen => chosen.module === module.key && chosen.id === item.id)}
                  onChange={event => toggle(module.key, item.id, event.target.checked)}/>;
                return readable.has(module.key)
                  ? <div key={item.id} className="role-import-item">{checkbox}
                    {item.issue ? <span>{item.label}</span> : readButton(module.key, item.id, item.label, open)}
                    {item.issue && <small className="role-transfer-error">{item.issue}</small>}
                    {item.parentCardId && <small>来自 {cards.find(card => card.id === item.parentCardId)?.label ?? '角色卡'}</small>}
                    {item.sprites !== undefined && <small>{item.sprites} 张差分{item.bytes ? ' · ' + (item.bytes / 1048576).toFixed(1) + ' MiB' : ''}</small>}</div>
                  : <label key={item.id}>{checkbox}{item.label}</label>;
              })}
              {roleId && experiences.has(module.key) && <small>仅在创建新角色时可导入</small>}
            </fieldset>; })}
          </div>
          {presetItems.length > 0 && <Field label="角色使用的预设">
            <Select value={presetBindId} disabled={busy} onChange={event => setPresetBindId(event.target.value)}>
              <option value="">只加入模板库</option>
              {presetItems.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
            </Select>
          </Field>}
          {outfitItems.length > 0 && <Field label="角色使用的服装">
            <Select value={outfitBindId} disabled={busy} onChange={event => setOutfitBindId(event.target.value)}>
              <option value="">只加入服装库</option>
              {outfitItems.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
            </Select>
          </Field>}
          {target.kind === 'new' && <>
            {!showReader && nameField}
            {cardDefinition
              ? <Disclosure title="编辑设定摘要" defaultOpen={Boolean(manualDefinition.profile?.trim())}>{profile}</Disclosure>
              : profile}
          </>}
        </section>}
      </>}>
        {!openItem ? <p className="role-transfer-notice">点击材料名称查看内容，勾选需要导入的材料。一次可导入一张角色卡。</p>
          : openItem.module === 'card'
            ? <ImportStageReader key={itemKey(path, activeKey)} path={path} id={openItem.id}
              card={preview ? preview.stageCardSet : source?.stageCardSet}/>
            : <MaterialPreview key={itemKey(path, activeKey)} source={path} entry={entry} roleId={role?.roleId}
              module={openItem.module} id={openItem.id}/>}
      </ImportWorkspace>
    </div>
    {!showReader && feedback}
    <footer className="ui-dialog-actions">
      {showReader && feedback}
      {preview && <Button variant="ghost" disabled={busy} onClick={() => { setPreview(null); setError(''); setErrorWarnings([]); }}>返回</Button>}
      {progress.working
        ? <Button variant="ghost" disabled={progress.stopped} onClick={progress.stop}>停止导入</Button>
        : <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>}
      {preview && canAddToDraft && <Button variant={draftBookIndex ? 'primary' : 'ghost'} disabled={busy} onClick={() => {
        onAddToDraft?.(preview);
        onClose();
      }}>加入草稿</Button>}
      {preview?.previewId && !draftBookIndex ? <Button variant="primary" busy={busy} disabled={busy} onClick={() => void run(confirm)}>
        {target.kind === 'new' ? '确认创建' : '确认导入'}
      </Button> : !canAddToDraft && source && <Button variant="primary" busy={busy}
        disabled={busy || !selection.length || needsDefinition || Boolean(preview && !conflictsReady)}
        onClick={() => void run(preflight)}>{preview ? '更新预览' : '预览导入'}</Button>}
    </footer>
    </>}
  </Modal>;
}

/** 单卡直接显示识别结果。多卡目录只请求当前卡，切卡后不复用前一张卡的正文或选择。 */
function ImportStageReader({ path, id, card }: { path: string; id: string; card?: NowadaysStageCardSet }) {
  const [loaded, setLoaded] = useState<NowadaysStageCardSet>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const current = card ?? loaded;
  useEffect(() => {
    if (current) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ preview: { stageCardSet: NowadaysStageCardSet } }>(`${endpoint}/card-preview`, {
      method: 'POST', signal, body: { source: path, id },
    }).then(result => {
      if (!signal.aborted) setLoaded(result.preview.stageCardSet);
    }).catch(reason => {
      if (!signal.aborted) setError(errorText(reason));
    });
    return () => controller.abort();
  }, [current, path, id, retry]);

  return <AsyncBoundary hasData={Boolean(current)} loading={!current && !error} error={current ? undefined : error}
    loadingText="正在读取阶段内容…" errorPrefix="无法读取角色卡" onRetry={() => {
      setError('');
      setRetry(attempt => attempt + 1);
    }}>
    {current && <StageCardPreview card={current} reader/>}
  </AsyncBoundary>;
}
