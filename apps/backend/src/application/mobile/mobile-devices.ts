import { randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { mobileSession, revokeMobileChats, type MobileBinding, type MobileGrant } from "../../domain/mobile.js";
import { MOBILE_EVENT_HEARTBEAT_MS } from "../../domain/mobile-link.js";
import type { MobileAccess, MobileAddress, MobileConfig, MobileDevice, MobileEventStream, MobileLinkState,
  MobileListener, MobilePacket, MobileRoomPermission, MobileSelection } from "../../domain/mobile-link.js";
import { roomChanged } from "./mobile-room-grants.js";
import { mobileAddresses, mobileCertificate, mobilePin, newHostIdentity } from "../../infra/mobile-tls.js";
import { mobileHostName, MobileProofs, type Scope } from "./mobile-proofs.js";
import { MobileRemote, type RemoteChange } from "./mobile-remote.js";
import type { MobileChats } from "./mobile-chats.js";
import type { MobileCalls } from "./mobile-calls.js";

type DirectOptions = { allowImages?: boolean; allowCalls?: boolean };

const offline = () => new AppError(409, "MOBILE_OFFLINE", "请先启用手机连接");
const unavailable = () => new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "角色或主会话已变更，请重新授权");
const roleIds = (scope: Pick<Scope, "selections">) => scope.selections.map(item => item.roleId);

// 同名会话在两端展示同一标题。只给新增重名项附加标记，撤销其他角色不会导致改名。
function distinguish(grants: readonly MobileGrant[]) {
  const used = new Set<string>();
  return grants.map(grant => {
    const base = grant.kind === "direct" ? grant.title ?? grant.peer.name : grant.title;
    let title = base;
    let n = 1;
    while (used.has(title.trim())) title = base + " · " + ++n;
    used.add(title.trim());
    return title === base ? grant : { ...grant, title };
  });
}

export class MobileDevices {
  private cache: MobileLinkState | undefined;
  private readonly proofs: MobileProofs;
  private readonly remote: MobileRemote | undefined;
  private get online() { return !this.closing && (this.running || this.remote?.running === true); }
  private claim: { device: MobileDevice; expires: number } | undefined;
  private running = false;
  private closing = false;
  private failure = "";
  private barrier = Promise.resolve();
  private watcher: ReturnType<typeof setTimeout> | undefined;
  private observedAt: number | undefined;
  private startedAt = 0;
  private interrupted = false;
  private restartPending = false;
  private homeGeneration = 0;
  private lastContact: { deviceId: string; at: number } | undefined;
  private events: { stream: MobileEventStream; external: boolean; foreground: boolean; at: number; wake: () => void } | undefined;
  private lastForegroundAt: number | undefined;

  constructor(private readonly access: MobileAccess, private readonly listener: MobileListener,
    private readonly addresses: () => MobileAddress[] = mobileAddresses, private readonly now: () => number = Date.now,
    private readonly chats?: MobileChats, readonly calls?: MobileCalls,
    remote?: MobileListener, remoteAddresses?: () => MobileAddress[]) {
    this.proofs = new MobileProofs(now);
    if (remote) this.remote = new MobileRemote(remote, () => this.state, () => this.closing, now, remoteAddresses);
    calls?.bind(owner => {
      try {
        const device = this.state.device;
        if (!device || !this.online || !this.state.config.enabled || device.binding.hostId !== this.pin) return false;
        const grant = calls.owns(device.binding, owner);
        const snapshot = grant && device.snapshots.find(s => s.roleId === grant.peer.roleId && s.windowId === grant.windowId);
        if (!snapshot) return false;
        this.revalidate(snapshot);
        return true;
      } catch { return false; }
    });
    this.chats?.rooms?.bind(scope => {
      try {
        const device = this.state.device;
        return !!(device && this.online && this.state.config.enabled &&
          device.binding.hostId === this.pin && this.chats?.rooms?.authorized(device.binding, scope));
      } catch { return false; }
    });
  }

  private get state() { return this.cache ??= this.access.load(); }
  private save(next: MobileLinkState) {
    const previous = this.cache?.device;
    this.access.save(next);
    this.cache = next;
    if (previous?.binding !== next.device?.binding || previous?.publicKey !== next.device?.publicKey) {
      this.events?.stream.close();
      this.lastForegroundAt = undefined;
      this.chats?.wakeChanges();
    } else if (this.events?.external && previous?.remote !== next.device?.remote) this.events.stream.close();
    this.calls?.changed(next.device?.binding);
  }

  private get pin() {
    if (!this.state.identity) throw offline();
    return mobilePin(this.state.identity);
  }

  // 批准与领取分开。手机中途退出时不会留下无法使用、永久占位的绑定。
  private get current() {
    if (this.claim && this.claim.expires <= this.now()) {
      this.claim = undefined;
      this.proofs.clear();
    }
    return this.state.device ?? this.claim?.device;
  }

  status() {
    if (this.running) this.available();
    const { config } = this.state;
    const device = this.current;
    const pending = this.proofs.pending;
    return {
      ...config, running: this.running, addresses: this.homes().map(({ address, name }) => ({ address, name })),
      ...(this.remote && this.state.device && { remote: this.remote.status() }),
      ...(this.proofs.ticketId && { ticketId: this.proofs.ticketId }),
      ...(this.proofs.rotationTicketId && { rotationTicketId: this.proofs.rotationTicketId }),
      ...(this.calls && { live: this.calls.settings.status() }),
      ...(this.state.identity && { hostName: mobileHostName(this.pin) }),
      roles: this.access.roles(), rooms: this.chats?.rooms?.list() ?? [], ...(this.failure && { error: this.failure }),
      ...(device && { device: {
        deviceId: device.binding.deviceId, scopeVersion: device.binding.scopeVersion, roleIds: device.snapshots.map(r => r.roleId),
        ...(this.lastContact?.deviceId === device.binding.deviceId && { lastContactAt: this.lastContact.at }),
        roomGrants: device.binding.grants.flatMap(g => g.kind === "group" ? [{ roomId: g.roomId, title: g.title,
          canSend: g.canSend, canNominate: !!g.canNominate, canContinue: !!g.canContinue, includeHistory: !!g.includeHistory }] : []),
        roleGrants: device.binding.grants.flatMap(g => g.kind === "direct" ? [{
          roleId: g.peer.roleId, title: g.title ?? g.peer.name, allowMessages: g.canSend, canImage: g.canImage === true,
          canCall: g.canCall === true,
          includeHistory: device.snapshots.find(s => s.roleId === g.peer.roleId)?.includeHistory ?? device.includeHistory,
        }] : []),
        includeHistory: device.includeHistory, pairedAt: device.pairedAt,
        ...(device.rotatedAt && { rotatedAt: device.rotatedAt }),
        allowMessages: device.binding.grants.some(g => g.canSend),
        allowImages: device.binding.grants.some(g => g.kind === "direct" && g.canImage),
        allowCalls: device.binding.grants.some(g => g.kind === "direct" && g.canCall),
        ...(this.claim && { awaitingFirstSession: true, claimExpiresAt: this.claim.expires }),
      } }),
      ...(pending && { pending: {
        requestId: pending.requestId, code: pending.code, expiresAt: pending.expiresAt,
        roleIds: roleIds(pending), includeHistory: pending.includeHistory,
        rooms: pending.rooms.map(({ roomId, title, canSend, canNominate, canContinue }) =>
          ({ roomId, title, canSend, canNominate, canContinue })),
        allowMessages: pending.allowMessages,
        allowImages: pending.allowImages,
        allowCalls: pending.allowCalls,
      } }),
    };
  }

  private queued(action: () => Promise<void>) {
    const run = this.barrier.then(action);
    this.barrier = run.catch(() => undefined);
    return run;
  }

  // 仅对已经启用的服务检查网络。不依赖 Electron 窗口可见，也能等开机时未就绪的网卡。
  private watch() {
    clearTimeout(this.watcher);
    if (this.closing || !this.cache?.config.enabled) return;
    this.watcher = setTimeout(() => { void this.resume(); }, 15_000);
    this.watcher.unref();
  }

  private homes() {
    try {
      const list = this.addresses();
      // 两块网卡同时报告同一地址时无法确认要开放的子网，等待用户排除歧义。
      return list.filter(item => list.filter(other => item.address === other.address).length === 1);
    } catch { return []; }
  }

  private approvedHome() {
    const { config, home } = this.state;
    const local = this.homes().find(a => a.address === config.address);
    return local && (!home || home.address === local.address && home.name === local.name && home.mask === local.mask)
      ? local : undefined;
  }

  private clockJumped(now: number) {
    const elapsed = now - (this.observedAt ?? now);
    return elapsed > 45_000 || elapsed < -5000;
  }

  // 在唤醒后的首个请求上也核验，不能把定时器的等待窗口当作临时授权的延长期。
  private available(external = false) {
    if (this.closing) return false;
    const now = this.now();
    if (this.clockJumped(now)) {
      this.events?.stream.close();
      this.lastForegroundAt = undefined;
      this.restartPending = true;
      this.observedAt = now;
      this.claim = undefined;
      this.proofs.clear();
      this.remote?.proofs.clear();
      this.calls?.changed();
    }
    if (external) return !!this.state.device && this.remote?.available() === true;
    if (!this.running) return false;
    const broken = !this.approvedHome() || this.listener.listening === false;
    if (broken) {
      if (this.events && !this.events.external) this.events.stream.close();
      this.running = false;
      this.interrupted = true;
      this.claim = undefined;
      this.proofs.clear();
      if (!this.remote?.available()) this.calls?.changed();
      this.failure = "家庭网络已变化，正在等待原连接恢复。";
    }
    return !broken;
  }

  async resume() {
    try {
      await this.queued(async () => {
        if (this.closing) return;
        this.calls?.recover();
        if (!this.state.config.enabled) return;
        const now = this.now();
        const jumped = this.restartPending || this.clockJumped(now);
        this.observedAt = now;
        // 睡眠、时钟回退或监听失效时废弃旧连接与临时口令，长期设备身份不变。
        const home = this.approvedHome();
        if (jumped) await this.stop();
        else if (this.interrupted || (this.running && (!home || this.listener.listening === false ||
            now - this.startedAt > 300 * 86_400_000))) await this.stop(false);
        if (!this.closing && !this.running) await this.start();
        if (!this.closing) await this.resumeRemote();
      });
    } catch { this.failure = "未能恢复手机连接，请在设置中重试"; }
    finally { this.watch(); }
  }

  async configure(config: MobileConfig) {
    await this.queued(async () => {
      if (this.closing) throw offline();
      const home = config.enabled && this.homes().find(a => a.address === config.address);
      if (config.enabled && (!home ||
          !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535)) {
        throw new AppError(400, "MOBILE_INVALID_ADDRESS", "请重新选择本机家庭网络地址和端口");
      }
      await this.stop();
      this.failure = "";
      if (this.closing) throw offline();
      const identity = this.state.identity ?? (config.enabled ? newHostIdentity() : undefined);
      const next = { ...this.state, config, ...(identity && { identity }), ...(home && { home: { ...home } }) };
      // 总开关关闭或家庭配置改变后，不能把外网授权自动迁移到新端口或网卡。
      if (next.device?.remote && (!home || config.port !== this.state.config.port ||
          home.address !== this.state.home?.address || home.name !== this.state.home.name || home.mask !== this.state.home.mask)) {
        const { remote: _removed, ...device } = next.device;
        next.device = device;
      }
      this.save(next);
      this.observedAt = this.now();
      this.watch();
      if (config.enabled) {
        await this.start();
        await this.resumeRemote();
      }
    });
    return this.status();
  }

  private async resumeRemote() {
    await this.remote?.resume(packet => this.receive(packet, true));
    if (!this.online) this.calls?.changed();
  }

  async configureRemote(change: RemoteChange) {
    await this.queued(async () => {
      if (!this.remote || this.closing) throw offline();
      const device = this.boundDevice(change.deviceId);
      const { remote: _previous, ...current } = device;
      if (change.enabled) {
        if (!this.available()) throw offline();
        this.save({ ...this.state, device: { ...current, remote: this.remote.select(change) } });
        await this.resumeRemote();
      } else {
        this.save({ ...this.state, device: current });
        await this.remote.retire();
        if (!this.online) this.calls?.changed();
      }
    });
    return this.status();
  }

  private async start() {
    const { config, identity } = this.state;
    const local = this.approvedHome();
    if (!local || !identity) {
      this.failure = "正在等待原家庭网络恢复。网卡、地址或子网发生变化时，请核对后重新启动。";
      return;
    }
    try {
      // 兼容只保存过 IPv4 地址的旧绑定，首次恢复后记住这块网卡及其获准子网。
      if (!this.state.home) this.save({ ...this.state, home: { ...local } });
      const tls = await mobileCertificate(identity, local.address);
      if (this.closing) return;
      if (!this.approvedHome()) throw offline();
      await this.listener.start(local, config.port, tls, packet => this.receive(packet));
      this.startedAt = this.now();
      this.running = !this.closing;
      this.failure = "";
    } catch {
      this.failure = "无法启动，请检查所选地址和端口是否可用";
      await this.stop(false);
    }
  }

  private async stop(all = true) {
    if (all) this.restartPending = false;
    this.homeGeneration++;
    this.running = false;
    this.interrupted = false;
    this.claim = undefined;
    this.proofs.clear();
    if (all || !this.events?.external) this.events?.stream.close();
    if (all) this.lastForegroundAt = undefined;
    if (all) this.chats?.wakeChanges();
    if (all || !this.remote?.running) this.calls?.changed();
    await Promise.all([this.listener.stop(), all ? this.remote?.retire() : undefined,
      this.closing ? this.calls?.close() : undefined]);
  }

  close() {
    this.closing = true;
    clearTimeout(this.watcher);
    this.running = false;
    return this.queued(() => this.stop());
  }

  issue(ids: string[], includeHistory: boolean, allowMessages = false, permissions: MobileRoomPermission[] = [],
    options: DirectOptions = {}) {
    if (!this.available()) throw offline();
    if (this.current) throw new AppError(409, "MOBILE_ALREADY_PAIRED", "请先撤销已配对设备");
    if (ids.length + permissions.length < 1 || ids.length > 20 || new Set(ids).size !== ids.length) throw unavailable();
    if (permissions.length > 20 || new Set(permissions.map(p => p.roomId)).size !== permissions.length ||
        (permissions.length && !this.chats?.rooms)) throw roomChanged();
    const rooms = permissions.map(p => this.chats!.rooms!.select(p));
    const selections = ids.map(roleId => {
      const { name, windowId, generation } = this.access.select(roleId);
      return { roleId, name, windowId, generation };
    });
    const allowImages = allowMessages && ids.length > 0 && options.allowImages === true;
    const allowCalls = allowMessages && ids.length > 0 && !!this.calls && options.allowCalls === true;
    const { ticket, expiresAt, ticketId } = this.proofs.issue({ selections, rooms, includeHistory, allowMessages, allowImages, allowCalls });
    const { address, port } = this.state.config;
    const params = new URLSearchParams({ v: "1", address, port: String(port), pin: this.pin, ticket });
    return { uri: "nowadays://pair?" + params.toString(), expiresAt, ticketId };
  }

  cancel() {
    this.proofs.cancel();
    return this.status();
  }

  private boundDevice(id: string) {
    const device = this.state.device;
    if (!device || device.binding.deviceId !== id || device.binding.hostId !== this.pin) {
      throw new AppError(409, "MOBILE_DEVICE_CHANGED", "请先完成配对并核对已绑定的手机");
    }
    return device;
  }

  private allowRotation(id: string) {
    const device = this.boundDevice(id);
    if (this.calls?.settings.status().current) {
      throw new AppError(409, "MOBILE_ROTATION_BUSY", "请先结束通话并核对结果，再更换手机密钥");
    }
    return device;
  }

  issueRotation(deviceId: string) {
    if (!this.available()) throw offline();
    this.allowRotation(deviceId);
    const { ticket, ticketId, expiresAt } = this.proofs.issueRotation(deviceId);
    const query = new URLSearchParams({ v: "1", pin: this.pin, deviceId, ticketId, ticket });
    return { uri: "nowadays://rotate?" + query.toString(), expiresAt, ticketId };
  }

  cancelRotation(deviceId: string, ticketId: string) {
    this.boundDevice(deviceId);
    this.proofs.cancelRotation(deviceId, { ticketId });
    return this.status();
  }

  private rotateKey(deviceId: string, body: unknown) {
    const device = this.allowRotation(deviceId);
    const { publicKey, ticketId } = this.proofs.replacementKey(device, body);
    const rotatedAt = new Date(this.now()).toISOString();
    this.save({ ...this.state, device: { ...device, publicKey, rotatedAt } });
    this.proofs.clear();
    this.remote?.proofs.clear();
    return { ok: true, ticketId, rotatedAt };
  }

  private revalidate(snapshot: MobileSelection) {
    const live = this.access.select(snapshot.roleId);
    if (live.generation !== snapshot.generation || live.windowId !== snapshot.windowId) throw unavailable();
    return live;
  }

  private directGrant(snapshot: MobileSelection, history: boolean, canSend: boolean, options: DirectOptions): MobileGrant {
    const { roleId, name, windowId, nextSequence, nextOrdinal } = this.revalidate(snapshot);
    if (name !== snapshot.name) throw unavailable();
    return { kind: "direct", chatId: randomUUID(), canSend: canSend && !!this.chats, windowId,
      ...(canSend && this.chats && options.allowImages === true && { canImage: true }),
      ...(canSend && this.calls && this.chats && options.allowCalls === true && { canCall: true }),
      fromOrdinal: history ? 1 : nextOrdinal,
      fromSequence: history ? 1 : nextSequence, peer: { memberId: randomUUID(), roleId, name } };
  }

  private approve(scope: Scope, publicKey: string) {
    if (!this.running || this.current) throw offline();
    const grants = distinguish([
      ...scope.selections.map(item => this.directGrant(item, scope.includeHistory, scope.allowMessages, scope)),
      ...scope.rooms.map(item => this.chats!.rooms!.grant(item, scope.includeHistory)),
    ]);
    const deviceId = randomUUID();
    const binding: MobileBinding = { hostId: this.pin, deviceId, grants, active: true, scopeVersion: 1 };
    this.claim = { expires: this.now() + 120_000, device: { publicKey, binding, pairedAt: new Date(this.now()).toISOString(),
      snapshots: scope.selections, includeHistory: scope.includeHistory } };
    return deviceId;
  }

  decide(id: string, approved: boolean) {
    if (!this.available()) throw offline();
    this.proofs.decide(id, approved ? (scope, key) => this.approve(scope, key) : undefined);
    return this.status();
  }

  revoke(id: string, fromRemote = false) {
    if (this.current?.binding.deviceId !== id) {
      throw new AppError(409, "MOBILE_DEVICE_CHANGED", "已配对的设备发生变化，请刷新");
    }
    const { device: _removed, ...rest } = this.state;
    this.save(rest);
    this.claim = undefined;
    this.proofs.clear();
    void this.remote?.retire(fromRemote);
    return this.status();
  }

  addRole(deviceId: string, roleId: string, includeHistory: boolean, options: DirectOptions = {}) {
    const device = this.state.device;
    if (!device || device.binding.deviceId !== deviceId || device.snapshots.length >= 20 ||
        device.snapshots.some(s => s.roleId === roleId) || !this.chats) throw unavailable();
    const { name, windowId, generation } = this.access.select(roleId);
    const snapshot = { roleId, name, windowId, generation, includeHistory };
    // 重新授权始终分配新会话与成员编号，不能接收上一次授权留下的待发消息。
    const grant = this.directGrant(snapshot, includeHistory, true, options);
    const binding = { ...device.binding, active: true, scopeVersion: device.binding.scopeVersion + 1,
      grants: distinguish([...device.binding.grants, grant]) };
    this.save({ ...this.state, device: { ...device, binding, snapshots: [...device.snapshots, snapshot] } });
    return this.status();
  }

  private editableDevice(deviceId: string, expectedScopeVersion: number) {
    const device = this.boundDevice(deviceId);
    if (device.binding.scopeVersion !== expectedScopeVersion) {
      throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权已更新，请重新核对后再保存");
    }
    if (this.calls?.settings.status().current || this.proofs.rotationTicketId) {
      throw new AppError(409, "MOBILE_GRANT_BUSY", "请先处理通话或密钥更新，再修改授权");
    }
    return device;
  }

  // 校验、计算边界和持久化在同一个同步步骤完成，不先移除会话，也不影响其他授权。
  private replaceGrant(device: MobileDevice, current: MobileGrant, next: MobileGrant, snapshots = device.snapshots) {
    const grants = device.binding.grants.map(item => item === current ? next : item);
    const binding = { ...device.binding, grants, scopeVersion: device.binding.scopeVersion + 1 };
    this.save({ ...this.state, device: { ...device, binding, snapshots } });
    return this.status();
  }

  updateRole(change: { deviceId: string; expectedScopeVersion: number; roleId: string; includeHistory: boolean; allowImages: boolean }) {
    const { deviceId, expectedScopeVersion, roleId, includeHistory, allowImages } = change;
    const device = this.editableDevice(deviceId, expectedScopeVersion);
    const snapshot = device.snapshots.find(item => item.roleId === roleId);
    const current = device.binding.grants.find(g => g.kind === "direct" && g.peer.roleId === roleId);
    if (!snapshot || current?.kind !== "direct" || !current.canSend || !this.chats || snapshot.windowId !== current.windowId) {
      throw unavailable();
    }
    const live = this.revalidate(snapshot);
    const historyChanged = (snapshot.includeHistory ?? device.includeHistory) !== includeHistory;
    if (!historyChanged && !!current.canImage === allowImages) return this.status();
    const updated = { ...snapshot, name: live.name, includeHistory };
    // 历史范围变化需要新会话，防止旧游标与待发消息跨越新边界。只改图片时保持原水位。
    const next = historyChanged
      ? { ...this.directGrant(updated, includeHistory, true, { allowImages, allowCalls: !!current.canCall }), ...(current.title && { title: current.title }) }
      : { ...current, canImage: allowImages };
    return this.replaceGrant(device, current, next, device.snapshots.map(item => item === snapshot ? updated : item));
  }

  updateRoom(change: MobileRoomPermission & { deviceId: string; expectedScopeVersion: number; includeHistory: boolean }) {
    const { deviceId, expectedScopeVersion, includeHistory, roomId, canSend, canContinue, canNominate } = change;
    const device = this.editableDevice(deviceId, expectedScopeVersion);
    const rooms = this.chats?.rooms;
    const current = device.binding.grants.find(g => g.kind === "group" && g.roomId === roomId);
    if (!rooms || current?.kind !== "group" || rooms.refresh(current) !== current) throw roomChanged();
    const choice = rooms.select({ roomId, canSend, canContinue, canNominate });
    const historyChanged = !!current.includeHistory !== includeHistory;
    if (!historyChanged && current.canSend === canSend && !!current.canContinue === canContinue &&
        !!current.canNominate === canNominate) return this.status();
    const next = historyChanged
      ? { ...rooms.grant(choice, includeHistory), title: current.title }
      : { ...current, canSend, canContinue, canNominate, audienceVersion: randomUUID() };
    return this.replaceGrant(device, current, next);
  }

  voiceGrant(deviceId: string, roleId: string, allowCalls: boolean) {
    const device = this.state.device;
    const item = device?.snapshots.find(s => s.roleId === roleId);
    const current = device?.binding.grants.find(g => g.kind === "direct" && g.peer.roleId === roleId);
    if (!this.calls || !device || device.binding.deviceId !== deviceId || !item || current?.kind !== "direct" ||
        !current.canSend || current.windowId !== item.windowId) throw unavailable();
    if (!!current.canCall === allowCalls) return this.status();
    // 关闭权限不得依赖角色当前能否运行。启用时重新核对原授权快照。
    if (allowCalls) this.revalidate(item);
    const grants = device.binding.grants.map(g => g === current ? { ...current, canCall: allowCalls } : g);
    const binding = { ...device.binding, grants, scopeVersion: device.binding.scopeVersion + 1 };
    this.save({ ...this.state, device: { ...device, binding } });
    return this.status();
  }

  removeRole(deviceId: string, roleId: string) {
    const device = this.state.device;
    if (!device || device.binding.deviceId !== deviceId || device.binding.grants.length < 2 ||
        !device.snapshots.some(s => s.roleId === roleId)) throw unavailable();
    this.dropRoles(device, new Set([roleId]));
    return this.status();
  }

  addRoom(deviceId: string, choice: MobileRoomPermission, history: boolean) {
    const device = this.state.device;
    const rooms = this.chats?.rooms;
    if (!device || device.binding.deviceId !== deviceId || !rooms ||
        device.binding.grants.filter(g => g.kind === "group").length >= 20 ||
        device.binding.grants.some(g => g.kind === "group" && g.roomId === choice.roomId)) throw roomChanged();
    const grant = rooms.grant(rooms.select(choice), history);
    const binding = { ...device.binding, scopeVersion: device.binding.scopeVersion + 1,
      grants: distinguish([...device.binding.grants, grant]) };
    this.save({ ...this.state, device: { ...device, binding } });
    return this.status();
  }

  removeRoom(deviceId: string, roomId: string) {
    const device = this.state.device;
    const grant = device?.binding.grants.find(g => g.kind === "group" && g.roomId === roomId);
    if (!device || device.binding.deviceId !== deviceId || !grant || device.binding.grants.length < 2) throw roomChanged();
    const { binding } = revokeMobileChats(device.binding, [grant.chatId]);
    this.save({ ...this.state, device: { ...device, binding } });
    return this.status();
  }

  private dropRoles(device: MobileDevice, lost: Set<string>) {
    const chatIds = device.binding.grants.filter(g => g.kind === "direct" && lost.has(g.peer.roleId)).map(g => g.chatId);
    const { binding } = revokeMobileChats(device.binding, chatIds);
    const reduced = { ...device, binding, snapshots: device.snapshots.filter(s => !lost.has(s.roleId)) };
    this.save({ ...this.state, device: reduced });
    return binding;
  }

  desktopRead(roleId: string, windowId: string, change?: Parameters<MobileChats["desktopRead"]>[2]) {
    if (!this.chats) throw offline();
    const result = this.chats.desktopRead(roleId, windowId, change);
    if (change) this.events?.wake();
    return result;
  }

  private binding(device: MobileDevice, paused: Set<string>) {
    if (!this.online || device !== this.current || device.binding.hostId !== this.pin) throw offline();
    const lost = new Set<string>();
    for (const item of device.snapshots) {
      if (!this.access.exists(item.roleId)) { lost.add(item.roleId); continue; }
      try {
        const live = this.access.select(item.roleId);
        if (live.generation !== item.generation || live.windowId !== item.windowId) lost.add(item.roleId);
      } catch (error) {
        // 角色库暂时不可用不能拖垮其余会话。保留原授权和草稿，单独禁止读取与发送。
        if (this.claim || !(error instanceof AppError) || error.code !== "MOBILE_ROLE_UNAVAILABLE") throw error;
        paused.add(item.roleId);
      }
    }
    const grants: MobileGrant[] = [];
    let changed = false;
    for (const grant of device.binding.grants) {
      if (grant.kind === "direct") {
        if (!lost.has(grant.peer.roleId)) grants.push(grant);
        continue;
      }
      try {
        const live = this.chats?.rooms?.refresh(grant);
        if (live !== grant) changed = true;
        if (live) grants.push(live);
      } catch {
        if (this.claim) throw roomChanged();
        paused.add(grant.chatId);
        grants.push(grant);
      }
    }
    if (lost.size || changed) {
      if (this.claim) throw unavailable();
      const binding = { ...device.binding, grants: distinguish(grants), scopeVersion: device.binding.scopeVersion + 1 };
      this.save({ ...this.state, device: { ...device, binding, snapshots: device.snapshots.filter(s => !lost.has(s.roleId)) } });
      return binding;
    }
    return device.binding;
  }

  mayReply(roleId: string, windowId: string, internalId: string) {
    try {
      const { device, config } = this.state;
      if (this.closing || !this.chats || !config.enabled || !device || device.binding.hostId !== this.pin) return false;
      const snapshot = device.snapshots.find(item => item.roleId === roleId);
      if (!snapshot) return false;
      this.revalidate(snapshot);
      return this.chats.mayReply(device.binding, roleId, windowId, internalId);
    } catch { return false; }
  }

  // 仅向本机路由提供本角色的连接状态。普通请求、未领取的配对和旧授权都不能证明手机在线。
  contactPresence(roleId: string, windowId: string) {
    try {
      const { device, config } = this.state;
      if (this.closing || !config.enabled || !this.chats || !device?.binding.active || device.binding.hostId !== this.pin ||
          !device.binding.grants.some(g => g.kind === "direct" && g.canSend && g.fromOrdinal &&
            g.peer.roleId === roleId && g.windowId === windowId)) return;
      const snapshot = device.snapshots.find(s => s.roleId === roleId && s.windowId === windowId);
      if (!snapshot) return;
      this.revalidate(snapshot);
      const active = this.events;
      if (active) {
        const elapsed = this.now() - active.at;
        if (elapsed < 0 || elapsed >= 2 * MOBILE_EVENT_HEARTBEAT_MS || !this.available(active.external)) active.stream.close();
      }
      return { online: !!this.events, foreground: this.events?.foreground === true,
        ...(this.lastForegroundAt !== undefined && { lastForegroundAt: this.lastForegroundAt }) };
    } catch { return; }
  }

  private async receive(data: MobilePacket, external = false): Promise<unknown> {
    if (!this.available(external)) throw offline();
    const generation = external ? this.remote?.generation : this.homeGeneration;
    const { method, path, body } = data;
    if (external && (path.startsWith("/mobile/v1/pairing/") || path.startsWith("/mobile/v1/devices/self/rotation"))) {
      throw new AppError(403, "MOBILE_LOCAL_ONLY", "请连接原家庭网络操作");
    }
    if (method === "POST" && path === "/mobile/v1/pairing/requests") return this.proofs.begin(this.pin, body);
    const match = /^\/mobile\/v1\/pairing\/requests\/([a-f0-9-]{36})$/.exec(path);
    if (method === "GET" && match) return this.proofs.poll(match[1]!, data.bearer);
    const proofs = external ? this.remote!.proofs : this.proofs;
    const current = external ? this.state.device : this.current;
    if (method === "POST" && path === "/mobile/v1/auth/challenges") return proofs.challenge(current, body);
    const device = proofs.verify(current, data);
    this.lastContact = { deviceId: device.binding.deviceId, at: this.now() };
    if (external) this.remote!.contacted();
    if (method === "POST" && path === "/mobile/v1/devices/self/rotation") {
      return this.rotateKey(device.binding.deviceId, body);
    }
    if (method === "POST" && path === "/mobile/v1/devices/self/rotation/resolve") {
      // 旧钥仍有效才会进入这里。确认原票据作废和答复在同一同步操作内完成，迟到的换钥请求不能再提交。
      this.boundDevice(device.binding.deviceId);
      return this.proofs.cancelRotation(device.binding.deviceId, body);
    }
    if (method === "DELETE" && path === "/mobile/v1/devices/self") {
      this.revoke(device.binding.deviceId, external);
      return { ok: true };
    }
    const paused = new Set<string>();
    const binding = this.binding(device, paused);
    const client = { hostId: binding.hostId, deviceId: binding.deviceId, protocolVersion: 1 };
    if (method === "GET" && path === "/mobile/v1/session") {
      const session = mobileSession(binding, client);
      if (this.claim) {
        this.save({ ...this.state, device });
        this.claim = undefined;
      }
      const { address, port } = this.state.config;
      return { ...session, hostName: mobileHostName(binding.hostId), ...(this.chats && { avatars: true, events: true }),
        ...(this.remote && { endpoints: { via: external ? "ipv6" : "lan",
          lan: { address, port }, ipv6: this.remote.endpoint() } }) };
    }
    if (this.claim) throw new AppError(403, "MOBILE_SESSION_REQUIRED", "请先确认配对结果");
    if (this.calls && /^\/mobile\/v1\/calls(?:[/?]|$)/.test(path)) return this.calls.receive(binding, data, paused);
    const verify = () => {
      // 图片解码和同步等待期间可以调整另一入口。仅在当前监听、签名身份与授权全部保持时继续。
      if (!this.available(external) || generation !== (external ? this.remote?.generation : this.homeGeneration)) throw offline();
      const latest = this.current;
      if (path.startsWith("/mobile/v1/changes?") && latest?.binding.deviceId !== device.binding.deviceId) {
        throw new AppError(403, "MOBILE_DEVICE_REVOKED", "设备已解绑，请重新配对");
      }
      if (!latest || latest.publicKey !== device.publicKey) throw offline();
      paused.clear();
      const live = this.binding(latest, paused);
      if (live !== binding) throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权范围已变更");
      return live;
    };
    const chats = this.chats;
    if (chats && data.upgrade) {
      const target = /^\/mobile\/v1\/events\?scopeVersion=([1-9]\d{0,8})&mode=(foreground|background)$/.exec(path);
      if (method !== "GET" || !target) throw new AppError(400, "MOBILE_INVALID_REQUEST", "手机请求格式不正确");
      if (Number(target[1]) !== binding.scopeVersion) throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权范围已变更");
      mobileSession(binding, client);
      return data.upgrade(stream => {
        // 一个已绑定设备只保留最新连接。切换前后台或网络时，旧连接的迟到心跳不能覆盖新状态。
        this.events?.stream.close();
        const wake = chats.subscribe(binding, paused, verify, stream);
        if (stream.signal.aborted) return;
        const active = { stream, wake, external, foreground: target[2] === "foreground", at: this.now() };
        this.events = active;
        if (active.foreground) this.lastForegroundAt = active.at;
        stream.signal.addEventListener("abort", () => {
          if (this.events === active) this.events = undefined;
        }, { once: true });
        stream.onHeartbeat(() => {
          if (this.events !== active || !this.available(external) || stream.signal.aborted) return stream.close();
          active.at = this.now();
          if (active.foreground) this.lastForegroundAt = active.at;
          this.lastContact = { deviceId: binding.deviceId, at: active.at };
          if (external) this.remote!.contacted();
        });
      });
    }
    if (chats) {
      const result = await chats.receive(binding, data, paused, verify);
      if (method === "POST" && path.startsWith("/mobile/v1/chats/")) this.events?.wake();
      return result;
    }
    throw new AppError(404, "MOBILE_NOT_FOUND", "没有此操作");
  }
}
