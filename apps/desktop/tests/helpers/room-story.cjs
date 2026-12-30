'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { testResultsDir } = require('./paths.cjs');
const { until } = require('./live-desktop.cjs');

async function verifyRoomStory({ base, roleId, cmd, ev, wait, click, input, closeDialog, press }) {
  const switchTo = async (scope, value) => {
    if (scope === '.room-toolbar') {
      const target = value === 'phone' ? 'phone' : 'split';
      await ev("document.querySelector('.room-channel-action').click()");
      await wait("document.querySelector('.room-session')?.dataset.layout === " + JSON.stringify(target), '一键切换参与方式');
      return;
    }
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
  assert.ok(await ev("document.querySelector('#room-create').textContent.includes('单聊过的事')"), '建群时说明角色可能想起单聊');
  for (const name of ['阿澄', '晓枫']) {
    await ev(`[...document.querySelectorAll('#room-create label')].find(node => node.textContent.startsWith('${name}')).querySelector('input').click()`);
  }
  await input('[aria-label=房间名称]', '雨城相约');
  const premise = '我们是老同学。十年后，约好在雨棚下见面。';
  await input('[aria-label=故事起点]', premise);
  await click('单聊');
  await wait("!!document.querySelector('.dialogue-layout') && !document.querySelector('.room-library')", '切到单聊');
  await click('群聊');
  await wait("document.querySelector('[aria-label=故事起点]')?.value === " + JSON.stringify(premise), '回到群聊保留建房草稿');
  await ev("document.querySelector('.room-heading [aria-label=返回房间列表]').click()");
  await wait("!!document.querySelector('.room-entry') && !document.querySelector('#room-create')", '收起建房草稿');
  await ev(`window.roomBookRequests = 0;
    window.beforeRoomFetch = window.fetch;
    window.fetch = (url, init) => {
      if (String(url).includes('/v1/rooms/worldbooks')) window.roomBookRequests++;
      return window.beforeRoomFetch(url, init);
    };`);
  await click('单聊');
  await wait("!!document.querySelector('.dialogue-layout')", '暂离群聊目录');
  await click('群聊');
  await wait("!!document.querySelector('.room-entry') && !document.querySelector('#room-create')", '重新进入目录');
  assert.equal(await ev('window.roomBookRequests'), 0, '房间列表不查询未提交草稿的世界书');
  await click('新建群聊');
  await wait("document.querySelector('[aria-label=故事起点]')?.value === " + JSON.stringify(premise) + " && window.roomBookRequests > 0", '展开草稿时再加载世界书');
  await ev('window.fetch = window.beforeRoomFetch; delete window.beforeRoomFetch; delete window.roomBookRequests;');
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
    window.memoryRequests = 0;
    const original = window.fetch;
    window.fetch = (url, init) => {
      const route = String(url).split('/').at(-1);
      if (String(url).includes('/memories/')) window.memoryRequests++;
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
  const story = await ev("document.querySelector('.room-story').textContent");
  assert.match(story, /性格.*关系.*场合/u);
  assert.doesNotMatch(story, /我在雨天喜欢热茶|每人最多|允许提起/u);
  assert.ok(await ev("!document.querySelector('.room-story button[aria-label*=单聊]')"), '手记不提供单聊选择器');
  assert.ok(!JSON.stringify(await read()).includes('我在雨天喜欢热茶'), '房间快照不带单聊原文');
  await capture('story');
  await closeDialog();
  await wait("document.querySelector('.room-audience')?.textContent.includes('手机群聊 · 2 位成员可见')", '手机草稿显示群内范围');
  await input('textarea[aria-label=群消息]', '核对群成员后再发');
  await openMembers();
  await toggleMember('晓枫', '同场对话', false);
  await toggleMember('晓枫', '手机群聊', false);
  assert.equal((await read()).seats.find(member => member.name === '晓枫').present, false);
  assert.ok(await ev("document.querySelector('.room-presence').textContent.includes('暂离')"));
  await toggleMember('晓枫', '手机群聊', true);
  await toggleMember('小雨', '同场对话', true);
  const invited = (await read()).seats.find(member => member.name === '小雨');
  assert.ok(invited.scenePresent && !invited.phonePresent, '邀请一位新成员到现场不影响手机群聊');
  await toggleMember('小雨', '同场对话', false);
  assert.equal(await ev('memoryRequests'), 0, '创建、查看手记和调整成员都不读取单聊候选');
  await closeDialog();
  await click('核对并发送');
  await wait("document.querySelector('[role=alertdialog]')?.textContent.includes('阿澄、晓枫')", '听众退群后又重新加入也需核对');
  await click('保留草稿');
  await wait("!document.querySelector('[role=alertdialog]')", '取消后回到手机输入框');
  assert.equal(await ev("document.querySelector('textarea[aria-label=群消息]').value"), '核对群成员后再发');
  assert.deepEqual((await read()).turns, []);
  await input('textarea[aria-label=群消息]', '');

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
  await openMembers();
  await ev("document.querySelector('[aria-label=和晓枫单聊]').click()");
  await wait("!!document.querySelector('.dialogue-pane[aria-label*=晓枫]') && !document.querySelector('.room-session')", '从成员打开对应角色的单聊');
  await click('群聊');
  await wait("document.querySelector('textarea[aria-label=群消息]:not(:disabled)')?.value==='我在雨棚下。'", '从单聊直接回原房间、原渠道和草稿');
  await switchTo('.room-toolbar', 'scene');
  assert.equal(await ev("document.querySelector('textarea[aria-label=房间消息]').value"), '我合起伞。');
  await switchTo('.room-toolbar', 'phone');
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
  assert.equal(await ev("Number(document.querySelector('.room-where').textContent.match(/[0-9]+/)[0])"), 2, '提前调整现场名单，群聊两人仍在');
  const seats = (await read()).seats;
  assert.ok(seats.every(seat => !seat.scenePresent));
  assert.deepEqual(seats.filter(seat => seat.phonePresent).map(seat => seat.name), ['阿澄', '晓枫']);
  await switchTo('.room-toolbar', 'scene');
  assert.equal(await ev("document.querySelector('textarea[aria-label=房间消息]').value"), '我合起伞。');
  assert.ok(await ev("!document.querySelector('.room-portrait,.room-nominate') && document.querySelector('.room-reply button[type=submit]').disabled"),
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
  await wait("document.querySelectorAll('.room-portrait').length === 1 && document.querySelector('.room-where').textContent.includes('1 人') && " +
    "document.querySelector('.room-portrait')?.getAttribute('aria-label') === '点名阿澄' && !document.querySelector('.room-reply button[type=submit]').disabled",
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
  await wait("document.querySelectorAll('.room-entry').length === 2 && document.querySelector('.room-name')?.textContent==='雨城相约' && document.querySelector('.room-preview')?.textContent.includes('待续')", '最近活跃房间排在首位且未读内容不剧透');
  assert.equal(await ev("document.querySelector('.room-preview').textContent.includes('听见了')"), false);
  await capture('directory-720');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1440, height: 840, deviceScaleFactor: 1, mobile: false });
  await ev("document.querySelector('.ui-theme-switcher button[data-theme-choice=daylight]').click()");
  await wait("innerWidth === 1440 && !document.documentElement.hasAttribute('data-switching')", '切换白昼房间目录');
  await wait("document.querySelector('.room-cover h3')?.textContent==='雨城相约' && !document.querySelector('.room-cover img')", '默认文字排版不拼接立绘');
  assert.ok(await ev("!document.querySelector('.room-heading [aria-pressed]') && !document.querySelector('.room-entry-copy').innerText.includes('位成员')"),
    '房间目录省去当前角色筛选和行内成员说明');
  await capture('directory-1440');
  await ev("document.querySelector('.room-list-row .ui-menu-trigger').click()");
  await click('上传群头像');
  await wait("!!document.querySelector('.room-avatar-editor input[type=file]')", '上传入口');
  await ev(`(async () => {
    const input = document.querySelector('.room-avatar-editor input[type=file]');
    const canvas = document.createElement('canvas');
    canvas.width = 48; canvas.height = 24;
    canvas.getContext('2d').fillRect(0,0,24,24);
    const files = new DataTransfer();
    files.items.add(new File([await new Promise(resolve => canvas.toBlob(resolve))], '测试.png', {type:'image/png'}));
    input.files = files.files;
    input.dispatchEvent(new Event('change', { bubbles:true }));
  })()`);
  await wait("!!document.querySelector('.room-avatar-editor input[type=range]')", '非方图可调整头像位置');
  const crop = "document.querySelector('.room-avatar-editor canvas')";
  const draft = await ev(crop + '.toDataURL()');
  await ev(crop + ".dispatchEvent(new WheelEvent('wheel', {deltaY:-340,clientX:150,clientY:200,bubbles:true,cancelable:true}))");
  await wait("document.querySelectorAll('.room-avatar-editor input[type=range]').length === 3", '滚轮放大后两个方向都可取景');
  await click('恢复默认取景');
  await wait(crop + ".toDataURL()===" + JSON.stringify(draft), '恢复选图时的默认裁剪');
  await ev(`(() => {
    const input = document.querySelector('.room-avatar-editor input[type=file]');
    const files = new DataTransfer();
    files.items.add(new File(['broken'], '错误.png', {type:'image/png'}));
    input.files = files.files;
    input.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await wait("!!document.querySelector('.room-avatar-editor [role=alert]')", '损坏图片显示错误');
  assert.ok(await ev("[...document.querySelectorAll('button')].some(b=>b.innerText==='使用头像' && b.disabled)"), '不误交上一张');
  await click('保留上一张取景');
  const competing = await fetch(base + '/v1/rooms/' + index.roomId + '/avatar', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ avatar: await ev("Object.assign(document.createElement('canvas'), { width: 48, height: 48 }).toDataURL()"), metadataRevision: (await read()).metadataRevision })
  });
  assert.equal(competing.status, 200);
  const otherAvatar = (await competing.json()).avatarId;
  await click('使用头像');
  await wait("document.querySelector('.room-avatar-conflict img')?.naturalWidth > 0", '保存冲突时先展示最新头像');
  await click('保留草稿');
  await wait("!document.querySelector('.room-avatar-conflict')", '回到头像编辑');
  assert.equal((await read()).avatarId, otherAvatar, '取消覆盖时保留其他窗口保存的头像');
  assert.equal(await ev("document.querySelector('.room-avatar-editor canvas').toDataURL()"), draft, '原取景仍可使用');
  await click('使用头像');
  await click('确认使用');
  await wait("!document.querySelector('.room-avatar-editor')", '确认采用草稿并完成提交');
  const savedAvatar = (await read()).avatarId;
  assert.ok(savedAvatar && savedAvatar !== otherAvatar, '使用最新版本号保存头像');
  await wait(`document.querySelector('.room-cover img')?.src.endsWith('${savedAvatar}') && document.querySelector('.room-cover img')?.naturalWidth > 0 && document.querySelector('.room-faces img')?.src===document.querySelector('.room-cover img').src`, '头像在封面与列表同步展示');
  assert.ok(await ev("document.querySelector('.room-preview').textContent.includes('待续')"), '设置头像不消费未读');
  await input('[aria-label=搜索群聊]', '雨城');
  await wait("document.querySelectorAll('.room-entry').length === 1", '按房间名筛选');
  await input('[aria-label=搜索群聊]', '远山');
  await wait("document.querySelector('.room-name')?.textContent === '新的候车室' && document.querySelector('.room-cover h3')?.textContent === '新的候车室'", '按成员搜索时预览跟随结果');
  assert.equal(await ev("!!document.querySelector('.room-cover img')"), false, '另一间房保持留白');
  await input('[aria-label=搜索群聊]', '');
  await wait("document.querySelectorAll('.room-entry').length === 2", '清空筛选恢复列表');
  await ev("window.storyCommands = []");
  await click('雨城相约');
  await wait("document.querySelector('.room-line')?.textContent.includes('听见了') && document.querySelector('.room-reply')?.textContent.includes('接着读')", '重进未读现场等待用户确认');
  await switchTo('.room-toolbar', 'phone');
  assert.equal(await ev("Number(document.querySelector('.room-where').textContent.match(/[0-9]+/)[0])"), 2, '重新进房仍保留独立群聊名单');
  await switchTo('.room-toolbar', 'scene');
  await wait("document.querySelector('.room-line')?.textContent.includes('听见了')", '恢复未读现场');
  assert.deepEqual(await ev('storyCommands'), [], '重新进房和浏览不同渠道不自动确认、代发或配音');
  await click('单聊');
  await wait("!!document.querySelector('.dialogue-pane:not([aria-busy])')", '返回单聊');
  await input('#dialogue-draft', '只留在单聊的草稿');
  await click('群聊');
  await wait("document.querySelector('.room-line')?.textContent.includes('听见了') && !!document.querySelector('.room-portrait img')", '回到同一条未读现场对白');
  assert.deepEqual(await ev('storyCommands'), [], '跨单聊返回仍然保留未读');
  assert.equal(await ev("document.querySelector('[aria-label=房间消息]').value"), '我合起伞。');
  await click('单聊');
  await wait("document.querySelector('#dialogue-draft')?.value==='只留在单聊的草稿'", '保留单聊草稿');
  await ev("document.querySelector('.dialogue-phone-trigger button').click()");
  await wait("!!document.querySelector('.dialogue-phone textarea')", '打开晓枫的手机');
  await input('.dialogue-phone textarea', '晓枫的短信草稿');
  await closeDialog();
  await click('群聊');
  await wait("document.querySelector('.room-reply')?.textContent.includes('接着读')", '恢复现场进度');
  await switchTo('.room-toolbar', 'phone');
  for (const [name, expected] of [['阿澄', ''], ['晓枫', '晓枫的短信草稿']]) {
    const face = ".room-thread [aria-label=和" + name + "单聊]";
    await wait(`!!document.querySelector('${face}')`, name + '的消息头像');
    await ev(`document.querySelector('${face}').click()`);
    await wait(`!!document.querySelector('.dialogue-pane[aria-label*=${name}]:not([aria-busy])')`, '头像跳转到' + name);
    await ev("document.querySelector('.dialogue-phone-trigger button').click()");
    await wait(`document.querySelector('.dialogue-phone textarea')?.value===${JSON.stringify(expected)}`, '短信草稿按成员隔离和恢复');
    await closeDialog();
    await click('群聊');
    await wait("!!document.querySelector('.room-thread')", '回到手机群聊');
  }
  await switchTo('.room-toolbar', 'scene');
  assert.deepEqual(await ev('storyCommands'), [], '切换不同成员未触发发送、语音、阅读回执或生成');
  await click('接着读');
  await wait("storyCommands.some(c => c.route==='presented' && c.body.throughOrdinal===0)", '主动接着读才允许上报阅读进度');
}

module.exports = { verifyRoomStory };
