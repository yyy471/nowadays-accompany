'use strict';

// 只观察真实 Web Animations，保留浏览器原有的运行、取消和结束时机。
async function observeSpriteMotion(ev) {
  await ev(`(() => {
    window.spriteRuns = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      const speaker = this.closest('.room-portrait')?.getAttribute('aria-label') ?? null;
      queueMicrotask(() => {
        if (animation.id.startsWith('sprite-')) {
          spriteRuns.push({ motion: animation.id, speaker, target: this.tagName });
        }
      });
      return animation;
    };
  })()`);
}

module.exports = { observeSpriteMotion };
