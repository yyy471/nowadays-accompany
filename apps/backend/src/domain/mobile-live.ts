// 手机只持有本次 WebRTC 协商结果。模型身份、上游会话、用量和转写的可信来源是电脑。
export type LiveSignal =
  | { type: "started" }
  | { type: "usage"; seconds: number }
  | { type: "closed"; seconds?: number }
  | { type: "transcript"; eventId: string; speaker: "user" | "role"; delta: string; startMs: number; endMs: number }
  | { type: "incomplete" }
  | { type: "error" }
  | { type: "disconnected" };

export interface LiveControl {
  // 返回 false 表示控制连接尚不能发送关闭事件。
  requestClose(): boolean;
  dispose(): void;
}

export type CallStatus = "dialing" | "ready" | "connected" | "reconnecting" | "closing" | "ended" | "failed" | "unconfirmed";
export type MemoryStatus = "off" | "pending" | "available" | "saved" | "discarded" | "incomplete" | "expired";

export interface CallSegment {
  id: string;
  speaker: "user" | "role";
  text: string;
}

export interface CallRecord {
  callId: string;
  owner: string;
  registered: number;
  digest: string;
  status: CallStatus;
  limitSeconds: number;
  connectedAt?: number;
  finishedAt?: number;
  usageSeconds: number;
  usageFinal: boolean;
  memory: MemoryStatus;
  memoryDigest?: string;
  grantId?: string;
  policyVersion?: number;
  voiceEpoch?: string;
  code?: string;
  reviewedAt?: number;
}

// 只供 Live 使用的本地档案，不能将桌面合成服务的音色当作上游参数。
export interface VoiceProfile {
  voiceProfileId: string; profileVersion: number;
  speedBand: "slow" | "normal" | "brisk";
  expressiveness: "gentle" | "balanced" | "lively";
  supportedModes: ("style" | "live")[];
}

export interface LiveOptions {
  voiceProfiles?: Record<string, VoiceProfile>;
  version: number;
  enabled: boolean;
  limitSeconds: number;
  dailySeconds: number;
}

export const isCallTerminal = (status: CallStatus) => status === "ended" || status === "failed" || status === "unconfirmed";

export interface LiveTransport {
  create(input: { apiKey: string; offer: string; instructions: string; signal: AbortSignal; beforeDispatch?: () => void }):
    Promise<{ sessionId: string; answer: string }>;
  attach(input: { apiKey: string; sessionId: string; signal: AbortSignal },
    onEvent: (signal: LiveSignal) => void): Promise<LiveControl>;
}

// 只在本地参数被拒或上游已明确拒绝建会时使用。其余异常均按结果未知处理。
export class LiveRejected extends Error {
  constructor(readonly code: "MOBILE_CALL_OFFER_INVALID" | "MOBILE_CALL_ACCESS_DENIED" | "MOBILE_CALL_REJECTED" |
    "MOBILE_CALL_CANCELLED" | "MOBILE_CALL_UNAVAILABLE") {
    super(code);
    this.name = "LiveRejected";
  }
}
