import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import type { MobileDevice, MobilePacket, MobileRoomSelection, MobileSelection } from "../../domain/mobile-link.js";
import { hashMobile, sameSecret, signInValid } from "../../infra/mobile-tls.js";

export interface Scope {
  selections: MobileSelection[];
  rooms: MobileRoomSelection[];
  includeHistory: boolean;
  allowMessages: boolean;
  allowImages: boolean;
  allowCalls: boolean;
}
interface Ticket extends Scope {
  id: string;
  expiresAt: number;
  hash: string;
}
interface Pairing extends Scope {
  requestId: string;
  code: string;
  pollHash: string;
  publicKey: string;
  expiresAt: number;
  status: "pending" | "approved" | "denied";
  deviceId?: string;
}

const secret = () => randomBytes(32).toString("base64url");
const proof = z.strictObject({ ticket: z.string().length(43), publicKey: z.string().max(160), signature: z.string().max(110) });
const ticketRef = z.strictObject({ ticketId: z.string().uuid() });
const rotation = proof.extend(ticketRef.shape);
const rotationInvalid = () => new AppError(409, "MOBILE_ROTATION_INVALID", "更换码无效或已过期，请在电脑上重新生成");
const challenge = z.strictObject({ deviceId: z.string().uuid() });
const expired = () => new AppError(410, "MOBILE_PAIRING_EXPIRED", "配对已过期，请重新扫码");
const invalid = () => new AppError(401, "MOBILE_AUTH_FAILED", "无法核验手机身份");
const revoked = () => new AppError(403, "MOBILE_DEVICE_REVOKED", "设备已解绑，请重新配对");
export const mobileHostName = (hostId: string) => "家中电脑 · " + hostId.slice(0, 6);

/** 所有短期凭证只随当前监听实例存活。每份挑战只接受一次验证尝试。 */
export class MobileProofs {
  private ticket: Ticket | undefined;
  private replacement: { id: string; deviceId: string; expiresAt: number; hash: string } | undefined;
  private pairing: Pairing | undefined;
  private readonly nonces = new Map<string, number>();
  constructor(private readonly now: () => number) {}

  clear() {
    this.ticket = this.pairing = undefined;
    this.replacement = undefined;
    this.nonces.clear();
  }

  get pending() {
    const p = this.pairing;
    return p && p.status === "pending" && p.expiresAt > this.now() ? p : undefined;
  }

  get ticketId() {
    return this.ticket && this.ticket.expiresAt > this.now() ? this.ticket.id : undefined;
  }

  get rotationTicketId() {
    return this.replacement && this.replacement.expiresAt > this.now() ? this.replacement.id : undefined;
  }

  // 轮换仅对原绑定有效。签发更换码不打断正常请求，旧挑战在新公钥保存成功时统一作废。
  issueRotation(deviceId: string) {
    const ticket = secret(), ticketId = randomUUID(), expiresAt = this.now() + 120_000;
    this.replacement = { id: ticketId, deviceId, expiresAt, hash: hashMobile(ticket) };
    return { ticket, expiresAt, ticketId };
  }

  cancelRotation(deviceId: string, body: unknown) {
    const input = ticketRef.safeParse(body).data;
    if (!input) throw rotationInvalid();
    if (this.replacement?.id === input.ticketId && this.replacement.deviceId === deviceId) this.replacement = undefined;
    return { ok: true, ticketId: input.ticketId };
  }

  replacementKey(device: MobileDevice, body: unknown) {
    const input = rotation.safeParse(body).data;
    const issued = this.replacement;
    const { hostId, deviceId } = device.binding;
    if (!issued || !input || issued.deviceId !== deviceId || issued.id !== input.ticketId ||
        issued.expiresAt <= this.now() || !sameSecret(issued.hash, hashMobile(input.ticket)) ||
        device.publicKey === input.publicKey || !signInValid(input.publicKey, input.signature, [
          "nowadays-rotate-v1", hostId, deviceId, input.ticketId, input.ticket, input.publicKey,
        ])) throw rotationInvalid();
    return { publicKey: input.publicKey, ticketId: issued.id };
  }

  issue(scope: Scope) {
    if (this.pending) throw new AppError(409, "MOBILE_CONFIRM_PENDING", "请先处理当前配对请求");
    this.clear();
    const ticket = secret();
    const expiresAt = this.now() + 120_000;
    this.ticket = { ...scope, id: randomUUID(), expiresAt, hash: hashMobile(ticket) };
    return { ticket, expiresAt, ticketId: this.ticket.id };
  }

  cancel() {
    this.ticket = undefined;
    const pending = this.pending;
    if (pending) pending.status = "denied";
  }

  begin(hostId: string, body: unknown) {
    const ticket = this.ticket;
    const input = proof.safeParse(body).data;
    if (!ticket || !input || ticket.expiresAt <= this.now() || !sameSecret(ticket.hash, hashMobile(input.ticket))) {
      throw new AppError(403, "MOBILE_TICKET_INVALID", "配对码已失效，请重新生成");
    }
    const { publicKey, signature } = input;
    if (!signInValid(publicKey, signature, ["nowadays-pair-v1", hostId, input.ticket, publicKey])) throw invalid();
    this.ticket = undefined;
    const requestId = randomUUID(), pollToken = secret(), expiresAt = this.now() + 90_000;
    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    this.pairing = {
      requestId, code, publicKey, pollHash: hashMobile(pollToken), expiresAt, status: "pending",
      selections: ticket.selections, rooms: ticket.rooms, includeHistory: ticket.includeHistory, allowMessages: ticket.allowMessages,
      allowImages: ticket.allowImages,
      allowCalls: ticket.allowCalls,
    };
    return { requestId, pollToken, expiresAt, code, hostName: mobileHostName(hostId) };
  }

  decide(requestId: string, approve?: (scope: Scope, publicKey: string) => string) {
    const p = this.pending;
    if (!p || requestId !== p.requestId) throw expired();
    if (!approve) { p.status = "denied"; return; }
    p.deviceId = approve(p, p.publicKey);
    p.status = "approved";
    p.expiresAt = this.now() + 120_000;
  }

  poll(requestId: string, token: string) {
    const p = this.pairing;
    if (!p || p.requestId !== requestId || p.expiresAt <= this.now() || !sameSecret(p.pollHash, hashMobile(token))) throw expired();
    return { status: p.status, ...(p.deviceId && { deviceId: p.deviceId }) };
  }

  challenge(device: MobileDevice | undefined, body: unknown) {
    const input = challenge.safeParse(body).data;
    if (!input) throw invalid();
    if (!device || device.binding.deviceId !== input.deviceId) throw revoked();
    const now = this.now();
    for (const [key, ends] of this.nonces) if (ends <= now) this.nonces.delete(key);
    if (this.nonces.size >= 64) throw new AppError(429, "MOBILE_TRY_LATER", "稍后重试");
    const nonce = secret();
    this.nonces.set(nonce, now + 45_000);
    return { nonce };
  }

  verify(device: MobileDevice | undefined, packet: MobilePacket): MobileDevice {
    const { method, path, raw, auth: { nonce, signature, deviceId } } = packet;
    if (!deviceId) throw invalid();
    if (!device || device.binding.deviceId !== deviceId) throw revoked();
    const expiresAt = this.nonces.get(nonce);
    this.nonces.delete(nonce);
    if (!expiresAt || expiresAt <= this.now() || !signInValid(device.publicKey, signature, [
      "nowadays-mobile-v1", device.binding.hostId, deviceId, nonce, method, path, hashMobile(raw),
    ])) throw invalid();
    return device;
  }
}
