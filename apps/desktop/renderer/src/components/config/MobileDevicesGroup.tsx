import { useCallback, useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Checkbox, Field, Input, SearchInput, Select, StatusDot, Switch, copyText, useConfirm, type ConfirmOptions } from '../../ui';
import { useWrite } from './write-runner';
import './mobile-devices.css';

type Grant = { roleIds: string[]; includeHistory: boolean; allowMessages?: boolean };
type RoleGrant = { roleId: string; title?: string; includeHistory: boolean; allowMessages: boolean };
type MobileDevice = Grant & {
  deviceId: string; pairedAt: string; roleGrants?: RoleGrant[]; awaitingFirstSession?: boolean; claimExpiresAt?: number;
};
type Invitation = Grant & { uri: string; expiresAt: number; hostName?: string };
type MobileStatus = {
  enabled: boolean;
  running: boolean;
  hostName?: string;
  address: string;
  port: number;
  addresses: { name: string; address: string }[];
  roles: { roleId: string; name: string; originalName?: string }[];
  device?: MobileDevice;
  pending?: Grant & { requestId: string; code: string; expiresAt: number };
  error?: string;
};
type Change =
  | { action: 'config'; body: { enabled: boolean; address: string; port: number } }
  | { action: 'pair'; body: Grant }
  | { action: 'decide'; body: { requestId: string; approved: boolean } }
  | { action: 'revoke'; body: { deviceId: string } }
  | { action: 'add-role'; body: { deviceId: string; roleId: string; includeHistory: boolean } }
  | { action: 'remove-role'; body: { deviceId: string; roleId: string } }
  | { action: 'cancel'; body: Record<string, never> };
type Actions = { blocked: boolean; busy?: Change['action']; submit: (change: Change) => void };
const endpoint = '/v1/mobile';
const maxRoles = 20;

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
        <Field label="端口" error={!available || ready ? undefined : '请输入 1024 至 65535 的整数。'}>
          <Input inputMode="numeric" required maxLength={5} value={port} disabled={blocked} onChange={event => setPort(event.target.value)}/>
        </Field>
        <Button size="sm" variant="ghost" disabled={blocked} onClick={refresh}>刷新地址</Button>
      </div>
    </>}
    <div className="config-mobile-row">
      <Switch label="允许手机通过局域网连接" checked={status.enabled} busy={busy === 'config'}
        disabled={blocked || (!status.enabled && !ready)} onCheckedChange={configure}/>
      {status.running && <code>{status.address}:{status.port}</code>}
      {status.enabled && !status.running && <Button size="sm" disabled={blocked || !ready} onClick={() => configure(true)}>重新启动</Button>}
    </div>
    {status.error && <p role="alert">{status.error}</p>}
  </>;
}

function distinguishRoles(roles: MobileStatus['roles']) {
  const counts = new Map<string, number>();
  for (const { name } of roles) counts.set(name, (counts.get(name) ?? 0) + 1);
  return roles.map(role => counts.get(role.name) === 1 ? role : {
    ...role, originalName: role.name, name: role.name + ' · #' + role.roleId.slice(-6),
  });
}

function validRoleIds(ids: string[], roles: MobileStatus['roles']) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= maxRoles && new Set(ids).size === ids.length
    && ids.every(id => !!id && roles.some(role => role.roleId === id));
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

function SelectGrant({ roles, blocked, busy, submit }: Actions & { roles: MobileStatus['roles'] }) {
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [includeHistory, setIncludeHistory] = useState(false);
  if (!roles.length) return <p className="nd-usage-caption">暂无可授权的单聊。请先在「角色管理」中添加角色。</p>;
  return <>
    <MobileRolePicker roles={roles} selection={roleIds} query={query} blocked={blocked} onQuery={setQuery} onSelect={setRoleIds}/>
    <p className="nd-usage-caption">请选择 1 至 {maxRoles} 位角色。手机发信会使用电脑配置的对话模型，可能产生费用。手机不能调用桌面工具。</p>
    <label className="config-checkbox-row">
      <Checkbox name="mobile-history" checked={includeHistory} disabled={blocked} onChange={event => setIncludeHistory(event.target.checked)}/>
      <span>允许同步所选角色已有的可见短信</span>
    </label>
    <p className="nd-usage-caption">默认仅允许同步配对后的新短信。即使不传历史，角色也可能根据以往的经历回复。</p>
    <div className="config-mobile-row">
      <Button size="sm" variant="primary" disabled={blocked || !validRoleIds(roleIds, roles)} busy={busy === 'pair'}
        onClick={() => submit({ action: 'pair', body: { roleIds, includeHistory, allowMessages: true } })}>生成配对二维码</Button>
    </div>
  </>;
}

function Scope({ grant, roles, roleGrants, remove, blocked }: {
  grant: Grant; roles: MobileStatus['roles']; roleGrants?: RoleGrant[]; remove?: (roleId: string) => void; blocked?: boolean;
}) {
  const entries = grant.roleIds.map(roleId => {
    const role = roles.find(item => item.roleId === roleId);
    const detail = roleGrants?.find(item => item.roleId === roleId);
    const permission = roleGrants ? detail : grant;
    const title = detail?.title;
    return {
      roleId, name: role?.name ?? '角色已不可用 · #' + roleId.slice(-6),
      phoneTitle: title && title !== (role?.originalName ?? role?.name) ? '手机显示为「' + title + '」' : undefined,
      label: !permission ? '权限待核对' : permission.allowMessages ? '可收发短信' : '仅查看角色',
      history: !permission?.allowMessages ? null : permission.includeHistory ? '包括已有的可见短信'
        : roleGrants ? '仅授权后的新短信' : '仅配对后的新短信',
    };
  });
  const first = entries[0];
  if (!first) return <p role="alert">没有可用的单聊授权。</p>;
  return <div className="config-mobile-scope">
    {remove ? <>
      <b>已授权 · {entries.length} 位角色</b>
      <div className="config-mobile-authorized">
        {entries.map(({ roleId, label, name, phoneTitle, history }) => <div key={roleId}>
          <div className="config-mobile-scope">
            <span>{label} · {name}</span>
            {phoneTitle && <span className="nd-usage-caption">{phoneTitle}</span>}
            {history && <span className="nd-usage-caption">{history}</span>}
          </div>
          <Button size="sm" variant="ghost" aria-label={'移除' + name + '的授权'}
            disabled={blocked} onClick={() => remove(roleId)}>移除授权</Button>
        </div>)}
      </div>
      {entries.some(item => item.history) && <span className="nd-usage-caption">手机发信按电脑配置调用模型。</span>}
    </> : <>
      <span>{first.label} · {entries.map(item => item.name).join('、')}</span>
      {first.phoneTitle && <span className="nd-usage-caption">{first.phoneTitle}</span>}
      {first.history
        ? <span>{first.history}，按电脑配置调用模型</span>
        : <span>如需收发短信，请撤销后重新授权。</span>}
    </>}
  </div>;
}

function AddRole({ device, roles, submit, blocked, busy }: Actions & { device: MobileDevice; roles: MobileStatus['roles'] }) {
  const [selection, setSelection] = useState('');
  const [history, setHistory] = useState(false);
  const candidates = roles.filter(role => !device.roleIds.includes(role.roleId));
  const roleId = candidates.some(role => role.roleId === selection) ? selection : '';
  if (device.roleIds.length >= maxRoles) return <p className="nd-usage-caption">已授权 {maxRoles} 位角色，请先移除一项再添加。</p>;
  if (!candidates.length) return null;
  return <div className="config-mobile-grant">
    <Field label="添加单聊角色">
      <Select truncateLabel name="mobile-add-role" value={roleId} disabled={blocked} onChange={event => {
        setSelection(event.target.value);
        setHistory(false);
      }}>
        <option value="">请选择一位未授权角色</option>
        {candidates.map(role => <option key={role.roleId} value={role.roleId}>{role.name}</option>)}
      </Select>
    </Field>
    <div className="config-mobile-row">
      <label className="config-checkbox-row">
        <Checkbox name="mobile-add-history" checked={!!roleId && history} disabled={!roleId || blocked}
          onChange={event => setHistory(event.target.checked)}/>
        <span>同步这位角色已有的可见短信</span>
      </label>
      <Button size="sm" disabled={!roleId || blocked} busy={busy === 'add-role'}
        onClick={() => submit({ action: 'add-role', body: { roleId, deviceId: device.deviceId, includeHistory: history } })}>添加角色</Button>
    </div>
  </div>;
}

export function mobileConfirmation(status: MobileStatus,
  change: Extract<Change, { action: 'add-role' | 'remove-role' | 'revoke' }>): ConfirmOptions | null {
  const device = status.device;
  if (!device || device.deviceId !== change.body.deviceId) return null;
  if (change.action === 'revoke') return {
    title: '撤销这部手机的授权？', confirmLabel: '撤销设备', tone: 'danger',
    description: '手机将无法继续收发消息，再次连接需要重新配对。离线手机上已保存的内容可能仍然可见。',
  };
  if (device.awaitingFirstSession) return null;
  const { roleId } = change.body;
  const name = distinguishRoles(status.roles).find(role => role.roleId === roleId)?.name;
  if (change.action === 'add-role') {
    if (!name || device.roleIds.includes(roleId) || device.roleIds.length >= maxRoles) return null;
    return {
      title: '允许手机与「' + name + '」收发短信？', confirmLabel: '确认添加',
      description: (change.body.includeHistory ? '手机也能同步这位角色已有的可见短信。' : '仅同步本次授权后的新短信。')
        + '手机发信会调用电脑配置的模型，可能产生费用。其他角色的授权保持不变。',
    };
  }
  if (device.roleIds.length <= 1 || !device.roleIds.includes(roleId)) return null;
  return {
    title: '移除「' + (name ?? '角色已不可用 · #' + roleId.slice(-6)) + '」的手机授权？', confirmLabel: '移除授权', tone: 'danger',
    description: '手机将无法再访问这段单聊，其他角色的授权保留。离线手机上已保存的内容可能仍然可见。',
  };
}

// 点击时重新检查有效期，避免窗口刚隐藏或计时器因休眠尚未更新时复制旧凭据。
export async function copyMobileInvitation(invitation: Invitation) {
  const active = () => !document.hidden && invitation.expiresAt > Date.now();
  if (!active()) return;
  const copied = await copyText(invitation.uri);
  if (active()) return copied ? 'copied' : 'failed';
}

function InvitationPanel({ invitation, hostName, roles, remaining, blocked, submit }: Actions & {
  invitation: Invitation; hostName: string; roles: MobileStatus['roles']; remaining: number;
}) {
  const [result, setResult] = useState<'copying' | 'copied' | 'failed'>();
  const copy = async () => {
    if (blocked || result === 'copying') return;
    setResult('copying');
    setResult(await copyMobileInvitation(invitation));
  };
  return <div className="config-mobile-row">
    <QRCodeSVG className="config-mobile-qr" value={invitation.uri} marginSize={4} size={224} level="M"
      role="img" aria-label="Android 手机配对二维码"/>
    <div className="config-mobile-grant">
      <b role="status">用 Android 伴侣端扫码</b>
      <span>电脑名称 · <b>{hostName}</b></span>
      <Scope grant={invitation} roles={roles}/>
      <p className="nd-usage-caption">也可以在手机上粘贴一次性链接。二维码和链接含配对凭据，请勿分享，{remaining} 秒后失效。</p>
      <div className="config-mobile-row">
        <Button size="sm" disabled={blocked} busy={result === 'copying'} onClick={copy}>复制一次性链接</Button>
        <Button size="sm" disabled={blocked} onClick={() => submit({ action: 'cancel', body: {} })}>取消配对</Button>
      </div>
      {result === 'copied' && <p className="nd-usage-caption" role="status">已复制。请仅粘贴到自己的手机，用后清除剪贴板。</p>}
      {result === 'failed' && <p role="alert">复制失败，请检查剪贴板权限或使用扫码配对。</p>}
    </div>
  </div>;
}

export function MobileAccess({ status, invitation, now, blocked, busy, submit }: Actions & {
  status: MobileStatus; invitation?: Invitation; now: number;
}) {
  const { device, pending } = status;
  const roles = distinguishRoles(status.roles);
  const hostName = status.hostName?.trim();
  const waiting = device?.awaitingFirstSession;
  const seconds = device?.claimExpiresAt && Math.ceil((device.claimExpiresAt - now) / 1000);
  if (device) return <>
    <div className="config-mobile-row" role="status">
      <StatusDot status={waiting ? 'dirty' : 'ok'} label={waiting ? '等待手机连接' : '已绑定一部 Android 手机'}/>
      {!waiting && <time dateTime={device.pairedAt}>{new Date(device.pairedAt).toLocaleString()}</time>}
    </div>
    {waiting && <p className="nd-usage-caption">
      请保持手机上的伴侣端打开。批准后两分钟内未连接，配对会自动取消。
      {seconds !== undefined && (seconds > 0 ? '还剩 ' + seconds + ' 秒。' : '正在核对连接结果…')}
    </p>}
    <Scope grant={device} roles={roles} roleGrants={waiting ? undefined : device.roleGrants}
      blocked={blocked} remove={!waiting && device.roleIds.length > 1
      ? roleId => submit({ action: 'remove-role', body: { deviceId: device.deviceId, roleId } }) : undefined}/>
    {!waiting && <AddRole key={[device.deviceId, ...device.roleIds].join('/')} device={device} roles={roles}
      submit={submit} blocked={blocked} busy={busy}/>}
    <div className="config-mobile-row">
      <Button size="sm" variant="danger" disabled={blocked} busy={busy === 'revoke'}
        onClick={() => submit({ action: 'revoke', body: { deviceId: device.deviceId } })}>撤销设备</Button>
      <span className="nd-usage-caption">{waiting ? '等待期间也可以手动撤销授权。' : '关闭局域网连接会保留绑定。更改已有角色的历史范围需重新授权。'}</span>
    </div>
  </>;
  if (!status.running) return null;
  const remaining = Math.ceil((((pending ?? invitation)?.expiresAt ?? 0) - now) / 1000);
  if (pending && remaining > 0) {
    // 只按本次请求中已冻结的授权审批，不能拿页面上的新勾选替换它。
    const valid = !!hostName && typeof pending.code === 'string' && /^\d{6}$/.test(pending.code) && !!pending.requestId
      && validRoleIds(pending.roleIds, roles) && typeof pending.includeHistory === 'boolean'
      && (pending.allowMessages === undefined || typeof pending.allowMessages === 'boolean');
    const decide = (approved: boolean) => submit({ action: 'decide', body: { requestId: pending.requestId, approved } });
    return <div className="config-mobile-grant" key={pending.requestId}>
      {valid ? <>
        <b role="status">请核对手机上的电脑名称和六位确认码</b>
        <span>电脑名称 · <b>{hostName}</b></span>
        <div className="config-mobile-row">
          <strong className="config-mobile-code" aria-label={pending.code.split('').join(' ')}>{pending.code}</strong>
          <span className="nd-usage-caption">{remaining} 秒后失效</span>
        </div>
        <Scope grant={pending} roles={roles}/>
        <p className="nd-usage-caption">如果名称或数字不同，或你没有发起配对，请拒绝。</p>
      </> : <p role="alert">无法核对电脑名称、确认码或授权范围，请拒绝并重新配对。</p>}
      <div className="config-mobile-row">
        <Button size="sm" disabled={blocked} onClick={() => decide(false)}>拒绝</Button>
        {valid && <Button size="sm" variant="primary" disabled={blocked} onClick={() => decide(true)}>名称和确认码一致，批准配对</Button>}
      </div>
    </div>;
  }
  if (invitation && !pending && remaining > 0 && hostName && invitation.hostName === hostName) {
    return <InvitationPanel invitation={invitation} hostName={hostName} roles={roles} remaining={remaining}
      blocked={blocked} submit={submit}/>;
  }
  if (!hostName) return <p role="alert">未能读取电脑名称，请检查本机服务后再配对。</p>;
  return <SelectGrant roles={roles} blocked={blocked} busy={busy} submit={submit}/>;
}

export function MobileDevicesGroup() {
  const confirm = useConfirm();
  const write = useWrite();
  const [status, setStatus] = useState<MobileStatus>();
  const [invitation, setInvitation] = useState<Invitation>();
  const [busy, setBusy] = useState<Change['action']>();
  const [availability, setAvailability] = useState<'loading' | 'ready' | 'hidden' | 'offline'>('loading');
  const [changeError, setChangeError] = useState('');
  const [now, setNow] = useState(Date.now);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);

  // 保留地址、端口等未提交的输入。重新取得主机状态以前，不显示旧凭据或允许审批。
  const suspend = useCallback((reason: 'loading' | 'hidden' | 'offline') => {
    setInvitation(undefined);
    setStatus(previous => previous?.pending ? { ...previous, pending: undefined } : previous);
    setAvailability(reason);
  }, []);

  const receive = useCallback((next: MobileStatus) => {
    // 旧宿主可能只返回空对象。沿用离线提示，避免本机设置页和其他对话入口一起卸载。
    if (!Array.isArray(next?.addresses) || !Array.isArray(next?.roles)) throw new Error('无法读取手机连接状态');
    const current = Date.now();
    setInvitation(previous => next.pending || next.device || !next.running || previous?.hostName !== next.hostName?.trim()
      ? undefined : previous);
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

  useEffect(() => {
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

  const expiresAt = status?.pending?.expiresAt ?? invitation?.expiresAt;
  const waiting = status?.device?.awaitingFirstSession;
  const poll = availability === 'offline' || (availability === 'ready' && (status?.enabled || waiting));
  const interval = poll ? (expiresAt || waiting ? 1000 : 6000) : 0;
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
      setInvitation(undefined);
      setStatus(previous => previous?.pending ? { ...previous, pending: undefined } : previous);
      if (!writing.current) setChangeError('配对已过期，请重新生成二维码。');
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  const submit = async (change: Change) => {
    if (document.hidden || writing.current || !status || availability !== 'ready') return;
    if (change.action === 'decide' && (status.pending?.requestId !== change.body.requestId || status.pending.expiresAt <= Date.now())) {
      void refresh();
      return;
    }
    const confirmation = change.action === 'add-role' || change.action === 'remove-role' || change.action === 'revoke'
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
    setInvitation(undefined);
    const options = {
      method: 'POST', body: change.body,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    };
    let reconcile = false;
    try {
      if (change.action === 'pair') {
        const code = await api<{ uri: string; expiresAt: number }>(endpoint + '/pair', options);
        if (request.signal.aborted) return;
        setNow(Date.now());
        setInvitation({ ...code, ...change.body, hostName: status.hostName?.trim() });
      } else {
        const next = await api<MobileStatus>(endpoint + '/' + change.action, options);
        if (request.signal.aborted) return;
        receive(next);
        if (change.action === 'revoke') write.reportResult('已撤销手机授权');
        if (change.action === 'add-role') write.reportResult('已添加单聊角色');
        if (change.action === 'remove-role') write.reportResult('已移除这位角色的手机授权');
        if (change.action === 'decide') {
          if (!change.body.approved) write.reportResult('已拒绝配对');
          else if (next.device?.awaitingFirstSession) write.reportResult('已批准配对', 'neutral');
          else if (next.device) write.reportResult('手机已配对');
        }
        if (change.action === 'cancel') write.reportResult('已取消配对');
      }
    } catch (error) {
      if (request.signal.aborted) return;
      setChangeError(errorText(error));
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
  return <div className="config-grp" id="config-local-mobile">
    <div className="config-grp-label">
      <b>移动设备</b>
      {status && availability === 'ready' && <small>{status.running ? '局域网已开启' : status.enabled ? '未能启动' : '已关闭'}</small>}
    </div>
    <div className="config-grp-fields config-mobile-fields">
      {availability === 'offline' && <div className="config-mobile-row">
        <span role="alert">暂时连不上本机服务，请检查连接后重试。</span>
        <Button size="sm" onClick={() => { setAvailability('loading'); void refresh(); }}>重试连接</Button>
      </div>}
      {availability === 'loading' && <p className="nd-usage-caption" role="status">正在读取移动设备状态…</p>}
      {status && <div className="config-mobile-content" hidden={availability !== 'ready'}>
        <HostSettings key={[status.running, status.address, status.port].join('/')} status={status} refresh={refresh} {...actions}/>
        {busy === 'cancel' || busy === 'decide'
          ? <p role="status" className="nd-usage-caption">正在更新配对状态…</p>
          : <MobileAccess status={status} invitation={invitation} now={now} {...actions}/>}
        {changeError && <p role="alert">{changeError}</p>}
      </div>}
    </div>
  </div>;
}
