import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from '../../../api';
import { errorText } from '../../../lib/error-text';
import { announceLive, Button, Disclosure, ControlButton, Field, Icon, Input, Modal, SearchInput, Select, Switch, Textarea, useConfirm, fileDropProps } from '../../../ui';
import type { ConfigDraftState } from '../../config-draft';
import { VisualEditor } from '../../image/VisualEditor';
import { MediaStateRow, RoleSaveActions } from '../MediaSheet';
import { RoleModuleImportModal, useMaterialImportSource, type WorldbookImportPreview } from '../RoleModuleImportModal';
import {
  filterWorldbookEntries,
  isConstantEntry,
  PLACE_CATEGORY_LABELS,
  PLACE_IMAGE_BYTES_MAX,
  PLACE_IMAGE_TYPES,
  sanitizeWorldbookDraftForSave,
  sanitizeWorldbookEntry,
  SEMANTIC_POLICY_LABELS,
  worldbookEntryFromFields,
  summarizeWorldbook,
  WORLDBOOK_BOOKS_MAX,
  WORLDBOOK_CONTENT_MAX,
  WORLDBOOK_TITLE_MAX,
  worldbookEntryIssues,
  worldbookFieldError,
  worldbookIssues,
  worldbookImageLimitError,
  type PlaceCategory,
  type PlaceImage,
  type WorldbookPlace,
  type WorldbookBook as Book,
  type WorldbookEntry as Entry,
  type WorldbookEntryFilter,
  type WorldbookField,
} from './worldbook-validation';

type Collection = { revision: number; books: Book[] };
type EntryModalState = {
  bookId: string;
  draft: Entry;
  keywordsText: string;
  priorityText: string;
  imageRequest?: symbol;
  readingVisual?: boolean;
  imageError?: string;
  isNew: boolean;
  showErrors: boolean;
  source: HTMLElement | null;
};

type Props = {
  roleId: string;
  roleName?: string;
  active: boolean;
  pausedWrite: boolean;
  guardWrite: <T,>(action: () => Promise<T>, verb: string, announceSuccess?: boolean) => Promise<T>;
  onDraftChange: (state: ConfigDraftState) => void;
};

const VISIBLE_ENTRY_BATCH = 80;

function WorldbookPlaceImage({ image, title, onOpen, visual = false }: {
  visual?: boolean;
  image: PlaceImage; title: string; onOpen?: (src: string, trigger: HTMLElement) => void;
}) {
  const src = `data:${image.mediaType};base64,${image.data}`;
  const [failed, setFailed] = useState('');
  if (failed === src) return onOpen ? <p className="config-sheet-note">地点图片无法显示</p> : null;
  const picture = <img className={visual ? 'visual-thumbnail' : onOpen ? 'config-worldbook-place-preview' : 'config-worldbook-thumbnail'}
    src={src} alt={onOpen ? title + (visual ? '关联图' : '背景图') : ''} loading={onOpen ? undefined : 'lazy'} onError={() => setFailed(src)} />;
  return onOpen
    ? <ControlButton className={visual ? 'visual-open' : 'config-worldbook-picture'} aria-label={'查看' + title + (visual ? '关联原图' : '背景原图')} aria-haspopup="dialog"
      onClick={event => onOpen(src, event.currentTarget)}>{picture}</ControlButton>
    : picture;
}

function focusFirstInvalid(selector: string): void {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const target = document.querySelector<HTMLElement>(selector);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }));
}

export function WorldbooksPanel({ roleId, roleName, active, pausedWrite, guardWrite, onDraftChange }: Props) {
  const placeImageInput = useRef<HTMLInputElement>(null);
  const entryDetailHeading = useRef<HTMLHeadingElement>(null);
  const backToEntries = useRef<HTMLDivElement>(null);
  const confirm = useConfirm();
  const entryReturn = useRef<{ trigger: HTMLElement; scrollTop: number } | null>(null);
  const preserveDraft = useRef(false);
  const mountedRef = useRef(true);
  const roleTokenRef = useRef(0);
  const lastRoleRef = useRef(roleId);
  if (lastRoleRef.current !== roleId) {
    lastRoleRef.current = roleId;
    roleTokenRef.current += 1;
  }
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      roleTokenRef.current += 1;
    };
  }, []);
  const [saved, setSaved] = useState<Collection | null>(null);
  const [draft, setDraft] = useState<Book[]>([]);
  const [bookId, selectBook] = useState('');
  const [readAttempt, setReadAttempt] = useState(0);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [disabledReasonsByEntry, setDisabledReasonsByEntry] = useState<Map<string, Map<string, string[]>>>(new Map());
  const [entryQuery, setEntryQuery] = useState('');
  const [entryFilter, setEntryFilter] = useState<WorldbookEntryFilter>('all');
  const [visibleLimit, setVisibleLimit] = useState(VISIBLE_ENTRY_BATCH);
  const [entryId, setEntryId] = useState('');
  const [showEntry, setShowEntry] = useState(false);
  const [imageView, setImageView] = useState<{ title: string; src: string; source: HTMLElement } | null>(null);
  const [entryModal, setEntryModal] = useState<EntryModalState | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const { importSource, choosingSource, chooseSource, closeImport } = useMaterialImportSource(active, 'worldbooks');
  // DL-205：显式提交后才在具体字段内标错；底栏只留通用汇总。
  const [showErrors, setShowErrors] = useState(false);
  const saving = useRef(false);
  const path = `/v1/roles/${encodeURIComponent(roleId)}/worldbooks`;
  const book = draft.find(item => item.id === bookId) ?? draft[0];

  const resetLocalViewState = useCallback(() => {
    setWriteError('');
    setNotice('');
    setImportWarnings([]);
    setDisabledReasonsByEntry(new Map());
    setEntryQuery('');
    setEntryFilter('all');
    setVisibleLimit(VISIBLE_ENTRY_BATCH);
    setEntryId('');
    setShowEntry(false);
    setImageView(null);
    setEntryModal(null);
    setShowErrors(false);
  }, []);

  useEffect(() => {
    if (!active || preserveDraft.current) return;
    const request = new AbortController();
    setSaved(null);
    setReadError('');
    resetLocalViewState();
    api<Collection>(path, { signal: request.signal }).then(result => {
      if (request.signal.aborted) return;
      setSaved(result);
      setDraft(result.books);
      selectBook(result.books[0]?.id ?? '');
      setConflict(false);
    }).catch(error => { if (!request.signal.aborted) setReadError(errorText(error)); });
    return () => request.abort();
  }, [active, path, readAttempt, resetLocalViewState]);

  const discard = useCallback(() => {
    setDraft(saved?.books ?? []);
    selectBook(saved?.books[0]?.id ?? '');
    setConflict(false);
    resetLocalViewState();
    if (conflict) setReadAttempt(attempt => attempt + 1);
  }, [saved, conflict, resetLocalViewState]);

  const count = useMemo(() => {
    if (!saved || saved.books === draft) return 0;
    const previous = new Map(saved.books.map(item => [item.id, item]));
    let changed = 0;
    for (const item of draft) {
      const old = previous.get(item.id);
      if (!old || (old !== item && JSON.stringify(old) !== JSON.stringify(item))) changed++;
      previous.delete(item.id);
    }
    return changed + previous.size;
  }, [draft, saved]);
  const entryDirty = useMemo(() => {
    if (!entryModal) return false;
    const initial: Entry | undefined = entryModal.isNew
      ? { id: entryModal.draft.id, title: '', keywords: [], content: '', enabled: true, visibility: 'known' }
      : draft.find(item => item.id === entryModal.bookId)?.entries.find(row => row.id === entryModal.draft.id);
    return !!entryModal.imageRequest || entryModal.keywordsText !== initial?.keywords.join('\n')
      || entryModal.priorityText !== String(initial?.authorPriority ?? '')
      || JSON.stringify(entryModal.draft) !== JSON.stringify(initial);
  }, [entryModal, draft]);
  preserveDraft.current = count > 0 || entryDirty || busy || choosingSource;

  const cancelDraft = async () => {
    if (!count || await confirm({
      title: '放弃世界书改动？', description: '未保存的世界书改动将被放弃。',
      confirmLabel: '放弃修改', tone: 'danger',
    })) discard();
  };

  useEffect(() => {
    onDraftChange({ dirty: count > 0 || entryDirty, count: count + Number(entryDirty), busy: busy || choosingSource, discard });
  }, [count, entryDirty, busy, choosingSource, discard, onDraftChange]);

  const issues = useMemo(() => worldbookIssues(draft), [draft]);
  const fieldError = (targetBookId: string, targetEntryId: string | null, field: WorldbookField) =>
    showErrors ? worldbookFieldError(issues, targetBookId, targetEntryId, field) : undefined;

  useEffect(() => { if (issues.length === 0) setShowErrors(false); }, [issues.length]);

  const editBookById = (targetBookId: string, update: Partial<Book>) => {
    setDraft(books => books.map(item => item.id === targetBookId ? { ...item, ...update } : item));
    setWriteError('');
  };

  const editEntryById = (targetBookId: string, targetEntryId: string, update: Partial<Entry>) => {
    setDraft(books => books.map(item => item.id === targetBookId
      ? { ...item, entries: item.entries.map(row => row.id === targetEntryId ? { ...row, ...update } : row) }
      : item));
    setWriteError('');
  };

  const selectCurrentBook = (targetBookId: string) => {
    selectBook(targetBookId);
    setEntryQuery('');
    setEntryFilter('all');
    setVisibleLimit(VISIBLE_ENTRY_BATCH);
    setEntryId('');
    setShowEntry(false);
  };

  const addBook = () => {
    if (draft.length >= WORLDBOOK_BOOKS_MAX) return;
    const id = crypto.randomUUID();
    setDraft(books => [...books, { id, name: '', enabled: true, entries: [] }]);
    selectCurrentBook(id);
    setWriteError('');
    setNotice('');
    requestAnimationFrame(() => {
      document.querySelector<HTMLInputElement>('.config-worldbook-page [data-worldbook-name-input="true"]')?.focus();
    });
  };

  const removeBook = async (targetBookId: string) => {
    const target = draft.find(item => item.id === targetBookId);
    if (!target) return;
    const label = target.name.trim() || '未命名世界书';
    const accepted = await confirm({
      title: '移除世界书？',
      description: `确定移除「${label}」及其 ${target.entries.length} 条设定条目？保存后生效。`,
      confirmLabel: '移除',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!accepted) return;
    setDraft(books => {
      const next = books.filter(item => item.id !== targetBookId);
      if (book?.id === targetBookId) {
        selectCurrentBook(next[0]?.id ?? '');
      }
      return next;
    });
    setWriteError('');
  };

  const openNewEntryModal = (trigger: HTMLElement | null) => {
    if (!book || busy) return;
    setEntryModal({
      bookId: book.id,
      draft: { id: crypto.randomUUID(), title: '', keywords: [], content: '', enabled: true, visibility: 'known' },
      keywordsText: '',
      priorityText: '',
      isNew: true,
      showErrors: false,
      source: trigger,
    });
  };

  const openEditEntryModal = (targetBookId: string, targetEntry: Entry, trigger: HTMLElement | null) => {
    if (busy) return;
    setEntryModal({
      bookId: targetBookId,
      draft: { ...targetEntry, keywords: [...targetEntry.keywords] },
      keywordsText: targetEntry.keywords.join('\n'),
      priorityText: String(targetEntry.authorPriority ?? ''),
      isNew: false,
      showErrors: false,
      source: trigger,
    });
  };

  const modalIssues = useMemo(() => {
    if (!entryModal) return [];
    return worldbookEntryIssues(entryModal.bookId,
      worldbookEntryFromFields(entryModal.draft, entryModal.keywordsText, entryModal.priorityText));
  }, [entryModal]);

  const modalFieldError = (field: Exclude<WorldbookField, 'name'>) =>
    entryModal?.showErrors ? worldbookFieldError(modalIssues, entryModal.bookId, entryModal.draft.id, field) : undefined;

  // 条目未加入整本草稿前，Esc、取消与标题栏关闭都要保护本次编辑。
  const closeEntry = async () => {
    if (!entryModal) return;
    if (entryDirty && !await confirm({
      title: '放弃条目修改？', description: '这次编辑还没有加入世界书草稿。',
      cancelLabel: '继续编辑', confirmLabel: '放弃修改', tone: 'danger',
    })) return;
    setEntryModal(current => current?.draft.id === entryModal.draft.id ? null : current);
  };

  const commitEntryModal = () => {
    if (!entryModal || busy || entryModal.imageRequest || entryModal.readingVisual) return;
    const candidate = worldbookEntryFromFields(entryModal.draft, entryModal.keywordsText, entryModal.priorityText);
    const entryProblems = worldbookEntryIssues(entryModal.bookId, candidate);
    if (entryProblems.length > 0) {
      setEntryModal(prev => prev ? { ...prev, showErrors: true } : prev);
      focusFirstInvalid('.config-worldbook-modal [aria-invalid="true"]');
      return;
    }
    const sanitized = sanitizeWorldbookEntry(candidate);
    setDraft(books => books.map(item => {
      if (item.id !== entryModal.bookId) return item;
      const exists = item.entries.some(row => row.id === sanitized.id);
      return {
        ...item,
        entries: exists
          ? item.entries.map(row => row.id === sanitized.id ? sanitized : row)
          : [...item.entries, sanitized],
      };
    }));
    setWriteError('');
    setEntryModal(null);
  };

  const removeModalEntry = async () => {
    if (!entryModal || entryModal.isNew || busy) return;
    const targetBookId = entryModal.bookId;
    const targetEntryId = entryModal.draft.id;
    const label = entryModal.draft.title.trim() || '未命名条目';
    const accepted = await confirm({
      title: '移除设定条目？',
      description: `确定从世界书中移除「${label}」？`,
      confirmLabel: '移除条目',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!accepted) return;
    setDraft(books => books.map(item => item.id === targetBookId
      ? { ...item, entries: item.entries.filter(row => row.id !== targetEntryId) }
      : item));
    setWriteError('');
    setEntryModal(null);
  };

  const revealFirstIssue = () => {
    setShowErrors(true);
    const first = issues[0];
    if (!first) return;
    selectCurrentBook(first.bookId);
    if (first.entryId) {
      const targetBook = draft.find(item => item.id === first.bookId);
      const targetEntry = targetBook?.entries.find(item => item.id === first.entryId);
      if (targetEntry) {
        setEntryModal({
          bookId: first.bookId,
          draft: { ...targetEntry, keywords: [...targetEntry.keywords] },
          keywordsText: targetEntry.keywords.join('\n'),
          priorityText: String(targetEntry.authorPriority ?? ''),
          isNew: false,
          showErrors: true,
          source: null,
        });
        focusFirstInvalid('.config-worldbook-modal [aria-invalid="true"]');
        return;
      }
    }
    setEntryModal(null);
    focusFirstInvalid('.config-worldbook-page [aria-invalid="true"]');
  };

  const showImportResult = (preview: WorldbookImportPreview, books: Book[], toDraft: boolean) => {
    const edits = preview.draftBookEdits ?? [];
    const byName = new Map(books.map(item => [item.name, item]));
    const imported = edits.map(edit => byName.get(edit.name)).filter((item): item is Book => !!item);
    if (imported[0]) selectCurrentBook(imported[0].id);
    setDisabledReasonsByEntry(previous => {
      const next = new Map(previous);
      for (const item of imported) next.set(item.id, new Map());
      for (const { bookName, entryIndex, reasons } of preview.draftBookDisabledRules ?? []) {
        const item = byName.get(bookName);
        const entry = item?.entries[entryIndex];
        if (item && entry) next.get(item.id)?.set(entry.id, reasons);
      }
      return next;
    });
    setImportWarnings(preview.items.flatMap(item => item.warnings ?? []));
    setNotice(!imported.length ? '已跳过所选世界书' : toDraft
      ? `已将 ${imported.length} 本世界书加入草稿，保存后生效。`
      : `已导入 ${imported.length} 本世界书`);
    setWriteError('');
  };

  const save = async () => {
    if (!saved || !count || conflict || saving.current) return;
    if (issues.length > 0) { revealFirstIssue(); return; }
    const imageLimitError = worldbookImageLimitError(draft);
    if (imageLimitError) {
      setWriteError(imageLimitError);
      return;
    }
    saving.current = true;
    setBusy(true);
    setWriteError('');
    try {
      const books = sanitizeWorldbookDraftForSave(draft);
      const result = await guardWrite(async () => {
        try {
          return await api<Collection>(path, { method: 'PUT', body: { expectedRevision: saved.revision, books } });
        } catch (error) {
          if (!(error instanceof ApiError) || error.code !== 'WORLDBOOK_REVISION_CONFLICT') throw error;
          setConflict(true);
          throw new Error('其他窗口已修改世界书，请复制需要保留的草稿，再读取最新版本。');
        }
      }, '保存世界书', false);
      setSaved(result);
      setDraft(result.books);
      setNotice('已保存世界书');
      announceLive('已保存世界书');
    } catch (error) { setWriteError(errorText(error)); }
    finally { saving.current = false; setBusy(false); }
  };

  const currentStats = useMemo(
    () => (book ? summarizeWorldbook(book) : { total: 0, places: 0, known: 0, authorOnly: 0, enabled: 0, disabled: 0 }),
    [book],
  );
  const filteredEntries = useMemo(
    () => (book ? filterWorldbookEntries(book.entries, entryQuery, entryFilter) : []),
    [book, entryQuery, entryFilter],
  );
  const visibleEntries = filteredEntries.slice(0, visibleLimit);
  const selectedEntry = visibleEntries.find(entry => entry.id === entryId) ?? visibleEntries[0];

  const selectEntry = (entry: Entry, trigger: HTMLElement) => {
    const body = trigger.closest('.config-leaf-body');
    const browser = trigger.closest('.config-worldbook-browser');
    const compact = !!browser && getComputedStyle(browser).getPropertyValue('--config-worldbook-compact').trim() === '1';
    entryReturn.current = { trigger, scrollTop: body?.scrollTop ?? 0 };
    setEntryId(entry.id);
    setShowEntry(compact);
    if (!compact) return;
    requestAnimationFrame(() => {
      if (!backToEntries.current?.getClientRects().length) return;
      if (body) body.scrollTop = 0;
      entryDetailHeading.current?.focus({ preventScroll: true });
    });
  };

  const returnToEntries = () => {
    setShowEntry(false);
    requestAnimationFrame(() => {
      const restore = entryReturn.current;
      if (!restore) return;
      const body = restore.trigger.closest('.config-leaf-body');
      if (body) body.scrollTop = restore.scrollTop;
      restore.trigger.focus({ preventScroll: true });
    });
  };

  const readPlaceImage = (file: File) => {
    if (!PLACE_IMAGE_TYPES.split(',').includes(file.type) || file.size === 0 || file.size > PLACE_IMAGE_BYTES_MAX) {
      setEntryModal(prev => prev ? { ...prev, imageRequest: undefined, imageError: '请选择不超过 2 MiB 的 PNG、JPEG 或 WebP 图片。' } : prev);
      return;
    }
    const request = Symbol();
    setEntryModal(prev => prev ? { ...prev, imageRequest: request, imageError: undefined } : prev);
    const reader = new FileReader();
    const finish = (data?: string) => setEntryModal(prev => {
      if (!prev || prev.imageRequest !== request || !prev.draft.place) return prev;
      if (data === undefined) return { ...prev, imageRequest: undefined, imageError: '无法读取图片，请重新选择。' };
      return {
        ...prev,
        imageRequest: undefined,
        draft: { ...prev.draft, place: { ...prev.draft.place, image: { mediaType: file.type, data } } },
      };
    });
    reader.onerror = () => finish();
    reader.onload = () => {
      const url = String(reader.result);
      const image = new Image();
      image.onload = () => finish(url.slice(url.indexOf(',') + 1));
      image.onerror = () => finish();
      image.src = url;
    };
    reader.readAsDataURL(file);
  };

  const renderEntryModal = () => {
    if (!entryModal) return null;
    const modalBook = draft.find(item => item.id === entryModal.bookId);
    const modalBookName = modalBook?.name.trim() || '未命名世界书';
    const disabledReasons = disabledReasonsByEntry.get(entryModal.bookId)?.get(entryModal.draft.id) ?? [];
    const modalTitle = entryModal.isNew
      ? '新增世界书条目'
      : entryModal.draft.title.trim() || '编辑世界书条目';
    const updateModalDraft = (update: Partial<Entry>) =>
      setEntryModal(prev => prev?.draft.id === entryModal.draft.id ? { ...prev, draft: { ...prev.draft, ...update } } : prev);
    const place = entryModal.draft.place;
    const updatePlace = (update: Partial<WorldbookPlace>) =>
      setEntryModal(prev => prev?.draft.place ? {
        ...prev, draft: { ...prev.draft, place: { ...prev.draft.place, ...update } },
      } : prev);

    return (
      <Modal
        open
        title={modalTitle}
        description={`所属世界书：${modalBookName}`}
        source={entryModal.source}
        className="config-worldbook-modal"
        onClose={() => void closeEntry()}
      >
        <div className="ui-modal-content config-preset-detail config-worldbook-modal-body">
          {disabledReasons.length > 0 && (
            <p className="config-sheet-note" data-warning="true">
              原条目含 {disabledReasons.join('、')}，已默认停用；确认触发关键词后可按需手动开启。
            </p>
          )}
          <Field label="条目标题" error={modalFieldError('title')}>
            <Input
              value={entryModal.draft.title}
              maxLength={WORLDBOOK_TITLE_MAX}
              disabled={busy}
              onChange={event => updateModalDraft({ title: event.target.value })}
            />
          </Field>
          <Switch label="常驻条目" layout="trailing" hideValue checked={isConstantEntry(entryModal.draft)}
            disabled={busy} onCheckedChange={constant => updateModalDraft({
              ...(entryModal.draft.triggerMode && { triggerMode: constant ? 'constant' : 'keyword' }),
              constant, ...(entryModal.draft.activation && { activation: { ...entryModal.draft.activation, constant } }),
            })} />
          <Field
            label="关键词"
            error={modalFieldError('keywords')}
            hint={isConstantEntry(entryModal.draft) ? '常驻条目可留空。' : '每行一个，命中任意关键词即触发（最多 16 个）。'}
          >
            <Textarea
              rows={3}
              value={entryModal.keywordsText}
              disabled={busy}
              onChange={event => setEntryModal(prev => prev ? { ...prev, keywordsText: event.target.value } : prev)}
            />
          </Field>
          <Field label="作者优先级" error={modalFieldError('authorPriority')} hint="同等条件下数字越大越优先，留空按 0 处理。">
            <Input inputMode="decimal" placeholder="0" disabled={busy} value={entryModal.priorityText}
              onChange={event => {
                const priorityText = event.currentTarget.value;
                setEntryModal(prev => prev ? { ...prev, priorityText } : prev);
              }} />
          </Field>
          <Field label="语义联想" error={modalFieldError('semanticPolicy')} hint="默认关闭。开启后，关键词未命中时可尝试联想。">
            <Select value={entryModal.draft.semanticPolicy ?? 'off'} disabled={busy}
              onChange={event => updateModalDraft({ semanticPolicy: event.target.value as Entry['semanticPolicy'] })}>
              {Object.entries(SEMANTIC_POLICY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </Field>
          <Field label="触发别名" error={modalFieldError('aliases')} hint="每行一个，最多 16 个。仅用于开启后的联想，地点别名请在下方单独填写。">
            <Textarea rows={2} value={entryModal.draft.aliases?.join('\n') ?? ''} disabled={busy}
              onChange={event => updateModalDraft({ aliases: event.target.value.split('\n') })} />
          </Field>
          <Field label="设定正文" error={modalFieldError('content')}>
            <Textarea
              rows={6}
              maxLength={WORLDBOOK_CONTENT_MAX}
              value={entryModal.draft.content}
              disabled={busy}
              onChange={event => updateModalDraft({ content: event.target.value })}
            />
            <div className="config-field-foot">
              <span />
              <span className="config-count">
                <b>{entryModal.draft.content.trim().length}</b> / {WORLDBOOK_CONTENT_MAX} 字
              </span>
            </div>
          </Field>
          <div className="config-worldbook-modal-meta">
            <Field label="角色知情范围">
              <Select
                value={entryModal.draft.visibility}
                disabled={busy}
                onChange={event => updateModalDraft({ visibility: event.target.value as Entry['visibility'] })}
              >
                <option value="known">角色知道</option>
                <option value="author_only">仅作者可见</option>
              </Select>
            </Field>
            <div className="config-worldbook-modal-switch">
              <Switch
                label="启用此条目"
                layout="trailing"
                hideValue
                checked={entryModal.draft.enabled}
                disabled={busy}
                onCheckedChange={enabled => updateModalDraft({ enabled })}
              />
            </div>
          </div>
          <div className="config-worldbook-modal-switch">
            <Switch label="设为地点条目" layout="trailing" hideValue checked={Boolean(place)} disabled={busy}
              onCheckedChange={checked => setEntryModal(prev => prev ? {
                ...prev, imageRequest: undefined, imageError: undefined,
                draft: { ...prev.draft, place: checked ? {} : undefined },
              } : prev)} />
          </div>
          {place && <>
            <Field label="地点别名" error={modalFieldError('placeAliases')}
              hint="每行一个，填写与条目标题指向同一处的名称。">
              <Textarea rows={2} value={place.aliases?.join('\n') ?? ''} disabled={busy}
                onChange={event => updatePlace({ aliases: event.target.value.split('\n') })} />
            </Field>
            <Field label="通用背景类别">
              <Select value={place.category ?? ''} disabled={busy}
                onChange={event => updatePlace({ category: (event.target.value || undefined) as PlaceCategory | undefined })}>
                <option value="">按场景类别</option>
                {Object.entries(PLACE_CATEGORY_LABELS).map(([category, label]) => <option key={category} value={category}>{label}</option>)}
              </Select>
            </Field>
            <Field label="地点背景图" hint="PNG、JPEG 或 WebP，单张最多 2 MiB。" error={entryModal.imageError}>
              {place.image && <img className="config-worldbook-place-preview" alt="地点背景图预览"
                src={`data:${place.image.mediaType};base64,${place.image.data}`} />}
              <div className="config-actions">
                <input ref={placeImageInput} hidden type="file" accept={PLACE_IMAGE_TYPES} onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) readPlaceImage(file);
                }} />
                <Button size="sm" busy={Boolean(entryModal.imageRequest)} disabled={busy}
                  onClick={() => placeImageInput.current?.click()}>{place.image ? '更换图片' : '选择图片'}</Button>
                {place.image && <Button size="sm" variant="ghost" disabled={busy || Boolean(entryModal.imageRequest)}
                  onClick={() => updatePlace({ image: undefined })}>移除图片</Button>}
              </div>
            </Field>
          </>}
          <Disclosure title="关联图片" description={(entryModal.draft.visuals?.length ?? 0) + ' 张'}>
            <small>用于核对形象或为绘影提供参考。地点背景单独设置。</small>
            <VisualEditor kind={place ? 'place' : 'person'} maxMB={2} disabled={busy}
              onReading={reading => setEntryModal(prev => prev?.draft.id === entryModal.draft.id ? { ...prev, readingVisual: reading } : prev)}
              rows={(entryModal.draft.visuals ?? []).map(v => ({ ...v, src: 'data:' + v.image.mediaType + ';base64,' + v.image.data }))}
              change={edit => {
                const list = entryModal.draft.visuals ?? [];
                if (edit.action === 'add') {
                  if (edit.input.from !== 'upload') return;
                  const [header, data] = edit.input.data.split(',');
                  updateModalDraft({ visuals: [...list, { id: crypto.randomUUID(), version: edit.version, kind: edit.kind,
                    permission: edit.permission, origin: '本地上传', current: !list.some(v => v.current),
                    image: { mediaType: header.slice(5, -7), data } }] });
                } else if (edit.action === 'remove') updateModalDraft({ visuals: list.filter(v => v.id !== edit.id) });
                else if (edit.action === 'select') updateModalDraft({ visuals: list.map(v => ({ ...v, current: v.id === edit.id })) });
                else updateModalDraft({ visuals: list.map(v => v.id === edit.id ? { ...v, permission: edit.permission } : v) });
              }} />
          </Disclosure>
        </div>
        <footer className="ui-dialog-actions config-worldbook-modal-actions">
          {!entryModal.isNew && (
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void removeModalEntry()}>
              移除条目
            </Button>
          )}
          <div className="config-worldbook-modal-end">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void closeEntry()}>
              取消
            </Button>
            <Button size="sm" variant="primary" disabled={busy || Boolean(entryModal.imageRequest) || entryModal.readingVisual} onClick={commitEntryModal}>
              {entryModal.isNew ? '添加条目' : '更新条目'}
            </Button>
          </div>
        </footer>
      </Modal>
    );
  };

  if (!active) return null;
  const footer = document.getElementById('config-leaf-actions');

  return <div className="config-worldbook-page" {...fileDropProps(chooseSource, busy || conflict)}>
    <header className="config-sec-head">
      <h2 tabIndex={-1}>世界书</h2>
      {saved && <>
        <Button size="sm" disabled={busy || conflict} icon="folder" title="选择或拖入文件、文件夹" onClick={() => void chooseSource()}>导入世界书</Button>
        <Button size="sm" disabled={busy || draft.length >= WORLDBOOK_BOOKS_MAX} onClick={addBook}>新建世界书</Button>
      </>}
    </header>
    {!saved && <MediaStateRow label="世界书" loading={!readError} error={readError} onRetry={() => setReadAttempt(attempt => attempt + 1)} />}
    {notice && <p className="config-sheet-note" role={notice === '已保存世界书' ? undefined : 'status'}>{notice}</p>}
    {writeError && !count && <p className="config-sheet-note" role="alert">{writeError}</p>}
    {conflict && <Button size="sm" disabled={busy} onClick={() => void cancelDraft()}>读取最新版本</Button>}
    {importWarnings.length > 0 && <Disclosure title={`查看导入处理明细（${importWarnings.length} 项）`}>
      <ul className="config-preset-skip-list">{importWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
    </Disclosure>}
    {draft.length >= WORLDBOOK_BOOKS_MAX && <p className="config-sheet-note" data-warning="true">
      当前角色已达 {WORLDBOOK_BOOKS_MAX} 本世界书上限。
    </p>}
    {saved && !book && <p className="config-sheet-note">写下人物或地点，聊天提到关键词时可引用。</p>}
    {saved && book && <>
      <div className="config-worldbook-book-tools">
        {draft.length > 1 && <Field label="世界书">
          <Select value={book.id} disabled={busy} onChange={event => selectCurrentBook(event.target.value)}>
            {draft.map((item, index) => <option key={item.id} value={item.id}>{item.name.trim() || '未命名世界书 ' + (index + 1)}</option>)}
          </Select>
        </Field>}
        <Field label="书名" error={fieldError(book.id, null, 'name')}>
          <Input data-worldbook-name-input="true" placeholder="海边小镇" value={book.name} maxLength={WORLDBOOK_TITLE_MAX}
            disabled={busy} onChange={event => editBookById(book.id, { name: event.target.value })} />
        </Field>
        <div className="config-actions config-worldbook-book-row">
          <Switch label="启用此书" hideValue layout="trailing" checked={book.enabled}
            disabled={busy} onCheckedChange={enabled => editBookById(book.id, { enabled })} />
          <Button size="sm" variant="danger" disabled={busy} onClick={() => void removeBook(book.id)}>移除这本书</Button>
        </div>
      </div>
      <div className="config-worldbook-browser" data-show-entry={(showEntry && !!selectedEntry) || undefined}>
        <section className="config-worldbook-list" aria-label="设定条目">
          <div className="config-worldbook-toolbar">
            {book.entries.length > 0 && <><SearchInput label="筛选条目" placeholder="搜索标题、关键词或正文…" value={entryQuery}
              disabled={busy} onChange={event => {
                setEntryQuery(event.target.value);
                setVisibleLimit(VISIBLE_ENTRY_BATCH);
              }} />
            <Select aria-label="按条目类型、知情或启用状态筛选" value={entryFilter} disabled={busy}
              onChange={event => {
                setEntryFilter(event.target.value as WorldbookEntryFilter);
                setVisibleLimit(VISIBLE_ENTRY_BATCH);
              }}>
              <option value="all">全部 ({currentStats.total})</option>
              <option value="places">地点 ({currentStats.places})</option>
              <option value="known">角色知道 ({currentStats.known})</option>
              <option value="author_only">仅作者可见 ({currentStats.authorOnly})</option>
              <option value="disabled">已停用 ({currentStats.disabled})</option>
            </Select></>}
            <Button icon="plus" size="sm" disabled={busy} onClick={event => openNewEntryModal(event.currentTarget)}>新增条目</Button>
          </div>
          {book.entries.length === 0 ? null
            : filteredEntries.length === 0 ? <p className="config-sheet-note">没有符合当前搜索或筛选条件的条目。</p>
            : <ul className="config-material-list config-worldbook-entries">
              {visibleEntries.map((item, index) => {
                const title = item.title.trim() || '未命名条目 ' + (index + 1);
                const ruleDisabled = disabledReasonsByEntry.get(book.id)?.get(item.id);
                return <li key={item.id} className="config-worldbook-entry-row">
                  <ControlButton className="config-material-row-trigger" aria-current={item.id === selectedEntry?.id || undefined}
                    onClick={event => selectEntry(item, event.currentTarget)}>
                    <span>
                      <strong>{title}</strong>
                      <span className="config-worldbook-entry-meta">
                        {item.place && <small>地点</small>}
                        {item.visibility === 'author_only' && <small>仅作者可见</small>}
                        {!item.enabled && <small>{ruleDisabled ? '规则默认停用' : '已停用'}</small>}
                      </span>
                    </span>
                    {item.place?.image ? <WorldbookPlaceImage image={item.place.image} title={title} />
                      : <Icon name="chev-right" size={16} />}
                  </ControlButton>
                </li>;
              })}
            </ul>}
          {filteredEntries.length > visibleLimit && <Button size="sm" variant="ghost"
            onClick={() => setVisibleLimit(limit => limit + 100)}>再显示 {Math.min(100, filteredEntries.length - visibleLimit)} 条</Button>}
        </section>
        {selectedEntry && <section className="config-worldbook-detail" aria-label="条目详情">
          <div ref={backToEntries} className="config-worldbook-detail-back">
            <Button size="sm" variant="ghost" onClick={returnToEntries}><Icon name="chev-left" size={14} /> 返回条目</Button>
          </div>
          <header className="config-actions config-toggle-row config-material-header">
            <h3 ref={entryDetailHeading} tabIndex={-1}>{selectedEntry.title.trim() || '未命名条目'}</h3>
            <Switch label={'启用条目 ' + (selectedEntry.title.trim() || '未命名条目')} hideValue checked={selectedEntry.enabled}
              disabled={busy} onCheckedChange={enabled => {
                editEntryById(book.id, selectedEntry.id, { enabled });
                if (entryFilter === 'disabled' && enabled) setShowEntry(false);
              }} />
            <Button size="sm" disabled={busy}
              onClick={event => openEditEntryModal(book.id, selectedEntry, event.currentTarget)}>编辑条目</Button>
          </header>
          <p className="config-worldbook-entry-meta">
            <small>{selectedEntry.place ? '地点' : '普通条目'}</small>
            <small>{selectedEntry.visibility === 'known' ? '角色知道' : '仅作者可见'}</small>
            {!book.enabled && <small>整本书已停用</small>}
          </p>
          {!!selectedEntry.visuals?.length && <div className="visual-actions">
            {selectedEntry.visuals.map(v => <WorldbookPlaceImage key={v.id} image={v.image}
              visual title={v.version || selectedEntry.title} onOpen={(src, source) => setImageView({ title: v.version || selectedEntry.title, src, source })} />)}
          </div>}
          {selectedEntry.place?.image ? <figure className="config-worldbook-figure">
            <WorldbookPlaceImage image={selectedEntry.place.image} title={selectedEntry.title}
              onOpen={(src, source) => setImageView({ title: selectedEntry.title, src, source })} />
            <figcaption>现场背景图 · 抵达该地点时切换</figcaption>
          </figure> : selectedEntry.place && <p className="config-sheet-note">
            使用{PLACE_CATEGORY_LABELS[selectedEntry.place.category ?? 'neutral']}类别背景
          </p>}
          <p className="config-worldbook-content">{selectedEntry.content}</p>
          <dl className="config-worldbook-fields">
            <div><dt>关键词</dt><dd>{isConstantEntry(selectedEntry) ? '常驻' : selectedEntry.keywords.join('、')}</dd></div>
            <div><dt>作者优先级</dt><dd>{selectedEntry.authorPriority ?? 0}</dd></div>
            <div><dt>语义联想</dt><dd>{SEMANTIC_POLICY_LABELS[selectedEntry.semanticPolicy ?? 'off']}</dd></div>
            {selectedEntry.aliases?.length ? <div><dt>触发别名</dt><dd>{selectedEntry.aliases.join('、')}</dd></div> : null}
            {selectedEntry.place?.aliases?.length ? <div><dt>地点别名</dt><dd>{selectedEntry.place.aliases.join('、')}</dd></div> : null}
            {selectedEntry.place?.category && <div><dt>地点类别</dt><dd>{PLACE_CATEGORY_LABELS[selectedEntry.place.category]}</dd></div>}
          </dl>
        </section>}
      </div>
    </>}
    {footer && count > 0 && createPortal(<RoleSaveActions count={count} pause={pausedWrite} busy={busy}
      saveLabel="保存世界书" invalid={(showErrors && issues.length > 0) || conflict} error={writeError} onCancel={() => void cancelDraft()}
      onInvalidSubmit={conflict ? undefined : revealFirstIssue} onSave={() => void save()} />, footer)}
    {renderEntryModal()}
    {imageView && <Modal open title={imageView.title} source={imageView.source} onClose={() => setImageView(null)}>
      <img className="config-worldbook-original" src={imageView.src} alt={imageView.title + '原图'} />
    </Modal>}
    {importSource !== null && <RoleModuleImportModal key={roleId} entry="worldbooks" initialSource={importSource}
      role={{ roleId, displayName: roleName ?? '' }} onClose={closeImport}
      confirmWrite={action => guardWrite(action, '导入世界书', false)}
      draftBookIndex={count ? draft.map(({ id, name }) => ({ id, name })) : undefined}
      onAddToDraft={preview => {
        const edits = preview.draftBookEdits ?? [];
        const replacements = new Map(edits.map(item => [item.id, item]));
        const existingIds = new Set(draft.map(item => item.id));
        const next = [...draft.map(item => replacements.get(item.id) ?? item), ...edits.filter(item => !existingIds.has(item.id))];
        setDraft(next);
        showImportResult(preview, next, true);
      }}
      onImported={async (_roleId, preview) => {
        const token = roleTokenRef.current;
        try {
          const latest = await api<Collection>(path);
          if (!mountedRef.current || roleTokenRef.current !== token) return;
          resetLocalViewState();
          setSaved(latest);
          setDraft(latest.books);
          setConflict(false);
          showImportResult(preview, latest.books, false);
        } catch (error) {
          if (!mountedRef.current || roleTokenRef.current !== token) return;
          setConflict(true);
          setWriteError(errorText(error));
        }
      }}/>}
  </div>;
}
