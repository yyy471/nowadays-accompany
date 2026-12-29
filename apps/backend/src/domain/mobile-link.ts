import type { MobileBinding } from "./mobile.js";

export interface MobileAddress { address: string; name: string; mask: string }
export interface MobileRoomPermission {
  roomId: string;
  canSend: boolean;
  canNominate: boolean;
  canContinue: boolean;
}
export interface MobileRoomSelection extends MobileRoomPermission {
  title: string;
  generation: string;
  roster: string;
}
export interface MobileConfig { enabled: boolean; address: string; port: number }
export interface MobileDevice {
  binding: MobileBinding;
  snapshots: MobileSelection[];
  publicKey: string;
  pairedAt: string;
  rotatedAt?: string;
  remote?: MobileAddress;
  includeHistory: boolean;
}
export interface MobileSelection {
  builtinKey?: string | null;
  roleId: string;
  includeHistory?: boolean;
  name: string;
  generation: string;
  windowId: string;
}
export interface MobileAccess {
  load(): MobileLinkState;
  save(state: MobileLinkState): void;
  invalidated?(grantId: string): boolean;
  reserve?(chatId: string, executionId: string): void;
  lastCall?(roleId: string): number | null;
  contact?(roleId: string, chatId: string, kind: string, at: number): void;
  roles(): { roleId: string; name: string }[];
  exists(roleId: string): boolean;
  select(roleId: string): MobileSelection & { nextSequence: number; nextOrdinal: number };
}
export interface MobileLinkState {
  config: MobileConfig;
  home?: MobileAddress;
  identity?: string;
  device?: MobileDevice;
}

export interface MobilePacket {
  method: string;
  path: string;
  signal?: AbortSignal;
  upgrade?: (open: (stream: MobileEventStream) => void) => void;
  raw: Buffer;
  body: unknown;
  bearer: string;
  auth: { deviceId: string; nonce: string; signature: string };
}
// 单向唤醒通道。业务层不接收客户端数据，也没有发送任意正文的接口。
export const MOBILE_EVENT_HEARTBEAT_MS = 30_000;
export interface MobileEventStream {
  readonly signal: AbortSignal;
  onHeartbeat(listener: () => void): void;
  changed(): void;
  close(): void;
}
export interface MobileListener {
  readonly listening?: boolean;
  start(local: MobileAddress, port: number, tls: { key: string; cert: string },
    handler: (packet: MobilePacket) => Promise<unknown>): Promise<void>;
  stop(): Promise<void>;
}
