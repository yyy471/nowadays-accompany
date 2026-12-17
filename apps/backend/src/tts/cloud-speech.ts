import type { OutboundNetwork } from "../model/outbound-network.js";
import { wholeSpeechCapabilities } from "./speech-capabilities.js";
import type { VoiceServiceConfig } from "../domain/voice-service.js";
import type { VoiceProbeResult } from "../domain/voice.js";
import { AppError } from "../domain/errors.js";
import { cloudMediaRequest, cloudModels } from "../model/cloud-media.js";
import { createRequestScope, readWavResponse, MAX_TTS_AUDIO_BYTES } from "./transport.js";
import type { UnifiedTtsSynthesisInput } from "./unified-tts-client.js";

type Speech = NonNullable<VoiceServiceConfig["speech"]>;

export function cloudSpeechCapabilities(model: string) {
  return wholeSpeechCapabilities(/^gpt-4o-mini-tts/.test(model));
}

function token(config: Speech) {
  const value = process.env[config.keyEnv];
  if (!value) throw new AppError(400, "VOICE_KEY_MISSING", "请设置云端语音密钥环境变量并重启应用");
  return value;
}

export async function probeSpeech(url: string, config: Speech, signal: AbortSignal, outbound?: OutboundNetwork): Promise<VoiceProbeResult> {
  const models = await cloudModels(url, token(config), signal, outbound);
  return {
    protocol: "nowadays-tts-v1", service: "OpenAI 兼容语音", model: config.model, ready: models.includes(config.model),
    capabilities: { referenceModes: [], languages: [], presetVoices: true, speed: { min: 0.25, max: 4 } },
    voices: ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"].map(id => ({ id, label: id })),
  };
}

export async function synthesizeSpeech(url: string, config: Speech, input: UnifiedTtsSynthesisInput, timeout: number, outbound?: OutboundNetwork) {
  if (input.source.kind !== "preset") throw new AppError(400, "VOICE_PRESET_REQUIRED", "云端语音仅支持预置音色");
  const scope = createRequestScope(url, input.signal, timeout);
  try {
    const response = await cloudMediaRequest(url, token(config), "/audio/speech", scope.signal, {
      model: config.model, voice: input.source.voiceId, input: input.text, response_format: "wav",
      ...(input.speed !== null && { speed: input.speed }),
      ...(input.emotion && cloudSpeechCapabilities(config.model).emotionControl && { instructions: input.emotion }),
    }, outbound);
    return await readWavResponse(response, scope, MAX_TTS_AUDIO_BYTES);
  } catch (error) {
    if (scope.signal.aborted) throw scope.error();
    throw error;
  } finally { scope.cleanup(); }
}
