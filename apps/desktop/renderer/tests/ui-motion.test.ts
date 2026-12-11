import assert from 'node:assert/strict';
import test from 'node:test';
import { animateSheetEnter, animateSheetExit } from '../src/components/config/sheet/sheet-motion';
import { createMotionScope, readMotionTiming, readMotionOffset, skipsMotion } from '../src/ui/motion';

function fakeElement() {
  const calls: Array<{ frames: Keyframe[]; timing: KeyframeAnimationOptions; finish: () => void; canceled: number }> = [];
  const element = {
    dataset: {} as DOMStringMap,
    animate(frames: Keyframe[], timing: KeyframeAnimationOptions) {
      const deferred = Promise.withResolvers<Animation>();
      const animation = {
        finished: deferred.promise,
        cancel() { call.canceled += 1; deferred.reject(new Error('canceled')); },
      } as Animation;
      const call = { frames, timing, finish: () => deferred.resolve(animation), canceled: 0 };
      calls.push(call);
      return animation;
    }
  } as unknown as HTMLElement;
  return { element, calls };
}

function mockGlobals(values: Record<string, unknown>) {
  const descriptors = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value });
  return () => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

test('共用时档读取语义时长和出入曲线，位移按控件令牌读取', t => {
  const tokenValues: Record<string, string> = {
    '--nd-semantic-motion-component': ' .3s ',
    '--nd-semantic-motion-ease-out': 'cubic-bezier(.1,.2,.3,1)',
    '--nd-semantic-motion-ease-in': 'linear',
    '--nd-component-motion-modal-offset-y': '9px',
    '--nd-semantic-motion-micro-exit': '0ms',
  };
  t.after(mockGlobals({ getComputedStyle: () => ({ getPropertyValue: (key: string) => tokenValues[key] ?? '' }) }));
  const { element } = fakeElement();
  assert.deepEqual(readMotionTiming(element, 'component', 'enter'), { duration: 300, easing: 'cubic-bezier(.1,.2,.3,1)' });
  assert.deepEqual(readMotionTiming(element, 'component', 'exit'), { duration: 160, easing: 'linear' });
  assert.deepEqual(readMotionTiming(element, 'micro', 'exit'), { duration: 0, easing: 'linear' });
  assert.equal(readMotionTiming(element, 'micro', 'enter').duration, 120);
  assert.equal(readMotionTiming(element, 'page', 'enter').duration, 360);
  assert.equal(readMotionTiming(element, 'page', 'exit').duration, 260);
  assert.equal(readMotionOffset(element, 'menu'), 4);
  assert.equal(readMotionOffset(element, 'modalX'), 18);
  assert.equal(readMotionOffset(element, 'modalY'), 9);
});

test('动画同槽替换，已结束的退出填充保持到卸载清理', async () => {
  const { element, calls } = fakeElement();
  const scope = createMotionScope();
  const options = { duration: 160, easing: 'ease-in', slot: 'surface', fill: 'both' as const };
  const start = scope.transition(element, [{ opacity: 0 }, { opacity: 1 }], options);
  const exit = scope.transition(element, [{ opacity: .5 }, { opacity: 0 }], options);
  assert.ok(start && exit);
  assert.equal(calls[0].canceled, 1);
  scope.cancel(start);
  assert.equal(calls[0].canceled, 1);
  assert.equal(calls[1].canceled, 0);
  calls[1].finish();
  await exit.finished;
  assert.equal(scope.size, 1);
  scope.cancelAll();
  assert.equal(calls[1].canceled, 1);
  assert.equal(scope.size, 0);
});

test('零时长、减少动效和隐藏都直接取消同槽，不启动 WAAPI', t => {
  const doc = { hidden: false };
  t.after(mockGlobals({ document: doc }));
  const { element, calls } = fakeElement();
  const scope = createMotionScope();
  const options = { duration: 220, easing: 'ease-out', slot: 'panel' };
  assert.equal(skipsMotion(false), false);
  scope.transition(element, [], options);
  scope.transition(element, [], { ...options, slot: 'backdrop' });
  assert.equal(scope.transition(element, [], { ...options, reduced: true }), null);
  assert.equal(calls[0].canceled, 1);
  assert.equal(calls[1].canceled, 0);
  assert.equal(scope.transition(element, [], { ...options, duration: 0 }), null);
  doc.hidden = true;
  assert.equal(scope.transition(element, [], options), null);
  assert.equal(calls.length, 2);
  scope.cancelAll();
  assert.equal(calls[1].canceled, 1);
});

test('纸笺退场以当前绘制的进场帧起步，仍使用宽屏和窄屏坐标', () => {
  const { element, calls } = fakeElement();
  const scope = createMotionScope();
  const current = 'matrix(1, 0, 0, 1, 80, 10)';
  let narrow = false;
  const restore = mockGlobals({
    getComputedStyle: () => ({ transform: current, getPropertyValue: () => '' }),
    window: { matchMedia: () => ({ matches: narrow }) },
  });
  try {
    animateSheetEnter(element, scope, false);
    assert.deepEqual(calls[0].frames, [{ transform: 'translate(calc(100% + 32px), 10px)' }, { transform: 'none' }]);
    assert.equal(calls[0].timing.duration, 360);
    narrow = true;
    animateSheetExit(element, scope, false);
    assert.deepEqual(calls[1].frames, [{ transform: current }, { transform: 'translateY(100%)' }]);
    assert.equal(calls[1].timing.duration, 260);
    assert.equal(calls[0].canceled, 1);
    element.dataset.placement = 'right-center';
    animateSheetExit(element, scope, false);
    assert.deepEqual(calls[2].frames[1], { transform: 'translate(calc(100% + 32px), 10px)' });
    assert.equal(calls[1].canceled, 1);
    assert.equal(animateSheetExit(element, scope, true), null);
    assert.equal(scope.size, 0);
  } finally {
    restore();
  }
});
