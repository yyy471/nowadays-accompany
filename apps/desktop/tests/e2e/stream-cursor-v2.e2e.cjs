'use strict';
// 真实窗口与本地后端共用隔离角色库。模型停在三个已发布单元之后，换代时不再追加事件。
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { backendDir } = require('../helpers/paths.cjs');
const { withDesktop, until } = require('../helpers/live-desktop.cjs');

async function run(loader) {
  // 夹具与游标写入器必须共享同一份连接通知模块，才能验证提交后立即唤醒。
  const load = file => loader.import(pathToFileURL(path.join(backendDir, file)).href, __filename);
  const { createFixtureWithModel, GatedChatModel } = await load('tests/fixtures/conversation-fixture.ts');
  const { start } = await load('tests/fixtures/fixture-http.ts');
  const { ConversationStreamCursorStore } = await load('src/storage/conversation/conversation-stream-cursor-store.ts');
  const { PresentationAckStore } = await load('src/storage/conversation/presentation-ack-store.ts');
  const model = new GatedChatModel('第一句。\n第二句。\n第三句。\n尚未说完');
  const fixture = createFixtureWithModel(model);
  const { app, roleId, windowId } = fixture;
  try {
    const base = await start(fixture);
    const requests = [];
    const prefix = `/v1/roles/${roleId}/windows/${windowId}/`;
    app.server.on('request', req => {
      const url = new URL(req.url, base);
      if (url.pathname.startsWith(prefix)) requests.push({ path: url.pathname.slice(prefix.length), params: url.searchParams });
    });
    app.conversation.submitMessage(roleId, windowId, {
      content: '继续', submissionId: crypto.randomUUID(), sourcePlatform: 'nowadays',
    });
    await until(() => app.services.messages.list(roleId, windowId, null, 10).activeReply?.segments?.length === 3, '发布三句');
    await withDesktop(base, async ({ cmd, ev, wait }) => {
      await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
      await wait("!!document.querySelector('.ui-dock-item')", '桌面就绪');
      await ev("[...document.querySelectorAll('.ui-dock-item')].find(item => item.textContent.includes('对话')).click()");
      await require('../helpers/open-direct-chat.cjs').chooseSingle(ev);
      const opened = "document.querySelector('.dialogue-connection')?.dataset.state === 'open'";
      const lines = "[...document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble')].map(node => node.innerText.trim())";
      await wait(`${opened} && ${lines}.length === 1`, '首次只显示首句');
      const streams = () => requests.filter(request => request.path === 'events');
      const first = streams()[0].params;
      const clientId = first.get('clientId');
      assert.ok(clientId);
      assert.equal(first.get('protocol'), '2');
      assert.equal(first.get('streamEpoch'), '1');
      const snapshot = () => app.services.messages.list(roleId, windowId, null, 10, null, 'all', undefined, clientId);
      assert.equal(first.get('after'), String(snapshot().cursor));
      const press = async (key, code, windowsVirtualKeyCode) => {
        await ev("document.querySelector('.dialogue-messages').focus()");
        for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode });
      };
      await press('Enter', 'Enter', 13);
      await until(() => snapshot().presentationAck?.throughOrdinal === 2, '第二句阅读确认入库');
      assert.deepEqual(await ev(lines), ['第一句。', '第二句。']);
      const before = snapshot();
      // 只推进流代际，保持输出代际、客户端及高水位不变。
      app.roleAccess.withStore(roleId, ({ business }) => {
        const cursors = new ConversationStreamCursorStore(business.db, roleId);
        assert.equal(cursors.advance({ ...cursors.get(windowId), streamEpoch: 2 }), true);
      });
      await until(() => streams().length >= 2, '收到控制帧后重新订阅');
      await wait(opened, '新流连接成功');
      const next = streams()[1].params;
      assert.equal(next.get('streamEpoch'), '2');
      assert.equal(next.get('after'), String(before.cursor));
      assert.equal(next.get('clientId'), clientId);
      assert.ok(requests.filter(({ path, params }) => path === 'messages' && params.get('clientId') === clientId).length >= 2);
      assert.deepEqual(await ev(lines), ['第一句。', '第二句。']);
      assert.deepEqual(snapshot().presentationAck, before.presentationAck);
      await press(' ', 'Space', 32);
      await until(() => snapshot().presentationAck?.throughOrdinal === 3, '换代后空格推进第三句');
      assert.deepEqual(await ev(lines), ['第一句。', '第二句。', '第三句。']);
      assert.equal(snapshot().presentationAck.lastAudioOrdinal, undefined);
      assert.equal(streams().length, 2);
      model.release.resolve();
      await app.conversation.waitForIdle(roleId);
      await wait(`${lines}.length === 3 && !!document.querySelector('.dialogue-advance-primary')`, '终态到达仍保留第四句');
      await ev("document.querySelector('.dialogue-advance-primary').click()");
      await wait(`${lines}.length === 4 && !!document.querySelector('#dialogue-draft')`, '新流接续到终态后回到输入框');
      await until(() => app.roleAccess.withStore(roleId, ({ business }) =>
        new PresentationAckStore(business.db, roleId).getAck(before.presentationAck)?.throughOrdinal === 4
      ), '末句并入历史后确认入库');
    });
  } finally {
    model.release.resolve();
    await fixture.close();
  }
}
const { register } = createRequire(path.join(backendDir, 'package.json'))('tsx/esm/api');
const loader = register({ namespace: 'stream-cursor-v2' });
run(loader).finally(() => loader.unregister()).catch(error => { console.error(error); process.exitCode = 1; });
