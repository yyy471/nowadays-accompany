import type { ModelChoice } from '../../../../backend/src/domain/model-directory';
import type { NovelSummary } from '../../../../backend/src/domain/novel';
import type { StyleCollection, WritingEdit } from '../../../../backend/src/domain/writing-style';
import type { Extraction, ExtractionRequest, ExtractionSettings, Metered, ReadingOptions, ResumeInfo, TrialResult, WritingStep, WritingTrial } from '../../../../backend/src/domain/writing-workshop';
import { api } from '../api';
import { stream } from '../stories/story-api';

export type Pool = StyleCollection & { models: ModelChoice[] };
type Result<T> = { type: 'progress'; step: WritingStep } | { type: 'result'; result: Metered<T> };
const path = '/v1/writing-styles';

function books(files: File[], options?: ReadingOptions) {
  const form = new FormData();
  for (const book of files) form.append('books', book);
  if (options) form.append('options', JSON.stringify(options));
  return form;
}

async function request<T>(route: string, body: FormData | WritingTrial, signal: AbortSignal, update: (step: WritingStep) => void) {
  let answer: Metered<T> | undefined;
  await stream<Result<T>>(path + route, body, signal, event => {
    if (event.type === 'progress') update(event.step);
    else if (event.type === 'result') answer = event.result;
  });
  if (!answer) throw new Error('没有收到完整结果，请检查连接。');
  return answer;
}

export const writing = {
  portrait: (roleId: string, mode: 'short' | 'scene', signal: AbortSignal) =>
    api<{ text: string; shortened: boolean }>('/v1/roles/' + encodeURIComponent(roleId) + '/writing-context?mode=' + mode, { signal }),
  list: (signal?: AbortSignal) => api<Pool>(path, { signal }),
  edit: (body: WritingEdit) => api<Pool>(path, { method: 'PUT', body }),
  inspect: (files: File[], options: ExtractionSettings | undefined, signal: AbortSignal) =>
    api<{ books: NovelSummary[]; calls: number; resume?: ResumeInfo }>(path + '/inspect', { method: 'POST', signal, body: books(files, options) }),
  extract: (files: File[], data: ExtractionRequest, signal: AbortSignal, update: (step: WritingStep) => void) =>
    request<Extraction>('/extract', books(files, data), signal, update),
  discard: (id: string) => api(path + '/import/' + id, { method: 'DELETE' }),
  trial: (data: WritingTrial, signal: AbortSignal, update: (step: WritingStep) => void) =>
    request<TrialResult>('/trial', data, signal, update),
};
