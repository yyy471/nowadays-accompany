import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Checkbox, Disclosure, Field, Input, SearchInput, Select, StatusDot, Switch, copyText, useConfirm, type ConfirmOptions } from '../../ui';
import { MobileLiveSettings, callGrant, liveConfirmation, type LiveChange, type LiveStatus } from './MobileLiveSettings';
import { MobileRemoteSettings, remoteNotice, type RemoteChange, type RemoteStatus } from './MobileRemoteSettings';
import { distinguishRoles } from './role-labels';
import { useWrite } from './write-runner';
import './mobile-devices.css';

type Grant = { roleIds: string[]; includeHistory: boolean; allowMessages?: boolean; allowImages?: boolean; allowCalls?: boolean };
type RoleGrant = { roleId: string; chatId?: string;
  rp?: { crossDeviceAllowed: boolean; enabled?: boolean; roomApproval?: boolean; policyVersion?: number }; title?: string; includeHistory: boolean; allowMessages: boolean; canImage?: boolean; canCall?: boolean };
type Room = { roomId: string; title: string; memberCount: number; memberNames?: string[] };
type RoomOptions = { roomId: string; canSend: boolean; canNominate: boolean; canContinue: boolean };
type RoomPreview = RoomOptions & { title: string; memberNames?: string[] };
type RoomGrant = RoomPreview & { includeHistory: boolean };
type Preview = Grant & { rooms?: RoomPreview[] };
type MobileDevice = Grant & {
  deviceId: string; scopeVersion?: number; pairedAt: string; lastContactAt?: number; roleGrants?: RoleGrant[]; roomGrants?: RoomGrant[];
  awaitingFirstSession?: boolean; claimExpiresAt?: number; rotatedAt?: string;
};
type MobileLink = { uri: string; expiresAt: number };
type Invitation = Preview & MobileLink & { hostName?: string; ticketId?: string };
type RotationCode = MobileLink & { ticketId: string };
type Rotation = { deviceId: string; rotatedAt?: string; code?: RotationCode; notice?: string };
type MobileStatus = {
  enabled: boolean;
  running: boolean;
  hostName?: string;
  ticketId?: string;
  rotationTicketId?: string;
  address: string;
  port: number;
  addresses: { name: string; address: string }[];
  roles: { roleId: string; name: string; originalName?: string }[];
  rooms?: Room[];
  live?: LiveStatus;
  remote?: RemoteStatus;
  device?: MobileDevice;
  pending?: Preview & { requestId: string; code: string; expiresAt: number };
  error?: string;
};
type UpdateScope = { deviceId: string; expectedScopeVersion: number; includeHistory: boolean };
type GrantUpdate =
  | { action: 'update-role'; body: UpdateScope & { roleId: string; allowImages: boolean } }
  | { action: 'update-room'; body: UpdateScope & RoomOptions };
type Change =
  | GrantUpdate
  | { action: 'update-cognition'; body: { deviceId: string; chatId: string; expectedScopeVersion: number;
      expectedPolicyVersion: number; enabled: boolean; sources: string[]; destinations: string[]; categories: string[] } }
  | LiveChange
  | RemoteChange
  | { action: 'config'; body: { enabled: boolean; address: string; port: number } }
  | { action: 'pair'; body: Grant & { rooms?: RoomOptions[] } }
  | { action: 'rotate'; body: { deviceId: string } }
  | { action: 'rotate-cancel'; body: { deviceId: string; ticketId: string } }
  | { action: 'decide'; body: { requestId: string; approved: boolean } }
  | { action: 'revoke'; body: { deviceId: string } }
  | { action: 'add-role'; body: { deviceId: string; roleId: string; includeHistory: boolean; allowImages?: boolean; allowCalls?: boolean } }
  | { action: 'voice-grant'; body: { deviceId: string; roleId: string; allowCalls: boolean } }
  | { action: 'remove-role'; body: { deviceId: string; roleId: string } }
  | { action: 'add-room'; body: RoomOptions & { deviceId: string; includeHistory: boolean } }
  | { action: 'remove-room'; body: { deviceId: string; roomId: string } }
  | { action: 'cancel'; body: Record<string, never> };
type Actions = { blocked: boolean; busy?: Change['action']; submit: (change: Change) => void | Promise<boolean | void> };
const endpoint = '/v1/mobile';
const maxRoles = 20;
const maxRooms = 20;
const roomActions = [
  { key: 'canSend', name: 'mobile-room-send', label: '发消息' },
  { key: 'canNominate', name: 'mobile-room-nominate', label: '点名' },
  { key: 'canContinue', name: 'mobile-room-continue', label: '继续接话' },
] as const;
const roomBoundary = '群聊授权不包含成员单聊。手机只能查看获准的群消息，不能查看现场对话。';

function PhoneMembers({ room }: { room?: Pick<Room, 'memberNames'> }) {
  return <span className="nd-usage-caption">{room?.memberNames?.length
    ? '手机群成员 · ' + room.memberNames.join('、') : '当前手机群成员名单不可用，请刷新后核对。'}</span>;
}
const roomCost = '发消息、点名或继续接话可能调用模型并产生费用。';
const photoGrant = '手机可查看授权短信中的用户图片，发送的新图片会交给电脑配置的模型处理。';

export function mobileEndpointReady(addresses: MobileStatus['addresses'], address: string, port: string) {
  return !!address && addresses.some(item => item.address === address)
    && /^\d{4,5}$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535;
}

export function HostSettings({ status, blocked, busy, submit, refresh }: Actions & { status: MobileStatus; refresh: () => void }) {
  const [address, setAddress] = useState(status.address || '');
  const [port, setPort] = useState(String(status.port || 18443));
  const ready = mobileEndpointReady(status.addresses, address, port);
  const available = status.addresses.some(item => item.address === address);
  const configure = (enabled: boolean) => submit({
    action: 'config',
    body: enabled ? { enabled, address, port: Number(port) } : { enabled, address: status.address, port: status.port },
  });
  return <>
    {!status.running && <>
      <p className="nd-usage-caption">让 Android 手机和电脑连到同一个可信的局域网，选择电脑在这个网络上的地址。</p>
      <div className="config-mobile-endpoint">
        <Field label="局域网地址" error={!status.addresses.length ? '没有可用地址，请检查网络后刷新。'
          : address && !available ? '原地址已不可用，请重新选择。' : undefined}>
          <Select value={available ? address : ''} disabled={blocked || !status.addresses.length} required
            onChange={event => setAddress(event.target.value)}>
            <option value="">请选择局域网地址</option>
            {status.addresses.map(item => <option key={item.address} value={item.address}>{item.address} · {item.name}</option>)}
          </Select>
        </Field>
        <details className="config-mobile-port"><summary>高级选项{available && !ready && '（端口无效）'}</summary>
        <Field label="端口" error={!available || ready ? undefined : '请输入 1024 至 65535 的整数。'}>
          <Input inputMode="numeric" required maxLength={5} value={port} disabled={blocked} onChange={event => setPort(event.target.value)}/>
        </Field></details>
        <Button size="sm" variant="ghost" disabled={blocked} onClick={refresh}>刷新地址</Button>
      </div>
    </>}
    <div className="config-mobile-row">
      <Switch label="允许手机通过局域网连接" checked={status.enabled} busy={busy === 'config'}
        disabled={blocked || (!status.enabled && !ready)} onCheckedChange={configure}/>
      {!status.enabled && !address && !!status.addresses.length && <span className="nd-usage-caption">请先选定电脑的局域网地址。</span>}
      {status.running && <code>{status.address}:{status.port}</code>}
      {status.enabled && !status.running && <Button size="sm" disabled={blocked || !ready} onClick={() => configure(true)}>重新启动</Button>}
    </div>
    {status.running && <p className="nd-usage-caption">收进托盘后手机仍可连接。电脑需要保持联网和唤醒，完全退出会停止连接。</p>}
    {status.remote?.enabled && <p className="nd-usage-caption">
      {!status.running && status.remote.running && '局域网已暂停，IPv6 仍在监听。'}
      关闭局域网连接、更换家庭网卡或修改端口会同时关闭外出直连。
    </p>}
    {status.error && <p role="alert">{status.error}</p>}
  </>;
}

function validRoleIds(ids: string[], roles: MobileStatus['roles']) {
  return Array.isArray(ids) && ids.length <= maxRoles && new Set(ids).size === ids.length
    && ids.every(id => !!id && roles.some(role => role.roleId === id));
}

function readOnlyRoom(roomId: string): RoomOptions {
  return { roomId, canSend: false, canNominate: false, canContinue: false };
}

function roomName(room: Pick<Room, 'roomId' | 'title'>, rooms: Room[]) {
  return room.title + (rooms.some(item => item.roomId !== room.roomId && item.title === room.title)
    ? ' · #' + room.roomId.slice(-6) : '');
}

function roomAccess(room: RoomOptions) {
  const labels = roomActions.filter(action => room[action.key]).map(action => action.label);
  return labels.length ? '可' + labels.join('、') : '只读';
}

function validRooms(selection: RoomOptions[], rooms: Room[]) {
  return Array.isArray(selection) && selection.length <= maxRooms
    && selection.every(item => !!item?.roomId && roomActions.every(action => typeof item[action.key] === 'boolean')
      && rooms.some(room => room.roomId === item.roomId && room.memberCount > 0))
    && new Set(selection.map(item => item.roomId)).size === selection.length;
}

function validSelection(ids: string[], roles: MobileStatus['roles'], selection: RoomOptions[] = [], rooms: Room[]) {
  return validRoleIds(ids, roles) && validRooms(selection, rooms) && ids.length + selection.length > 0;
}

function grantCount(device: MobileDevice) {
  return device.roleIds.length + (device.roomGrants?.length ?? 0);
}

export function MobileRolePicker({ roles, selection, query, blocked, onQuery, onSelect }: {
  roles: MobileStatus['roles']; selection: string[]; query: string; blocked: boolean;
  onQuery: (value: string) => void; onSelect: (ids: string[]) => void;
}) {
  const term = query.trim().toLocaleLowerCase();
  const matching = roles.filter(role => role.name.toLocaleLowerCase().includes(term));
  const selected = new Set(selection);
  const full = selected.size >= maxRoles;
  return <div className="config-mobile-grant" role="group" aria-label="允许手机收发短信的角色">
    <div className="config-mobile-row">
      <b>允许手机收发短信的角色</b>
      <span className="nd-usage-caption" role="status">已选 {selection.length} / {maxRoles} 位</span>
      {!!selection.length && <Button size="sm" variant="ghost" disabled={blocked} onClick={() => onSelect([])}>清空选择</Button>}
    </div>
    <SearchInput label="筛选单聊角色" placeholder="按名称或同名编号筛选" value={query} disabled={blocked}
      onChange={event => onQuery(event.target.value)}
      clear={query ? { label: '清空筛选', onClear: () => onQuery('') } : undefined}/>
    <div className="config-mobile-roles">
      {matching.map(({ roleId, name }) => <label className="config-checkbox-row" key={roleId}>
        <Checkbox name="mobile-role" value={roleId} checked={selected.has(roleId)}
          disabled={blocked || (full && !selected.has(roleId))}
          onChange={event => onSelect(event.target.checked ? [...selection, roleId] : selection.filter(id => id !== roleId))}/>
        <span>{name}</span>
      </label>)}
      {!matching.length && <p className="nd-usage-caption">没有匹配的角色，请调整筛选条件。</p>}
    </div>
    {!!query && !!selection.length && <span className="nd-usage-caption">
      已选角色 · {roles.filter(role => selected.has(role.roleId)).map(role => role.name).join('、')}
    </span>}
    {full && <span className="nd-usage-caption">已选满 {maxRoles} 位，请先取消一项再添加。</span>}
    {!!selection.length && !validRoleIds(selection, roles) && <p role="alert">已选角色有变化，请清空选择后重新勾选。</p>}
  </div>;
}

function RoomPermissions({ value, title, blocked, onChange }: {
  value: RoomOptions; title: string; blocked: boolean; onChange: (next: RoomOptions) => void;
}) {
  return <div className="config-mobile-row" role="group" aria-label={'「' + title + '」的额外权限'}>
    {roomActions.map(({ key, name, label }) => <label className="config-checkbox-row" key={key}>
      <Checkbox name={name} value={value.roomId} checked={value[key]} disabled={blocked}
        onChange={event => onChange({ ...value, [key]: event.target.checked })}/>
      <span>{label}</span>
    </label>)}
  </div>;
}

export function MobileRoomPicker({ rooms, selection, blocked, onSelect }: {
  rooms: Room[]; selection: RoomOptions[]; blocked: boolean; onSelect: (items: RoomOptions[]) => void;
}) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase();
  const matching = rooms.filter(room => roomName(room, rooms).toLocaleLowerCase().includes(term));
  const full = selection.length >= maxRooms;
  return <div className="config-mobile-grant" role="group" aria-label="允许手机查看的群聊">
    <div className="config-mobile-row">
      <b>允许手机查看的群聊</b>
      <span className="nd-usage-caption" role="status">已选 {selection.length} / {maxRooms} 个</span>
      {!!selection.length && <Button size="sm" variant="ghost" disabled={blocked} onClick={() => onSelect([])}>清空选择</Button>}
    </div>
    <SearchInput label="筛选群聊" placeholder="按群名或同名编号筛选" value={query} disabled={blocked}
      onChange={event => setQuery(event.target.value)}
      clear={query ? { label: '清空筛选', onClear: () => setQuery('') } : undefined}/>
    <div className="config-mobile-rooms">
      {matching.map(room => {
        const { roomId, memberCount } = room;
        const name = roomName(room, rooms);
        const item = selection.find(entry => entry.roomId === roomId);
        return <div className="config-mobile-row" key={roomId}>
          <label className="config-checkbox-row">
            <Checkbox name="mobile-room" value={roomId} checked={!!item} disabled={blocked || (full && !item)}
              onChange={event => onSelect(event.target.checked ? [...selection, readOnlyRoom(roomId)]
                : selection.filter(entry => entry.roomId !== roomId))}/>
            <span>{name} · {memberCount} 人<br/><PhoneMembers room={room}/></span>
          </label>
          {item && <RoomPermissions value={item} title={name} blocked={blocked}
            onChange={next => onSelect(selection.map(entry => entry.roomId === roomId ? next : entry))}/>}
        </div>;
      })}
      {!matching.length && <p className="nd-usage-caption">没有匹配的群聊，请调整筛选条件。</p>}
    </div>
    {full && <span className="nd-usage-caption">已选满 {maxRooms} 个群聊，请先取消一项再添加。</span>}
    {!!selection.length && !validRooms(selection, rooms) && <p role="alert">已选群聊有变化，请清空选择后重新勾选。</p>}
    <p className="nd-usage-caption">每个群默认只读。{roomBoundary}{roomCost}</p>
  </div>;
}

function ChatChoice({ roles, rooms, roleLabel, roomLabel }: {
  roles: ReactNode; rooms: ReactNode; roleLabel: string; roomLabel: string;
}) {
  const [groups, setGroups] = useState(false);
  if (!roles || !rooms) return roles || rooms;
  return <div className="config-mobile-grant">
    <div className="config-mobile-row" role="group" aria-label="授权类型">
      <Button size="sm" variant={groups ? 'ghost' : 'primary'} aria-pressed={!groups} onClick={() => setGroups(false)}>{roleLabel}</Button>
      <Button size="sm" variant={groups ? 'primary' : 'ghost'} aria-pressed={groups} onClick={() => setGroups(true)}>{roomLabel}</Button>
    </div>
    {groups ? rooms : roles}
  </div>;
}

function SelectGrant({ roles, rooms, live, blocked, busy, submit }: Actions & { roles: MobileStatus['roles']; rooms: Room[]; live?: LiveStatus }) {
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [selectedRooms, setSelectedRooms] = useState<RoomOptions[]>([]);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [allowImages, setAllowImages] = useState(false);
  const [allowCalls, setAllowCalls] = useState(false);
  const hasRoles = roles.length + roleIds.length > 0;
  const hasRooms = rooms.length + selectedRooms.length > 0;
  if (!hasRoles && !hasRooms) return <p className="nd-usage-caption">暂无可授权的单聊或群聊。请先添加角色或创建群聊。</p>;
  const pair = () => submit({ action: 'pair', body: {
    roleIds, includeHistory, allowMessages: roleIds.length > 0, ...(selectedRooms.length ? { rooms: selectedRooms } : {}),
    ...(roleIds.length && allowImages ? { allowImages: true } : {}),
    ...(roleIds.length && live && allowCalls ? { allowCalls: true } : {}),
  } });
  return <>
    <ChatChoice roleLabel={'单聊 · ' + roleIds.length} roomLabel={'群聊 · ' + selectedRooms.length}
      roles={hasRoles && <MobileRolePicker roles={roles} selection={roleIds} query={query} blocked={blocked} onQuery={setQuery}
        onSelect={ids => { setRoleIds(ids); setAllowCalls(false); }}/>}
      rooms={hasRooms && <MobileRoomPicker rooms={rooms} selection={selectedRooms} blocked={blocked} onSelect={setSelectedRooms}/>}/>
    {hasRoles && <p className="nd-usage-caption">{hasRooms ? '至少选择一项，可以只选群聊。' : '请选择 1 至 ' + maxRoles + ' 位角色。'}
      手机发信会使用电脑配置的对话模型，可能产生费用。手机不能调用桌面工具。</p>}
    {hasRoles && <>
      <label className="config-checkbox-row">
        <Checkbox name="mobile-images" checked={allowImages && roleIds.length > 0} disabled={blocked || !roleIds.length}
          onChange={event => setAllowImages(event.target.checked)}/>
        <span>允许所选单聊收发图片</span>
      </label>
      <p className="nd-usage-caption">开启后，{photoGrant}</p>
      {live && <>
        <label className="config-checkbox-row">
          <Checkbox name="mobile-calls" checked={allowCalls && !!roleIds.length} disabled={blocked || !roleIds.length}
            onChange={event => setAllowCalls(event.target.checked)}/>
          <span>允许所选单聊使用 GPT Live 语音通话</span>
        </label>
        {allowCalls && <p className="nd-usage-caption">{callGrant}</p>}
      </>}
    </>}
    <label className="config-checkbox-row">
      <Checkbox name="mobile-history" checked={includeHistory} disabled={blocked} onChange={event => setIncludeHistory(event.target.checked)}/>
      <span>{hasRooms ? '同步本次所选会话已有的可见消息' : '允许同步所选角色已有的可见短信'}</span>
    </label>
    <p className="nd-usage-caption">默认仅允许同步配对后的新{hasRooms ? '消息' : '短信'}。即使不传历史，角色也可能根据以往的经历回复。</p>
    <div className="config-mobile-row">
      <Button size="sm" variant="primary" disabled={blocked || !validSelection(roleIds, roles, selectedRooms, rooms)} busy={busy === 'pair'}
        onClick={pair}>生成配对二维码</Button>
    </div>
  </>;
}

function GrantEditor({ grant, device, title, submit, blocked, unavailable }: Actions & {
  grant: RoleGrant | RoomGrant; device: MobileDevice; title: string; unavailable: boolean;
}) {
  const [draft, setDraft] = useState<GrantUpdate | null>(null);
  if (!device.scopeVersion || ('roleId' in grant && !grant.allowMessages)) return null;
  const original = { deviceId: device.deviceId, expectedScopeVersion: device.scopeVersion, includeHistory: grant.includeHistory };
  const initial: GrantUpdate = 'roleId' in grant
    ? { action: 'update-role', body: { ...original, roleId: grant.roleId, allowImages: !!grant.canImage } }
    : { action: 'update-room', body: { ...original, roomId: grant.roomId, canSend: grant.canSend,
      canNominate: grant.canNominate, canContinue: grant.canContinue } };
  if (!draft) return <Button size="sm" variant="ghost" disabled={blocked}
    aria-label={'修改「' + title + '」的授权'} onClick={() => setDraft(initial)}>修改授权</Button>;
  const stale = device.scopeVersion !== draft.body.expectedScopeVersion || device.deviceId !== draft.body.deviceId;
  const disabled = blocked || stale || unavailable;
  const dirty = draft.body.includeHistory !== grant.includeHistory ||
    (draft.action === 'update-role' && 'roleId' in grant && draft.body.allowImages !== !!grant.canImage) ||
    (draft.action === 'update-room' && 'roomId' in grant && roomActions.some(({ key }) => draft.body[key] !== grant[key]));
  return <div className="config-mobile-grant config-grant-editor" role="group" aria-label={'修改「' + title + '」的授权'}>
    <strong>修改「{title}」的授权</strong>
    {stale && <p role="alert">授权已有变化，请重新核对。</p>}
    {unavailable && <p role="status">请先处理当前通话或密钥更新。</p>}
    {draft.action === 'update-room'
      ? <RoomPermissions value={draft.body} title={title} blocked={disabled}
          onChange={value => setDraft({ ...draft, body: { ...draft.body, ...value } })}/>
      : <label className="config-checkbox-row"><Checkbox name="mobile-edit-images" checked={draft.body.allowImages} disabled={disabled}
          onChange={event => setDraft({ ...draft, body: { ...draft.body, allowImages: event.target.checked } })}/>允许收发图片</label>}
    <label className="config-checkbox-row"><Checkbox name="mobile-edit-history" checked={draft.body.includeHistory}
      disabled={disabled} onChange={event => {
        const includeHistory = event.target.checked;
        setDraft(draft.action === 'update-role'
          ? { action: 'update-role', body: { ...draft.body, includeHistory } }
          : { action: 'update-room', body: { ...draft.body, includeHistory } });
      }}/>包含已有的可见消息</label>
    <div className="config-mobile-row">
      {stale ? <Button size="sm" disabled={blocked} onClick={() => setDraft(initial)}>重新载入授权</Button>
        : <Button size="sm" disabled={disabled || !dirty} onClick={async () => {
          if (await submit(draft)) setDraft(null);
        }}>保存授权</Button>}
      <Button size="sm" variant="ghost" disabled={blocked} onClick={() => setDraft(null)}>取消修改</Button>
    </div>
  </div>;
}

type EditGrant = (grant: RoleGrant | RoomGrant, title: string) => ReactNode;

function Scope({ grant, roles, roleGrants, remove, setCalls, blocked, edit }: {
  edit?: EditGrant;
  grant: Grant; roles: MobileStatus['roles']; roleGrants?: RoleGrant[]; remove?: (roleId: string) => void; blocked?: boolean;
  setCalls?: (roleId: string, allowCalls: boolean) => void;
}) {
  const entries = grant.roleIds.map(roleId => {
    const role = roles.find(item => item.roleId === roleId);
    const detail = roleGrants?.find(item => item.roleId === roleId);
    const permission = roleGrants ? detail : grant;
    const title = detail?.title;
    return {
      roleId, detail, name: role?.name ?? '角色已不可用 · #' + roleId.slice(-6),
      phoneTitle: title && title !== (role?.originalName ?? role?.name) ? '手机显示为「' + title + '」' : undefined,
      label: !permission ? '权限待核对' : permission.allowMessages ? '可收发短信' : '仅查看角色',
      media: (roleGrants ? detail?.canImage : grant.allowImages) ? '支持图片' : '仅文字',
      canCall: detail?.allowMessages && (role || detail.canCall) ? detail.canCall : undefined,
      history: !permission?.allowMessages ? null : permission.includeHistory ? '包括已有的可见短信'
        : roleGrants ? '仅授权后的新短信' : '仅配对后的新短信',
    };
  });
  const first = entries[0];
  if (!first) return null;
  return <div className="config-mobile-scope">
    {edit || remove || (setCalls && first.canCall !== undefined) ? <>
      <b>已授权 · {entries.length} 位角色</b>
      <div className="config-mobile-authorized">
        {entries.map(({ roleId, detail, label, name, phoneTitle, history, media, canCall }) => <div key={roleId}>
          <div className="config-mobile-scope">
            <span>{label} · {name}{canCall && ' · 可通话'}</span>
            {phoneTitle && <span className="nd-usage-caption">{phoneTitle}</span>}
            {history && <span className="nd-usage-caption">{history} · {canCall && '短信'}{media}</span>}
          </div>
          <div className="config-mobile-row">
            {detail && edit?.(detail, name)}
            {setCalls && canCall !== undefined && <Button size="sm" variant="ghost"
              aria-label={canCall ? '取消' + name + '的通话授权' : '允许' + name + '的语音通话'} disabled={blocked}
              onClick={() => setCalls(roleId, !canCall)}>{canCall ? '取消通话授权' : '允许通话'}</Button>}
            {remove && <Button size="sm" variant="ghost" aria-label={'移除' + name + '的授权'}
              disabled={blocked} onClick={() => remove(roleId)}>移除授权</Button>}
          </div>
        </div>)}
      </div>
      {entries.some(item => item.detail?.allowMessages === false) &&
        <span className="nd-usage-caption">仅查看角色的旧授权需撤销后重新配对，才可收发短信。</span>}
      {entries.some(item => item.history) && <span className="nd-usage-caption">手机发信按电脑配置调用模型。</span>}
      {!edit && entries.some(item => item.history && item.media === '仅文字') &&
        <span className="nd-usage-caption">如需开启图片，请{remove && '移除对应授权后重新添加，或'}重新配对。</span>}
    </> : <>
      <span>{first.label} · {entries.map(item => item.name).join('、')}</span>
      {first.phoneTitle && <span className="nd-usage-caption">{first.phoneTitle}</span>}
      {first.history
        ? <span>{first.history}，按电脑配置调用模型。{first.media === '支持图片' ? photoGrant : '短信仅文字。'}</span>
        : <span>如需收发短信，请撤销后重新授权。</span>}
      {grant.allowCalls && <p className="nd-usage-caption">允许上述单聊使用 GPT Live 语音通话。{callGrant}</p>}
    </>}
  </div>;
}

function RoomScope({ entries, rooms, blocked, remove, edit }: {
  edit?: EditGrant;
  entries: RoomGrant[]; rooms: Room[]; blocked?: boolean; remove?: (roomId: string) => void;
}) {
  if (!entries.length) return null;
  return <div className="config-mobile-scope">
    <b>群聊 · {entries.length} 个</b>
    <div className="config-mobile-authorized">
      {entries.map(item => {
        const source = rooms.find(room => room.roomId === item.roomId);
        const title = roomName(source ?? item, rooms);
        return <div key={item.roomId}>
          <div className="config-mobile-scope">
            <span>{title} · {roomAccess(item)}</span>
            <PhoneMembers room={item.memberNames ? item : source}/>
            {title !== item.title && <span className="nd-usage-caption">手机显示为「{item.title}」</span>}
            <span className="nd-usage-caption">{item.includeHistory ? '包括已有的可见群消息' : '仅授权后的新群消息'}</span>
          </div>
          <div className="config-mobile-row">
          {edit?.(item, title)}
          {remove && <Button size="sm" variant="ghost" aria-label={'移除群聊「' + title + '」的授权'}
            disabled={blocked} onClick={() => remove(item.roomId)}>移除授权</Button>}
          </div>
        </div>;
      })}
    </div>
    <span className="nd-usage-caption">{roomBoundary}{entries.some(room => roomActions.some(action => room[action.key])) && roomCost}</span>
  </div>;
}

function PreviewScope({ grant, roles, rooms }: { grant: Preview; roles: MobileStatus['roles']; rooms: Room[] }) {
  return <>
    <Scope grant={grant} roles={roles}/>
    <RoomScope entries={(grant.rooms ?? []).map(item => ({ ...item, includeHistory: grant.includeHistory }))} rooms={rooms}/>
  </>;
}

function AddRole({ device, roles, live, submit, blocked, busy }: Actions & { device: MobileDevice; roles: MobileStatus['roles']; live?: LiveStatus }) {
  const [selection, setSelection] = useState('');
  const [history, setHistory] = useState(false);
  const [images, setImages] = useState(false);
  const [calls, setCalls] = useState(false);
  const roleId = roles.some(role => role.roleId === selection) ? selection : '';
  return <div className="config-mobile-grant">
    <Field label="添加单聊角色">
      <Select truncateLabel name="mobile-add-role" value={roleId} disabled={blocked} onChange={event => {
        setSelection(event.target.value);
        setHistory(false);
        setImages(false);
        setCalls(false);
      }}>
        <option value="">请选择一位未授权角色</option>
        {roles.map(role => <option key={role.roleId} value={role.roleId}>{role.name}</option>)}
      </Select>
    </Field>
    <div className="config-mobile-row">
      <label className="config-checkbox-row">
        <Checkbox name="mobile-add-history" checked={!!roleId && history} disabled={!roleId || blocked}
          onChange={event => setHistory(event.target.checked)}/>
        <span>同步这位角色已有的可见短信</span>
      </label>
      <label className="config-checkbox-row">
        <Checkbox name="mobile-add-images" checked={!!roleId && images} disabled={!roleId || blocked}
          onChange={event => setImages(event.target.checked)}/>
        <span>允许收发图片</span>
      </label>
      {live && <label className="config-checkbox-row">
        <Checkbox name="mobile-add-calls" checked={!!roleId && calls} disabled={!roleId || blocked}
          onChange={event => setCalls(event.target.checked)}/>
        <span>允许语音通话</span>
      </label>}
      <Button size="sm" disabled={!roleId || blocked} busy={busy === 'add-role'}
        onClick={() => submit({ action: 'add-role', body: { roleId, deviceId: device.deviceId, includeHistory: history,
          ...(images && { allowImages: true }), ...(live && calls && { allowCalls: true }) } })}>添加角色</Button>
    </div>
    {live && roleId && calls && <p className="nd-usage-caption">{callGrant}</p>}
  </div>;
}

function AddRoom({ device, rooms, candidates, submit, blocked, busy }: Actions & {
  device: MobileDevice; rooms: Room[]; candidates: Room[];
}) {
  const [selection, setSelection] = useState(() => readOnlyRoom(''));
  const [history, setHistory] = useState(false);
  const chosen = candidates.find(room => room.roomId === selection.roomId);
  return <div className="config-mobile-grant">
    <Field label="添加群聊">
      <Select truncateLabel name="mobile-add-room" value={chosen?.roomId ?? ''} disabled={blocked} onChange={event => {
        setSelection(readOnlyRoom(event.target.value));
        setHistory(false);
      }}>
        <option value="">请选择一个未授权群聊</option>
        {candidates.map(room => <option key={room.roomId} value={room.roomId}>{roomName(room, rooms)} · {room.memberCount} 人</option>)}
      </Select>
    </Field>
    {chosen && <>
      <PhoneMembers room={chosen}/>
      <RoomPermissions value={selection} title={roomName(chosen, rooms)} blocked={blocked} onChange={setSelection}/>
      <p className="nd-usage-caption">默认只读。{roomBoundary}{roomCost}</p>
    </>}
    <div className="config-mobile-row">
      <label className="config-checkbox-row">
        <Checkbox name="mobile-add-room-history" checked={!!chosen && history} disabled={!chosen || blocked}
          onChange={event => setHistory(event.target.checked)}/>
        <span>同步这个群已有的可见消息</span>
      </label>
      <Button size="sm" disabled={!chosen || blocked} busy={busy === 'add-room'}
        onClick={() => submit({ action: 'add-room', body: { ...selection, deviceId: device.deviceId, includeHistory: history } })}>添加群聊</Button>
    </div>
  </div>;
}

function AddGrant({ device, rooms, roles, live, ...actions }: Actions & {
  device: MobileDevice; roles: MobileStatus['roles']; rooms: Room[]; live?: LiveStatus;
}) {
  const granted = device.roomGrants ?? [];
  const people = roles.filter(role => !device.roleIds.includes(role.roleId));
  const groups = rooms.filter(room => !granted.some(item => item.roomId === room.roomId));
  const rolesFull = device.roleIds.length >= maxRoles;
  const roomsFull = granted.length >= maxRooms;
  return <>
    {rolesFull && <p className="nd-usage-caption">已授权 {maxRoles} 位角色，请先移除一项再添加。</p>}
    {roomsFull && <p className="nd-usage-caption">已授权 {maxRooms} 个群聊，请先移除一项再添加。</p>}
    <ChatChoice roleLabel="新增单聊" roomLabel="新增群聊"
      roles={!rolesFull && !!people.length && <AddRole device={device} roles={people} live={live} {...actions}/>}
      rooms={!roomsFull && !!groups.length && <AddRoom device={device} rooms={rooms} candidates={groups} {...actions}/>}/>
  </>;
}

export function mobileConfirmation(status: MobileStatus,
  change: GrantUpdate | Extract<Change, { action: 'add-role' | 'voice-grant' | 'remove-role' | 'add-room' | 'remove-room' | 'revoke' | 'remote' }>): ConfirmOptions | null | undefined {
  const device = status.device;
  if (!device || device.deviceId !== change.body.deviceId) return null;
  if (change.action === 'revoke') return {
    title: '撤销这部手机的授权？', confirmLabel: '撤销设备', tone: 'danger',
    description: '手机将无法继续收发消息，再次连接需要重新配对。离线手机上已保存的内容可能仍然可见。',
  };
  if (device.awaitingFirstSession) return null;
  if (change.action === 'update-role' || change.action === 'update-room') {
    const { expectedScopeVersion, includeHistory } = change.body;
    if (!expectedScopeVersion || expectedScopeVersion !== device.scopeVersion || typeof includeHistory !== 'boolean'
        || status.live?.current || status.rotationTicketId) return null;
    const history = (previous: boolean) => previous === includeHistory ? '历史消息范围不变。'
      : (includeHistory ? '将同步已有的可见消息。' : '仅同步保存后的新消息。')
        + '手机将重新同步此会话，未发送内容可能丢失。已保存到手机的内容可能仍然可见。';
    if (change.action === 'update-role') {
      const { roleId, allowImages } = change.body;
      const current = device.roleGrants?.find(item => item.roleId === roleId);
      const name = distinguishRoles(status.roles).find(item => item.roleId === roleId)?.name;
      if (!current?.allowMessages || !name || typeof allowImages !== 'boolean'
          || (current.includeHistory === includeHistory && !!current.canImage === allowImages)) return null;
      return { title: '修改「' + name + '」的单聊授权？', confirmLabel: '确认修改',
        description: history(current.includeHistory) + (allowImages ? photoGrant : '短信仅文字。')
          + (current.canImage && !allowImages ? '手机将清除待确认的图片发送请求，请先核对发送结果。' : '')
          + '通话权限不变。手机发信可能产生模型费用。' };
    }
    const next = change.body;
    const current = device.roomGrants?.find(item => item.roomId === next.roomId);
    if (!current || !validRooms([next], status.rooms ?? []) ||
        (current.includeHistory === includeHistory && roomActions.every(({ key }) => current[key] === next[key]))) return null;
    const title = roomName(status.rooms?.find(room => room.roomId === next.roomId) ?? current, status.rooms ?? []);
    return { title: '修改群聊「' + title + '」的手机授权？', confirmLabel: '确认修改',
      description: roomAccess(current) + ' → ' + roomAccess(next) + '。' + history(current.includeHistory)
        + (current.canSend && !next.canSend ? '手机将清除本群草稿和待确认的发信请求。' : '')
        + ((current.canNominate && !next.canNominate) || (current.canContinue && !next.canContinue)
          ? '手机将清除已关闭操作的待确认请求。' : '')
        + roomBoundary + (roomActions.some(({ key }) => next[key]) ? roomCost : '') };
  }
  if (change.action === 'remote') {
    const { remote } = status;
    if (!device.deviceId || !remote) return null;
    if (!change.body.enabled) return;
    const { address, previousAddress, port } = change.body;
    if (!status.enabled || !status.running || port !== status.port || previousAddress !== (remote.address ?? '')
        || !mobileEndpointReady(remote.addresses, address, String(port)) || (remote.running && previousAddress === address)) return null;
    const replace = previousAddress && previousAddress !== address;
    return {
      title: replace ? '替换外出直连地址？' : '开启外出直连？',
      confirmLabel: replace ? '确认替换' : '确认开启',
      description: (replace ? '旧入口 [' + previousAddress + ']:' + port + ' 将停止监听。\n' : '')
        + '电脑将监听 [' + address + ']:' + port + '。\n' + remoteNotice,
    };
  }
  if (change.action === 'add-room' || change.action === 'remove-room') {
    const { roomId } = change.body;
    const rooms = status.rooms ?? [];
    const room = rooms.find(item => item.roomId === roomId);
    const granted = device.roomGrants ?? [];
    const current = granted.find(item => item.roomId === roomId);
    if (change.action === 'add-room') {
      if (current || !room || granted.length >= maxRooms || !validRooms([change.body], rooms)) return null;
      return {
        title: '允许手机访问群聊「' + roomName(room, rooms) + '」？', confirmLabel: '确认添加',
        description: roomAccess(change.body) + '。' + (change.body.includeHistory ? '包括已有的可见群消息。' : '仅同步本次授权后的新群消息。')
          + roomBoundary + (roomActions.some(action => change.body[action.key]) ? roomCost : ''),
      };
    }
    if (!current || grantCount(device) <= 1) return null;
    return {
      title: '移除群聊「' + roomName(room ?? current, rooms) + '」的手机授权？', confirmLabel: '移除授权', tone: 'danger',
      description: '手机将无法再访问这个群聊，其他会话的授权保留。离线手机上已保存的内容可能仍然可见。',
    };
  }
  const { roleId } = change.body;
  const name = distinguishRoles(status.roles).find(role => role.roleId === roleId)?.name;
  if (change.action === 'voice-grant') {
    const current = device.roleGrants?.find(item => item.roleId === roleId);
    const { allowCalls } = change.body;
    if (!status.live || !device.roleIds.includes(roleId) || !current?.allowMessages || typeof current.canCall !== 'boolean'
        || typeof allowCalls !== 'boolean' || current.canCall === allowCalls || (allowCalls && !name)) return null;
    return allowCalls ? {
      title: '允许手机与「' + name + '」语音通话？', confirmLabel: '允许通话',
      description: callGrant + '其他单聊和群聊的授权保持不变。',
    } : {
      title: '取消「' + (name ?? current.title ?? '已不可用角色') + '」的通话授权？', confirmLabel: '取消通话授权',
      description: '这部手机将无法再向该角色发起通话。如果正在与该角色通话，电脑会请求挂断。短信权限保持不变。',
    };
  }
  if (change.action === 'add-role') {
    if (!name || device.roleIds.includes(roleId) || device.roleIds.length >= maxRoles || (change.body.allowCalls && !status.live)) return null;
    return {
      title: '允许手机与「' + name + '」收发短信？', confirmLabel: '确认添加',
      description: (change.body.includeHistory ? '手机也能同步这位角色已有的可见短信。' : '仅同步本次授权后的新短信。')
        + (change.body.allowImages ? photoGrant : '短信仅文字。') + '手机发信会调用电脑配置的模型，可能产生费用。'
        + (change.body.allowCalls ? '允许语音通话。' + callGrant : '') + '其他角色的授权保持不变。',
    };
  }
  if (grantCount(device) <= 1 || !device.roleIds.includes(roleId)) return null;
  return {
    title: '移除「' + (name ?? '角色已不可用 · #' + roleId.slice(-6)) + '」的手机授权？', confirmLabel: '移除授权', tone: 'danger',
    description: '手机将无法再访问这段单聊，其他会话的授权保留。离线手机上已保存的内容可能仍然可见。',
  };
}

// 点击时重新检查有效期，避免窗口刚隐藏或计时器因休眠尚未更新时复制旧凭据。
export async function copyMobileInvitation(invitation: MobileLink) {
  const active = () => !document.hidden && invitation.expiresAt > Date.now();
  if (!active()) return;
  const copied = await copyText(invitation.uri);
  if (active()) return copied ? 'copied' : 'failed';
}

function MobileLinkActions({ link, blocked, rotation, children }: {
  link?: MobileLink; blocked: boolean; rotation?: boolean; children: ReactNode;
}) {
  const [result, setResult] = useState<'copying' | 'copied' | 'failed'>();
  const copy = async () => {
    if (!link || blocked || result === 'copying') return;
    setResult('copying');
    setResult(await copyMobileInvitation(link));
  };
  return <>
    <div className="config-mobile-row">
      {link && <Button size="sm" disabled={blocked} busy={result === 'copying'} onClick={copy}>
        {rotation ? '复制换钥链接' : '复制一次性链接'}
      </Button>}
      {children}
    </div>
    {link && result === 'copied' && <p className="nd-usage-caption" role="status">
      已复制。请仅粘贴到{rotation ? '原手机' : '自己的手机'}，用后清除剪贴板。
    </p>}
    {link && result === 'failed' && <p role="alert">复制失败，请检查剪贴板权限或改用扫码。</p>}
  </>;
}

function InvitationPanel({ invitation, hostName, roles, rooms, remaining, blocked, submit }: Actions & {
  invitation: Invitation; hostName: string; roles: MobileStatus['roles']; rooms: Room[]; remaining: number;
}) {
  return <div className="config-mobile-row">
    <QRCodeSVG className="config-mobile-qr" value={invitation.uri} marginSize={4} size={224} level="M"
      role="img" aria-label="Android 手机配对二维码"/>
    <div className="config-mobile-grant">
      <b role="status">用 Android 端扫码</b>
      <span>电脑名称 · <b>{hostName}</b></span>
      <PreviewScope grant={invitation} roles={roles} rooms={rooms}/>
      <p className="nd-usage-caption">也可以在手机上粘贴一次性链接。二维码和链接含配对凭据，请勿分享，{remaining} 秒后失效。</p>
      <MobileLinkActions key={invitation.ticketId} link={invitation} blocked={blocked}>
        <Button size="sm" disabled={blocked} onClick={() => submit({ action: 'cancel', body: {} })}>取消配对</Button>
      </MobileLinkActions>
    </div>
  </div>;
}

function rotationBlock(status: MobileStatus) {
  if (!status.device?.deviceId || status.device.awaitingFirstSession || status.pending) return '请先完成手机配对。';
  if (!status.enabled || !status.running) return '请先开启局域网连接。';
  if (status.live?.current?.status === 'unconfirmed') return '请先核实通话已结束并释放占位。';
  if (status.live?.current) return '请先结束通话。';
}

function validRotationCode(code: RotationCode, deviceId: string, now: number) {
  if (!(code?.expiresAt > now && code.expiresAt <= now + 120_000) || !code.ticketId ||
      !code.uri?.startsWith('nowadays://rotate?') || code.uri.length > 1024) return false;
  const query = new URL(code.uri).searchParams;
  return query.get('v') === '1' && !!query.get('pin') && query.get('deviceId') === deviceId
    && query.get('ticketId') === code.ticketId && !!query.get('ticket');
}

const rotationExpired = '换钥二维码已过期，如仍需更新请重新生成。';

// 收起窗口、换设备、监听重启或票据被替换后均不复用旧码。只有设备的更新时间能说明密钥发生了变化。
function currentRotation(previous: Rotation | undefined, status: MobileStatus, now: number): Rotation | undefined {
  if (!previous || previous.deviceId !== status.device?.deviceId || previous.rotatedAt !== status.device?.rotatedAt
      || rotationBlock(status)) return;
  const { code } = previous;
  if (!code || (code.ticketId === status.rotationTicketId && code.expiresAt > now)) return previous;
  return { ...previous, code: undefined, notice: code.expiresAt <= now
    ? rotationExpired : '换钥二维码已失效，请在原手机上确认更新结果。' };
}

function MobileKeyRotation({ status, device, rotation, now, blocked, busy, submit }: Actions & {
  status: MobileStatus; device: MobileDevice; rotation?: Rotation; now: number;
}) {
  const [open, setOpen] = useState(!!rotation);
  const { deviceId, rotatedAt } = device;
  const ticketId = status.rotationTicketId;
  const reason = rotationBlock(status);
  const active = currentRotation(rotation, status, now);
  const code = active?.code;
  const summary = [reason ?? (ticketId && '有待处理的换钥请求'), rotatedAt && '最近更新 · ' + new Date(rotatedAt).toLocaleString()]
    .filter(Boolean).join(' · ');
  return <Disclosure title="更新手机签名密钥" description={summary} open={open} onOpenChange={setOpen}>
    {open && <div className="config-mobile-grant">
      <p>仅限原手机扫码或粘贴换钥链接，聊天记录和权限保持不变。若手机丢失或密钥泄露，请立即撤销设备。</p>
      {!reason && !ticketId && <>
        {active?.notice && <p role="status">{active.notice}</p>}
        <div className="config-mobile-row">
          <Button size="sm" disabled={blocked} busy={busy === 'rotate'}
            onClick={() => submit({ action: 'rotate', body: { deviceId } })}>生成换钥二维码</Button>
          <span className="nd-usage-caption">仅可使用一次，120 秒内有效。请勿分享。</span>
        </div>
      </>}
      {ticketId && <div className="config-mobile-row">
        {code && <QRCodeSVG className="config-mobile-qr" value={code.uri} marginSize={4} size={224} level="M"
          role="img" aria-label="手机签名密钥轮换二维码"/>}
        <div className="config-mobile-grant">
          {code ? <>
            <b role="status">在原手机的设置中选择「扫描换钥二维码」</b>
            <p className="nd-usage-caption">也可在原手机上粘贴链接。扫码和粘贴共用一个换钥码，仅可使用一次，请勿分享。{Math.ceil((code.expiresAt - now) / 1000)} 秒后失效。</p>
          </> : <p role="status">{active?.notice ?? '已有换钥请求。请先取消或等待失效后再生成。'}</p>}
          <MobileLinkActions key={code?.ticketId} link={code} blocked={blocked} rotation>
            <Button size="sm" disabled={blocked} busy={busy === 'rotate-cancel'}
              onClick={() => submit({ action: 'rotate-cancel', body: { deviceId, ticketId } })}>取消换钥</Button>
          </MobileLinkActions>
        </div>
      </div>}
    </div>}
  </Disclosure>;
}

type ApprovalScope = { deviceId: string; chatId: string; expectedScopeVersion: number; expectedPolicyVersion: number };
type RoomExcerpt = { roomChatId: string; turnId: string; revision: number; title: string; speaker: string;
  text: string; createdAt: string };

function RoomMemoryApproval({ scope, blocked }: { scope: ApprovalScope; blocked: boolean }) {
  const [items, setItems] = useState<RoomExcerpt[]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function review(item?: RoomExcerpt) {
    if (blocked || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setNotice('');
    const options = { method: 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) };
    try {
      if (item) {
        const { roomChatId, turnId, revision } = item;
        await api(endpoint + '/approve-room-memory', { ...options, body: { ...scope, roomChatId, turnId, revision } });
        setItems(current => current?.filter(row => row !== item));
        setNotice('已批准这条群聊片段。');
      } else {
        const result = await api<{ items: RoomExcerpt[] }>(endpoint + '/list-room-memory', { ...options, body: scope });
        setItems(result.items);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setItems(undefined);
        setNotice(errorText(error));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <div className="config-mobile-grant">
    <div className="config-mobile-row">
      <Button size="sm" disabled={blocked || busy} onClick={() => void review()}>
        {items ? '刷新待批准片段' : '批准群聊片段回流'}
      </Button>
      {items && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setItems(undefined); setNotice(''); }}>收起</Button>}
    </div>
    <span className="nd-usage-caption" role="status">{busy ? '正在核对授权…' : notice ||
      (items?.length === 0 ? '暂无待批准的公开发言。' : items ? '仅批准你希望主角色记住的公开发言。' : '')}</span>
    {items?.map(item => <div className="config-mobile-grant" key={item.roomChatId + '/' + item.turnId}>
      <span className="nd-usage-caption">{item.title} · {item.speaker} · <time dateTime={item.createdAt}>
        {new Date(item.createdAt).toLocaleString()}</time></span>
      <div className="config-mobile-row">
        <span className="config-mobile-excerpt">{item.text}</span>
        <Button size="sm" disabled={blocked || busy} onClick={() => void review(item)}
          aria-label={'批准「' + item.title + '」中' + item.speaker + '的这条发言'}>批准这条</Button>
      </div>
    </div>)}
  </div>;
}

export function MobileAccess({ status, invitation, rotation, now, blocked, busy, submit, refresh }: Actions & {
  status: MobileStatus; invitation?: Invitation; rotation?: Rotation; now: number; refresh: () => void;
}) {
  const { device, pending, rooms = [] } = status;
  const roles = distinguishRoles(status.roles);
  const hostName = status.hostName?.trim();
  const waiting = device?.awaitingFirstSession;
  const edit: EditGrant | undefined = device?.scopeVersion && !waiting ? (grant, title) =>
    <GrantEditor key={JSON.stringify([device.deviceId, 'roleId' in grant ? grant.roleId : grant.roomId])}
      device={device} grant={grant} title={title} submit={submit} blocked={blocked}
      unavailable={!!status.live?.current || !!status.rotationTicketId}/> : undefined;
  const removable = device && !waiting && grantCount(device) > 1;
  const seconds = device?.claimExpiresAt && Math.ceil((device.claimExpiresAt - now) / 1000);
  if (device) return <>
    <div className="config-mobile-row" role="status">
      <StatusDot status={waiting ? 'dirty' : 'ok'} label={waiting ? '等待手机连接' : '已绑定一部 Android 手机'}/>
      {!waiting && <time dateTime={device.pairedAt}>{new Date(device.pairedAt).toLocaleString()}</time>}
    </div>
    {!waiting && device.lastContactAt !== undefined && <p className="nd-usage-caption">
      本次启动后，手机最近一次通过验证的时间为 <time dateTime={new Date(device.lastContactAt).toISOString()}>
        {new Date(device.lastContactAt).toLocaleString()}
      </time>。
    </p>}
    {waiting && <p className="nd-usage-caption">
      配对完成前，请勿关闭 Android 端。批准后两分钟内未连接，配对会自动取消。
      {seconds !== undefined && (seconds > 0 ? '还剩 ' + seconds + ' 秒。' : '正在核对连接结果…')}
    </p>}
    {waiting ? <PreviewScope grant={{ ...device, rooms: device.roomGrants }} roles={roles} rooms={rooms}/> :
      <Disclosure title="管理授权" description={device.roleIds.length + ' 位角色 · ' + (device.roomGrants?.length ?? 0) + ' 个群聊'}>
        <div className="config-mobile-grant">
          <Scope edit={edit} grant={device} roles={roles} roleGrants={device.roleGrants}
            setCalls={status.live ? (roleId, allowCalls) => submit({
              action: 'voice-grant', body: { deviceId: device.deviceId, roleId, allowCalls },
            }) : undefined}
            blocked={blocked} remove={removable
            ? roleId => submit({ action: 'remove-role', body: { deviceId: device.deviceId, roleId } }) : undefined}/>
          {device.roleGrants?.map(({ chatId, title, rp, allowMessages }) =>
            rp?.crossDeviceAllowed === true && allowMessages && chatId && device.scopeVersion && rp.policyVersion !== undefined
              ? <div className="config-mobile-row" key={chatId}>
                <Switch label={'与「' + (title ?? '主角色') + '」共享跨端认知'} checked={!!rp.enabled}
                  disabled={blocked} busy={busy === 'update-cognition'} onCheckedChange={enabled => submit({
                    action: 'update-cognition', body: { chatId, deviceId: device.deviceId,
                      expectedScopeVersion: device.scopeVersion!, expectedPolicyVersion: rp.policyVersion!, enabled,
                      sources: ['desktopExperiences', 'mobileSms', 'selectedCalls', 'mobileRoom'],
                      destinations: ['futureSms', 'futureLive', 'desktopRp', 'concernTracking'],
                      categories: ['experience', 'preference', 'commitment', 'relationship', 'emotion', 'concern'] },
                  })}/>
                <span className="nd-usage-caption">只共享开启后的共同经历。通话片段和群聊发言需单独批准。</span>
                {rp.enabled && rp.roomApproval && !!device.roomGrants?.length &&
                  <RoomMemoryApproval key={[device.deviceId, chatId, device.scopeVersion, rp.policyVersion].join('/')}
                    blocked={blocked} scope={{ chatId, deviceId: device.deviceId,
                      expectedScopeVersion: device.scopeVersion, expectedPolicyVersion: rp.policyVersion }}/>}
              </div> : null)}
          <RoomScope edit={edit} entries={device.roomGrants ?? []} rooms={rooms} blocked={blocked} remove={removable
            ? roomId => submit({ action: 'remove-room', body: { deviceId: device.deviceId, roomId } }) : undefined}/>
          <Disclosure title="添加会话">
            <AddGrant key={JSON.stringify([device.deviceId, device.roleIds, device.roomGrants?.map(room => room.roomId)])}
              device={device} roles={roles} rooms={rooms} live={status.live} submit={submit} blocked={blocked} busy={busy}/>
          </Disclosure>
        </div>
      </Disclosure>}
    {!waiting && !!device.deviceId && status.remote && <MobileRemoteSettings key={'remote:' + device.deviceId}
      deviceId={device.deviceId} port={status.port} remote={status.remote} lanRunning={status.enabled && status.running}
      blocked={blocked} busy={busy === 'remote'} submit={submit} refresh={refresh}/>}
    {!waiting && !!device.deviceId && <MobileKeyRotation key={'rotation:' + device.deviceId} status={status} device={device}
      rotation={rotation} now={now} blocked={blocked} busy={busy} submit={submit}/>}
    <div className="config-mobile-row">
      <Button size="sm" variant="danger" disabled={blocked} busy={busy === 'revoke'}
        onClick={() => submit({ action: 'revoke', body: { deviceId: device.deviceId } })}>撤销设备</Button>
      <span className="nd-usage-caption">{waiting ? '等待期间也可以手动撤销授权。' : edit ? '关闭局域网连接会保留绑定。' : '关闭局域网连接会保留绑定。更改消息权限或历史范围需重新授权。'}</span>
    </div>
  </>;
  if (!status.running) return null;
  const remaining = Math.ceil((((pending ?? invitation)?.expiresAt ?? 0) - now) / 1000);
  if (pending && remaining > 0) {
    // 只按本次请求中已冻结的授权审批，不能拿页面上的新勾选替换它。
    const valid = !!hostName && typeof pending.code === 'string' && /^\d{6}$/.test(pending.code) && !!pending.requestId
      && validSelection(pending.roleIds, roles, pending.rooms, rooms) && typeof pending.includeHistory === 'boolean'
      && (pending.rooms ?? []).every(item => !!item.title && rooms.some(room => room.roomId === item.roomId && room.title === item.title))
      && (pending.allowMessages === undefined || typeof pending.allowMessages === 'boolean')
      && (pending.allowImages === undefined || typeof pending.allowImages === 'boolean')
      && (pending.allowCalls === undefined || pending.allowCalls === false
        || (pending.allowCalls === true && !!status.live && !!pending.roleIds.length && pending.allowMessages === true));
    const decide = (approved: boolean) => submit({ action: 'decide', body: { requestId: pending.requestId, approved } });
    return <div className="config-mobile-grant" key={pending.requestId}>
      {valid ? <>
        <b role="status">请核对手机上的电脑名称和六位确认码</b>
        <span>电脑名称 · <b>{hostName}</b></span>
        <div className="config-mobile-row">
          <strong className="config-mobile-code" aria-label={pending.code.split('').join(' ')}>{pending.code}</strong>
          <span className="nd-usage-caption">{remaining} 秒后失效</span>
        </div>
        <PreviewScope grant={pending} roles={roles} rooms={rooms}/>
        <p className="nd-usage-caption">如果名称或数字不同，或你没有发起配对，请拒绝。</p>
      </> : <p role="alert">无法核对电脑名称、确认码或授权范围，请拒绝并重新配对。</p>}
      <div className="config-mobile-row">
        <Button size="sm" disabled={blocked} onClick={() => decide(false)}>拒绝</Button>
        {valid && <Button size="sm" variant="primary" disabled={blocked} onClick={() => decide(true)}>名称和确认码一致，批准配对</Button>}
      </div>
    </div>;
  }
  if (invitation && !pending && remaining > 0 && hostName && invitation.hostName === hostName) {
    return <InvitationPanel invitation={invitation} hostName={hostName} roles={roles} rooms={rooms} remaining={remaining}
      blocked={blocked} submit={submit}/>;
  }
  if (!hostName) return <p role="alert">未能读取电脑名称，请检查本机服务后再配对。</p>;
  return <SelectGrant roles={roles} rooms={rooms} live={status.live} blocked={blocked} busy={busy} submit={submit}/>;
}

export function MobileDevicesGroup() {
  const confirm = useConfirm();
  const write = useWrite();
  const [status, setStatus] = useState<MobileStatus>();
  const [invitation, setInvitation] = useState<Invitation>();
  const [rotation, setRotation] = useState<Rotation>();
  const activeTicket = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState<Change['action']>();
  const [availability, setAvailability] = useState<'loading' | 'ready' | 'hidden' | 'offline'>('loading');
  const [changeError, setChangeError] = useState('');
  const [now, setNow] = useState(Date.now);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);

  // 保留地址、端口等未提交的输入。重新取得主机状态以前，不显示旧凭据或允许审批。
  const suspend = useCallback((reason: 'loading' | 'hidden' | 'offline') => {
    activeTicket.current = undefined;
    setInvitation(undefined);
    setRotation(undefined);
    setStatus(previous => previous?.pending ? { ...previous, pending: undefined } : previous);
    setAvailability(reason);
  }, []);

  const receive = useCallback((next: MobileStatus) => {
    // 旧宿主可能只返回空对象。沿用离线提示，避免本机设置页和其他对话入口一起卸载。
    if (!Array.isArray(next?.addresses) || !Array.isArray(next?.roles)) throw new Error('无法读取手机连接状态');
    const current = Date.now();
    if (activeTicket.current && activeTicket.current !== next.ticketId && !next.pending && !next.device) {
      setChangeError('原配对码已失效，请重新生成二维码。');
    }
    if (activeTicket.current !== next.ticketId || !next.running || next.pending || next.device) activeTicket.current = undefined;
    setInvitation(previous => next.pending || next.device || !next.running || previous?.hostName !== next.hostName?.trim()
      || previous?.ticketId !== next.ticketId
      ? undefined : previous);
    setRotation(previous => currentRotation(previous, next, current));
    setStatus(next.pending && (!next.running || next.device || next.pending.expiresAt <= current)
      ? { ...next, pending: undefined } : next);
    setNow(current);
    setAvailability('ready');
  }, []);

  const refresh = useCallback(async () => {
    if (document.hidden || reading.current || writing.current) return;
    const request = new AbortController();
    reading.current = request;
    try {
      const next = await api<MobileStatus>(endpoint, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]) });
      if (!request.signal.aborted) receive(next);
    } catch {
      if (!request.signal.aborted) suspend('offline');
    } finally {
      if (reading.current === request) reading.current = null;
    }
  }, [receive, suspend]);

  // Activity 恢复时先遮住旧配对码与授权；仅在主机复核票据后重新展示，保留地址和编辑草稿。
  useLayoutEffect(() => {
    setAvailability('loading');
    setBusy(undefined);
    const stop = () => {
      reading.current?.abort();
      writing.current?.abort();
      reading.current = writing.current = null;
    };
    const onVisibility = () => {
      if (!document.hidden) { setAvailability('loading'); void refresh(); return; }
      stop();
      suspend('hidden');
      setBusy(undefined);
    };
    void refresh();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [refresh, suspend]);

  const rotationExpiresAt = rotation?.code?.expiresAt;
  const expiresAt = rotationExpiresAt ?? status?.pending?.expiresAt ?? invitation?.expiresAt;
  const waiting = status?.device?.awaitingFirstSession;
  const call = status?.live?.current;
  const poll = availability === 'offline' || (availability === 'ready' && (status?.enabled || status?.remote?.enabled || waiting || call || status?.live?.enabled));
  const interval = poll ? (expiresAt || status?.rotationTicketId || waiting || (call && call.status !== 'unconfirmed') ? 1000 : 6000) : 0;
  useEffect(() => {
    if (!interval) return;
    const timer = window.setInterval(refresh, interval);
    return () => window.clearInterval(timer);
  }, [interval, refresh]);
  useEffect(() => {
    if (!expiresAt) return;
    let timer: number;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current < expiresAt) {
        timer = window.setTimeout(tick, Math.min(expiresAt - current, 1000));
        return;
      }
      if (rotationExpiresAt) {
        setRotation(previous => previous && { ...previous, code: undefined, notice: rotationExpired });
        void refresh();
        return;
      }
      setInvitation(undefined);
      setStatus(previous => previous?.pending ? { ...previous, pending: undefined } : previous);
      if (!writing.current) setChangeError('配对已过期，请重新生成二维码。');
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [expiresAt, rotationExpiresAt, refresh]);

  const submit = async (change: Change): Promise<boolean | void> => {
    if (document.hidden || writing.current || !status || availability !== 'ready') return;
    if (change.action === 'decide' && (status.pending?.requestId !== change.body.requestId || status.pending.expiresAt <= Date.now())) {
      void refresh();
      return;
    }
    if ((change.action === 'rotate' || change.action === 'rotate-cancel') &&
        (status.device?.deviceId !== change.body.deviceId || (change.action === 'rotate'
          ? rotationBlock(status) || status.rotationTicketId : status.rotationTicketId !== change.body.ticketId))) {
      void refresh();
      return;
    }
    const confirmation = change.action === 'update-cognition'
      ? { title: change.body.enabled ? '允许主角色跨端承接话题？' : '停止共享跨端认知？',
          description: change.body.enabled
            ? '仅限此主角色。电脑主窗口与手机可共享此后的约定、偏好、关系、近期情绪和牵挂。通话与群聊另需选留或批准。'
            : '旧授权和在途共享立即失效，再次开启也不会恢复原有共享内容。',
          confirmLabel: change.body.enabled ? '允许共享' : '停止共享' }
      : change.action === 'live' || change.action === 'live-review' || change.action === 'live-end' || change.action === 'live-forget'
      ? liveConfirmation(status.live, change)
      : change.action === 'add-role' || change.action === 'remove-role' || change.action === 'revoke'
        || change.action === 'update-room' || change.action === 'update-role'
        || change.action === 'add-room' || change.action === 'remove-room' || change.action === 'voice-grant' || change.action === 'remote'
        ? mobileConfirmation(status, change) : undefined;
    if (confirmation === null) {
      void refresh();
      return;
    }
    const request = new AbortController();
    writing.current = request;
    // 写入前取消尚未返回的轮询，旧状态不能覆盖批准、撤销或停机的回执。
    reading.current?.abort();
    reading.current = null;
    if (confirmation) {
      const accepted = await confirm({ ...confirmation, signal: request.signal });
      if (!accepted || request.signal.aborted) {
        if (writing.current === request) writing.current = null;
        return;
      }
    }
    const finish = write.beginWrite();
    if (!finish) { writing.current = null; return; }
    setChangeError('');
    setBusy(change.action);
    if (change.action === 'cancel' || change.action === 'decide' || change.action === 'config') {
      activeTicket.current = undefined;
      setInvitation(undefined);
    }
    if (change.action === 'rotate-cancel' || change.action === 'config' || change.action === 'revoke') setRotation(undefined);
    const options = {
      method: 'POST', body: change.body,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    };
    let reconcile = false;
    try {
      if (change.action === 'pair') {
        const code = await api<{ uri: string; expiresAt: number; ticketId?: string }>(endpoint + '/pair', options);
        if (request.signal.aborted) return;
        activeTicket.current = code.ticketId;
        setNow(Date.now());
        const rooms = change.body.rooms?.map(item => ({
          ...item, title: status.rooms?.find(room => room.roomId === item.roomId)?.title ?? '',
        }));
        setInvitation({ ...code, ...change.body, rooms, hostName: status.hostName?.trim() });
      } else if (change.action === 'rotate') {
        const { deviceId } = change.body;
        const code = await api<RotationCode>(endpoint + '/rotate', options);
        if (request.signal.aborted) return;
        const current = Date.now();
        if (!validRotationCode(code, deviceId, current)) throw new Error('MOBILE_ROTATION_INVALID');
        setNow(current);
        setStatus({ ...status, rotationTicketId: code.ticketId });
        setRotation({ deviceId, rotatedAt: status.device?.rotatedAt, code });
      } else {
        const next = await api<MobileStatus>(endpoint + '/' + change.action, options);
        if (request.signal.aborted) return;
        receive(next);
        if (change.action === 'remote' && next.device?.deviceId === change.body.deviceId && next.remote) {
          if (!next.remote.enabled) write.reportResult('已关闭外出直连', 'neutral');
          else if (next.remote.running) write.reportResult('电脑已开始监听 IPv6，请用手机流量验证', 'neutral');
          else write.reportResult('已保存直连设置，电脑暂未开始监听', 'neutral');
        }
        if (change.action === 'revoke') write.reportResult('已撤销手机授权');
        if (change.action === 'rotate-cancel' && next.device?.rotatedAt === status.device?.rotatedAt
            && next.rotationTicketId !== change.body.ticketId) write.reportResult('已取消本次换钥请求', 'neutral');
        if (change.action === 'update-role' || change.action === 'update-room') write.reportResult('已修改手机授权');
        if (change.action === 'add-role') write.reportResult('已添加单聊角色');
        if (change.action === 'update-cognition') write.reportResult(change.body.enabled ? '已开启主角色跨端认知' : '已停止共享');
        if (change.action === 'voice-grant') write.reportResult(change.body.allowCalls ? '已允许此单聊语音通话' : '已关闭此单聊语音通话');
        if (change.action === 'live') write.reportResult('已保存 GPT Live 语音设置');
        if (change.action === 'live-end') write.reportResult('已请求结束通话', 'neutral');
        if (change.action === 'live-review') write.reportResult('已释放通话占位，保留额度从核实起再计 24 小时');
        if (change.action === 'live-forget') write.reportResult('已删除本次通话的保留片段');
        if (change.action === 'remove-role') write.reportResult('已移除这位角色的手机授权');
        if (change.action === 'add-room') write.reportResult('已添加群聊');
        if (change.action === 'remove-room') write.reportResult('已移除这个群聊的手机授权');
        if (change.action === 'decide') {
          if (!change.body.approved) write.reportResult('已拒绝配对');
          else if (next.device?.awaitingFirstSession) write.reportResult('已批准配对', 'neutral');
          else if (next.device) write.reportResult('手机已配对');
        }
        if (change.action === 'cancel') write.reportResult('已取消配对');
      }
      return true;
    } catch (error) {
      if (request.signal.aborted) return;
      // 涉及密钥时不展示服务端原文，避免错误信息包含提交内容。
      setChangeError(change.action === 'live' && change.body.apiKey
        ? '未能确认语音设置已保存，请核对密钥和最新设置后重试。'
        : change.action === 'rotate' || change.action === 'rotate-cancel'
          ? '未能确认换钥请求的状态，请核对原手机和电脑上的最新状态后重试。' : errorText(error));
      suspend('loading');
      reconcile = true;
    } finally {
      finish();
      if (writing.current === request) {
        writing.current = null;
        setBusy(undefined);
        if (reconcile) void refresh();
      }
    }
  };

  const actions = { submit, busy, blocked: !!busy || write.busy || write.resuming };
  const host = status && <HostSettings key={[status.running, status.address, status.port].join('/')} status={status} refresh={refresh} {...actions}/>;
  const step = status?.running ? invitation || status.pending ? 3 : 2 : 1;
  return <div className="config-grp" id="config-local-mobile">
    <div className="config-grp-label">
      <b>{status?.device ? 'Android 手机' : '首次配对'}</b>
      {status && availability === 'ready' && <small>{status.running ? '局域网已开启'
        : status.remote?.running ? '仅 IPv6 监听中' : status.enabled ? '未能启动' : '已关闭'}</small>}
    </div>
    <div className="config-grp-fields config-mobile-fields">
      {availability === 'offline' && <div className="config-mobile-row">
        <span role="alert">暂时连不上本机服务，请检查连接后重试。</span>
        <Button size="sm" onClick={() => { setAvailability('loading'); void refresh(); }}>重试连接</Button>
      </div>}
      {availability === 'loading' && <p className="nd-usage-caption" role="status">正在读取手机连接状态…</p>}
      {status && <div className="config-mobile-content" hidden={availability !== 'ready'}>
        {!status.device && <ol className="config-pair-steps" aria-label="配对进度">
          {['连接家庭网络', '选择会话', '扫码并核对'].map((label, index) =>
            <li key={label} aria-current={step === index + 1 ? 'step' : undefined}>{index + 1}　{label}</li>)}
        </ol>}
        {!status.device && !status.running && host}
        {changeError && <p role="alert">{changeError}</p>}
        {busy === 'cancel' || busy === 'decide'
          ? <p role="status" className="nd-usage-caption">正在更新配对状态…</p>
          : <MobileAccess status={status} invitation={invitation} rotation={rotation} now={now} refresh={refresh} {...actions}/>}
        {(status.device || status.running) && <div className="config-mobile-network">
          <b>家庭局域网</b>{host}
        </div>}
        {status.live && <MobileLiveSettings live={status.live} roles={distinguishRoles(status.roles)}
          visible={availability === 'ready'} {...actions}/>}
      </div>}
    </div>
  </div>;
}
