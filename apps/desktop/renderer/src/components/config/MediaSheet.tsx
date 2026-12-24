import { useEffect, useRef, type ReactNode } from 'react';
import { Button, ControlButton, Icon, StatusDot } from '../../ui';
import { Sheet } from './sheet/Sheet';
import { useSheet } from './sheet/sheet-context';
import { useWrite } from './write-runner';
import { ARIA, T8, T29, T35, T35_RETRY } from './config-texts';
import { rowDotVisible } from './summary';
import type { ConfigDraftState } from '../config-draft';

type Status = 'ok' | 'off' | 'error' | 'dirty' | 'none';
export type MediaSummaryStatus = { status: Status; label: string; imageMode?: 'text2img' | 'img2img' };

/** 生图／语音共用摘要及纸笺：字段和真实写入仍由各面板持有。 */
export function MediaRow({ id, label, value, keys, status, statusText }: {
  id: string; label: string; value: string; keys: Array<{ label: string; value: string; group: string }>;
  status: Status; statusText: string;
}) {
  const { open } = useSheet();
  const show = (group?: string, anchor?: HTMLElement) => open({ id: `media:${id}`, title: group ? `${label} · ${group}` : `编辑${label}`, shape: group ? 'compact' : 'full', group, anchor: anchor?.closest<HTMLElement>('.config-sum') ?? anchor, focusReturn: anchor?.matches('button') ? anchor : anchor?.querySelector<HTMLElement>('.config-sum-edit') });
  const empty = statusText === '未设置';
  return <div className="config-sum" data-edit={`media:${id}`}
    onClick={event => show(undefined, event.currentTarget)}>
    <span className="config-sum-name"><Icon name={id === 'voice' ? 'speaker' : 'image'} size={20}/><strong>{label}</strong></span>
    <span className="config-sum-val"><b><button type="button" className="config-chip-v" onClick={event => { event.stopPropagation(); show(empty ? undefined : '服务', event.currentTarget); }} onKeyDown={event => event.stopPropagation()}>{empty ? id === 'voice' ? '朗读角色台词' : '生成对话过场图' : value}</button></b>
      {keys.length > 0 && <span className="config-sum-keys">{keys.map(key => <button type="button" className="config-chip-k" key={key.label} onKeyDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); show(key.group, event.currentTarget); }}>{key.value}</button>)}</span>}
    </span>
    <span className="config-sum-end"><StatusDot status={status} label={statusText} bare={empty || !rowDotVisible(status)} faint={empty || !rowDotVisible(status)}/><Button className="config-sum-edit" size="sm" variant="ghost" icon="edit" onKeyDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); show(undefined, event.currentTarget); }} aria-label={`编辑${label}`}>编辑</Button></span>
  </div>;
}

export function MediaStateRow({ label, loading, error, onRetry }: { label: string; loading: boolean; error: string; onRetry: () => void }) {
  if (!loading) return <div className="config-load-err" role="alert"><StatusDot status="error" label={T35(label, error)}/><Button size="sm" onClick={onRetry}>{T35_RETRY}</Button></div>;
  return <div className="config-sum config-skel" aria-busy="true" aria-label={label}><span className="config-sum-name"><i/></span><span className="config-sum-val"><i/><i className="short"/></span></div>;
}

/** 无可用服务时只显示下一步，区分首次添加、服务停用和删除。 */
export function MediaServiceStart({ kind, services, missing, onOpen }: {
  kind: '生图' | '语音'; services: { serviceId: string; name: string }[]; missing: boolean;
  onOpen?: (target?: { serviceId?: string; createNew?: boolean }) => void;
}) {
  return <>
    <p className="config-sheet-note">
      {missing ? '原服务已删除。' : services.length ? '服务已停用。' : ''}
      {kind === '生图' ? '用来生成对话过场图。' : '用来朗读角色台词。'}
    </p>
    {services.map(service => <Button variant="ghost" size="sm" key={service.serviceId}
      onClick={() => onOpen?.({ serviceId: service.serviceId })}>去启用「{service.name}」</Button>)}
    <Button size="sm" icon="plus" disabled={!onOpen} onClick={() => onOpen?.({ createNew: true })}>添加{kind}服务</Button>
  </>;
}

export function MediaGroup({ title, group, children }: { title: string; group?: string; children: ReactNode }) {
  return <div className="config-grp" data-config-group={title} data-sheet-group={group === title || undefined} hidden={Boolean(group && group !== title)}>
    <div className="config-grp-label"><b>{title}</b></div><div className="config-grp-fields">{children}</div>
  </div>;
}

export function SheetHost({ id, active, state, children, footer }: { id: string; active: boolean; state: ConfigDraftState; children: (group?: string) => ReactNode; footer: ReactNode }) {
  const { sheet, setDirty, setBusy, discardToken, closedSaved } = useSheet();
  const owned = active && sheet?.id === id;
  const lastGroup = useRef<string | undefined>(undefined);
  const ownsDiscard = useRef(false);
  const latestState = useRef(state);
  latestState.current = state;
  if (owned) { lastGroup.current = sheet?.group; ownsDiscard.current = true; }
  else if (sheet) ownsDiscard.current = false;
  useEffect(() => { if (owned) { setDirty(state.dirty, state.count ?? (state.dirty ? 1 : 0)); setBusy(state.busy); } }, [owned, sheet?.shape, sheet?.group, state.dirty, state.count, state.busy, setDirty, setBusy]);
  useEffect(() => {
    if (!discardToken || !ownsDiscard.current) return;
    ownsDiscard.current = false;
    if (!closedSaved) latestState.current.discard();
  }, [discardToken, closedSaved]);
  return <Sheet idPrefix={id} enabled={active} footer={footer}><div className="config-sheet-groups">{children(lastGroup.current)}</div></Sheet>;
}

export function MediaSheet({ id, active, state, children, footer }: { id: string; active: boolean; state: ConfigDraftState; children: (group?: string) => ReactNode; footer: ReactNode }) {
  return <SheetHost id={`media:${id}`} active={active} state={state} footer={footer}>{children}</SheetHost>;
}

/** DL-205 底栏只给一条通用汇总，具体原因由各字段就地显示。 */
export const FORM_INVALID_HINT = '有内容错误或遗漏';

export function RoleSaveActions({ count, pause, busy, saveLabel, allowDefaults = false, invalid = false, error, onSave, onCancel, onInvalidSubmit }: {
  saveLabel?: string; allowDefaults?: boolean;
  count: number; pause: boolean; busy: boolean; invalid?: boolean; error?: string; onSave: () => void;
  onCancel?: () => void;
  /** 传入后，有改动但校验失败时保存仍可点击，交由调用方就地标错并聚焦首错。 */
  onInvalidSubmit?: () => void;
}) {
  const { requestClose } = useSheet();
  const write = useWrite();
  const enabled = (count > 0 || allowDefaults) && (!invalid || Boolean(onInvalidSubmit));
  const pausing = busy && pause && write.phase === 'pause';
  const status = busy ? pausing ? T29.pausing : T29.saving : error ? T29.retry('保存') : pause && (count > 0 || allowDefaults) ? '暂停并保存' : saveLabel ?? '保存';
  const submit = () => {
    if (invalid && onInvalidSubmit) { onInvalidSubmit(); return; }
    onSave();
  };
  return <div className="config-sheet-actions config-role-save-actions">
    <div className="config-sheet-spacer" role={error ? 'alert' : undefined}>{error || (pausing ? write.pauseNotice || status : busy ? status : count > 0 ? invalid && onInvalidSubmit ? FORM_INVALID_HINT : T8.dirty(count) : '')}</div>
    <button className="config-sheet-cancel" type="button" disabled={busy || write.busy} onClick={onCancel ?? (() => requestClose())}>取消</button>
    <ControlButton className="config-save-btn" type="button" data-on={enabled || undefined} busy={busy} disabled={!enabled || write.busy || write.resuming} onClick={submit}
      aria-label={busy || error ? undefined : saveLabel && !pause && enabled ? saveLabel : allowDefaults && enabled ? status : count === 0 ? ARIA.saveIdle : invalid ? ARIA.saveInvalid : pause ? T29.pauseAndSave(count) : ARIA.saveCount(count)}>
      {busy && <span className="spinner" aria-hidden="true"/>}{status}{!saveLabel && count > 0 && <span className="config-save-n" data-count-hidden={busy || undefined} aria-hidden="true">{!busy && !error && enabled ? count : ''}</span>}
    </ControlButton>
  </div>;
}
