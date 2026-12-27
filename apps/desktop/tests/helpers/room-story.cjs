'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { testResultsDir } = require('./paths.cjs');
const { until } = require('./live-desktop.cjs');

async function verifyRoomStory({ base, roleId, cmd, ev, wait, click, input, closeDialog, press }) {
  const switchTo = async (scope, value) => {
    const group = scope + ' [role=radiogroup]';
    await ev(`document.querySelector('${group} input:checked').focus()`);
    await press(value === 'phone' ? 'ArrowRight' : 'ArrowLeft', value === 'phone' ? 39 : 37);
    await wait(`document.querySelector('${group} input:checked')?.value === '${value}'`, '方向键切换到 ' + value);
  };
  const chooseBook = async (scope, share) => {
    const field = `document.querySelector('${scope} select[name=sharedWorldbook]')`;
    await wait(`${field} && !${field}.disabled && [...${field}.options].some(option =>
      option.textContent.includes('雨城纪事') && option.textContent.includes('1 条'))`, '只有一条已知内容可共享');
    await ev(`(() => {
      const select = ${field};
      select.value = ${share ? "[...select.options].find(option => option.textContent.includes('雨城纪事')).value" : "''"};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  };
  const capture = async name => fs.writeFileSync(path.join(testResultsDir, 'room-story-' + name + '.png'),
    Buffer.from((await cmd('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await click('新建群聊');
  await wait("!!document.querySelector('#room-create')", '第二间房间');
  for (const name of ['阿澄', '晓枫']) {
    await ev(`[...document.querySelectorAll('#room-create label')].find(node => node.textContent.startsWith('${name}')).querySelector('input').click()`);
  }
  await input('[aria-label=房间名称]', '雨城相约');
  const premise = '我们是老同学。十年后，约好在雨棚下见面。';
  await input('[aria-label=故事起点]', premise);
  await switchTo('#room-create', 'phone');
  await chooseBook('#room-create', true);
  await wait("document.querySelector('#room-create').textContent.includes('隐藏条目')", '选择时说明共享范围');
  await wait(`innerWidth === 720 && document.querySelector('#room-create').scrollWidth <= document.querySelector('#room-create').clientWidth + 1 &&
    document.querySelector('[form=room-create]').getBoundingClientRect().bottom < innerHeight`, '窄窗创建操作可见，表单不横溢');
  await capture('create-720');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1440, height: 840, deviceScaleFactor: 1, mobile: false });
  await wait("document.querySelector('#room-create').scrollWidth <= document.querySelector('#room-create').clientWidth + 1", '开场表单不横溢');
  await capture('create');
  await ev(`(() => {
    window.storyCommands = [];
    window.memoryRequests = [];
    const original = window.fetch;
    window.fetch = (url, init) => {
      const route = String(url).split('/').at(-1);
      if (String(url).includes('/memories/')) memoryRequests.push({ roleId: route,
        method: init?.method || 'GET', body: init?.body && JSON.parse(init.body) });
      if (init?.method === 'POST' && ['messages','continue','nominate','regenerate','speech','scene','presented'].includes(route))
        window.storyCommands.push({route, body: JSON.parse(init.body)});
      return original(url, init);
    };
  })()`);
  await click('创建房间');
  await wait("!!document.querySelector('.room-thread') && !!document.querySelector('textarea[aria-label=群消息]')", '从手机群聊开场');
  const index = (await (await fetch(base + '/v1/rooms')).json()).items.find(room => room.name === '雨城相约');
  const read = async () => (await fetch(base + '/v1/rooms/' + index.roomId)).json();
  const state = await read();
  assert.equal(state.premise, premise);
  assert.equal(state.channel, 'phone');
  assert.equal(state.sharedWorldbook.roleId, roleId);
  assert.equal(state.sharedWorldbook.entryCount, 1);
  assert.deepEqual(state.turns, []);
  assert.equal(state.seats.length, 2);
  assert.ok(state.seats.every(seat => seat.scenePresent && seat.phonePresent), '新房间默认两边都参与');
  const openMembers = async () => {
    await ev("document.querySelector('[aria-label=房间成员]').click()");
    await wait("document.querySelector('.room-presence')?.closest('[role=dialog]').getAnimations().every(a=>a.playState!=='running')",
      '成员面板就绪');
  };
  const memberBox = (name, side) => `document.querySelector('.room-presence input[aria-label="${name} · ${side}"]')`;
  const toggleMember = async (name, side, checked) => {
    const input = memberBox(name, side);
    await wait(`${input} && !${input}.disabled && ${input}.checked !== ${checked}`, '成员状态可调整');
    await ev(`${input}.focus()`);
    await press(' ', 32);
    await wait(`${input}.checked === ${checked} && !document.querySelector('.room-presence [aria-busy=true]')`, name + ' 调整' + side);
    assert.ok(await ev(`document.activeElement === ${input}`), '保存后焦点留在刚才的勾选框');
  };
  await click('故事手记');
  await wait("document.querySelector('.room-story')?.textContent.includes('老同学')", '手记显示背景');
  await chooseBook('.room-story', false);
  await click('停止共享');
  await wait("document.querySelector('.room-story')?.textContent.includes('已停止共享')", '停止共享世界书');
  assert.equal((await read()).sharedWorldbook, null);
  await chooseBook('.room-story', true);
  await click('保存共同世界书');
  await wait("document.querySelector('.room-story')?.textContent.includes('共同世界书已更新')", '原房间重新选书');
  assert.deepEqual(await ev('memoryRequests'), [], '打开手记不会读取任何成员的单聊内容');
  const chooseMemories = async () => {
    await ev(`(() => {
      const member = document.querySelector('.room-memories button[aria-label^="选择阿澄"]');
      member.focus();
      member.click();
    })()`);
    await wait("document.querySelector('.room-memory-list')?.textContent.includes('我在雨天喜欢热茶')", '选择阿澄后才读取候选');
    await wait("document.querySelector('.room-memory-modal').getAnimations().every(a=>a.playState!=='running')", '单聊记忆弹窗就绪');
  };
  await chooseMemories();
  assert.ok(await ev("document.querySelector('.room-memory-scope').textContent.includes('晓枫')"), '展示当前授权范围');
  await ev("[...document.querySelectorAll('.room-memory-list label')].find(l=>l.textContent.includes('我在雨天喜欢热茶')).querySelector('input').focus()");
  await press(' ', 32);
  await wait("!!document.querySelector('.room-memory-list input:checked')", '空格选中一条短消息');
  await capture('memories');
  await click('保存选择');
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('晓枫')", '允许群内提起前核对完整成员范围');
  assert.equal(await ev("memoryRequests.filter(r=>r.method==='PUT').length"), 0);
  await click('允许提起');
  await wait("!document.querySelector('.room-memory-editor,[role=alertdialog]') && document.querySelector('.room-memories').textContent.includes('已选 1 条')", '只回显授权条数');
  const granted = await read();
  assert.equal(granted.memoryCounts[roleId], 1);
  assert.ok(!JSON.stringify(granted).includes('我在雨天喜欢热茶'), '房间快照不带单聊原文');
  const grant = await ev("memoryRequests.find(r=>r.method==='PUT').body");
  assert.deepEqual(Object.keys(grant.items[0]).sort(), ['evidenceId','sourceRevision']);
  await closeDialog();
  await openMembers();
  await toggleMember('晓枫', '同场对话', false);
  await toggleMember('晓枫', '手机群聊', false);
  assert.equal((await read()).seats.find(member => member.name === '晓枫').present, false);
  assert.ok(await ev("document.querySelector('.room-presence').textContent.includes('暂离')"));
  await toggleMember('晓枫', '手机群聊', true);
  assert.equal((await read()).memoryCounts[roleId], 1, '既有成员暂离、返回都不扩大授权范围');
  await ev(`${memberBox('小雨', '同场对话')}.click()`);
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('清空单聊授权')", '邀请新成员前提示影响');
  await press('Escape', 27);
  await wait("!document.querySelector('[role=alertdialog]') && !document.querySelector('.room-presence [aria-busy=true]')", '取消邀请');
  assert.equal((await read()).seats.length, 2);
  await closeDialog();
  await click('故事手记');
  await wait("document.querySelector('.room-memories')?.textContent.includes('已选 1 条')", '取消邀请没有清空授权');
  await chooseMemories();
  await click('清空选择');
  await click('保存选择');
  await click('确认清空');
  await wait("!document.querySelector('.room-memory-editor,[role=alertdialog]') && !document.querySelector('.room-memories').textContent.includes('已选 1 条')", '可以撤销授权');
  assert.equal((await read()).memoryCounts[roleId] ?? 0, 0);
  assert.ok((await ev('memoryRequests')).every(request => request.roleId === roleId), '不得顺带读取未点选的成员');
  await closeDialog();

  await input('textarea[aria-label=群消息]', '（心声：这句不想让大家听到）');
  await click('发到群里');
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('连同心声')", '群消息原样发出前提示玩家');
  await click('返回修改');
  await wait("!document.querySelector('[role=alertdialog]')", '保留未发送的心声');
  assert.equal(await ev("document.querySelector('textarea[aria-label=群消息]').value"), '（心声：这句不想让大家听到）');
  await ev(`document.querySelector('textarea[aria-label=群消息]').dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}))`);
  await input('textarea[aria-label=群消息]', '我在雨棚下。');
  assert.equal(await ev(`document.querySelector('textarea[aria-label=群消息]').dispatchEvent(new KeyboardEvent('keydown',
    {key:'Enter',bubbles:true,cancelable:true}))`), true, '手机组词时回车留给输入法');
  await ev(`document.querySelector('textarea[aria-label=群消息]').dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}))`);
  await switchTo('.room-toolbar', 'scene');
  await input('textarea[aria-label=房间消息]', '我合起伞。');
  await switchTo('.room-toolbar', 'phone');
  assert.equal(await ev("document.querySelector('textarea[aria-label=群消息]').value"), '我在雨棚下。');
  assert.deepEqual(await ev('storyCommands'), [], '创建、选书、切换和写草稿都不能自动开场');
  await click('让他们开场');
  await wait("document.querySelector('.room-thread')?.textContent.includes('我把站牌发群里了')", '成员先发消息');
  await until(async () => (await read()).waitReason === 'PLAYER', '手机成员接话后等用户');
  assert.equal(await ev("storyCommands.filter(c=>c.route==='continue').length"), 1);
  assert.equal(await ev("storyCommands.find(c=>c.route==='continue').body.channel"), 'phone');
  assert.ok((await read()).turns.every(turn => turn.channel === 'phone' && turn.kind !== 'user'));
  await click('发到群里');
  await wait("document.querySelector('.room-thread article[data-kind=user]')?.textContent.includes('我在雨棚下')", '手机发出的内容显示为自己的群消息');
  await until(async () => (await read()).waitReason === 'PLAYER', '手机回复结束');
  assert.equal(await ev("storyCommands.find(c=>c.route==='messages').body.channel"), 'phone');
  assert.equal(await ev("storyCommands.some(c=>['speech','scene'].includes(c.route))"), false, '现场启用语音时手机仍不取语音或过场图');

  for (const [theme, width, height] of [['白昼来信',1440,840], ['晚风电台',720,540]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await ev(`[...document.querySelectorAll('.ui-theme-switcher button')].find(button=>button.textContent.includes('${theme}')).click()`);
    await wait(`innerWidth === ${width} && !document.documentElement.hasAttribute('data-switching') &&
      [...document.querySelectorAll('.room-toolbar, .room-thread, .room-reply textarea, .room-reply button')].every(node => {
        const rect = node.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1 &&
          node.scrollWidth <= node.clientWidth + 1;
      })`, theme + '手机消息与操作不被遮挡');
    await capture('phone-' + width);
  }
  const commandsBefore = await ev('storyCommands.length');
  await openMembers();
  assert.ok(await ev("document.querySelector('.room-presence th[aria-current=true]').textContent.includes('手机群聊')"));
  await toggleMember('阿澄', '同场对话', false);
  await closeDialog();
  assert.equal(await ev("document.querySelectorAll('.room-seats button').length"), 2, '提前调整现场名单，群聊两人仍在');
  assert.ok((await read()).seats.every(seat => seat.phonePresent && !seat.scenePresent));
  await switchTo('.room-toolbar', 'scene');
  assert.equal(await ev("document.querySelector('textarea[aria-label=房间消息]').value"), '我合起伞。');
  assert.ok(await ev("!document.querySelector('.room-portrait,.room-seats button') && document.querySelector('.room-reply button[type=submit]').disabled"),
    '现场无人时没有立绘和席签，不能误发草稿');
  await ev("document.querySelector('.room-reply form').requestSubmit()");
  assert.equal(await ev('storyCommands.length'), commandsBefore, '空名单禁止表单和快捷键误发');
  await click('约人见面');
  await wait("document.querySelector('.room-presence th[aria-current=true]')?.textContent.includes('同场对话')", '突出正在参与的一边');
  await toggleMember('阿澄', '同场对话', true);
  await wait("document.querySelector('.room-presence').closest('[role=dialog]').getAnimations().every(a=>a.playState!=='running') && " +
    "document.querySelector('.room-presence-list').scrollWidth <= document.querySelector('.room-presence-list').clientWidth + 1", '窄窗可并排查看两边名单');
  await capture('members-720');
  await closeDialog();
  await wait("document.querySelectorAll('.room-portrait').length === 1 && document.querySelectorAll('.room-seats button').length === 1 && " +
    "document.querySelector('.room-seat')?.textContent === '阿澄' && !document.querySelector('.room-reply button[type=submit]').disabled",
    '只展示约好见面的一人，保留发送草稿的能力');
  assert.equal(await ev('storyCommands.length'), commandsBefore, '改变名单不代发或自动续写');
  assert.equal(await ev("document.querySelector('.room-log').textContent.includes('我把站牌发群里了')"), false);
  assert.ok(await ev("document.querySelector('.room-transition')?.textContent.includes('刚才在群里')"), '现场只在衔接处提示最后一条群消息');
  await capture('scene-transition-720');
  await click('继续故事');
  await wait("document.querySelector('.room-line')?.textContent.includes('听见了')", '从手机约定切回现场续写');
  await until(async () => (await read()).turns.at(-1)?.status === 'completed', '现场完成发言');
  const combined = await read();
  await capture('scene-720');
  await click('这次发言');
  await wait("document.querySelector('[role=dialog]')?.textContent.includes('重新回答') && document.querySelector('[role=dialog]').textContent.includes('撤回')", '窄窗仍可重答或撤回');
  await closeDialog();
  assert.equal(combined.turns.at(-1).channel, 'scene');
  assert.deepEqual(combined.turns.at(-1).witnesses, [roleId], '只有到场的一位成员见证现场发言');
  assert.equal(combined.turns.filter(turn => turn.kind === 'user').length, 1, '续写不插入虚构用户发言');
  assert.deepEqual(await ev("storyCommands.filter(c=>c.route==='continue').map(c=>c.body.channel)"), ['phone','scene']);
  await click('回看');
  await wait("document.querySelector('.room-history')?.textContent.includes('我把站牌发群里了') && document.querySelector('.room-history').textContent.includes('听见了')", '回看按发生顺序串起两边');
  await ev("document.querySelector('.room-replay input[value=scene]').click()");
  await wait("!document.querySelector('.room-history').textContent.includes('我把站牌发群里了')", '只看现场');
  await switchTo('.room-replay', 'phone');
  assert.equal(await ev("document.querySelector('.room-history').textContent.includes('听见了')"), false);
  assert.ok(await ev("document.querySelector('.room-history').textContent.includes('我把站牌发群里了')"));
  await closeDialog();
  await click('返回房间列表');
  await wait("!!document.querySelector('.room-list-row')", '已退出未读现场');
  await ev("window.storyCommands = []");
  await click('雨城相约');
  await wait("document.querySelector('.room-line')?.textContent.includes('听见了') && document.querySelector('.room-reply')?.textContent.includes('接着读')", '重进未读现场等待用户确认');
  await switchTo('.room-toolbar', 'phone');
  assert.equal(await ev("document.querySelectorAll('.room-seats button').length"), 2, '重新进房仍保留独立群聊名单');
  await switchTo('.room-toolbar', 'scene');
  await wait("document.querySelector('.room-line')?.textContent.includes('听见了')", '恢复未读现场');
  assert.deepEqual(await ev('storyCommands'), [], '重新进房和浏览不同渠道不自动确认、代发或配音');
  await click('接着读');
  await wait("storyCommands.some(c => c.route==='presented' && c.body.throughOrdinal===0)", '主动接着读才允许上报阅读进度');
}

module.exports = { verifyRoomStory };
