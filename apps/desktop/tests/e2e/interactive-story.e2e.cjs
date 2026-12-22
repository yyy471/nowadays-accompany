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
      const compose = "document.querySelector('[aria-label=与创作搭档对话]')";
      const transcript = "document.querySelector('.story-discussion')";
      const notes = "document.querySelector('.story-work-notes .story-notes-body')";
      await wait(`!!${compose}`, '进入共创');
      await click('创作设置');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('执笔服务')", '创作设置');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起创作设置');
      await click('给我几个灵感');
      await wait(`${transcript}?.innerText.includes('守灯人') && !${compose}.disabled`, '自由讨论备选');
      assert.equal(await ev(`!!(${button('确认并生成企划')})`), false);
      await click('回复搭档', compose);
      await insert('选第二个，想和修表师搭上末班车。');
      await press('Enter', 13);
      await wait(`${notes}?.innerText.includes('秦青') && !${compose}.disabled`, '提炼确定的方向');
      assert.doesNotMatch(await ev(`${notes}.innerText`), /守灯人/);
      const look = "document.querySelector('.story-work-notes .story-style-link')";
      await wait(`${look}?.innerText.includes('搭档推荐 · 水彩绘本')`, '画风建议独立显示');
      assert.doesNotMatch(await ev(`${notes}.innerText`), /作品画风/);
      await click('作品画风');
      const style = "document.querySelector('.story-style-dialog select')";
      await wait("document.querySelector('.story-style-preview img')?.naturalWidth>0", '离线画风示例');
      await click('手选预设', style);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await wait(`${style}?.value==='cinematic'`, '键盘手选半厚涂');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起作品画风');
      await click('编辑故事构想');
      await click('修改构想', "document.querySelector('[role=dialog] textarea')");
      await insert('慢节奏');
      await click('保存构想');
      await wait(`${notes}?.innerText.includes('慢节奏')`, '修改已显示');
      await click('返回选书');
      await click('继续创作', "document.querySelector('.story-prologue .story-cta')");
      await wait(`${transcript}?.innerText.includes('选第二个') && ${notes}?.innerText.includes('慢节奏')`, '对话和构想恢复');
      await size(720, 540);
      await wait(`Math.abs(${transcript}.scrollHeight - ${transcript}.scrollTop - ${transcript}.clientHeight) < 2`, '缩窗仍能看见最新回复');
      await click('查看构想并生成');
      await wait("document.querySelector('[role=dialog] .story-style-link')?.innerText.includes('已选 · 半厚涂电影 CG')", '窄窗恢复手选画风');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('秦青')", '窄窗可核对构想');
      await wait(`(${button('确认并生成企划')})?.getBoundingClientRect().bottom <= innerHeight`, '窄窗确认按钮未被裁切');
      await click('确认并生成企划');
      await wait("document.querySelector('.story-sheet')?.innerText.includes('2 位人物')", '完成世界书与人物分稿');
      await size(1280, 800);
      await click('检查与补充');
      await click('开始检查');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('值夜室')", '检查世界书并预览补充');
      await click('取消人物补充', "[...document.querySelectorAll('[role=dialog] label')].find(l => l.innerText.includes('补充人物'))?.querySelector('input[type=checkbox]')");
      await click('采纳 1 项');
      await wait("document.querySelector('.story-sheet')?.innerText.includes('4 条世界设定')", '按选择追加世界设定');
      await click('人物与世界');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('林岚')", '提前建好未登场人物');
      await click('搜索资料', "document.querySelector('[role=dialog] input[placeholder]')");
      await insert('驿站主人');
      await wait("document.querySelectorAll('[role=dialog] .story-index-item').length===1", '检索到一位驿站主人');
      await click('林岚档案', "document.querySelector('[role=dialog] .story-index-item')");
      await wait("document.querySelector('[role=dialog] input')?.value==='林岚'", '筛选后仍打开正确人物');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '关闭企划资料');
      await click('作品画风与试画');
      const painter = "[...document.querySelectorAll('[role=dialog] select')].find(s=>s.options[0]?.text==='不使用生图')";
      await click('选择试画服务', painter);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await click('试画一张');
      await wait("document.querySelector('[role=alertdialog]')?.innerText.includes('不附参考图')", '试画前展示费用和参考资料');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=alertdialog]')", '放弃这次试画');
      assert.equal(await ev("document.querySelector('.story-style-dialog').innerText.includes('试画共请求')"), false);
      await click('试画一张');
      await click('确认试画');
      await wait("document.querySelector('img[alt=首卷试画]')?.naturalWidth===640", '显示本机试画');
      await click('用作首卷封面');
      await click('用作画风参考');
      await click('允许并设为参考');
      await wait("document.querySelector('.story-style-reference')?.innerText.includes('随支持的绘影发送')", '指定画风参考');
      await click('关闭试画服务', painter);
      await press('ArrowUp', 38);
      await press('Enter', 13);
      await wait("document.querySelector('.story-style-reference')?.innerText.includes('暂不发送')", '停用后不发图');
      await click('返回企划');
      await wait("document.querySelector('.story-commit')?.innerText.includes('不再重复绘制')", '采用试画作为封面');
      await click('开始故事');
      await wait(`!!${stage}`, '剧场出现');
      await end();
      await click('阅读设置');
      await click('作品画风');
      await wait("document.querySelector('.story-style-reference img')?.naturalWidth===640", '开演后读取独立参考图');
      await press('Escape', 27);
      await wait("!document.querySelector('.story-style-dialog')", '返回阅读设置');
      await click('故事设置', "[...document.querySelectorAll('.ui-disclosure-trigger')].find(b=>b.textContent.startsWith('故事设置'))");
      await click('绘影服务', painter);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await wait(`!!(${painter})?.value`, '键盘选用绘影服务');
      const frequency = "[...document.querySelectorAll('[role=dialog] select')].find(s=>s.options[0]?.text==='全手动')";
      await wait(`(${frequency})?.value==='manual'`, '从试画选服务不自动开启付费绘影');
      await click('自动绘影', frequency);
      await press('ArrowDown', 40);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await wait(`(${frequency})?.value==='keyframes'`, '主动开启关键帧');
      await click('保存故事设置');
      await wait("!document.querySelector('[role=dialog]')", '保存绘影设置并返回正文');
      await click('继续故事');
      await wait("document.querySelector('.story-caption')?.innerText.includes('车票')", '续写第一段');
      const art = "document.querySelector('.story-reader .story-art')";
      await wait(`${art}?.naturalWidth===640 && ${art}.src.includes('/images/')`, '读取首帧后异步显示对应的动作图');
      const original = await ev(`${art}.src`);
      await end();
      await wait(`document.querySelector('.story-reader')?.dataset.rest==='true' && ${art}.naturalWidth>0`, '已经离开动作，恢复阅读背景');
      if (await ev("!!document.querySelector('.story-tools[data-visible=false]')")) {
        await press('Escape', 27);
        await wait("!!document.querySelector('.story-tools[data-visible=true]')", '唤出剧场工具栏');
      }
      await click('画册');
      await wait("!!document.querySelector('.story-gallery')", '打开画册');
      await wait(`[...document.querySelectorAll('.story-film img')].some(el=>el.src===${JSON.stringify(original)})`, '已退场的原图可回看');
      await wait(`document.querySelector('.story-picture')?.src===${JSON.stringify(original)}`, '当前无图时画册先显示最近已读插画');
      await click('设为画风参考');
      await click('允许并设为参考');
      await wait("document.querySelector('.story-gallery')?.innerText.includes('已设为参考')", '允许后可改用已读画册中的场景图');
      await press('ArrowLeft', 37);
      await wait(`!!(${button('重绘当前卷封面')})`, '试画封面可回看');
      await press('ArrowLeft', 37);
      await wait(`document.querySelector('.story-picture')?.src!==${JSON.stringify(original)} && !!(${button('绘制当前分镜')})`, '保留当前分镜的绘制入口');
      await click('下一张');
      await wait(`!!(${button('重绘当前卷封面')})`, '切回封面');
      await click('下一张');
      await wait(`document.querySelector('.story-picture')?.src===${JSON.stringify(original)}`, '胶片选择显示正确图片');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]') && !!document.querySelector('.story-reader[data-rest=true]')", '关闭画册不改变进度');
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
