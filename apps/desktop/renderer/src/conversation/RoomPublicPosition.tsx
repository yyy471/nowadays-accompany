import { useState } from 'react';
import { Button, Field, Input, Select } from '../ui';
import type { PublicPosition, Seat } from './room-sync';

const fields = [
  ['publicRole', '公开身份', 48, '旅行领队，负责安排行程'],
  ['publicInterest', '关注的事', 36, '想在日落前赶到海边'],
  ['visibleStyle', '公开风格', 36, '习惯先问清细节再表态'],
] as const;

type Draft = { roleId: string; initial: Partial<PublicPosition>; value: Partial<PublicPosition> };

export function positionChanged(a: Partial<PublicPosition>, b: Partial<PublicPosition>) {
  return fields.some(([key]) => (a[key] ?? '').trim() !== (b[key] ?? '').trim());
}

export type PositionRequest = PublicPosition & { roleId: string; idempotencyKey: string; expectedVersion: number };
export function RoomPublicPosition({ seats, version, disabled, save, onSaving }: {
  seats: Seat[]; version: number; disabled: boolean;
  save: (request: PositionRequest) => Promise<void>; onSaving: (value: boolean) => void;
}) {
  const [selected, select] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const seat = seats.find(s => s.roleId === selected) ?? seats[0];
  if (!seat) return null;
  const current = seat.publicPosition ?? {};
  const active = draft?.roleId === seat.roleId ? draft : undefined;
  const value = active?.value ?? current;
  const dirty = positionChanged(value, current);
  // 其他房间事件可以刷新版本，但不能让旧草稿静默覆盖另一处刚改的定位。
  const conflict = dirty && !!active && positionChanged(active.initial, current);
  const invalid = fields.some(([key, , max]) => Array.from(value[key] ?? '').length > max || /[\p{Cc}\[\]{}<>]/u.test(value[key] ?? ''));
  async function submit() {
    if (!seat || !dirty || disabled || invalid || conflict) return;
    onSaving(true);
    setError('');
    try {
      await save({ roleId: seat.roleId, idempotencyKey: crypto.randomUUID(), expectedVersion: version,
        publicRole: value.publicRole?.trim() ?? '', publicInterest: value.publicInterest?.trim() ?? '',
        visibleStyle: value.visibleStyle?.trim() ?? '' });
      setDraft(undefined);
      setNotice(seat.name + '的公开定位已保存。');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '保存失败，请重试。'); }
    finally { onSaving(false); }
  }
  return <details className="room-position">
    <summary>成员公开定位</summary>
    <div>
      <p>群聊导演会参考这些信息来选择谁接话。只写可以公开的内容，留空可恢复默认。</p>
      <Field label="成员"><Select aria-label="公开定位的成员" value={seat.roleId} disabled={disabled || dirty}
        onChange={event => { select(event.target.value); setDraft(undefined); setError(''); setNotice(''); }}>
        {seats.map(s => <option key={s.roleId} value={s.roleId}>{s.name}</option>)}
      </Select></Field>
      {fields.map(([key, label, max, placeholder]) => <Field key={key} label={label + '（最多' + max + '字）'}>
        <Input aria-label={label} value={value[key] ?? ''} placeholder={placeholder} disabled={disabled}
          onChange={event => {
            const next = { ...value, [key]: event.target.value };
            setDraft(positionChanged(next, current)
              ? { roleId: seat.roleId, initial: active?.initial ?? current, value: next } : undefined);
            setNotice('');
            setError('');
          }}/>
      </Field>)}
      {conflict && <small role="alert">该成员的定位已在别处更新。请取消修改，核对新内容后再编辑。</small>}
      {invalid && <small role="alert">请核对字数，并去掉方括号、花括号和尖括号。</small>}
      <div className="room-management">
        <Button size="sm" variant="primary" disabled={disabled || !dirty || invalid || conflict} onClick={() => void submit()}>保存公开定位</Button>
        {dirty && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => { setDraft(undefined); setError(''); }}>取消修改</Button>}
      </div>
      {notice && <small role="status">{notice}</small>}
      {error && <small role="alert">{error}</small>}
    </div>
  </details>;
}
