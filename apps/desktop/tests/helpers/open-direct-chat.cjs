'use strict';
const { until } = require('./live-desktop.cjs');

// 初次进入时显式选择。已有记忆时，同一次点击应直接进入上次的对话。
async function chooseSingle(ev) {
  await until(() => ev("!!document.querySelector('.ui-page-dock [data-menu-value=single], .studio-shell[data-page=conversation]')"), '对话入口');
  await ev("document.querySelector('.ui-page-dock [data-menu-value=single]')?.click()");
}

// 走正式的桌面选角和底栏入口，停机角色也可查看历史。
async function openDirectChat(ev, name) {
  const expected = JSON.stringify(name);
  const matches = "document.querySelector('.dialogue-pane')?.getAttribute('aria-label')?.includes(" + expected + ")";
  if (await ev(matches)) return;
  await ev("document.querySelector('.studio-header .ui-studio-brand').click()");
  await until(() => ev("!!document.querySelector('.home-switch-role')"), '返回桌面');
  if (!await ev("document.querySelector('.home-account h2')?.textContent.trim()===" + expected)) {
    await ev("document.querySelector('.home-switch-role').click()");
    const card = "[...document.querySelectorAll('.role-entry-card')].find(el=>el.querySelector('.role-entry-name')?.firstChild?.textContent.trim()===" + expected + ")";
    await until(() => ev("!!" + card), '找到角色 ' + name);
    await ev(card + ".click()");
    await until(() => ev("!!" + card + ".closest('.role-entry-col.on')?.querySelector('.role-entry-tag-btn')"), '选中角色 ' + name);
    await ev("document.querySelector('.role-entry-tag-btn').click()");
    await until(() => ev("document.querySelector('.home-account h2')?.textContent.trim()===" + expected), '进入桌面 ' + name);
  }
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(el=>el.textContent.trim()==='对话').click()");
  await chooseSingle(ev);
  await until(() => ev(matches), '进入对话 ' + name);
}
module.exports = { openDirectChat, chooseSingle };
