import type { Wake } from './data';

export function isFirstActivation(wake: Pick<Wake, 'wakeId'>) {
  return wake.wakeId.startsWith('first-activation:');
}

export function wakeText(wake: Pick<Wake, 'wakeId' | 'displayIntent'> & Partial<Pick<Wake, 'kind'>>) {
  if (isFirstActivation(wake)) return '从这时起开始记录活动。';
  return wake.kind === 'budget_resume' ? '额度恢复后继续原任务。' : wake.displayIntent ?? '';
}
