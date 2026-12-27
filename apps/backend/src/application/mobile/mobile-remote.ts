import { AppError } from "../../domain/errors.js";
import type { MobileAddress, MobileLinkState, MobileListener, MobilePacket } from "../../domain/mobile-link.js";
import { mobileCertificate, mobileIPv6Addresses, mobilePin, publicIPv6 } from "../../infra/mobile-tls.js";
import { MobileProofs } from "./mobile-proofs.js";

export type RemoteChange = { enabled: false; deviceId: string } | {
  enabled: true; deviceId: string; address: string; previousAddress: string; port: number;
};

interface Endpoint {
  deviceId: string;
  address: MobileAddress;
  port: number;
}

function matches(a: Endpoint, b?: Endpoint) {
  return b && a.deviceId === b.deviceId && a.port === b.port && a.address.address === b.address.address &&
    a.address.name === b.address.name && a.address.mask === b.address.mask;
}

const waiting = "正在等待原 IPv6 地址恢复。地址变化后，请重新选择并让手机同步。";

// 外网只持有独立监听器和短期挑战。签名身份、授权和消息仍由同一台主机管理。
export class MobileRemote {
  readonly proofs: MobileProofs;
  private active: Endpoint | undefined;
  private startedAt = 0;
  private failure = "";
  private lastContactAt: number | undefined;
  private stopped: Promise<void> = Promise.resolve();

  constructor(private readonly listener: MobileListener, private readonly state: () => MobileLinkState,
    private readonly closing: () => boolean, private readonly now: () => number,
    private readonly addresses: () => MobileAddress[] = mobileIPv6Addresses) {
    this.proofs = new MobileProofs(now);
  }

  private choices() {
    const { config, home } = this.state();
    if (!config.enabled || !home) return [];
    try {
      const all = this.addresses();
      return all.filter(item => item.name === home.name && item.mask &&
        (publicIPv6(item.address) === item.address || (home.address === "127.0.0.1" && item.address === "::1")) &&
        all.filter(other => other.address === item.address).length === 1);
    } catch { return []; }
  }

  select(change: Extract<RemoteChange, { enabled: true }>) {
    const { config, device } = this.state();
    if (change.port !== config.port || (device?.remote?.address ?? "") !== change.previousAddress) {
      throw new AppError(409, "MOBILE_ENDPOINT_CHANGED", "连接配置已变化，请刷新后再试");
    }
    const chosen = this.choices().find(item => item.address === change.address);
    if (!chosen) throw new AppError(400, "MOBILE_INVALID_ADDRESS", "请选择家庭网卡当前可用的 IPv6 地址");
    return { ...chosen };
  }

  private approved(): Endpoint | undefined {
    if (this.closing()) return;
    const { device, config, identity } = this.state();
    const selected = device?.remote;
    if (!config.enabled || !device || !selected || !identity || device.binding.hostId !== mobilePin(identity)) return;
    const current = this.choices().find(item => item.address === selected.address &&
      item.name === selected.name && item.mask === selected.mask);
    if (current) return { deviceId: device.binding.deviceId, address: current, port: config.port };
  }

  get running() { return !!this.active && !this.closing(); }
  get generation() { return this.active; }

  available() {
    if (!this.active) return false;
    if (this.listener.listening !== false && matches(this.active, this.approved())) return true;
    this.failure = waiting;
    this.retire();
    return false;
  }

  contacted() { this.lastContactAt = this.now(); }

  status() {
    const selected = this.state().device?.remote;
    const running = this.available();
    return {
      enabled: !!selected, running,
      addresses: this.choices().map(({ name, address }) => ({ name, address })),
      ...(selected && { name: selected.name, address: selected.address }),
      ...(selected && !running && { error: this.failure || waiting }),
      ...(running && this.lastContactAt !== undefined && { lastContactAt: this.lastContactAt }),
    };
  }

  endpoint() {
    const { device, config } = this.state();
    // 暂时离线仍保留原地址。只有主动关闭时才通知手机清除。
    return device?.remote ? { address: device.remote.address, port: config.port, running: this.available() } : null;
  }

  // 先停止授权新请求，再回收连接。手机自行解绑时允许当前响应写完。
  retire(reply = false) {
    this.active = undefined;
    this.lastContactAt = undefined;
    this.proofs.clear();
    const afterReply = reply ? new Promise<void>(resolve => setImmediate(resolve)) : Promise.resolve();
    this.stopped = Promise.all([this.stopped, afterReply]).then(() => this.listener.stop()).catch(() => {
      this.failure = "关闭外网连接时发生错误，请重新启动电脑应用。";
    });
    return this.stopped;
  }

  async resume(receive: (data: MobilePacket) => Promise<unknown>) {
    const expected = this.approved();
    if (this.active && matches(this.active, expected) && this.listener.listening !== false &&
        this.now() - this.startedAt <= 300 * 86_400_000) return;
    if (this.active) await this.retire();
    await this.stopped;
    if (!expected || !matches(expected, this.approved())) {
      if (this.state().device?.remote) this.failure = waiting;
      return;
    }
    try {
      const identity = this.state().identity!;
      const tls = await mobileCertificate(identity, expected.address.address);
      // 生成证书和启动套接字期间都可能撤权、换网或退出。
      if (!matches(expected, this.approved())) return;
      await this.listener.start(expected.address, expected.port, tls, receive);
      if (!matches(expected, this.approved())) { await this.retire(); return; }
      this.startedAt = this.now();
      this.active = expected;
      this.failure = "";
    } catch {
      this.failure = "无法监听所选 IPv6 地址，请核对地址和端口占用。局域网设置不受影响。";
      await this.retire();
    }
  }
}
