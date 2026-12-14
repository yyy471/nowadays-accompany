export interface MemoryStatus {
  pendingEvidence: number;
  failedEvidence: number;
  deferredEvidence: number;
  runningBatchId: string | null;
  lastBatch: { status: 'running' | 'failed' | 'partial' | 'completed'; finishedAt: string | null } | null;
}

export function memoryProgress(status: MemoryStatus) {
  const { pendingEvidence, failedEvidence, runningBatchId, lastBatch } = status;
  const running = !!runningBatchId || lastBatch?.status === 'running';
  const failed = failedEvidence > 0 || lastBatch?.status === 'failed';
  const time = lastBatch?.finishedAt && new Date(lastBatch.finishedAt).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const state = running ? '正在整理记忆' : failed ? '上次有记忆未能整理' :
    lastBatch?.status === 'partial' ? '上次已整理部分记忆' : time ? '最近整理于 ' + time : '还没有整理过记忆';
  const pending = pendingEvidence + failedEvidence;
  // DL-223 默认保留 60 条，达到 60 + 20 的整理阈值才提示积压。
  return { text: state + '，' + (pending ? '还有 ' + pending + ' 条待整理。' : '暂无待整理记录。'),
    canRetry: !running && (failed || pendingEvidence >= 80) };
}
