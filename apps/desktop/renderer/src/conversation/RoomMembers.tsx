import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { BustPicture } from '../components/BustPortrait';
import { modelSetup, type OnboardingBinding, type OnboardingResource } from '../components/home/onboarding-steps';
import { useRoleFaces } from '../components/use-role-faces';
import type { RoleListItem } from '../types';
import { Checkbox, Icon, Modal, useConfirm } from '../ui';
import { roomChannelLabels, seatPresent } from './room-performance';
import type { RoomChannel, Snapshot } from './room-sync';

function useRoomRoles(roles: RoleListItem[]) {
  const available = roles.filter(role => role.status === 'ready');
  const unavailable = roles.filter(role => role.status !== 'ready');
  const faces = useRoleFaces(available.map(role => role.roleId), true);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    if (!roles.some(role => role.status === 'ready')) return;
    const resources = api<{ items: OnboardingResource[] }>('/v1/resources', { signal });
    void Promise.all(roles.filter(role => role.status === 'ready').map(async role => {
      const path = '/v1/roles/' + encodeURIComponent(role.roleId);
      try {
        const [models, bindings, activity] = await Promise.all([resources,
          api<{ items: OnboardingBinding[] }>(path + '/bindings', { signal }),
          api<{ activity: { state: string } }>(path + '/activity', { signal })]);
        const setup = modelSetup(models.items, bindings.items);
        const reason = setup.disabledServiceId ? '模型服务已停用' : !setup.hasChatBinding ? '未设置对话模型'
          : activity.activity.state === 'stopped' ? '已停止活动' : activity.activity.state === 'stopping' ? '正在收尾' : '';
        return [role.roleId, reason];
      } catch { return [role.roleId, '状态未知']; }
    })).then(entries => { if (!signal.aborted) setReasons(Object.fromEntries(entries)); });
    return () => request.abort();
  }, [roles]);
  return { available, unavailable, faces, reasons };
}

function MemberFace({ url }: { url?: string }) {
  return url ? <BustPicture className="room-member-face" src={url} mode="head"/>
    : <span className="room-member-face" aria-hidden="true"><Icon name="person" size={18}/></span>;
}

export function RoomMembers({ roles, checked, onChange, disabled = false }: {
  roles: RoleListItem[];
  disabled?: boolean;
  checked: (id: string) => boolean;
  onChange: (id: string, selected: boolean) => void;
}) {
  const { available, unavailable, faces, reasons } = useRoomRoles(roles);
  if (!roles.length) return <p>还没有可以加入房间的角色。</p>;
  return <div className="room-members">
    {available.map(role => <label key={role.roleId}>
      <MemberFace url={faces[role.roleId]?.url}/>
      <span>{role.displayName}{reasons[role.roleId] && <small>{reasons[role.roleId]}</small>}</span>
      <Checkbox checked={checked(role.roleId)} disabled={disabled} onChange={event => onChange(role.roleId, event.target.checked)}/>
    </label>)}
    {unavailable.map(role => <small key={role.roleId}>{role.displayName} · {role.initError ? '初始化失败' : '正在准备'}</small>)}
  </div>;
}

const channels = ['scene', 'phone'] as const;

export function RoomPresence({ room, roles, channel, locked, save, close }: {
  room: Snapshot; roles: RoleListItem[]; channel: RoomChannel; locked: boolean;
  save: (body: { idempotencyKey: string; roleId: string; channel: RoomChannel; present: boolean }) => Promise<void>;
  close: () => void;
}) {
  const confirm = useConfirm();
  const { available, unavailable, faces, reasons } = useRoomRoles(roles);
  const [open, setOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const seats = new Map(room.seats.map(seat => [seat.roleId, seat]));
  const grants = Object.values(room.memoryCounts ?? {}).some(count => count > 0);
  async function toggle(roleId: string, column: RoomChannel, present: boolean) {
    if (busy.current || locked || !open) return;
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      // 只有首次邀请会扩大房间授权范围。既有成员暂离、返回或仅参加一边都不会改变范围。
      if (present && !seats.has(roleId) && grants && !await confirm({
        title: '邀请新成员并清空单聊授权？',
        description: '新成员加入会让全群之前选中的单聊记忆失效。已经在群里说过的内容仍会保留。',
        confirmLabel: '邀请并清空授权', cancelLabel: '取消',
      })) return;
      await save({ idempotencyKey: crypto.randomUUID(), channel: column, roleId, present });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '未能更新名单，请重试。');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  return <Modal open={open} title="房间成员" onClose={() => setOpen(false)} closeDisabled={saving} onExited={close}>
    <div className="room-presence room-modal-content">
      <p>只约几个人见面时，改「同场对话」这一栏就好。没到场的人看不到新的现场对话。</p>
      <div className="room-presence-list">
        <table aria-label="成员参与范围" aria-busy={saving}>
          <thead><tr>
            <th scope="col">角色</th>
            {channels.map(column => <th scope="col" key={column} aria-current={column === channel}>
              {roomChannelLabels[column]} · {room.seats.filter(seat => seatPresent(seat, column)).length}
            </th>)}
          </tr></thead>
          <tbody>{[...available, ...unavailable].map(role => {
            const seat = seats.get(role.roleId);
            const ready = role.status === 'ready';
            const status = !ready ? role.initError ? '初始化失败' : '正在准备'
              : reasons[role.roleId] || (seat && !seat.available ? '暂不可用' : '');
            const note = [!seat ? '未邀请' : !seat.present ? '暂离' : '', status].filter(Boolean).join(' · ');
            return <tr key={role.roleId}>
              <th scope="row"><div><MemberFace url={faces[role.roleId]?.url}/>
                <span>{role.displayName}{note && <small>{note}</small>}</span>
              </div></th>
              {channels.map(column => {
                const checked = !!seat && seatPresent(seat, column);
                return <td key={column}><label>
                  <Checkbox checked={checked} aria-label={role.displayName + ' · ' + roomChannelLabels[column]}
                    disabled={locked || (!ready && !checked)} aria-disabled={saving || undefined}
                    onChange={event => void toggle(role.roleId, column, event.target.checked)}/>
                </label></td>;
              })}
            </tr>;
          })}</tbody>
        </table>
      </div>
      {error ? <small role="alert">{error}</small> : <small role="status">{locked ? '正在安排发言，结束后可调整名单。'
        : saving ? '正在更新名单…' : '调整立即生效。两边都取消勾选，成员就会暂离房间。'}</small>}
    </div>
  </Modal>;
}
