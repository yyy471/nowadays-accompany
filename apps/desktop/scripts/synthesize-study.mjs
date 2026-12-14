// 光影书房原创环境音。仅用种子噪声与正弦调频合成，重制时需本机 FFmpeg + libopus。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

const root = new URL('../renderer/src/assets/study-audio/', import.meta.url);
mkdirSync(root, { recursive: true });
const rate = 48000, length = rate * 28, overlap = rate * 2, tau = 2 * Math.PI;

function synthesize(day) {
  let seed = day ? 1741 : 2912;
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
  const lowPass = cutoff => {
    const weight = 1 - Math.exp(-tau * cutoff / rate);
    let state = 0;
    return sample => state += weight * (sample - state);
  };
  const air = lowPass(day ? 1850 : 970), ceiling = lowPass(day ? 2600 : 1300), floor = lowPass(94);
  const breeze = lowPass(day ? 420 : 275), drift = lowPass(65), distant = lowPass(day ? 580 : 445);
  // 远风穿过窗缝形成很轻的窄带共鸣，随阵风缓慢升降。
  let current = 0, previous = 0;
  const samples = new Float32Array(length + overlap);
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    const gust = 0.48 + 0.23 * Math.sin(0.72 * t) + 0.16 * Math.sin(1.37 * t + 1) + 0.08 * Math.sin(2.6 * t);
    const room = ceiling(air(noise())), wind = distant(breeze(noise()));
    const resonance = 2 * 0.998 * Math.cos(tau * (295 + 79 * gust + 8 * Math.sin(t * 1.48)) / rate);
    const next = resonance * current - 0.998 ** 2 * previous + wind * 0.00115;
    previous = current;
    current = next;
    samples[i] = (day ? 0 : current * gust) + (day ? 0.45 : 0.32) * (room - floor(room)) + (day ? 0.95 : 1.7) * (wind - drift(wind)) * gust;
  }
  // 远处断续的鸟鸣，带短促反射和渐弱尾音。
  if (day) for (const [start, hz, sweep, seconds] of [
    [5.2, 2060, 590, 0.23], [5.54, 2340, -410, 0.18], [6.1, 2160, 480, 0.19],
    [16.8, 1840, 720, 0.27], [17.15, 2100, -300, 0.2], [23.7, 2440, -620, 0.31],
  ]) {
    let phase = 0;
    for (let i = 0; i < seconds * rate; i++) {
      const u = i / (rate * seconds);
      phase += tau * (hz + sweep * u + 85 * Math.sin(8 * u)) / rate;
      const chirp = 0.057 * (Math.sin(phase) + 0.11 * Math.sin(2 * phase)) * Math.sin(Math.PI * u) ** 2;
      const j = Math.round(start * rate) + i;
      samples[j] += chirp;
      samples[j + 2610] += 0.27 * chirp;
      samples[j + 5380] += 0.14 * chirp;
    }
  }
  // 让末尾的下一采样点自然衔接开头。交叠区按等功率曲线接回原段。
  for (let i = 0; i < overlap; i++) {
    const angle = Math.PI / 2 * i / overlap;
    samples[i] = samples[length + i] * Math.cos(angle) + samples[i] * Math.sin(angle);
  }
  const loop = samples.subarray(0, length);
  const rms = Math.sqrt(loop.reduce((sum, n) => sum + n * n, 0) / length);
  const gain = (day ? 0.068 : 0.046) / rms;
  for (let i = 0; i < length; i++) loop[i] *= gain;
  return loop;
}

for (const period of ['day', 'night']) {
  const result = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'f32le', '-ar', String(rate),
    '-ac', '1', '-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '40k', fileURLToPath(new URL(period + '.ogg', root))],
    { input: synthesize(period === 'day'), windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
}
