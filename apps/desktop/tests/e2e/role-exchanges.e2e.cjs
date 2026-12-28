'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { testResultsDir } = require('../helpers/paths.cjs');
const { check } = require('./settings-media-sheet.e2e.cjs');

const sessions = ['旧书', '观星'].map((topic, index) => ({
  sessionId: 'exchange-' + index, topic, initiatorRoleId: 'a', targetRoleId: 'b', initiatorName: '甲角色', targetName: index ? '乙角色' : '乙旧名',
  turnCount: 2, status: 'completed', reason: null, startedAt: new Date(Date.now() - (2 - index) * 60000).toISOString(),
}));
const roles = [
  {roleId: 'a', displayName: '甲角色', status: 'ready', defaultWindowId: 'wa'},
  {roleId: 'b', displayName: '乙角色', status: 'ready', defaultWindowId: 'wb'},
  ...Array.from({length: 7}, (_, i) => ({
    roleId: 'extra-' + i, displayName: '记录很多的角色 ' + i, status: 'ready', defaultWindowId: 'w' + i,
  })),
];
const firstIntent = '你第一次开始活动。只有确实想主动分享时才用 autonomy_share。';
const wakes = Array.from({length: 4}, (_, i) => ({
  wakeId: i === 1 ? 'first-activation:b' : 'pending-' + i, roleId: i === 0 ? 'a' : 'b', kind: 'scheduled', status: 'pending',
  scheduledAt: new Date(Date.now() + (i === 3 ? 24 : i + 1) * 3600000).toISOString(),
  createdAt: new Date(Math.floor(Date.parse(sessions[0].startedAt) / 60000) * 60000 + i * 1000).toISOString(),
  canCancel: i === 0,
  displayIntent: i === 1 ? null : '下一项安排 ' + i,
}));
const sharedMessage = {
  messageId: 'old-share', windowId: 'wa', content: '整理书桌时发现的一张旧纸签',
  createdAt: new Date(Date.now() - 3600000).toISOString(),
};
let exchangeReads = 0;
let memoryReads = 0;
const internalIntent = '其他角色窗口已完成一批对话。批次事实：private-window-facts';
let exchangeStatus = 200;
let holdExchange = false;
let releaseExchange;
let includeExtraActions = false;
const outfitText = '穿着米白橙条纹短款外套，搭配深蓝百褶半裙与运动鞋。';
const recordActivity = (id, action) => {
  const at = new Date(Date.now() - (id === 'routine' ? 86400000 * 5 : 90000)).toISOString();
  return { activityId: id, roleId: 'a', wakeId: 'reflection:' + id, taskId: 'task-' + id, status: 'completed',
    startedAt: at, finishedAt: at, sharedMessageId: null, sharedMessage: null, origin: 'reflection_idle',
    actions: [{ ...action, status: 'completed', occurredAt: at }] };
};
const sampleRecords = [
  recordActivity('clothing', { kind: 'outfit', label: '记录了日常穿搭', dailyText: outfitText,
    outfitDescription: '米白橙条纹短款外套搭配深蓝百褶半裙与运动鞋' }),
  recordActivity('routine', { kind: 'state', label: '系统状态正常' }),
  recordActivity('legacy', { kind: 'state', label: '更新了systemStatus：「normal」' }),
];
const shareActivity = {
  activityId: 'share', roleId: 'a', wakeId: 'first-activation:a', taskId: 'task', windowId: 'wa', status: 'completed',
  startedAt: sharedMessage.createdAt, finishedAt: sharedMessage.createdAt, sharedMessageId: sharedMessage.messageId, sharedMessage,
  summary: internalIntent,
  actions: Array.from({ length: 5 }, (_, i) => ({ kind: 'web', status: 'completed', label: '公开行动样例' + i, occurredAt: sharedMessage.createdAt })),
};
function route(path, req, res) {
  let body;
  if (path === '/v1/roles') body = {items: roles};
  else if (path === '/v1/roles/a/autonomy/wakes/pending-0' && req.method === 'DELETE') {
    wakes[0].status = 'cancelled';
    wakes[0].canCancel = false;
    body = wakes[0];
  }
  else if (path === '/v1/roles/a/autonomy/wakes') body = {items: [...wakes.filter(wake => wake.roleId === 'a'), {
    wakeId: 'ordinary', roleId: 'a', kind: 'scheduled', status: 'completed', scheduledAt: sessions[0].startedAt,
    createdAt: sessions[0].startedAt, displayIntent: '整理笔记',
  }, {
    wakeId: 'first-activation:a', roleId: 'a', kind: 'scheduled', status: 'claimed',
    scheduledAt: sharedMessage.createdAt, createdAt: sharedMessage.createdAt, displayIntent: null,
  }]};
  else if (path === '/v1/roles/b/autonomy/wakes') body = {items: wakes.filter(wake => wake.roleId === 'b')};
  else if (path === '/v1/roles/a/autonomy/activities') body = {items: includeExtraActions ? [shareActivity, {
    activityId: 'refl-idle-1', roleId: 'a', wakeId: 'reflection:idle:1', taskId: 'task-refl', windowId: 'auto-a', status: 'completed',
    startedAt: new Date(Date.now() - 120000).toISOString(), finishedAt: new Date(Date.now() - 60000).toISOString(),
    sharedMessageId: null, sharedMessage: null, origin: 'reflection_idle',
    actions: [
      { kind: 'diary', label: '写了日记《雨夜手记》', status: 'completed', occurredAt: new Date(Date.now() - 90000).toISOString() },
      { kind: 'state', label: '近况 · 雨夜独处很安静', dailyText: '雨夜独处很安静', status: 'completed', occurredAt: new Date(Date.now() - 80000).toISOString() },
    ],
  }] : [shareActivity, ...sampleRecords]};
  else if (path === '/v1/roles/a/feed/actions') body = {items: includeExtraActions ? [{
    executionId: 'exec-chat-1', roleId: 'a', windowId: 'wa', replyMessageId: sharedMessage.messageId,
    status: 'completed', startedAt: new Date(Date.now() - 30000).toISOString(), finishedAt: new Date(Date.now() - 20000).toISOString(),
    actions: [{ kind: 'workspace', label: '写入了工作空间文件「notes/todo.md」', status: 'completed', occurredAt: new Date(Date.now() - 25000).toISOString() }],
  }] : []};
  else if (path.endsWith('/memory/batches')) {
    memoryReads += 1;
    body = {items: [{ batchId: 'private-memory', roleId: 'a', status: 'completed', inputFromSequence: 1, inputToSequence: 2, startedAt: sharedMessage.createdAt }]};
  }
  else if (path === '/v1/roles/a/tasks') body = {items: [{ taskId: 'task', roleId: 'a', goal: firstIntent }]};
  else if (path === '/v1/roles/a/windows') body = {items: [{
    windowId: 'wa', roleId: 'a', source: 'nowadays', kind: 'main', createdAt: sharedMessage.createdAt, updatedAt: sharedMessage.createdAt,
  }]};
  else if (path.endsWith('/windows/wa/messages')) body = {
    items: [{...sharedMessage, sender: 'assistant', sequence: 1, status: 'completed', sourcePlatform: 'nowadays', updatedAt: sharedMessage.createdAt}],
    segments: [], sceneImages: [], nextAfter: null, nextBefore: null, activeReply: null, cursor: 0,
  };
  else if (path === '/v1/role-exchanges') {
    exchangeReads++;
    const status = exchangeStatus;
    const respond = () => {
      res.writeHead(status, {'content-type': 'application/json'});
      res.end(JSON.stringify(status === 200 ? {items: sessions} : {error: {message: '内部诊断 HTTP 503'}}));
    };
    if (holdExchange) releaseExchange = respond;
    else respond();
    return true;
  }
  else if (path.startsWith('/v1/role-exchanges/')) {
    const s = sessions.find(item => path.endsWith('/' + item.sessionId));
    body = {...s, turns: [s.initiatorName, s.targetName].map((speakerName, i) => ({
      exchangeId: s.sessionId + i, turnIndex: i + 1, speakerName, createdAt: s.startedAt, content: s.topic + (i ? '的回复' : '的开场'),
    }))};
  } else return false;
  res.writeHead(200, {'content-type': 'application/json'});
  res.end(JSON.stringify(body));
  return true;
}

check(async ({cmd, ev, until, errors}) => {
  await cmd('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'no-preference'}]});
  await ev("document.querySelector('.ui-menu-trigger').click()");
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(b=>b.textContent.includes('动态')).click()");
  const slips = "[...document.querySelectorAll('.feed-slip')]";
  await until(() => ev("document.querySelectorAll('.feed-exchange').length===2"), '全部时间线显示两张合笺');
  assert.equal(memoryReads, 0, '动态没有读取后台记忆批次');
  assert.equal(await ev("document.querySelector('.feed-scope').textContent.includes('private-window-facts')"), false, '分享卡只读原文');
  assert.ok(await ev("document.querySelector('.feed-book').getBoundingClientRect().width > Math.min(innerWidth - 96, 1500)"), '动态书页使用关系页量级的宽度');
  const cards = await ev("[...document.querySelectorAll('.feed-slip.feed-exchange')].map(card => ({names:[...card.querySelectorAll('.feed-event-title strong')].map(el=>el.textContent), topic:card.querySelector('.feed-exchange-topic').textContent, count:card.querySelector('.feed-turn-count').textContent}))");
  assert.deepEqual(cards, [...sessions].reverse().map(s => ({names:[s.initiatorName, '乙角色'], topic:s.topic, count:s.turnCount + ' 轮'})));
  assert.ok(await ev(slips + ".some(b=>b.textContent.includes('整理笔记'))"));
  assert.equal(await ev(slips + ".find(b=>b.textContent.includes('整理笔记')).querySelector('.feed-intent').innerText"), '整理笔记');
  assert.equal(await ev("document.querySelector('.feed-view [aria-pressed=true]').textContent"), '日常');
  assert.equal(await ev(slips + ".some(b=>b.textContent.includes('下一项安排'))"), false, '待执行项不重复出现在日常');
  assert.equal(await ev(slips + ".some(b=>b.dataset.feedEvent.includes('first-activation:a'))"), false, '已有同角色活动的首次安排归并');
  assert.equal(await ev("document.querySelector('.feed-scope').textContent.includes('autonomy_share')"), false);
  const snapshot = async name => {
    const frame = await cmd('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(testResultsDir, name + '.png'), Buffer.from(frame.data, 'base64'));
  };
  const outfit = slips + ".find(card=>card.dataset.feedEvent.includes('clothing'))";
  assert.equal(await ev(outfit + ".querySelector('.feed-intent').innerText"), outfitText);
  assert.equal(await ev("!!document.querySelector('.feed-expand')"), false);
  assert.doesNotMatch(await ev("document.querySelector('.feed-scroll').innerText"), /查看.*项行动|查看穿搭原文|系统状态正常|首次活动|系统记录/);
  await snapshot('feed-daily');
  const dailyDays = await ev("document.querySelectorAll('.feed-day').length");
  await ev(outfit + ".querySelector('.feed-intent p').click()");
  await until(() => ev("document.querySelector('.feed-dialog')?.innerText.includes('记录了日常穿搭')"), '点击正文打开现有详情');
  assert.match(await ev("document.querySelector('.feed-detail-grid').innerText"), /米白橙条纹短款外套搭配深蓝百褶半裙与运动鞋/);
  await ev("Promise.allSettled(document.querySelector('.feed-dialog').getAnimations().map(animation=>animation.finished)).then(()=>true)");
  assert.deepEqual(await ev("[...document.querySelectorAll('.feed-detail-grid dt')].map(el=>el.textContent)"), ['状态', '本次行动', '穿搭']);
  await snapshot('feed-outfit');
  await ev("document.querySelector('.feed-dialog button[aria-label=关闭弹窗]').click()");
  await until(() => ev("!document.querySelector('.feed-dialog')"), '关闭穿搭详情');
  assert.ok(await ev("document.activeElement===" + outfit + ".querySelector('.feed-detail')"));
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(() => ev("!!document.querySelector('.feed-dialog')"), '键盘可再次打开详情');
  await ev("document.querySelector('.feed-dialog button[aria-label=关闭弹窗]').click()");
  await until(() => ev("!document.querySelector('.feed-dialog')"), '关闭键盘打开的详情');
  assert.equal(await ev("document.querySelector('.feed-letter .feed-letter-text')?.textContent"), sharedMessage.content,
    '日常提供分享正文，供跳转到对话时的转场使用');
  assert.equal(await ev("document.querySelector('.feed-letter').innerText.includes('公开行动样例')"), false);
  await ev(slips + ".find(b=>b.classList.contains('feed-letter')).click()");
  await until(() => ev("document.querySelector('.feed-dialog')?.innerText.includes('首次活动')"), '首次活动来源');
  assert.equal(await ev("document.querySelectorAll('.feed-dialog .feed-action-list li').length"), 5);
  assert.equal(await ev("document.querySelector('.feed-dialog').textContent.includes('autonomy_share')"), false, '任务目标与来源均隐藏首次意图');
  assert.equal(await ev("document.querySelector('.feed-dialog').textContent.includes('private-window-facts')"), false, '分享详情不展示内部小结');
  await ev("document.querySelector('.feed-dialog button[aria-label=关闭弹窗]').click()");
  await until(() => ev("!document.querySelector('.feed-dialog')"), '关闭活动详情');
  await ev("document.querySelector('.feed-view button:last-child').click()");
  await until(() => ev("!!document.querySelector('[aria-label=类型筛选]')"), '全部记录保留类型筛选');
  await until(() => ev("document.querySelector('.feed-scroll:not([data-daily])')?.innerText.includes('系统状态正常')"), '切换完成后保留系统记录');
  assert.doesNotMatch(await ev("document.querySelector('.feed-scroll').innerText"), /systemStatus|normal/);
  assert.equal(await ev("document.querySelectorAll('.feed-day').length"), dailyDays + 1, '纯系统日期仅在全部记录出现');
  assert.match(await ev(slips + ".find(card=>card.dataset.feedEvent.includes('first-activation:a')).innerText"), /状态待核对/);
  await ev("[...document.querySelectorAll('[aria-label=类型筛选] button')].find(b=>b.textContent==='安排').click()");
  await until(() => ev(slips + ".length===6 && " + slips + ".filter(b=>b.querySelector('.feed-event-title').textContent.includes('首次活动')).length===2"), '安排筛选保留两位角色的首次活动');
  const minuteRows = await ev(`[...document.querySelectorAll('.feed-event > time')].map(time => ({
    at: time.dateTime, text: time.textContent, opacity: getComputedStyle(time).opacity, repeat: time.hasAttribute('data-repeat')
  }))`);
  assert.ok(minuteRows.some(row => row.repeat), '同分钟连续安排应收起重复时刻');
  minuteRows.forEach((row, index) => {
    const repeat = index > 0 && Math.floor(Date.parse(row.at) / 60000) === Math.floor(Date.parse(minuteRows[index - 1].at) / 60000);
    assert.equal(row.repeat, repeat);
    assert.equal(row.opacity, repeat ? '0' : '1');
    assert.match(row.text, /^\d{2}:\d{2}$/);
  });
  assert.match(await ev(slips + ".find(b=>b.textContent.includes('整理笔记')).querySelector('.feed-number').textContent"), /^\d{2}:\d{2}$/, '同日安排只显示时刻');
  assert.match(await ev(slips + ".find(b=>b.textContent.includes('下一项安排 3')).querySelector('.feed-number').textContent"), /月.*日/, '跨日安排保留日期');
  await ev("[...document.querySelectorAll('[aria-label=类型筛选] button')].find(b=>b.textContent==='往来').click()");
  await until(() => ev(slips + ".length===2 && " + slips + ".every(b=>b.textContent.includes('2 轮'))"), '往来筛选');
  for (const s of sessions) {
    await ev(slips + ".find(b=>b.textContent.includes(" + JSON.stringify(s.topic) + ")).click()");
    await until(() => ev("document.querySelectorAll('[aria-label=完整聊天记录] li').length===2"), '完整记录');
    const transcript = await ev("[...document.querySelectorAll('[aria-label=完整聊天记录] li')].map(li=>[li.querySelector('strong').textContent, li.querySelector('p').textContent, li.querySelector('time').dateTime])");
    assert.deepEqual(transcript, [['甲角色', s.topic + '的开场', s.startedAt], [s.targetName, s.topic + '的回复', s.startedAt]]);
    assert.equal(await ev("document.querySelector('.feed-detail-grid').textContent.includes('会话时姓名')"), s.targetName !== '乙角色');
    await ev("document.querySelector('.feed-dialog button[aria-label=关闭弹窗]').click()");
    await until(() => ev("!document.querySelector('.feed-dialog')"), '纸笺关闭');
    assert.equal(await ev("document.activeElement.closest('.feed-exchange')?.querySelector('.feed-exchange-topic').textContent"), s.topic, '焦点回到本张合笺');
  }

  await cmd('Emulation.setDeviceMetricsOverride', {width: 720, height: 540, deviceScaleFactor: 1, mobile: false});
  const bookmark = "document.querySelector('.feed-bookmark .ui-disclosure-trigger')";
  await until(() => ev("innerWidth===720 && " + bookmark + "?.getAttribute('aria-expanded')==='false'"), '窄屏书签默认收起');
  assert.equal(await ev("document.querySelectorAll('.feed-bookmark .ui-disclosure-trigger').length"), 1);
  assert.equal(await ev("document.querySelectorAll('.feed-next-list').length"), 1);
  const panel = "document.getElementById(" + bookmark + ".getAttribute('aria-controls'))";
  assert.equal(await ev(panel + ".getBoundingClientRect().height"), 0);
  await ev(bookmark + ".click()");
  await until(() => ev(bookmark + ".getAttribute('aria-expanded')==='true' && " + panel + ".offsetHeight>0"), '展开接下来');
  for (const [i, wake] of wakes.entries()) {
    const button = panel + ".querySelectorAll('.feed-next-open')[" + i + "]";
    await ev(button + ".scrollIntoView({block:'center',behavior:'instant'})");
    const point = await ev("(() => {const b=" + button + ", r=b.getBoundingClientRect(), x=r.left+r.width/2,y=r.top+r.height/2; return b.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()");
    assert.ok(point, wake.wakeId + ' 可在书页内滚动触达');
    await cmd('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',clickCount:1,...point});
    await cmd('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',clickCount:1,...point});
    const expected = wake.wakeId.startsWith('first-activation:') ? '首次活动' : wake.displayIntent;
    await until(() => ev("document.querySelector('.feed-dialog')?.innerText.includes(" + JSON.stringify(expected) + ")"), expected);
    assert.equal(await ev("document.querySelector('.feed-dialog').textContent.includes('取消安排')"), wake.canCancel);
    if (expected === '首次活动') {
      assert.equal(await ev("document.querySelector('.feed-dialog').textContent.includes('autonomy_share')"), false);
      assert.equal(await ev(button + ".closest('li').textContent.includes('首次活动')"), true);
    }
    await ev("document.querySelector('.feed-dialog button[aria-label=关闭弹窗]').click()");
    await until(() => ev("!document.querySelector('.feed-dialog')"), '返回安排');
  }
  await ev(panel + ".querySelector('.feed-next-open').click()");
  await until(() => ev("document.querySelector('.feed-dialog')?.innerText.includes('取消安排')"), '普通安排允许取消');
  await ev("[...document.querySelectorAll('.feed-dialog button')].find(b=>b.textContent==='取消安排').click()");
  await until(() => wakes[0].status === 'cancelled' && ev("!document.querySelector('.feed-dialog') && document.querySelectorAll('.feed-next-open').length===3"), '取消后清单同步');
  await ev(bookmark + ".scrollIntoView({block:'start'}); " + bookmark + ".click()");
  assert.equal(await ev(bookmark + ".getAttribute('aria-expanded')"), 'false');
  assert.equal(await ev(panel + ".getBoundingClientRect().height"), 0);
  const layout = await ev(`(() => {
    const roles = document.querySelector('.feed-roles'), types = document.querySelector('[aria-label=类型筛选]');
    const page = document.querySelector('.feed-leaf');
    return {rolesScroll: roles.scrollWidth > roles.clientWidth,
      spacing: types.getBoundingClientRect().left - roles.getBoundingClientRect().right,
      viewportFits: document.documentElement.scrollWidth === innerWidth && types.getBoundingClientRect().right <= page.getBoundingClientRect().right};
  })()`);
  assert.equal(layout.rolesScroll, false, JSON.stringify(layout));
  assert.ok(layout.spacing >= 8);
  const roleChoice = "document.querySelector('.feed-roles select')";
  const lastRole = await ev(roleChoice + ".options.length - 1");
  assert.ok(lastRole > 1);
  for (const index of [lastRole, 0]) {
    await ev(roleChoice + ".selectedIndex=" + index + "; " + roleChoice + ".dispatchEvent(new Event('change', {bubbles:true}))");
    await until(() => ev(roleChoice + ".selectedIndex===" + index + " && !document.querySelector('.feed-scroll[aria-busy=true]')"), '角色筛选');
  }
  assert.equal(layout.viewportFits, true);

  const refresh = "document.querySelector('[aria-label=刷新动态]')";
  const receipt = "document.querySelector('.feed-scope .ui-live[role=status]')";
  const startRefresh = async () => {
    holdExchange = true;
    releaseExchange = undefined;
    await ev(refresh + '.focus(); ' + refresh + '.click()');
    await until(() => releaseExchange && ev(refresh + ".getAttribute('aria-busy')==='true'"), '刷新等待在途响应');
    assert.equal(await ev(receipt + ".textContent.trim()"), '');
    assert.equal(await ev("document.activeElement===" + refresh), true);
    holdExchange = false;
    releaseExchange();
  };
  await startRefresh();
  await until(() => ev(receipt + ".textContent==='动态与安排已刷新'"), '手动刷新成功回执');
  assert.equal(await ev("document.querySelector('.feed-scope .config-result-notice').dataset.tone"), 'success');

  exchangeStatus = 503;
  await startRefresh();
  await until(() => ev(receipt + ".textContent==='安排已刷新，动态暂时无法刷新'"), '手动刷新部分失败回执');
  assert.equal(await ev("document.querySelector('.feed-scope .config-result-notice').dataset.tone"), 'warning');
  assert.equal(await ev("document.querySelector('.feed-error').textContent.includes('内部诊断')"), false);
  assert.notEqual(await ev(refresh + ".getAttribute('aria-busy')"), 'true');
  assert.equal(await ev(slips + '.length'), 2);
  await ev("document.querySelector('.feed-scope .config-result-notice-close').click()");
  exchangeStatus = 200;
  const previousReads = exchangeReads;
  await ev("document.dispatchEvent(new Event('visibilitychange'))");
  await until(() => exchangeReads > previousReads && ev("!document.querySelector('.feed-error')"), '后台恢复读取');
  assert.equal(await ev(receipt + ".textContent.trim()"), '');
  assert.equal(await ev("!!document.querySelector('.feed-scope .config-result-notice')"), false);

  const shares = "[...document.querySelectorAll('[aria-label=类型筛选] button')].find(b=>b.textContent==='分享')";
  const activity = "document.querySelector('[data-feed-chat]')";
  await ev(shares + '.click()');
  await until(() => ev("!!" + activity), '筛出分享');
  const openShare = async () => {
    await ev(activity + '.click()');
    await until(() => ev("!!document.querySelector('.dialogue-message[data-message-id=old-share][data-located]')"), '进入对话并定位原文');
    await ev("[...document.querySelectorAll('.dialogue-role-button')].find(b=>b.textContent.includes('返回动态')).click()");
  };
  await openShare();
  await until(() => ev("document.querySelector('.studio-shell').dataset.page==='feed' && !document.documentElement.hasAttribute('data-feed-transition') && !!document.querySelector('.feed-return-ink')"), '返回动态并开始原卡定格');
  assert.ok(await ev("document.querySelector('.feed-return-ink').getAnimations().some(a=>a.animationName==='feed-locate' && a.playState==='running')"));
  const checkLocation = async () => {
    assert.equal(await ev("document.activeElement===" + activity), true);
    assert.equal(await ev(`(() => {
      const target = ${activity}.getBoundingClientRect(), area = document.querySelector('.feed-scroll').getBoundingClientRect();
      return target.top >= area.top && target.bottom <= area.bottom;
    })()`), true);
    assert.equal(await ev(shares + ".getAttribute('aria-pressed')"), 'true');
  };
  await checkLocation();
  await cmd('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
  await until(() => ev("document.querySelector('.feed-scope')?.dataset.motion==='reduced'"), '动态已应用减少动效');
  await openShare();
  await until(() => ev("document.querySelector('.studio-shell').dataset.page==='feed' && !!document.querySelector('.feed-return-ink')"), '减少动效下恢复原卡');
  assert.equal(await ev("document.querySelector('.feed-return-ink').getAnimations().length"), 0);
  await checkLocation();
  await cmd('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'no-preference'}]});
  await until(() => ev("document.querySelector('.feed-scope')?.dataset.motion==='full' && !document.hidden"), '动态已恢复完整动效');
  await ev(`(() => {
    const start = document.startViewTransition.bind(document);
    window.__origStartViewTransition = start;
    document.startViewTransition = update => start(() => new Promise(resolve => {
      window.releaseFeedNavigation = () => { update(); resolve(); };
    }));
  })()`);
  await ev(activity + '.click()');
  await until(() => ev("typeof window.releaseFeedNavigation==='function'"), '动态离开等待快照回调');
  await ev("document.querySelector('.ui-studio-brand').click()");
  await until(() => ev("document.querySelector('.studio-shell').dataset.page==='home'"), '更新的导航完成');
  await ev("window.releaseFeedNavigation()");
  await ev("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))");
  assert.equal(await ev("document.querySelector('.studio-shell').dataset.page"), 'home', '被取消的动态跳转不能覆盖新页面');
  assert.equal(await ev("document.documentElement.hasAttribute('data-feed-transition')"), false);

  await ev("if (window.__origStartViewTransition) document.startViewTransition = window.__origStartViewTransition");
  includeExtraActions = true;
  await ev("document.querySelector('.ui-menu-trigger').click()");
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(b=>b.textContent.includes('动态')).click()");
  await until(() => ev("document.querySelector('.studio-shell').dataset.page==='feed'"), '切回动态页');
  await ev("[...document.querySelectorAll('[aria-label=类型筛选] button')].find(b=>b.textContent==='全部').click()");
  await ev("document.querySelector('[aria-label=刷新动态]').click()");
  await until(() => ev("document.querySelectorAll('.feed-slip').length >= 4 && document.querySelector('.feed-scope').textContent.includes('写了日记《雨夜手记》') && document.querySelector('.feed-scope').textContent.includes('对话行动')"), '非分享反思与对话行动上屏');

  // 阅读到中部时只暂缓新条目，现有记录和权限继续使用当前服务快照。
  const timeline = "document.querySelector('.feed-scroll')";
  await ev(timeline + '.scrollTop=96');
  await until(() => ev(timeline + '.scrollTop>24'), '列表可以滚到历史消息');
  await ev("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))");
  const scroll = await ev(timeline + '.scrollTop');
  sessions.push({ ...sessions[0], sessionId: 'extra', topic: '新增的往来事件', startedAt: new Date().toISOString() });
  await ev("document.dispatchEvent(new Event('visibilitychange'))");
  await until(() => ev("document.querySelector('.feed-fresh')?.innerText.includes('1 条新动态')"), '阅读时提示有新动态');
  assert.equal(await ev(timeline + '.scrollTop'), scroll);
  assert.equal(await ev(timeline + ".innerText.includes('新增的往来事件')"), false);
  await ev("document.querySelector('.feed-fresh').click()");
  await until(() => ev(timeline + ".scrollTop===0 && " + timeline + ".innerText.includes('新增的往来事件')"), '主动回到顶部后显示新动态');
  await ev(slips + ".find(b=>b.textContent.includes('写了日记《雨夜手记》')).click()");
  await until(() => ev("document.querySelector('.feed-dialog')?.innerText.includes('独处思考')"), '反思详情展示来源与行动列表');
  assert.equal(await ev("document.querySelectorAll('.feed-dialog .feed-action-list li').length"), 2);
  assert.match(await ev("document.querySelector('.feed-detail-grid').innerText"), /开始[\s\S]*结束[\s\S]*用时/);
  await ev("document.querySelector('.feed-dialog button[aria-label=关闭弹窗]').click()");
  await until(() => ev("!document.querySelector('.feed-dialog')"), '关闭反思详情');

  await ev(slips + ".find(b=>b.querySelector('.feed-event-title')?.textContent.includes('对话行动')).click()");
  await until(() => ev("document.querySelector('.feed-dialog')?.innerText.includes('直接对话') && document.querySelector('.feed-dialog .feed-action-list')?.textContent.includes('写入了工作空间文件')"), '对话行动详情展示列表');
  await ev("document.querySelector('.feed-dialog .feed-dialog-actions button').click()");
  await until(() => ev("!!document.querySelector('.dialogue-message[data-message-id=old-share][data-located]')"), '从对话行动详情跳转到对应对话消息');
  assert.deepEqual(errors, []);
}, route);
