import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, ApiError } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Checkbox, Field, Input, Modal, Select, Textarea } from '../../ui';
import { roleImportDefinition, type RoleImportDefinition as Definition } from './role-module-import';
import type { NowadaysStageCardSet } from '../../types';
import { StageCardPreview } from './StageCardPreview';
import type { WorldbookBook } from './role/worldbook-validation';
import '../../styles/role-transfer-workspace.css';

type Role = { roleId: string; displayName: string };
type Entry = 'create' | 'status' | 'worldbooks' | 'presets' | 'outfits';
type Item = { id: string; label: string; defaultSelected: boolean; createDefinition?: Definition };
type Module = { key: string; label: string; defaultSelected: boolean; defaultItemId?: string; items: Item[] };
type Source = { kind: 'modules'; modules: Module[]; createDefinition?: Definition } | { kind: 'legacy-transfer'; file: string };
type SelectedItem = { module: string; id: string; label: string; warnings?: string[] };
type Target = { kind: 'new' } | { kind: 'existing'; roleId: string };
type ConflictChoice = 'replace' | 'rename' | 'skip';
type Preview = {
  stageCardSet?: NowadaysStageCardSet;
  previewId: string | null;
  bookConflicts: Array<{ id: string; name: string }>;
  createDefinition?: Definition;
  targetDisplayName?: string;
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
  initialSource?: string;
  onAppearanceFolder?: (files: File[]) => void | Promise<void>;
  onClose: () => void;
  onLegacy?: (file: string) => void;
  onImported: (roleId: string, preview: Preview) => void | Promise<void>;
  draftBookIndex?: Pick<WorldbookBook, 'id' | 'name'>[];
  onAddToDraft?: (preview: Preview) => void;
  confirmWrite?: <T,>(action: () => Promise<T>) => Promise<T>;
  confirmRoleCardWrite?: <T,>(roleId: string, action: () => Promise<T>) => Promise<T>;
};

const endpoint = '/v1/role-module-imports';
const experiences = new Set(['memory', 'conversations', 'diaries']);
const staleCodes = new Set(['ROLE_MODULE_IMPORT_PREFLIGHT_STALE', 'ROLE_MODULE_IMPORT_PREVIEW_STALE', 'ROLE_MODULE_IMPORT_BOOK_CHOICE_STALE']);
const bookChoiceLabel: Record<ConflictChoice, string> = { rename: '改名后追加', replace: '替换同名世界书', skip: '跳过这本世界书' };

function itemKey(module: string, id: string) {
  return JSON.stringify([module, id]);
}

export function useMaterialImportDirectory(active: boolean, setError: (error: string) => void) {
  const [importSource, setImportSource] = useState<string | null>(null);
  const [choosingDirectory, setChoosingDirectory] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [active]);

  const chooseDirectory = async () => {
    if (!active || pending.current) return;
    setError('');
    const picker = window.nowadaysDesk?.chooseRoleImportDirectory;
    if (!picker) { setImportSource(''); return; }
    const request = new AbortController();
    pending.current = request;
    setChoosingDirectory(true);
    try {
      const directory = await picker();
      if (directory && !request.signal.aborted) setImportSource(directory);
    } catch (error) {
      if (!request.signal.aborted) setError(errorText(error));
    } finally {
      pending.current = null;
      setChoosingDirectory(false);
    }
  };

  return { importSource, choosingDirectory, chooseDirectory, closeImport: () => setImportSource(null) };
}

export function RoleModuleImportModal({ entry, role, roles = [], initialDefinition, initialSource, onAppearanceFolder, onClose, onLegacy, onImported, confirmWrite, confirmRoleCardWrite, draftBookIndex, onAddToDraft }: Props) {
  const [path, setPath] = useState(initialSource ?? '');
  const [source, setSource] = useState<Extract<Source, { kind: 'modules' }> | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [roleId, setRoleId] = useState(role?.roleId ?? '');
  const [manualDefinition, setManualDefinition] = useState<Definition>(initialDefinition ?? { displayName: '', profile: '' });
  const [cardEdits, setCardEdits] = useState<Partial<Definition>>({});
  const [presetBindId, setPresetBindId] = useState('');
  const [outfitBindId, setOutfitBindId] = useState('');
  const [bookConflicts, setBookConflicts] = useState<Record<string, ConflictChoice>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [errorWarnings, setErrorWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const appearanceFolder = useRef<HTMLInputElement>(null);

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
  const directoryEntry = entry === 'presets' || entry === 'worldbooks';
  const directoryPicker = directoryEntry && Boolean(window.nowadaysDesk?.chooseRoleImportDirectory);
  const modules = (source?.modules ?? []).filter(module => !lockedModule || module.key === lockedModule);
  const target: Target = roleId ? { kind: 'existing', roleId } : { kind: 'new' };
  const selection = modules.filter(module => !roleId || !experiences.has(module.key))
    .flatMap(module => module.items.filter(item => selected.has(itemKey(module.key, item.id)))
      .map(item => ({ module: module.key, id: item.id })));
  const selectedCard = modules.find(module => module.key === 'card')?.items.find(item => selected.has(itemKey('card', item.id)));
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
    setBusy(true);
    setError('');
    setErrorWarnings([]);
    try {
      await action(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(errorText(reason));
        if (reason instanceof ApiError && typeof reason.details === 'object' && reason.details && 'warnings' in reason.details) {
          const warnings = reason.details.warnings;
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
    setPath(picked);
    setSource(null);
    setPreview(null);
    setBookConflicts({});
    const response = await api<{ source: Source }>(`${endpoint}/inspect`, {
      method: 'POST', signal, body: { source: picked, ...sourceDetails },
    });
    if (signal.aborted) return;
    if (response.source.kind === 'legacy-transfer') {
      if (!onLegacy) throw new Error('请从角色状态导入完整迁移文件。');
      onLegacy(response.source.file);
      return;
    }
    const materials = response.source;
    const available = materials.modules.filter(module => !lockedModule || module.key === lockedModule);
    if (!available.length) throw new Error(lockedModule === 'worldbooks' ? '来源中没有可导入的世界书。' :
      lockedModule === 'presets' ? '来源中没有可导入的预设。' :
        lockedModule === 'outfits' ? '来源中没有可导入的服饰。' : '来源中没有可导入的材料。');
    setSource(materials);
    setSelected(new Set(available.flatMap(module => module.items
      .filter(item => (module.defaultSelected || Boolean(lockedModule)) && (item.defaultSelected || Boolean(lockedModule && module.items.length === 1)))
      .map(item => itemKey(module.key, item.id)))));
    setCardEdits({});
    setPresetBindId(roleId ? '' : available.find(module => module.key === 'presets')?.defaultItemId ?? '');
    setOutfitBindId(roleId ? '' : available.find(module => module.key === 'outfits')?.defaultItemId ?? '');
  }

  async function pick(kind: 'directory' | 'file', signal: AbortSignal) {
    const picker = kind === 'directory' ? window.nowadaysDesk?.chooseRoleImportDirectory : window.nowadaysDesk?.chooseRoleImportFile;
    if (!picker) throw new Error('当前环境无法打开选择窗口。');
    const picked = await picker(entry === 'create' || entry === 'status');
    if (picked && !signal.aborted) await inspect(picked, signal);
  }

  async function inspectAppearanceFolder(files: File[], signal: AbortSignal) {
    const rootFiles = files.filter(file => file.webkitRelativePath.split('/').length === 2);
    const manifest = rootFiles.find(file => file.name === 'manifest.json') ?? rootFiles.find(file => file.name === 'outfit.json');
    if (manifest) {
      const directory = window.nowadaysDesk?.outfitImportDirectory?.(manifest, manifest.webkitRelativePath);
      if (!directory) throw new Error('无法读取所选目录的位置，请输入目录路径。');
      await inspect(directory, signal);
    } else {
      await onAppearanceFolder?.(files);
    }
  }

  async function preflight(signal: AbortSignal, resolutions = bookConflicts) {
    try {
      const response = await api<{ preview: Preview }>(`${endpoint}/preflight`, {
        method: 'POST', signal,
        body: {
          source: path, ...sourceDetails, target, selection,
          ...(draftBookIndex && { draftBookIndex }),
          options: {
            ...(target.kind === 'new' ? { createDefinition: definition } : {}),
            bookConflicts: resolutions,
            ...(presetItems.some(item => item.id === presetBindId) ? { presetBindId } : {}),
            ...(outfitItems.some(item => item.id === outfitBindId) ? { outfitBindId } : {}),
          },
        },
      });
      if (!signal.aborted) setPreview(response.preview);
    } catch (reason) {
      if (!(reason instanceof ApiError) || reason.code !== 'ROLE_MODULE_IMPORT_BOOK_CHOICE_STALE' || !Object.keys(resolutions).length) throw reason;
      setBookConflicts({});
      await preflight(signal, {});
      if (!signal.aborted) setError('重名情况已变化，请核对更新后的预览。');
    }
  }

  async function confirm(signal: AbortSignal) {
    if (!preview?.previewId) return;
    const send = () => api<{ result: { roleId: string } }>(`${endpoint}/confirm`, {
      method: 'POST', signal, body: { previewId: preview.previewId },
    });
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
    if (module === 'card') setCardEdits({});
    setSelected(previous => {
      const next = new Set(previous);
      if (module === 'card' && checked) {
        for (const card of modules.find(group => group.key === 'card')?.items ?? []) next.delete(itemKey('card', card.id));
      }
      const key = itemKey(module, id);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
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

  const titles: Record<Entry, string> = { create: '从材料创建角色', status: '导入角色包', worldbooks: '导入世界书', presets: '导入预设', outfits: '导入服饰' };
  return <Modal open title={titles[entry]}
    description={role?.displayName || (lockedModule === 'worldbooks' ? '当前角色的世界书' : lockedModule === 'presets' ? '当前角色的预设' :
      lockedModule === 'outfits' ? '选择材料包、独立服饰目录或立绘与表情文件夹。单张图片可在对应服饰内上传。' : undefined)}
    className="role-transfer-modal role-module-export" closeDisabled={busy} onClose={onClose}>
    <div className="role-transfer-body">
      {preview ? <section className="role-transfer-section">
        <h3 ref={previewHeading} tabIndex={-1}>导入预览</h3>
        <strong>{target.kind === 'new' ? `新角色 · ${preview.createDefinition?.displayName ?? definition.displayName}` : preview.targetDisplayName || role?.displayName}</strong>
        {draftBookIndex && <p>当前有未保存的编辑。加入草稿后，可在编辑页一起保存。</p>}
        {rewritesRoleCard &&
          <p>角色卡将更新目标角色的名字和角色设定。{preview.targetActivityState === 'stopped' ?
            '目标角色已停止活动。' : '确认时会先停止该角色的活动。'}导入后可在角色状态页恢复活动。</p>}
        <ul className="role-export-tree" aria-label="待导入内容">
          {preview.items.map(item => <li key={itemKey(item.module, item.id)}>
            {modules.find(module => module.key === item.module)?.label ?? item.module} · {item.label}
            {item.module === 'presets' && item.id === presetBindId ? '（当前角色使用）' : item.module === 'presets' ? '（加入模板库）' : ''}
            {item.module === 'outfits' && item.id === outfitBindId && '（设为当前服装）'}
            {(preview.previewId || canAddToDraft) && item.module === 'worldbooks' && bookConflicts[item.id] && `（${bookChoiceLabel[bookConflicts[item.id]]}）`}
            {item.warnings && item.warnings.length > 0 && <details>
              <summary>查看导入处理明细（{item.warnings.length} 项）</summary>
              <ul>{item.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
            </details>}
          </li>)}
        </ul>
        {preview.stageCardSet && <StageCardPreview card={preview.stageCardSet}/>}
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
        <section className="role-transfer-section">
          {!directoryPicker && <Field label="来源路径">
            <Input value={path} disabled={busy} onChange={event => {
              setPath(event.target.value);
              setSource(null);
              setError('');
              setErrorWarnings([]);
            }} onKeyDown={event => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || !path.trim()) return;
              event.preventDefault();
              void run(signal => inspect(path.trim(), signal));
            }}/>
          </Field>}
          {directoryPicker && busy && !source && <p role="status">正在读取材料…</p>}
          <div className="role-transfer-file-actions">
            {onAppearanceFolder ? <>
              <input ref={appearanceFolder} type="file" multiple {...{ webkitdirectory: '' }} className="nd-visually-hidden"
                tabIndex={-1} onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = '';
                  if (files.length) void run(signal => inspectAppearanceFolder(files, signal));
                }}/>
              <Button size="sm" disabled={busy} onClick={() => appearanceFolder.current?.click()}>选择目录</Button>
            </> : window.nowadaysDesk?.chooseRoleImportDirectory && <Button size="sm" disabled={busy}
              onClick={() => void run(signal => pick('directory', signal))}>{directoryPicker && path ? '更换目录' : '选择目录'}</Button>}
            {entry !== 'outfits' && !directoryEntry && window.nowadaysDesk?.chooseRoleImportFile && <Button size="sm" disabled={busy}
              onClick={() => void run(signal => pick('file', signal))}>选择文件</Button>}
            {!directoryPicker && path.trim() && !source && <Button size="sm" disabled={busy}
              onClick={() => void run(signal => inspect(path.trim(), signal))}>读取来源</Button>}
          </div>
        </section>
        {source && <section className="role-transfer-section">
          {entry === 'status' && <Field label="导入目标">
            <Select value={roleId} disabled={busy} onChange={event => {
              setRoleId(event.target.value);
              setPresetBindId(event.target.value ? '' : source.modules.find(module => module.key === 'presets')?.defaultItemId ?? '');
              setOutfitBindId(event.target.value ? '' : source.modules.find(module => module.key === 'outfits')?.defaultItemId ?? '');
              setBookConflicts({});
            }}>
              <option value="">创建新角色</option>
              {roles.map(item => <option key={item.roleId} value={item.roleId}>{item.displayName}</option>)}
            </Select>
          </Field>}
          {modules.map(module => <fieldset key={module.key} className="role-transfer-section role-export-modules"
            disabled={busy || Boolean(roleId && experiences.has(module.key))} aria-label={module.label}>
            <legend>{module.label}</legend>
            {module.items.map(item => <label key={item.id}>
              <Checkbox checked={selection.some(chosen => chosen.module === module.key && chosen.id === item.id)}
                onChange={event => toggle(module.key, item.id, event.target.checked)}/>
              {item.label}
            </label>)}
            {roleId && experiences.has(module.key) && <small>仅在创建新角色时可导入</small>}
          </fieldset>)}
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
            <Field label="名字"><Input value={definition.displayName} maxLength={200} disabled={busy}
              onChange={event => editDefinition('displayName', event.target.value)}/></Field>
            <Field label="角色设定"><Textarea value={definition.profile ?? ''} rows={4} disabled={busy}
              onChange={event => editDefinition('profile', event.target.value)}/></Field>
          </>}
        </section>}
      </>}
      {error && <p className="role-transfer-error" role="alert">{error}</p>}
      {errorWarnings.length > 0 && <details>
        <summary>查看导入处理明细（{errorWarnings.length} 项）</summary>
        <ul>{errorWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      </details>}
    </div>
    <footer className="ui-dialog-actions">
      {preview && <Button variant="ghost" disabled={busy} onClick={() => { setPreview(null); setError(''); }}>返回</Button>}
      <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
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
  </Modal>;
}
