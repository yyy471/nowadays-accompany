export type StudyLevel = 'off' | 'soft' | 'standard';

export function studyLevel(value: string | null): StudyLevel {
  return value === 'soft' || value === 'standard' ? value : 'off';
}

/** 每个现场独占一条循环。用音频时钟做淡出，窗口隐藏后不依赖渲染帧或计时器。 */
export function createStudySound(load: (context: AudioContext, night: boolean) => Promise<AudioBuffer>) {
  let context: AudioContext | undefined;
  let track: { source: AudioBufferSourceNode; volume: GainNode; night: boolean; start: number } | undefined;
  const buffers = new Map<boolean, Promise<AudioBuffer>>();
  const offsets = new Map<boolean, number>();
  let revision = 0;
  let availableAt = 0;
  let disposed = false;

  function release() {
    const ctx = context;
    if (!ctx || !disposed || (ctx.state === 'running' && ctx.currentTime < availableAt)) return;
    context = undefined;
    void ctx.close();
  }

  function fadeOut() {
    if (!track || !context) return;
    const { source, volume, night, start } = track;
    track = undefined;
    const now = context.currentTime;
    availableAt = now < start ? start : now + 0.32;
    volume.gain.cancelAndHoldAtTime(now);
    volume.gain.linearRampToValueAtTime(0, availableAt);
    offsets.set(night, ((offsets.get(night) ?? 0) + availableAt - start) % source.buffer!.duration);
    source.stop(availableAt);
  }

  async function update(level: StudyLevel, night: boolean, live: boolean, speaking: boolean) {
    if (disposed) return;
    const request = ++revision;
    if (level === 'off' || !live) { fadeOut(); return; }
    if (track && track.night !== night) fadeOut();
    try {
      const ctx = context ??= new AudioContext();
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      if (!track) {
        if (!buffers.has(night)) {
          buffers.set(night, load(ctx, night).catch(error => { buffers.delete(night); throw error; }));
        }
        const buffer = await buffers.get(night)!;
        if (request !== revision || disposed) return;
        const source = ctx.createBufferSource();
        const volume = ctx.createGain();
        source.buffer = buffer;
        source.loop = true;
        source.connect(volume).connect(ctx.destination);
        source.onended = () => {
          source.disconnect();
          volume.disconnect();
          release();
        };
        const start = Math.max(ctx.currentTime, availableAt);
        volume.gain.value = 0;
        source.start(start, offsets.get(night) ?? 0);
        track = { source, volume, night, start };
      }
      const at = Math.max(ctx.currentTime, track.start);
      const gain = track.volume.gain;
      const target = (level === 'soft' ? 0.12 : 0.28) * (speaking ? 0.2 : 1);
      gain.cancelAndHoldAtTime(at);
      gain.linearRampToValueAtTime(target, at + (speaking ? 0.12 : 0.55));
    } catch {
      // 缺失或无法解码的音频不阻塞对话，下次设置或回到现场时重试。
    }
  }
  return {
    update,
    dispose() {
      disposed = true;
      revision++;
      buffers.clear();
      fadeOut();
      release();
    }
  };
}
