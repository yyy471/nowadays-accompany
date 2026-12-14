import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStudySound, studyLevel } from '../src/conversation/study-sound.ts';

test('默认关闭，晚到的解码不能重开。播报压低、恢复、暂停续播和换昼夜沿用音频时钟', async t => {
  const starts: number[][] = [], stops: number[] = [], ramps: number[][] = [];
  let closed = 0;
  class Context {
    currentTime = 1;
    state = 'running';
    createGain() {
      return { connect() {}, disconnect() {}, gain: { cancelAndHoldAtTime() {},
        linearRampToValueAtTime: (value: number, when: number) => ramps.push([value, when]) } };
    }
    createBufferSource() {
      return { connect: (volume: unknown) => volume, disconnect() {},
        start: (...args: number[]) => starts.push(args), stop: (at: number) => stops.push(at) };
    }
    close() { closed++; }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  Object.defineProperty(globalThis, 'AudioContext', { value: Context, configurable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'AudioContext', descriptor);
    else Reflect.deleteProperty(globalThis, 'AudioContext');
  });
  const first = Promise.withResolvers<AudioBuffer>();
  const loads: boolean[] = [];
  let audio: AudioContext;
  const player = createStudySound(async (ctx, night) => {
    loads.push(night);
    audio = ctx;
    return night ? { duration: 28 } as AudioBuffer : first.promise;
  });
  await player.update(studyLevel(null), false, true, false);
  await player.update(studyLevel('invalid'), true, true, false);
  assert.deepEqual(loads, []);
  const loading = player.update('standard', false, true, false);
  await player.update('standard', false, false, false);
  first.resolve({ duration: 28 } as AudioBuffer);
  await loading;
  assert.equal(starts.length, 0);
  await player.update('standard', false, true, false);
  assert.deepEqual(starts[0], [1, 0]);
  await player.update('standard', false, true, true);
  await player.update('standard', false, true, false);
  assert.deepEqual(ramps.map(pair => pair[0]), [0.28, 0.28 * 0.2, 0.28]);
  Object.assign(audio!, { currentTime: 4 });
  await player.update('standard', false, false, false);
  assert.deepEqual(stops, [4.32]);
  assert.deepEqual(ramps.at(-1), [0, 4.32]);
  await player.update('soft', false, true, false);
  assert.deepEqual(starts[1], [4.32, 4.32 - 1]);
  assert.equal(ramps.at(-1)?.[0], 0.12);
  Object.assign(audio!, { currentTime: 6 });
  await player.update('soft', true, true, false);
  assert.deepEqual(loads, [false, true]);
  assert.deepEqual(starts[2], [6.32, 0]);
  await player.update('off', true, true, false);
  Object.assign(audio!, { currentTime: 8 });
  player.dispose();
  assert.equal(closed, 1);
});
