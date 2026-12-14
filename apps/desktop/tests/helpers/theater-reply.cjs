'use strict';
const assert = require('node:assert/strict');

/** 在同一条真实台词上检查回复栏，不依赖截图的色值和字体抗锯齿。 */
async function verifyTheaterReply({cmd, ev, wait}) {
  const measure = () => ev(`[...document.querySelectorAll(
    '.theater-panel, .theater-type, .dialogue-theater-portrait img, .room-bust img'
  )].map(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x, y, width, height].map(Math.round);
  })`);
  await wait("!!document.querySelector('.theater-visible') && !!document.querySelector('.theater-input-toggle[aria-expanded=false]')", '剧场可写回复');
  await ev("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))");
  await wait(`[...document.querySelectorAll('.dialogue-theater-portrait img, .room-bust img')].every(image =>
    image.naturalWidth > 0 && getComputedStyle(image).visibility === 'visible' && image.style.width)`, '立绘完成取景');
  // 先让当前台词触发的立绘微动作结束，避免把缩放过程当成回复栏引起的位移。
  await wait("!document.getAnimations().some(a => a.id.startsWith('sprite-') && a.playState === 'running')", '本句立绘动作结束');
  const before = await measure();
  assert.ok(before.length >= 3, '对白框、当前句与立绘均已出现');
  await ev("document.querySelector('.theater-input-toggle').click()");
  await wait("document.activeElement === document.querySelector('.theater-editor textarea')", '展开后焦点进入回复栏');
  assert.deepEqual(await measure(), before, '输入时人物与台词留在原位');
  assert.ok(await ev(`(() => {
    const field = document.querySelector('.theater-editor textarea');
    const send = document.querySelector('.theater-editor [type=submit], .theater-editor .dialogue-send');
    const bounds = document.querySelector('.theater-panel').getBoundingClientRect();
    return [field, send].every(element => {
      const r = element.getBoundingClientRect();
      return r.height > 0 && r.top >= bounds.top && r.bottom <= bounds.bottom && r.left >= bounds.left && r.right <= bounds.right;
    });
  })()`), '输入与发送控件均在对白框内');
  await ev("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', isComposing:true, bubbles:true}))");
  assert.ok(await ev("!!document.querySelector('.theater-input-toggle[aria-expanded=true]')"), '输入法选字时不收起草稿');
  for (const type of ['keyDown', 'keyUp']) {
    await cmd('Input.dispatchKeyEvent', {type, key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
  }
  await wait("document.activeElement.matches('.theater-input-toggle[aria-expanded=false]')", 'Esc 收起输入并交还焦点');
  assert.deepEqual(await measure(), before, '收起后仍保留原来的画面');
}

module.exports = {verifyTheaterReply};
