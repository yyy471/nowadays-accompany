'use strict';
const { strict: assert } = require('node:assert');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { backendDir } = require('../helpers/paths.cjs');
const { withDesktop } = require('../helpers/live-desktop.cjs');

// 测试通过真实导航和控件进入故事。鼠标、键盘交给 Electron 分发，模型在临时后端离线运行。
async function run() {
  const child = fork(path.join(backendDir, 'tests/fixtures/story-desktop-server.ts'), [], {
    cwd: backendDir, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  try {
    const [{ base }] = await Promise.race([once(child, 'message'), exited.then(() => { throw Error('故事后端提前退出'); })]);
    await withDesktop(base, async ({ cmd, ev, wait }) => {
      await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
      const size = (width, height) => cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await size(1280, 800);
      const visible = 'b=>b.getClientRects().length && !b.closest("[inert]") && !b.disabled && b.getAttribute("aria-disabled")!=="true"';
      const button = name => `[...document.querySelectorAll('button,[role=menuitem]')].filter(${visible}).find(b=>
        b.getAttribute('aria-label')===${JSON.stringify(name)} || b.innerText.trim()===${JSON.stringify(name)})`;
      const click = async (name, expr = button(name)) => {
        await wait(`!!(${expr})`, name).catch(async error => {
          console.error('尚未出现', name, await ev("document.body.innerText.slice(-500)"));
          throw error;
        });
        const origin = await ev(`(async () => {
          const el=${expr};
          el.scrollIntoView({block:'nearest'});
          for (let i=0;i<100;i++) {
            await new Promise(r=>requestAnimationFrame(r));
            const r=el.getBoundingClientRect();
            if (el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) break;
          }
          const b=el.getBoundingClientRect();
          return {x:b.left+b.width/2,y:b.top+b.height/2};
        })()`);
        await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', ...origin });
        await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', ...origin, button: 'left', clickCount: 1 });
        await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', ...origin, button: 'left', clickCount: 1 });
      };
      const insert = text => cmd('Input.insertText', { text });
      const press = async (key, vk) => {
        for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode: vk });
      };
      const stage = "document.querySelector('.story-stage-action')";
      const end = async () => {
        for (let i = 0; i < 16; i++) {
          if (await ev(`!!(${button('继续故事')})`)) return;
          await click('阅读正文', stage);
        }
        assert.fail('没有到达本轮末尾');
      };
      await wait("document.querySelector('.ui-page-dock .ui-menu-trigger')?.getClientRects().length>0", '主导航就绪');
      await click('更多', "document.querySelector('.ui-page-dock .ui-menu-trigger')");
      await click('扩展', "[...document.querySelectorAll('.ui-menu-panel:not([inert]) .ui-menu-item')].find(b=>b.textContent.trim()==='扩展')");
      await click('互动故事');
      await click('开启第一部故事', "document.querySelector('.story-prologue .story-cta')");
      await click('故事构想', "document.querySelector('.story-sheet textarea')");
      await insert('想和修表师搭上末班车。');
      await click('生成企划');
      await click('开始故事');
      await wait(`!!${stage}`, '剧场出现');
      await end();
      await click('继续故事');
      await wait("document.querySelector('.story-caption')?.innerText.includes('车票')", '续写第一段');
      await end();
      await click('行动灵感');
      await click('翻开时刻表。');
      const draft = "document.querySelector('[aria-label=接管主角]')";
      await wait(`${draft}?.value==='翻开时刻表。'`, '灵感只写入草稿');
      await press('Enter', 13);
      await wait("document.querySelector('.story-caption')?.textContent.includes('翻开时刻表。')", '接管原句');
      await wait("!document.querySelector('.story-elapsed')", '接管落稿');
      await end();
      await click('切到小说');
      await wait("!!document.querySelector('.story-novel')", '小说阅读');
      const text = "document.querySelector('.story-novel').innerText";
      assert.equal((await ev(text)).split('翻开时刻表。').length, 2);
      assert.doesNotMatch(await ev(text), /尚未揭晓的来信|backstage|@@/);
      await size(720, 540);
      await wait("innerWidth===720 && document.querySelector('.story-novel').getBoundingClientRect().right<=720", '窄窗排版');
      await click('人物');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('秦青')", '人物档案');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起档案');
      await click('返回选书');
      await click('继续阅读', "document.querySelector('.story-poster[aria-current=true]')");
      await wait("document.querySelector('.story-novel')?.innerText.includes('翻开时刻表。')", '小说模式与原文恢复');
      await click('卷册');
      await click('起草编年史');
      await click('确认并开新卷');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('港湾')", '封卷后开启下一卷');
    });
    console.log('互动故事真实后端与 Electron 离线验收通过');
  } finally {
    if (child.connected) child.send('close');
    await exited;
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
