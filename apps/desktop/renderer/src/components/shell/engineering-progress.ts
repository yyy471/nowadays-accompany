import { openEventStream } from '../../conversation/event-stream';
import { api } from '../../api';

export interface EngineeringRound { executorId?: string; purpose?: 'build' | 'revise' | 'review' }
export interface RunningJob extends EngineeringRound { jobId: string; extId: string; title: string; startedAt: string }

export function engineeringRoundLabel({ executorId = 'pi', purpose = 'build' }: EngineeringRound) {
  const names: Record<string, string> = { pi: 'Pi', codex: 'Codex', claude: 'Claude Code' };
  return [Object.hasOwn(names, executorId) ? names[executorId] : executorId,
    { build: '开发', revise: '修订', review: '审查' }[purpose]].join(' · ');
}

export function subscribeEngineering(base: string, update: (jobs: RunningJob[]) => void) {
  const stream = openEventStream({
    initialBase: base,
    path: () => '/v1/engineering/events',
    events: {
      snapshot(items) {
        if (Array.isArray(items) && items.every(item => item && typeof item.jobId === 'string' &&
          typeof item.title === 'string' && typeof item.startedAt === 'string')) update(items);
      }
    }
  });
  return () => stream.close();
}

export function cancelEngineering(jobId: string) {
  return api('/v1/engineering/jobs/' + encodeURIComponent(jobId) + '/cancel', {method: 'POST'});
}

export function engineeringElapsed(startedAt: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
