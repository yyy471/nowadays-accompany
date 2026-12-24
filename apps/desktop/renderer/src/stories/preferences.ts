import { identity, modelOption } from '../../../../backend/src/domain/model-directory';
import { builtinWritingStyles } from '../../../../backend/src/domain/writing-style';
import type { LibraryData, StoryOptions, StoryProject } from './story-api';

export function newProject(models: LibraryData['models']): StoryProject {
  const first = models.find(m => m.kind === 'text' && m.enabled && m.modelName.trim());
  return { idea: '', plan: null, options: {
    writer: first ? identity(first) : null,
    writing: { card: builtinWritingStyles[0]!, extra: '' },
    director: null, fallback: true, painter: null, drawing: 'keyframes', imageLimit: null,
    pace: 'balanced', background: 'natural', perspective: 'first', style: '',
  } };
}

export function validOptions(options: StoryOptions, models?: LibraryData['models']) {
  if (models) return !!modelOption(models, 'text', options.writer) &&
    (!options.director || !!modelOption(models, 'text', options.director)) &&
    (!options.painter || !!modelOption(models, 'image', options.painter));
  return !!options.writer?.modelName.trim() && [options.director, options.painter].every(model => !model || model.modelName.trim());
}
export const drawingNames = { manual: '全手动', places: '仅新地点', keyframes: '自动关键帧', cinema: '电影全帧沉浸' };
export const paceNames = { linger: '驻留细品', balanced: '自然追读', brisk: '紧凑推进' };
export const voiceNames = { first: '第一人称', second: '第二人称', third: '第三人称' };

export function optionsSummary(o: StoryOptions) {
  const painting = o.painter ? drawingNames[o.drawing] : '本地艺术封面';
  return [o.writer?.modelName || '未选择文字服务', o.director ? '独立导演' : '单模型统筹', painting].join(' · ');
}
