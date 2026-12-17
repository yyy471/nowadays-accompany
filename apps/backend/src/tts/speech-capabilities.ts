export interface SpeechCapabilities {
  streamingInput: boolean;
  streamingAudio: boolean;
  emotionControl: boolean;
  cancellation: boolean;
  timingMarks: boolean;
}

export interface StreamingSpeechSession {
  appendPublishedText(text: string): Promise<void>;
  finish(): Promise<void>;
  cancel(): Promise<void>;
}

/** 现有传输均支持 AbortSignal，只在整份 WAV 校验成功后交付。 */
export function wholeSpeechCapabilities(emotionControl: boolean): Readonly<SpeechCapabilities> {
  return Object.freeze({ streamingInput: false, streamingAudio: false, emotionControl, cancellation: true, timingMarks: false });
}
