import { describeVoiceFailure } from '../../voice-config';

export const PREVIEW_EMOTION_PRESETS = ['温柔', '开心', '傲娇', '撒娇', '俏皮', '委屈', '激动', '生气', '平静'];

export const DEFAULT_PREVIEW_TEXT = '这是一段语音试听文本。';

export type PlaybackSource = 'preview' | 'reference';

/** DL-205：字段所属的纸笺分组与表单顺序，用于提交时展开并聚焦首错。 */
export const VOICE_FIELD_GROUP: Record<string, string> = {
  serviceId: '服务', ttsEngine: '服务',
  sourceKind: '音色', voiceId: '音色', referenceAssetId: '音色', referenceMode: '音色', referenceText: '音色',
  language: '表现', speed: '表现',
};
export const VOICE_FIELD_ORDER = ['serviceId', 'ttsEngine', 'sourceKind', 'voiceId', 'referenceAssetId',
  'referenceMode', 'referenceText', 'language', 'speed'];

export function failureText(reason: unknown): string {
  if (reason instanceof Error) {
    return describeVoiceFailure({
      code: (reason as { code?: string | null }).code ?? null,
      message: reason.message,
    });
  }
  return describeVoiceFailure({ message: String(reason) });
}
