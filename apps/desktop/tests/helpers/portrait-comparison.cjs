const assert = require('node:assert/strict');

// 立绘像素断言前等到图片解码、动画落定且合成器提交两帧，避免并发下采到中间帧。
async function waitPortraitSettled(ev, until) {
  await until(() => ev(`(() => {
    const img = document.querySelector('.config-stage .config-portrait img');
    return !!img && img.complete && img.naturalWidth > 0;
  })()`), 'portrait decoded');
  await ev(`document.querySelector('.config-stage .config-portrait img')?.decode().catch(() => {})`);
  await until(() => ev('document.getAnimations().every(a => a.playState !== \'running\')'), 'portrait animations settled', 8000);
  await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
}

// 仅在像素采样时垫同一底色，隔离昼夜纸色差异，另查人物区域本身透明、取景及素材稳定。
async function beginPortraitComparison(ev) {
  const sample = () => ev(`(() => {
    const frame = document.querySelector('.config-stage .config-portrait');
    const image = frame.querySelector('img[alt="角色立绘"]');
    return { backdrop: getComputedStyle(frame).backgroundImage, color: getComputedStyle(frame).backgroundColor, crop: getComputedStyle(image).transform, src: image.src };
  })()`);
  const day = await sample();
  const rect = await ev(`(() => {
    const frame = document.querySelector('.config-stage .config-portrait');
    const backing = document.createElement('div');
    backing.className = 'test-portrait-backing';
    backing.style.cssText = 'position:absolute; inset:0; background:white; pointer-events:none';
    frame.parentElement.prepend(backing);
    const r = frame.getBoundingClientRect();
    const inset = Math.ceil(Math.max(r.height - frame.clientHeight, r.width - frame.clientWidth));
    return { top:r.top+inset, bottom:r.bottom-inset, left:r.left+inset, right:r.right-inset };
  })()`);
  const clip = {
    x: Math.ceil(rect.left), y: Math.ceil(rect.top), scale: 1,
    width: Math.floor(rect.right) - Math.ceil(rect.left),
    height: Math.floor(rect.bottom) - Math.ceil(rect.top),
  };
  assert.ok(clip.width * clip.height > 48000, '人物采样范围覆盖胸像');
  const finish = async () => {
    const night = await sample();
    await ev("document.querySelector('.test-portrait-backing').remove()");
    for (const state of [day, night]) {
      assert.equal(state.backdrop, 'none', '人物区域不铺场景图或网格');
      assert.equal(state.color, 'rgba(0, 0, 0, 0)', '人物区域保留透明底');
    }
    assert.equal(night.crop, day.crop, '切换主题时保留取景');
    assert.equal(night.src, day.src, '切换主题时不重抽立绘');
  };
  return { rect, clip, finish };
}

module.exports = { beginPortraitComparison, waitPortraitSettled };
