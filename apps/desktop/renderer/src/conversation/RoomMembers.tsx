import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { RoomPublicPosition, type PositionRequest } from './RoomPublicPosition';
import { RoomFace } from './RoomDirectory';
import { modelSetup, type OnboardingBinding, type OnboardingResource } from '../components/home/onboarding-steps';
import { useRoleFaces } from '../components/use-role-faces';
import { appearanceAssetUrl, type RoleListItem } from '../types';
import { Checkbox, IconButton, Modal } from '../ui';
import { roomChannelLabels, roomZone, seatPresent } from './room-performance';
import type { RoomChannel, Snapshot } from './room-sync';

function useRoomRoles(roles: RoleListItem[], room?: Snapshot) {
  const available = roles.filter(role => role.status === 'ready');
  const unavailable = roles.filter(role => role.status !== 'ready');
  const seated = new Set(room?.seats.filter(seat => seat.homeAssetId || seat.assetId).map(seat => seat.roleId));
  const faces = useRoleFaces(available.map(role => role.roleId).filter(id => !seated.has(id)), true, true);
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
      <RoomFace url={faces[role.roleId]?.url}/>
      <span>{role.displayName}{reasons[role.roleId] && <small>{reasons[role.roleId]}</small>}</span>
      <Checkbox checked={checked(role.roleId)} disabled={disabled} onChange={event => onChange(role.roleId, event.target.checked)}/>
    </label>)}
    {unavailable.map(role => <small key={role.roleId}>{role.displayName} · {role.initError ? '初始化失败' : '正在准备'}</small>)}
  </div>;
}

const channels = ['scene', 'phone'] as const;

export function RoomPresence({ room, roles, channel, locked, save, savePosition, close, onDirect }: {
  room: Snapshot; roles: RoleListItem[]; channel: RoomChannel; locked: boolean;
  savePosition: (request: PositionRequest) => Promise<void>;
  save: (body: { idempotencyKey: string; roleId: string; channel: RoomChannel; present: boolean }) => Promise<void>;
  close: () => void;
  onDirect: (roleId: string) => void;
}) {
  const { available, unavailable, faces, reasons } = useRoomRoles(roles, room);
  const [open, setOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const seats = new Map(room.seats.map(seat => [seat.roleId, seat]));
  async function toggle(roleId: string, column: RoomChannel, present: boolean) {
    if (busy.current || locked || !open) return;
    busy.current = true;
    setSaving(true);
    setError('');
    try {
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
      <p>两栏分别控制现场和手机参与。{room.audiences?.scene.zoneLabel && '当前区域为' + room.audiences.scene.zoneLabel + '。'}其他区域的成员可能听不到这里的对话。</p>
      <div className="room-presence-list">
        <table aria-label="成员参与范围" aria-busy={saving}>
          <thead><tr>
            <th scope="col">角色</th>
            {channels.map(column => <th scope="col" key={column} aria-current={column === channel}>
              {roomChannelLabels[column]} · {room.audiences?.[column].listenerIds.length ?? room.seats.filter(seat => seatPresent(seat, column)).length} 位听众
            </th>)}
          </tr></thead>
          <tbody>{[...available, ...unavailable].map(role => {
            const seat = seats.get(role.roleId);
            const ready = role.status === 'ready';
            const status = !ready ? role.initError ? '初始化失败' : '正在准备'
              : reasons[role.roleId] || (seat && !seat.available ? '暂不可用' : '');
            const zone = seat?.sceneJoined && roomZone(room, seat.roleId);
            const audience = room.audiences?.[channel];
            const listening = audience?.listenerIds.includes(role.roleId) && !audience.speakableIds.includes(role.roleId);
            const note = [!seat ? '未邀请' : !seat.present ? '暂离' : '', zone && (seat?.scenePresent ? zone : zone + ' · 听不到本区'),
              listening && '仅旁听', status].filter(Boolean).join(' · ');
            const asset = seat?.homeAssetId ?? seat?.assetId;
            return <tr key={role.roleId}>
              <th scope="row"><div><RoomFace name={role.displayName} url={asset ? appearanceAssetUrl(role.roleId, asset) : faces[role.roleId]?.url}/>
                <span>{role.displayName}{note && <small>{note}</small>}</span>
                {ready && seat && <IconButton icon="messages" variant="ghost" label={'和' + role.displayName + '单聊'}
                  disabled={saving} onClick={() => onDirect(role.roleId)}/>}
              </div></th>
              {channels.map(column => {
                const checked = !!seat && (column === 'scene' ? seat.sceneJoined ?? seatPresent(seat, column) : seatPresent(seat, column));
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
      <RoomPublicPosition seats={room.seats} version={room.version} disabled={saving || locked} save={savePosition} onSaving={setSaving}/>
      {error ? <small role="alert">{error}</small> : <small role="status">{locked ? '正在安排发言，结束后可调整名单。'
        : saving ? '正在更新名单…' : '调整立即生效。两边都取消勾选，成员就会暂离房间。'}</small>}
    </div>
  </Modal>;
}
