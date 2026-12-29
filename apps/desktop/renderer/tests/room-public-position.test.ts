import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('房间公开定位按席位展示，未保存或锁定时不发送请求', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  t.after(() => vite.close());
  const { RoomPublicPosition, positionChanged } = await vite.ssrLoadModule('/src/conversation/RoomPublicPosition.tsx');
  const seat = { roleId: 'a', name: '小雨', publicPosition: { publicRole: '领队', publicInterest: '赶车', visibleStyle: '言简意赅' },
    subtext: '不得展示', privateScene: { notes: ['私人内容'] } };
  const render = (seats: unknown[], disabled = false) => renderToStaticMarkup(createElement(RoomPublicPosition,
    { seats, disabled, version: 7, save: () => assert.fail('渲染不得提交'), onSaving: () => assert.fail() }));
  const html = render([seat]);
  for (const text of ['公开定位', '领队', '赶车', '言简意赅', '最多48字', '最多36字']) assert.ok(html.includes(text));
  assert.doesNotMatch(html, /不得展示|私人内容/);
  assert.match(render([seat], true), /<input[^>]*disabled/);
  assert.equal(render([]), '');
  assert.equal(positionChanged({ publicRole: ' 领队 ' }, { publicRole: '领队', visibleStyle: '' }), false);
  assert.equal(positionChanged(seat.publicPosition, { ...seat.publicPosition, publicInterest: '新安排' }), true);
});
