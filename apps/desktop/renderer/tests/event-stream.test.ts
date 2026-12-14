import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openEventStream } from '../src/conversation/event-stream.ts';

test('终止重连重读后端与最新游标，忽略损坏事件，关闭后取消定时器和旧流', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const instances: FakeSource[] = [];
  class FakeSource extends EventTarget {
    static CLOSED = 2;
    readyState = 0;
    url: string;
    onerror?: () => void;
    constructor(url: string) {
      super();
      this.url = url;
      instances.push(this);
    }
    close() { this.readyState = FakeSource.CLOSED; }
    send(data: string) { this.dispatchEvent(new MessageEvent('execution', { data })); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { value: FakeSource, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'EventSource', previous);
    else Reflect.deleteProperty(globalThis, 'EventSource');
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ backendBaseUrl: 'http://localhost:4567' }));
  const warn = t.mock.method(console, 'warn', () => {});
  let cursor = 0;
  const states: string[] = [];
  const stream = openEventStream({
    initialBase: '',
    path: () => '/events?after=' + cursor,
    events: { execution: data => { cursor = (data as { id: number }).id; } },
    connection: state => states.push(state),
  });
  const first = instances[0]!;
  first.send('invalid');
  first.send('null');
  assert.equal(warn.mock.calls.length, 2);
  first.send('{"id":12}');
  first.onerror?.();
  t.mock.timers.tick(2000);
  assert.equal(instances.length, 1);
  first.close();
  first.onerror?.();
  first.onerror?.();
  first.send('{"id":99}');
  t.mock.timers.tick(1000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(instances[1]?.url, 'http://localhost:4567/events?after=12');
  assert.deepEqual(states, ['retrying', 'closed']);
  instances[1]!.close();
  instances[1]!.onerror?.();
  stream.close();
  t.mock.timers.tick(60000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(instances.length, 2);
});
