import type { OutboundNetwork } from "../model/outbound-network.js";
import { wholeSpeechCapabilities } from "./speech-capabilities.js";
import { outboundFetch } from "../model/outbound-fetch.js";
import {
  TtsCanceledError,
  TtsSynthesisFailedError,
} from "../domain/errors.js";
import type { SynthesizedAudio, VoiceLanguage } from "../domain/voice.js";
import {
  DEFAULT_TTS_TIMEOUT_MS,
  MAX_TTS_AUDIO_BYTES,
  createRequestScope,
  endpoint,
  readWavResponse,
  responseDetail,
} from "./transport.js";

export { DEFAULT_TTS_TIMEOUT_MS, MAX_TTS_AUDIO_BYTES } from "./transport.js";

export interface IndexTtsSynthesisInput {
  text: string;
  language: VoiceLanguage;
  referencePath: string;
  speed: number;
  emoAlpha: number;
  signal?: AbortSignal;
}

/** IndexTTS 小服务：POST /tts 返回 audio/wav；音色参考传服务可读取的绝对路径。 */
export class IndexTtsClient {
  // 旧桥接仅有强度系数，没有按句指定情绪的指令。
  readonly speechCapabilities = wholeSpeechCapabilities(false);

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number = DEFAULT_TTS_TIMEOUT_MS,
    private readonly maxAudioBytes: number = MAX_TTS_AUDIO_BYTES,
    private readonly outbound?: OutboundNetwork,
  ) {}

  async synthesize(input: IndexTtsSynthesisInput): Promise<SynthesizedAudio> {
    if (input.signal?.aborted) {
      throw new TtsCanceledError();
    }
    const scope = createRequestScope(
      this.baseUrl,
      input.signal,
      this.timeoutMs,
    );
    try {
      let response: Response;
      try {
        response = await outboundFetch(endpoint(this.baseUrl, "tts"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: input.text,
            lang: input.language,
            spk_audio_path: input.referencePath,
            emo_audio_path: null,
            emo_vector: null,
            emo_alpha: input.emoAlpha,
            duration_factor: durationFactor(input.speed),
          }),
          redirect: "manual",
          signal: scope.signal,
        }, this.outbound);
      } catch {
        throw scope.error();
      }
      if (isRedirect(response.status)) {
        scope.abortUpstream();
        await discardResponseBody(response);
        throw new TtsSynthesisFailedError("语音服务返回了重定向，已拒绝跟随", {
          status: response.status,
        });
      }
      if (!response.ok) {
        let detail: string;
        try {
          detail = await responseDetail(response);
        } catch {
          throw scope.error();
        }
        throw new TtsSynthesisFailedError(detail, {
          status: response.status,
        });
      }
      return await readWavResponse(response, scope, this.maxAudioBytes);
    } finally {
      scope.cleanup();
    }
  }
}

export function durationFactor(speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) {
    return 1;
  }
  return Math.round(Math.min(2, Math.max(0.5, 1 / speed)) * 1000) / 1000;
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** 手动重定向被拒绝后，尽快释放不打算读取的响应正文。 */
async function discardResponseBody(response: Response): Promise<void> {
  if (response.body === null) {
    return;
  }
  await response.body.cancel().catch(() => {});
}
