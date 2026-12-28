import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../api';
import { Button, ControlButton, fileDropProps, Icon, IconButton, type IconName, SearchInput, StatusDot, Switch, type DotStatus } from '../../ui';
import type { ProbeNotice } from '../model/model-picker';
import { SheetHost } from './MediaSheet';
import { ProbeFeedback, type ProbeFeedbackNotice } from './ProbeFeedback';
import { Sheet } from './sheet/Sheet';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';
import { ARIA, T8, T13, T16, T17, T29, T31, T32, T35, T35_RETRY, T36 } from './config-texts';
import { FORM_INVALID_HINT } from './MediaSheet';
import { OfficialSkillGuide } from './OfficialSkillGuide';
import { ALL_SERVICES_LABEL, filterServiceEntries } from './settings-workbench-nav';

export type ServiceKind = 'model' | 'voice' | 'image' | 'mcp' | 'skill';
export const SERVICE_NAMES: Record<ServiceKind, string> = { model: '模型服务', voice: '语音服务', image: '生图服务', mcp: 'MCP', skill: '技能' };
const serviceIntro: Record<ServiceKind, [IconName, string]> = {
  model: ['messages', '连接模型服务后，就能为角色选择对话模型。'],
  voice: ['speaker', '接入语音服务后，可在角色配置中为每位角色选择声音。'],
  image: ['image', '连接生图服务后，可为角色配置场景图。'],
  mcp: ['package', '添加工具服务后，可在各角色配置中按需开启。'],
  skill: ['notebook', '选择或拖入 SKILL.md 或技能文件夹，再在角色配置中开启。'],
};
export const serviceAction = (verb: string, kind: ServiceKind) => `${verb}${kind === 'mcp' ? ' ' : ''}${SERVICE_NAMES[kind]}`;

export function serviceHost(address: string): string {
  try { return new URL(address).host; } catch { return address.trim(); }
}

export function serviceStatus(enabled: boolean, tested?: boolean | null): [DotStatus, string] {
  if (!enabled) return ['off', '已全局停用'];
  if (tested === false) return ['error', '连接失败'];
  if (tested === true) return ['ok', '已启用 · 连接正常'];
  return tested === null ? ['off', '已启用 · 尚未测试'] : ['ok', '已启用'];
}

export interface ServiceIndexEntry {
  id: string;
  name: string;
  subtitle: string;
  searchText?: string;
  readOnly?: boolean;
  enabled: boolean;
  status: [DotStatus, string];
}

export function ServiceCatalogList({
  kind,
  heading,
  entries,
  search,
  onSearchChange,
  loading,
  error,
  onRetry,
  categoryTabs,
  missingNotice,
  onDismissMissing,
  inlineToggleBusyId,
  toggleDisabled,
  onSelect,
  onEdit,
  onToggleEnabled,
  onAdd,
}: {
  kind: ServiceKind;
  heading: string;
  entries: ServiceIndexEntry[];
  search: string;
  onSearchChange: (next: string) => void;
  loading: boolean;
  error: string;
  onRetry: () => void;
  categoryTabs?: ReactNode;
  missingNotice?: string;
  onDismissMissing?: () => void;
  inlineToggleBusyId?: string | null;
  toggleDisabled?: boolean;
  onSelect: (id: string) => void;
  onEdit: (entry: ServiceIndexEntry) => void;
  onToggleEnabled: (id: string, nextEnabled: boolean) => void;
  onAdd: (anchor: HTMLElement, dropped?: File[]) => void;
}) {
  const filteredEntries = useMemo(() => filterServiceEntries(entries, search), [entries, search]);
  const showToolbarAdd = !loading && !error;
  const skillDrop = kind === 'skill' ? fileDropProps((files, target) => onAdd(target, files)) : {};
  return <div className="config-prose config-catalog-page" {...(kind === 'skill' ? skillDrop : {})}>
    <header className="config-sec-head config-catalog-head">
      <div className="config-catalog-title">
        <h2 tabIndex={-1}>{heading}</h2>
        {showToolbarAdd && entries.length > 0 && <span className="config-catalog-count">{entries.length} 项</span>}
      </div>
      <div className="config-catalog-head-actions">
        {kind === 'skill' && <OfficialSkillGuide/>}
        {showToolbarAdd && <Button className="config-catalog-add" variant="primary" icon="plus" size="sm"
          title={kind === 'skill' ? '选择或拖入 SKILL.md、技能文件夹' : undefined}
          onClick={event => onAdd(event.currentTarget)}>{serviceAction('添加', kind)}</Button>}
      </div>
    </header>
    {categoryTabs}
    {missingNotice && <div className="config-catalog-notice" role="alert">
      <StatusDot status="dirty" label={missingNotice}/>
      {onDismissMissing && <Button size="sm" variant="ghost" onClick={onDismissMissing}>知道了</Button>}
    </div>}
    {loading ? <div className="config-service-list" aria-busy="true">
      {Array.from({ length: 4 }, (_, index) => <div key={index} className="config-service-list-row config-skel" aria-hidden="true"><i/><i className="short"/></div>)}
    </div> : error ? <div className="config-catalog-empty" role="alert">
      <StatusDot status="error" label={T35(SERVICE_NAMES[kind], error)}/>
      <Button size="sm" onClick={onRetry}>{T35_RETRY}</Button>
    </div> : entries.length === 0 ? <div className="config-catalog-empty config-catalog-start">
      <div className="config-catalog-mark" aria-hidden="true"><Icon name={serviceIntro[kind][0]} size={32}/></div>
      <p>{T36.kind(SERVICE_NAMES[kind])}</p>
      <small>{serviceIntro[kind][1]}</small>
    </div> : <>
      <div className="config-catalog-filter">
        <SearchInput
          label={`搜索${SERVICE_NAMES[kind]}`}
          placeholder="搜索名称、协议、地址或默认模型"
          value={search}
          onChange={event => onSearchChange(event.target.value)}
          clear={{ label: '清除搜索', onClear: () => onSearchChange('') }}
        />
      </div>
      {filteredEntries.length === 0 ? <div className="config-catalog-empty">
        <p>没有匹配“{search.trim()}”的{SERVICE_NAMES[kind]}。</p>
        <Button size="sm" variant="ghost" onClick={() => onSearchChange('')}>清除筛选</Button>
      </div> : <div className="config-service-list" role="list" aria-label={`${SERVICE_NAMES[kind]}列表`}>
        {filteredEntries.map(entry => {
          const rowBusy = inlineToggleBusyId === entry.id;
          return <div key={entry.id} role="listitem" className="config-service-list-row" data-resource-id={entry.id} data-disabled={!entry.enabled || undefined}>
            <ControlButton className="config-service-row-main" onClick={() => onSelect(entry.id)}>
              <span className="config-service-row-copy">
                <strong title={entry.name}>{entry.name}</strong>
                <span className="config-service-row-sub" title={entry.subtitle}>{entry.subtitle}</span>
              </span>
              <span className="config-service-row-meta">
                <StatusDot status={entry.status[0]} label={entry.status[1]} bare faint={entry.status[0] === 'ok' || entry.status[0] === 'off'}/>
                <Icon name="chev-right" size={16}/>
              </span>
            </ControlButton>
            {!entry.readOnly && <IconButton icon="edit" label={'编辑' + entry.name} variant="ghost" disabled={toggleDisabled || rowBusy}
              onClick={() => onEdit(entry)}/>}
            <div className="config-service-row-switch">
              <Switch
                checked={entry.enabled}
                busy={rowBusy}
                disabled={toggleDisabled || (Boolean(inlineToggleBusyId) && !rowBusy)}
                label={ARIA.enableService(entry.name)}
                offLabel="已停用"
                hideValue
                className="config-service-switch-control"
                onCheckedChange={next => onToggleEnabled(entry.id, next)}
              />
            </div>
          </div>;
        })}
      </div>}
    </>}
  </div>;
}

export function ServiceDetailBar({
  kind,
  entries,
  selectedId,
  onBack,
  onSwitch,
}: {
  kind: ServiceKind;
  entries: ServiceIndexEntry[];
  selectedId: string;
  onBack: () => void;
  onSwitch: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const filtered = useMemo(() => filterServiceEntries(entries, query), [entries, query]);
  const current = entries.find(entry => entry.id === selectedId);

  useEffect(() => {
    if (!open) { setQuery(''); return; }
    requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return <div className="config-detail-bar">
    <ControlButton className="config-detail-back" onClick={onBack}>
      <Icon name="chev-left" size={14}/>
      <span>{ALL_SERVICES_LABEL[kind]}</span>
    </ControlButton>
    {entries.length > 1 && <div className="config-detail-switcher" ref={rootRef}>
      <ControlButton
        ref={triggerRef}
        className="config-detail-switch-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(previous => !previous)}
      >
        <span>切换服务</span>
        <Icon name="chev-down" size={14}/>
      </ControlButton>
      {open && <div className="config-detail-switch-menu" role="dialog" aria-label={`切换${SERVICE_NAMES[kind]}`}>
        <SearchInput
          ref={searchRef}
          label="筛选服务"
          placeholder="搜索名称或地址"
          value={query}
          onChange={event => setQuery(event.target.value)}
          clear={{ label: '清除搜索', onClear: () => setQuery('') }}
        />
        <div className="config-detail-switch-options" id={listId}
          onKeyDown={event => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.config-detail-switch-option')];
            if (!buttons.length) return;
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
            event.preventDefault();
            buttons[next]?.focus({ preventScroll: true });
          }}>
          {filtered.length === 0 ? <p className="config-detail-switch-empty">无匹配服务</p>
            : filtered.map(entry => <ControlButton
              key={entry.id}
              aria-current={entry.id === current?.id ? 'true' : undefined}
              data-resource-id={entry.id}
              className="config-detail-switch-option"
              onClick={() => {
                setOpen(false);
                if (entry.id !== selectedId) onSwitch(entry.id);
              }}
            >
              <span className="config-detail-switch-copy">
                <strong title={entry.name}>{entry.name}</strong>
                <small title={entry.subtitle}>{entry.subtitle}</small>
              </span>
              <StatusDot status={entry.status[0]} label={entry.status[1]} bare/>
            </ControlButton>)}
        </div>
      </div>}
    </div>}
  </div>;
}

export function ServiceHeading({ title, address, enabled, tested, onEdit }: { title: string; address: string; enabled: boolean; tested?: boolean | null; onEdit?: (anchor: HTMLElement) => void }) {
  const [status, label] = serviceStatus(enabled, tested);
  return <header className="config-sec-head config-service-head"><div className="config-service-line"><h2 tabIndex={-1} title={title}>{title}</h2><StatusDot status={status} label={label} bare faint/>{onEdit && <button type="button" className="config-service-edit" aria-label={ARIA.editItem(title)} onClick={event => onEdit(event.currentTarget)}><Icon name="edit" size={13}/>编辑服务</button>}<p title={address}>{address}</p></div></header>;
}

export function ServiceRow({ label, value, fullValue, keys = [], status = 'ok', statusText = '已保存', onOpen, children }: { label: string; value: string; fullValue?: string; keys?: string[]; status?: DotStatus; statusText?: string; onOpen?: (anchor: HTMLElement) => void; children?: ReactNode }) {
  return <div className={`config-sum${onOpen ? '' : ' ro'}${children ? ' config-switch-row' : ''}${fullValue !== undefined ? ' config-use-row' : ''}`} data-service-group={label} onClick={onOpen ? event => onOpen(event.currentTarget) : undefined}>
    <span className="config-sum-name"><strong>{label}</strong></span><span className="config-sum-val"><b title={fullValue || value}>{value}</b>{keys.filter(Boolean).length > 0 && <span className="config-sum-keys">{keys.filter(Boolean).map((key, index) => <span key={index} title={key}>{key}</span>)}</span>}</span>
    <span className="config-sum-end"><StatusDot status={status} label={statusText} bare={status === 'ok' || status === 'none' || status === 'follow'} faint={status === 'ok' || status === 'none' || status === 'follow'}/><span className="config-sum-slot"><span className="config-sum-slot-ghost" aria-hidden="true"><Icon name="chev-right" size={14}/></span>{onOpen ? <button type="button" className="config-sum-edit" aria-label={`编辑${label}`} onClick={event => { event.stopPropagation(); onOpen(event.currentTarget); }}><Icon name="chev-right" size={14}/></button> : children}</span></span>
  </div>;
}

export function ServiceManagementRow({ name, enabled, busy, disabled, onChange }: { name: string; enabled: boolean; busy: boolean; disabled?: boolean; onChange: (enabled: boolean) => void }) {
  const [pending, setPending] = useState<boolean | null>(null);
  useEffect(() => { if (!busy) setPending(null); }, [busy]);
  const checked = busy ? pending ?? enabled : enabled;
  return <ServiceRow label="管理" value={enabled ? '全局启用' : '全局停用'} status={enabled ? 'ok' : 'off'} statusText={enabled ? '已启用' : '已全局停用'}>
    <Switch checked={checked} busy={busy} disabled={disabled} label={ARIA.enableService(name)} offLabel="已停用" hideValue
      className="config-service-switch-control"
      onCheckedChange={next => { setPending(next); onChange(next); }}/>
  </ServiceRow>;
}

export function ServiceUseRow({ entries, loading, error }: { entries: string[]; loading?: boolean; error?: string }) {
  const full = entries.join('；');
  const short = entries.length > 3 ? `${entries.slice(0, 3).join('；')} …等 ${entries.length} 位` : full;
  return <ServiceRow label="占用" value={error ? '读取失败' : loading ? '正在读取…' : short || '无'} fullValue={full}
    status={error ? 'error' : entries.length ? 'ok' : 'none'} statusText={error ? error : loading ? '正在读取' : entries.length ? `${entries.length} 位角色在用` : '未被使用'}/>;
}

export function ServiceDeleteEntry({ id, kind, disabled, activeNames, blocker }: { id: string; kind: ServiceKind; disabled: boolean; activeNames: string[]; blocker?: string }) {
  const { open } = useSheet();
  const hint = activeNames.length > 0 ? T17(activeNames) : blocker;
  const hintId = `${id}-reason`;
  return <div className="config-danger-row"><Button variant="default" size="sm" className="config-danger-outline" disabled={disabled || activeNames.length > 0} aria-describedby={hint ? hintId : undefined}
    onClick={event => open({ id, title: T31.service.title(SERVICE_NAMES[kind]), shape: 'confirm', anchor: event.currentTarget.closest<HTMLElement>('.config-danger-row'), focusReturn: event.currentTarget })}>{serviceAction('删除', kind)}…</Button>
    {hint && <span id={hintId} className="config-inline-hint" title={hint}>{hint}</span>}
  </div>;
}

export function serviceProbeNotice(notice: ProbeNotice | null, count: number): ProbeNotice | null {
  if (!notice) return null;
  const reason = notice.text.replace(/^(读取失败|测试失败|连接失败)[：:]\s*/, '');
  if (notice.role === 'alert') {
    if (reason === notice.text) return notice;
    return { ...notice, text: notice.source === 'list' ? T16.readFail(reason) : T16.testFail(reason) };
  }
  if (notice.source === 'list') return { ...notice, text: count ? T16.readOk(count) : '服务没有提供模型列表，可以手动输入模型名称。' };
  return { ...notice, text: `✓ ${notice.text}` };
}

export function ServiceProbeAction({ busy = false, disabled, notice, onClick }: {
  busy?: boolean; disabled?: boolean; notice?: ProbeFeedbackNotice | null; onClick: () => void;
}) {
  return <div className="config-service-probe-action"><Button size="sm" busy={busy} disabled={disabled} onClick={onClick}>{busy ? T16.testing : '测试连接'}</Button>
    <ProbeFeedback busy={busy} notice={notice}/>
  </div>;
}

export function ServiceDeleteSheet({ id, active = true, name, occupied, voiceCopies = [], busy, disabled, error, onRemove }: {
  id: string; active?: boolean; name: string; occupied: string[]; voiceCopies?: string[]; busy: boolean; disabled?: boolean; error?: string; onRemove: () => void;
}) {
  const sheet = useSheet();
  const owned = active && sheet.sheet?.id === id;
  useEffect(() => { if (owned) sheet.setBusy(busy); }, [owned, busy, sheet.setBusy]);
  return <Sheet idPrefix={id} enabled={active} footer={<div className="config-sheet-actions config-service-delete-actions"><span className="config-sheet-spacer"/>
    <Button variant="ghost" data-sheet-focus disabled={busy} onClick={() => sheet.requestClose()}>{T31.cancel}</Button>
    <Button variant="danger" busy={busy} disabled={disabled} onClick={onRemove}>{busy ? T29.deleting : error ? T29.retry(T31.delete) : T31.delete}</Button>
  </div>}>
    <p className="config-service-delete-ask">{T31.service.ask(name)}</p>
    <p className="config-muted">{occupied.length ? T31.service.inUse(occupied.join('；')) : T31.service.unused}</p>
    {voiceCopies.length > 0 && <p className="config-muted">{T31.service.voiceCopies(voiceCopies.join('、'), voiceCopies.length)}</p>}
    {error && <p className="config-sheet-error" role="alert">{error}</p>}
  </Sheet>;
}

export function serviceMaintenanceOf(error: unknown): { paused: string[]; unconfirmed: string[] } {
  if (!(error instanceof ApiError) || typeof error.details !== 'object' || !error.details) return { paused: [], unconfirmed: [] };
  const details = error.details as { pausedRoleIds?: unknown; maintenance?: { pausedRoleIds?: unknown }; roles?: Array<{ roleId: string }> };
  const ids = details.maintenance?.pausedRoleIds ?? details.pausedRoleIds;
  return {
    paused: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
    unconfirmed: error.code === 'ROLES_NOT_STOPPED' && Array.isArray(details.roles) ? details.roles.map(role => role.roleId) : [],
  };
}

export function serviceWriteFailure(error: unknown, verb: string, reason: string, label: (id: string) => string): string {
  const { paused, unconfirmed } = serviceMaintenanceOf(error);
  if (unconfirmed.length) return T32.pauseFail(unconfirmed.map(label));
  return paused.length ? T32.saveFailPaused(verb, reason, paused.map(label)) : T32.saveFail(verb, reason);
}

export function ServiceSheetActions({ count, creating, busy, invalid, blockedReason, error, pauseNames = [], onSubmit, onInvalidSubmit }: {
  count: number; creating?: boolean; busy: boolean; invalid?: string | boolean; blockedReason?: string; error?: string; pauseNames?: string[]; onSubmit: () => void;
  /** DL-205：传入后，字段不完整时纸笺仍可提交，由调用方就地标错并聚焦首错。 */
  onInvalidSubmit?: () => void;
}) {
  const { requestClose } = useSheet();
  const write = useWrite();
  const reasonId = useId();
  const waiting = pauseNames.length > 0;
  const pausing = busy && waiting && write.phase === 'pause';
  const invalidField = Boolean(invalid);
  // 新建表单允许在完全空白时提交，以便标出必填项。
  const allowEmpty = !!creating && !!onInvalidSubmit;
  const canSubmitInvalid = invalidField && !!onInvalidSubmit;
  const blocked = write.busy || write.resuming || (invalidField && !canSubmitInvalid) || !!blockedReason || (count === 0 && !allowEmpty);
  const showCount = !creating && count > 0 && !invalidField && !busy && !error;
  const showBlockedReason = !busy && !error && !invalidField && count > 0 && !!blockedReason;
  const submit = () => {
    if (invalidField && onInvalidSubmit) { onInvalidSubmit(); return; }
    onSubmit();
  };
  const label = busy ? pausing ? T29.pausing : T29.saving : error ? T29.retry(creating ? '添加' : '保存') : creating ? T29.add : waiting ? '暂停并保存' : '保存';
  return <div className="config-sheet-actions config-service-actions">
    <div className="config-service-action-status">
      {error ? <span className="config-sheet-error" role="alert">{error}</span> : busy ? pausing ? T29.pausingRoles(pauseNames) : null
        : canSubmitInvalid ? FORM_INVALID_HINT
          : typeof invalid === 'string' && invalid && count ? invalid
            : showBlockedReason ? <span id={reasonId}>{blockedReason}</span> : count ? creating ? T8.filled(count) : T8.dirty(count) : null}
    </div>
    {!busy && !error && waiting && <span className="config-service-action-dep" title={pauseNames.join('、')}>{T13(pauseNames)}</span>}
    <Button variant="ghost" className="config-sheet-cancel" disabled={busy} onClick={() => requestClose()}>取消</Button>
    <Button variant="primary" className="config-save-btn" data-on={count > 0 && !(invalidField && !canSubmitInvalid) && !blockedReason || undefined} busy={busy} disabled={blocked} onClick={submit} aria-describedby={showBlockedReason ? reasonId : undefined}
      aria-label={!busy && !error ? creating ? invalidField ? ARIA.addNeedRequired : undefined : count === 0 ? ARIA.saveIdle : invalidField ? ARIA.saveInvalid : waiting ? T29.pauseAndSave(count) : ARIA.saveCount(count) : undefined}>{label}{!creating && <span className="config-save-n" data-count-hidden={!showCount || undefined} aria-hidden="true">{showCount ? ` ${count}` : ''}</span>}</Button>
  </div>;
}

export function ServiceSheet({ id, active, dirty, count, busy, onDiscard, footer, children }: { id: string; active: boolean; dirty?: boolean; count?: number; busy: boolean; onDiscard: () => void; footer: ReactNode; children: (group?: string) => ReactNode }) {
  const changes = count ?? (dirty ? 1 : 0);
  return <SheetHost id={id} active={active} state={{ dirty: changes > 0, count: changes, busy, discard: onDiscard }} footer={footer}>{group => <div className="config-service-form">{children(group)}</div>}</SheetHost>;
}

export function useServiceSheetExit(id: string, onExit: () => void) {
  const { sheet } = useSheet();
  const wasOpen = useRef(false);
  const exit = useRef(onExit);
  exit.current = onExit;
  const open = sheet?.id === id;
  useEffect(() => {
    if (wasOpen.current && !open) exit.current();
    wasOpen.current = open;
  }, [open]);
}
