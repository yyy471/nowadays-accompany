import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../../api';
import { errorText } from '../../../lib/error-text';
import { Button, Field, Input, Modal, SearchInput, Select, Switch, Textarea } from '../../../ui';
import type { ConfigDraftState } from '../../config-draft';
import { MediaGroup, MediaStateRow, RoleSaveActions, SheetHost } from '../MediaSheet';
import { RoleModuleImportModal } from '../RoleModuleImportModal';
import { ServiceRow } from '../ServiceParts';
import { useSheet } from '../sheet/sheet-context';
import {
  entryKeywordsSummary,
  filterWorldbookEntries,
  previewEntryContent,
  PLACE_CATEGORY_LABELS,
  PLACE_IMAGE_BYTES_MAX,
  PLACE_IMAGE_TYPES,
  sanitizeWorldbookDraftForSave,
  sanitizeWorldbookEntry,
  summarizeWorldbook,
  WORLDBOOK_BOOKS_MAX,
  WORLDBOOK_CONTENT_MAX,
  WORLDBOOK_TITLE_MAX,
  worldbookEntryIssues,
  worldbookFieldError,
  worldbookIssues,
  worldbookImageLimitError,
  type PlaceCategory,
  type WorldbookPlace,
  type WorldbookBook as Book,
  type WorldbookEntry as Entry,
  type WorldbookEntryFilter,
  type WorldbookField,
} from './worldbook-validation';

type Collection = { revision: number; books: Book[] };
type ImportNoticeItem = { title: string; reason: string };
type DisabledByRuleItem = { entryId: string; title: string; reasons: string[] };
type ParseWorldbookImportResponse = {
  book: Book | null;
  importedCount: number;
  disabledByRuleCount: number;
  disabledByRuleDetails: DisabledByRuleItem[];
  adjustedDetails: ImportNoticeItem[];
  skippedDetails: ImportNoticeItem[];
};
type ImportReport = {
  skippedDetails: ImportNoticeItem[];
  adjustedDetails: ImportNoticeItem[];
  disabledByRuleDetails: DisabledByRuleItem[];
};
type EntryModalState = {
  bookId: string;
  draft: Entry;
  keywordsText: string;
  imageRequest?: symbol;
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
const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;

function focusFirstInvalid(selector: string): void {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const target = document.querySelector<HTMLElement>(selector);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }));
}

export function WorldbooksPanel({ roleId, roleName, active, pausedWrite, guardWrite, onDraftChange }: Props) {
  const sheet = useSheet();
  const fileInput = useRef<HTMLInputElement>(null);
  const placeImageInput = useRef<HTMLInputElement>(null);
  const [saved, setSaved] = useState<Collection | null>(null);
  const [draft, setDraft] = useState<Book[]>([]);
  const [bookId, selectBook] = useState('');
  const [readAttempt, setReadAttempt] = useState(0);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [disabledReasonsByEntry, setDisabledReasonsByEntry] = useState<Record<string, string[]>>({});
  const [entryQuery, setEntryQuery] = useState('');
  const [entryFilter, setEntryFilter] = useState<WorldbookEntryFilter>('all');
  const [visibleLimit, setVisibleLimit] = useState(VISIBLE_ENTRY_BATCH);
  const [entryModal, setEntryModal] = useState<EntryModalState | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [moduleImport, setModuleImport] = useState(false);
  // DL-205：显式提交后才在具体字段内标错；底栏只留通用汇总。
  const [showErrors, setShowErrors] = useState(false);
  const saving = useRef(false);
  const path = `/v1/roles/${encodeURIComponent(roleId)}/worldbooks`;
  const book = draft.find(item => item.id === bookId) ?? draft[0];

  const resetLocalViewState = useCallback(() => {
    setWriteError('');
    setNotice('');
    setImportReport(null);
    setDisabledReasonsByEntry({});
    setEntryQuery('');
    setEntryFilter('all');
    setVisibleLimit(VISIBLE_ENTRY_BATCH);
    setEntryModal(null);
    setShowErrors(false);
  }, []);

  useEffect(() => {
    if (!active) return;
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

  useEffect(() => { onDraftChange({ dirty: count > 0, count, busy, discard }); }, [count, busy, discard, onDraftChange]);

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
  };

  const addBook = () => {
    if (draft.length >= WORLDBOOK_BOOKS_MAX) return;
    const id = crypto.randomUUID();
    setDraft(books => [...books, { id, name: '', enabled: true, entries: [] }]);
    selectCurrentBook(id);
    setWriteError('');
    setNotice('');
    requestAnimationFrame(() => {
      document.querySelector<HTMLInputElement>('.config-sheet [data-worldbook-name-input="true"]')?.focus();
    });
  };

  const removeBook = (targetBookId: string) => {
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
      isNew: false,
      showErrors: false,
      source: trigger,
    });
  };

  const modalIssues = useMemo(() => {
    if (!entryModal) return [];
    return worldbookEntryIssues(entryModal.bookId, {
      ...entryModal.draft,
      keywords: entryModal.keywordsText.split('\n'),
    });
  }, [entryModal]);

  const modalFieldError = (field: Exclude<WorldbookField, 'name'>) =>
    entryModal?.showErrors ? worldbookFieldError(modalIssues, entryModal.bookId, entryModal.draft.id, field) : undefined;

  const commitEntryModal = () => {
    if (!entryModal || busy || entryModal.imageRequest) return;
    const candidate: Entry = {
      ...entryModal.draft,
      keywords: entryModal.keywordsText.split('\n'),
    };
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

  const removeModalEntry = () => {
    if (!entryModal || entryModal.isNew || busy) return;
    const targetBookId = entryModal.bookId;
    const targetEntryId = entryModal.draft.id;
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
          isNew: false,
          showErrors: true,
          source: null,
        });
        focusFirstInvalid('.config-worldbook-modal [aria-invalid="true"]');
        return;
      }
    }
    setEntryModal(null);
    focusFirstInvalid('.config-sheet [aria-invalid="true"]');
  };

  const importJsonFile = async (file: File) => {
    if (draft.length >= WORLDBOOK_BOOKS_MAX) {
      setWriteError(`每位角色最多保留 ${WORLDBOOK_BOOKS_MAX} 本世界书，请先移除不需要的世界书。`);
      return;
    }
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      setWriteError('世界书 JSON 文件体积须小于 10 MB。');
      return;
    }
    setImporting(true);
    setWriteError('');
    setNotice('');
    setImportReport(null);
    try {
      const data: unknown = JSON.parse((await file.text()).replace(/^\uFEFF/u, ''));
      const result = await api<ParseWorldbookImportResponse>('/v1/worldbooks/parse', {
        method: 'POST',
        body: { fileName: file.name, data },
      });
      const hasDetails =
        result.skippedDetails.length > 0 ||
        result.adjustedDetails.length > 0 ||
        result.disabledByRuleDetails.length > 0;
      if (hasDetails) {
        setImportReport({
          skippedDetails: result.skippedDetails,
          adjustedDetails: result.adjustedDetails,
          disabledByRuleDetails: result.disabledByRuleDetails,
        });
      }
      if (!result.book) {
        setNotice(`未能导入有效条目（来源文件中 ${result.skippedDetails.length} 条全部被跳过，请展开下方明细查看原因）。`);
        return;
      }
      const nextBook = draft.some(item => item.id === result.book!.id)
        ? { ...result.book, id: `wb-book-${crypto.randomUUID()}` }
        : result.book;
      setDraft(books => [...books, nextBook]);
      selectCurrentBook(nextBook.id);
      if (result.disabledByRuleDetails.length > 0) {
        setDisabledReasonsByEntry(prev => ({
          ...prev,
          ...Object.fromEntries(result.disabledByRuleDetails.map(item => [item.entryId, item.reasons])),
        }));
      }
      const parts = [`共 ${result.importedCount} 条`];
      if (result.skippedDetails.length > 0) parts.push(`跳过 ${result.skippedDetails.length} 条`);
      if (result.disabledByRuleCount > 0) parts.push(`${result.disabledByRuleCount} 条含常驻/正则/选择条件已默认停用`);
      setNotice(`已导入「${nextBook.name}」并载入当前角色草稿（${parts.join('，')}），保存后生效。`);
    } catch (error) {
      setWriteError(error instanceof SyntaxError ? '所选文件不是合法的 JSON 格式。' : errorText(error));
    } finally {
      setImporting(false);
    }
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
      sheet.closeNow(undefined, '已保存世界书');
    } catch (error) { setWriteError(errorText(error)); }
    finally { saving.current = false; setBusy(false); }
  };

  const currentStats = useMemo(
    () => (book ? summarizeWorldbook(book) : { total: 0, known: 0, authorOnly: 0, enabled: 0, disabled: 0 }),
    [book],
  );
  const filteredEntries = useMemo(
    () => (book ? filterWorldbookEntries(book.entries, entryQuery, entryFilter) : []),
    [book, entryQuery, entryFilter],
  );
  const visibleEntries = filteredEntries.slice(0, visibleLimit);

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
    const disabledReasons = disabledReasonsByEntry[entryModal.draft.id] ?? [];
    const modalTitle = entryModal.isNew
      ? '新增世界书条目'
      : entryModal.draft.title.trim() || '编辑世界书条目';
    const updateModalDraft = (update: Partial<Entry>) =>
      setEntryModal(prev => prev ? { ...prev, draft: { ...prev.draft, ...update } } : prev);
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
        className="config-preset-detail-modal config-worldbook-modal"
        onClose={() => setEntryModal(null)}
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
          <Field
            label="关键词"
            error={modalFieldError('keywords')}
            hint="每行写一个关键词（最多 16 个、单个不超过 64 字），提到其中任意一个时就可能引用这条设定。"
          >
            <Textarea
              rows={3}
              value={entryModal.keywordsText}
              disabled={busy}
              onChange={event => setEntryModal(prev => prev ? { ...prev, keywordsText: event.target.value } : prev)}
            />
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
              <span>启用此条目</span>
              <Switch
                label="启用此条目"
                checked={entryModal.draft.enabled}
                disabled={busy}
                onCheckedChange={enabled => updateModalDraft({ enabled })}
              />
            </div>
          </div>
          <div className="config-worldbook-modal-switch">
            <span>设为地点条目</span>
            <Switch label="设为地点条目" checked={Boolean(place)} disabled={busy}
              onCheckedChange={checked => setEntryModal(prev => prev ? {
                ...prev, imageRequest: undefined, imageError: undefined,
                draft: { ...prev.draft, place: checked ? {} : undefined },
              } : prev)} />
          </div>
          {place && <>
            <Field label="地点别名" error={modalFieldError('aliases')}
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
        </div>
        <footer className="ui-dialog-actions config-worldbook-modal-actions">
          {!entryModal.isNew && (
            <Button size="sm" variant="danger" disabled={busy} onClick={removeModalEntry}>
              移除条目
            </Button>
          )}
          <div className="config-worldbook-modal-end">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEntryModal(null)}>
              取消
            </Button>
            <Button size="sm" variant="primary" disabled={busy || Boolean(entryModal.imageRequest)} onClick={commitEntryModal}>
              确定
            </Button>
          </div>
        </footer>
      </Modal>
    );
  };

  if (!active) return null;
  if (!saved) return <MediaStateRow label="世界书" loading={!readError} error={readError} onRetry={() => setReadAttempt(attempt => attempt + 1)} />;

  const enabledCount = saved.books.filter(item => item.enabled).length;
  const totalSavedEntries = saved.books.reduce((sum, item) => sum + item.entries.length, 0);

  return <>
    <ServiceRow
      label="世界书"
      value={saved.books.length ? `已启用 ${enabledCount} / ${saved.books.length} 本（${totalSavedEntries} 条）` : '尚未添加'}
      keys={['按角色独立保存 · 关键词触发']}
      status={count ? 'dirty' : enabledCount ? 'ok' : 'none'}
      statusText={count ? '有改动未保存' : enabledCount ? '已启用' : '未启用'}
      onOpen={anchor => sheet.open({
        id: 'worldbooks',
        title: '编辑世界书',
        shape: 'full',
        anchor: anchor.closest<HTMLElement>('.config-sum'),
        focusReturn: anchor.matches('button') ? anchor : anchor.querySelector('button'),
      })}
    />
    <SheetHost
      id="worldbooks"
      active={active}
      state={{ dirty: count > 0, count, busy, discard }}
      footer={<RoleSaveActions count={count} pause={pausedWrite} busy={busy} invalid={issues.length > 0 || conflict} error={writeError}
        onInvalidSubmit={conflict ? undefined : revealFirstIssue} onSave={() => void save()} />}
    >
      {() => <>
        <MediaGroup title="角色世界书">
          <div className="config-actions">
            <Button size="sm" disabled={busy || importing || count > 0} onClick={() => setModuleImport(true)}>
              导入世界书
            </Button>
            <Button size="sm" busy={importing} disabled={busy || draft.length >= WORLDBOOK_BOOKS_MAX} onClick={() => fileInput.current?.click()}>
              载入 JSON 到草稿
            </Button>
            <Button size="sm" disabled={busy || draft.length >= WORLDBOOK_BOOKS_MAX} onClick={addBook}>
              新建世界书
            </Button>
          </div>
          {count > 0 && <p className="config-sheet-note">请先保存或放弃草稿，再导入世界书。</p>}
          <p className="config-sheet-note">仅对当前角色生效；点击下方条目行可弹出查看并编辑正文详情。</p>
          <input
            ref={fileInput}
            hidden
            type="file"
            accept=".json,application/json"
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void importJsonFile(file);
            }}
          />
          {draft.length >= WORLDBOOK_BOOKS_MAX && (
            <p className="config-sheet-note" data-warning="true">
              当前角色已达 {WORLDBOOK_BOOKS_MAX} 本世界书上限，如需继续导入请先移除不需要的世界书。
            </p>
          )}
          {notice && <p className="config-sheet-note" role="status">{notice}</p>}
          {importReport && (
            <details className="config-preset-skip-details">
              <summary>
                查看导入处理明细（跳过 {importReport.skippedDetails.length} 条
                {importReport.disabledByRuleDetails.length > 0 ? ` · 规则停用 ${importReport.disabledByRuleDetails.length} 条` : ''}
                {importReport.adjustedDetails.length > 0 ? ` · 关键词精简 ${importReport.adjustedDetails.length} 条` : ''}）
              </summary>
              <ul className="config-preset-skip-list">
                {importReport.skippedDetails.map((item, idx) => (
                  <li key={`skip:${idx}:${item.title}`}>跳过「{item.title}」：{item.reason}</li>
                ))}
                {importReport.disabledByRuleDetails.map(item => (
                  <li key={`rule:${item.entryId}`}>默认停用「{item.title}」：含 {item.reasons.join('、')}</li>
                ))}
                {importReport.adjustedDetails.map((item, idx) => (
                  <li key={`adj:${idx}:${item.title}`}>调整「{item.title}」：{item.reason}</li>
                ))}
              </ul>
            </details>
          )}

          {draft.length === 0 ? (
            <p className="config-sheet-note">尚未添加世界书，点击「导入世界书」或「新建世界书」开始。</p>
          ) : (
            <div className="config-toggle-list config-worldbook-books">
              {draft.map((item, index) => {
                const stats = summarizeWorldbook(item);
                const selected = item.id === book?.id;
                const displayName = item.name.trim() || `未命名世界书 ${index + 1}`;
                return (
                  <div
                    key={item.id}
                    className="config-toggle-row config-worldbook-book-row"
                    data-selected={selected ? 'true' : undefined}
                  >
                    <button
                      type="button"
                      className="config-preset-row-trigger"
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => selectCurrentBook(item.id)}
                    >
                      <strong>{displayName}</strong>
                      <small>共 {stats.total} 条 · {stats.known} 条角色知道</small>
                    </button>
                    <Switch
                      label={`启用世界书 ${displayName}`}
                      checked={item.enabled}
                      disabled={busy}
                      onCheckedChange={enabled => editBookById(item.id, { enabled })}
                    />
                  </div>
                );
              })}
            </div>
          )}

          {book && (
            <div className="config-worldbook-selected-bar">
              <Field label="书名" error={fieldError(book.id, null, 'name')}>
                <Input
                  data-worldbook-name-input="true"
                  value={book.name}
                  maxLength={WORLDBOOK_TITLE_MAX}
                  disabled={busy}
                  onChange={event => editBookById(book.id, { name: event.target.value })}
                />
              </Field>
              <div className="config-actions">
                <Button size="sm" variant="danger" disabled={busy} onClick={() => removeBook(book.id)}>
                  移除这本书
                </Button>
              </div>
            </div>
          )}
        </MediaGroup>

        {book && (
          <MediaGroup title="设定条目">
            <div className="config-worldbook-toolbar">
              <SearchInput
                label="筛选条目"
                placeholder="搜索标题、关键词或正文…"
                value={entryQuery}
                disabled={busy}
                onChange={event => {
                  setEntryQuery(event.target.value);
                  setVisibleLimit(VISIBLE_ENTRY_BATCH);
                }}
              />
              <Select
                aria-label="按知情或启用状态筛选"
                value={entryFilter}
                disabled={busy}
                onChange={event => {
                  setEntryFilter(event.target.value as WorldbookEntryFilter);
                  setVisibleLimit(VISIBLE_ENTRY_BATCH);
                }}
              >
                <option value="all">全部 ({currentStats.total})</option>
                <option value="known">角色知道 ({currentStats.known})</option>
                <option value="author_only">仅作者可见 ({currentStats.authorOnly})</option>
                <option value="disabled">已停用 ({currentStats.disabled})</option>
              </Select>
              <Button size="sm" disabled={busy} onClick={event => openNewEntryModal(event.currentTarget)}>
                新增条目
              </Button>
            </div>

            {book.entries.length === 0 ? (
              <p className="config-sheet-note">当前世界书还没有条目，点击「新增条目」添加设定。</p>
            ) : filteredEntries.length === 0 ? (
              <p className="config-sheet-note">没有符合当前搜索或筛选条件的条目。</p>
            ) : (
              <>
                <div className="config-toggle-list config-worldbook-entries">
                  {visibleEntries.map((item, idx) => {
                    const displayTitle = item.title.trim() || `未命名条目 ${idx + 1}`;
                    const ruleDisabledReasons = disabledReasonsByEntry[item.id];
                    const snippet = previewEntryContent(item.content);
                    const subtitle = snippet
                      ? `${entryKeywordsSummary(item.keywords)} · ${snippet}`
                      : entryKeywordsSummary(item.keywords);
                    return (
                      <div key={item.id} className="config-toggle-row config-worldbook-entry-row">
                        <button
                          type="button"
                          className="config-preset-row-trigger"
                          onClick={event => openEditEntryModal(book.id, item, event.currentTarget)}
                        >
                          <span className="config-worldbook-entry-head">
                            <strong>{displayTitle}</strong>
                            {item.visibility === 'author_only' && (
                              <span className="config-worldbook-badge">仅作者可见</span>
                            )}
                            {ruleDisabledReasons && !item.enabled && (
                              <span className="config-worldbook-badge" data-tone="warning">规则默认停用</span>
                            )}
                          </span>
                          <small>{subtitle}</small>
                        </button>
                        <Switch
                          label={`启用条目 ${displayTitle}`}
                          checked={item.enabled}
                          disabled={busy}
                          onCheckedChange={enabled => editEntryById(book.id, item.id, { enabled })}
                        />
                      </div>
                    );
                  })}
                </div>
                {filteredEntries.length > visibleLimit && (
                  <div className="config-actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setVisibleLimit(limit => limit + 100)}
                    >
                      展开其余 {filteredEntries.length - visibleLimit} 条
                    </Button>
                  </div>
                )}
              </>
            )}
          </MediaGroup>
        )}

        {conflict && <Button size="sm" disabled={busy} onClick={() => sheet.requestClose()}>读取最新版本</Button>}
        {renderEntryModal()}
      </>}
    </SheetHost>
    {moduleImport && sheet.sheet?.id === 'worldbooks' && <RoleModuleImportModal key={roleId} entry="worldbooks"
      role={{ roleId, displayName: roleName ?? '' }} onClose={() => setModuleImport(false)}
      confirmWrite={action => guardWrite(action, '导入世界书', false)}
      onImported={async () => {
        try {
          const latest = await api<Collection>(path);
          resetLocalViewState();
          setSaved(latest);
          setDraft(latest.books);
          selectBook(latest.books.find(item => item.id === bookId)?.id ?? latest.books[0]?.id ?? '');
          setConflict(false);
          setNotice('已导入世界书');
        } catch (error) {
          setConflict(true);
          setWriteError(errorText(error));
        }
      }}/>}
  </>;
}
