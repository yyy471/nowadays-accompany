'use strict';
const { strict: assert } = require('node:assert');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { backendDir, testResultsDir } = require('../helpers/paths.cjs');
const { setValue } = require('../helpers/config-page-controls.cjs');
const { withDesktop } = require('../helpers/live-desktop.cjs');

// 测试通过真实导航和控件进入故事。鼠标、键盘交给 Electron 分发，模型在临时后端离线运行。
async function run() {
  const child = fork(path.join(backendDir, 'tests/fixtures/story-desktop-server.ts'), [], {
    cwd: backendDir, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  const sourceTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-story-source-'));
  const localSourceFile = path.join(sourceTempDir, '沿海站志摘录.txt');
  fs.writeFileSync(localSourceFile, '普通车票两元，沿线有效。候车室的长椅上留有一块铭牌。', 'utf8');
  try {
    const [{ base }] = await Promise.race([once(child, 'message'), exited.then(() => { throw Error('故事后端提前退出'); })]);
    await withDesktop(base, async ({ cmd, ev, wait }) => {
      await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
      const size = (width, height) => cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      const layouts = async (name, selector) => {
        const dir = path.join(testResultsDir, 'story-models');
        fs.mkdirSync(dir, { recursive: true });
        for (const [width, height] of [[1440, 840], [1280, 800], [720, 540]]) {
          await size(width, height);
          await wait(`innerWidth === ${width} && document.fonts.status === 'loaded'`, '窗口尺寸和字体就绪');
          const fits = await ev(`(async () => {
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const el = document.querySelector('${selector}');
            if (!el) return { ok: false, reason: 'missing ' + ${JSON.stringify(selector)} };
            const overflow = [el, ...el.querySelectorAll('.player-lines')].some(node => node.scrollWidth > node.clientWidth + 1);
            const clipped = [...el.querySelectorAll('select,button')]
              .filter(b => b.getClientRects().length)
              .filter(b => b.getBoundingClientRect().right > innerWidth + 1)
              .map(b => ({ text: (b.innerText || b.getAttribute('aria-label') || '').trim(), right: b.getBoundingClientRect().right }));
            return { ok: el.clientWidth > 0 && !overflow && clipped.length === 0, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, clipped };
          })()`);
          assert.ok(fits.ok, name + ' 在 ' + width + ' 宽度可用: ' + JSON.stringify(fits));
          const shot = await cmd('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(dir, name + '-' + width + '.png'), Buffer.from(shot.data, 'base64'));
        }
        await size(1280, 800);
      };
      await size(1280, 800);
      const visible = 'b=>b.getClientRects().length && !b.closest("[inert]") && !b.disabled && b.getAttribute("aria-disabled")!=="true"';
      const button = name => `[...document.querySelectorAll('button,[role=menuitem],[role=tab]')].filter(${visible}).find(b=>
        b.getAttribute('aria-label')===${JSON.stringify(name)} || b.innerText.trim()===${JSON.stringify(name)})`;
      const click = async (name, expr = button(name)) => {
        await wait(`!!(${expr})`, name).catch(async error => {
          console.error('尚未出现', name, await ev("document.body.innerText.slice(-600)"));
          throw error;
        });
        const origin = await ev(`(async () => {
          let el=${expr};
          el.scrollIntoView({block:'nearest',behavior:'instant'});
          let previous;
          for (let i=0;i<100;i++) {
            await new Promise(r=>requestAnimationFrame(r));
            el=${expr};
            if (!el) continue;
            const r=el.getBoundingClientRect();
            const x=r.x+r.width/2, y=r.y+r.height/2;
            // 等候换页和纸笺展开落位，避免在过渡期间点击上一帧的坐标。
            if (previous && Math.abs(x-previous.x)<0.5 && Math.abs(y-previous.y)<0.5 &&
                el.contains(document.elementFromPoint(x,y))) return {x,y};
            previous={x,y};
          }
          throw Error('控件未稳定或不可点击 ' + ${JSON.stringify(name)});
        })()`);
        await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', ...origin });
        await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', ...origin, button: 'left', clickCount: 1 });
        await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', ...origin, button: 'left', clickCount: 1 });
      };
      const insert = text => cmd('Input.insertText', { text });
      const press = async (key, vk) => {
        for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode: vk });
      };
      const disclosure = (label, scope = '[role=dialog]') =>
        `[...document.querySelectorAll('${scope} .ui-disclosure-trigger')].find(b=>b.textContent.startsWith(${JSON.stringify(label)}))`;
      const openDisclosure = async (label, scope = '[role=dialog]') => {
        const trigger = disclosure(label, scope);
        await wait(`!!(${trigger})`, '展开项 ' + label);
        if (await ev(`(${trigger})?.getAttribute('aria-expanded') !== 'true'`)) {
          await click(label, trigger);
          await wait(`(${trigger})?.getAttribute('aria-expanded') === 'true'`, '已展开 ' + label);
        }
      };
      const drawerTab = name =>
        `[...document.querySelectorAll('.story-drawer-tabs [role=tab]')].find(b=>b.innerText.trim()===${JSON.stringify(name)})`;
      const stage = "document.querySelector('.story-stage-action')";
      const end = async () => {
        for (let i = 0; i < 16; i++) {
          if (await ev(`!!(${button('继续故事')})`)) return;
          await click('阅读正文', stage);
        }
        assert.fail('没有到达本轮末尾');
      };
      const theme = async (name, preset) => {
        await click(name, `[...document.querySelectorAll('.ui-theme-switcher button')].find(b=>b.textContent.includes('${name}'))`);
        await wait(`document.querySelector('.studio-shell')?.dataset.uiPreset==='${preset}' && !document.querySelector('html[data-theme-scene], html[data-switching]')`, name);
      };

      await wait("document.querySelector('.ui-page-dock .ui-menu-trigger')?.getClientRects().length>0", '主导航就绪');
      if (process.argv.includes('--writing') || process.argv.includes('--writing-role')) {
        await ev('(() => { window.writingErrors=[]; const previous=console.error; console.error=(...args)=>{window.writingErrors.push(String(args[0]));previous(...args)};window.addEventListener("error",e=>window.writingErrors.push(e.message));window.addEventListener("unhandledrejection",e=>window.writingErrors.push(String(e.reason))) })()');
      }
      await click('更多', "document.querySelector('.ui-page-dock .ui-menu-trigger')");
      if (process.argv.includes('--writing-role')) {
        await require('../helpers/writing-flow.cjs').role({ ev, click, wait, insert, layouts });
        assert.deepEqual(await ev('window.writingErrors'), []);
        return;
      }
      await click('扩展', "[...document.querySelectorAll('.ui-menu-panel:not([inert]) .ui-menu-item')].find(b=>b.textContent.trim()==='扩展')");
      await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      // 按结束事件验证时序，避免按墙钟断言。纸幕先收起时不能卸载还在飞行的纸飞机。
      await ev(`(() => {
        window.storyArrivalEvents = [];
        window.storyArrivalTiming = {};
        function record(event) {
          if (!event.target.matches('.story-arrival')) return;
          window.storyArrivalEvents.push(event.animationName);
          // 卡帧时容器与伪元素的结束事件可能同帧逆序派发，收齐两个事件再移除监听。
          const timing = window.storyArrivalTiming;
          timing[event.animationName] = { elapsed: event.elapsedTime, stamp: event.timeStamp };
          if (timing['story-unfold'] && timing['story-peel']) document.removeEventListener('animationend', record, true);
        }
        document.addEventListener('animationend', record, true);
      })()`);
      await click('打开互动故事书架');
      await click('开启第一部故事', "document.querySelector('.story-prologue .story-cta')");
      const compose = "document.querySelector('[aria-label=与创作搭档对话]')";
      const transcript = "document.querySelector('.story-discussion')";
      const notes = "document.querySelector('.story-work-notes .story-notes-body')";
      await wait(`!!${compose}`, '进入共创');
      await wait("document.querySelector('.story-brand-emblem .ui-brand-mark')?.naturalWidth > 0", '品牌徽标随桌面资源正常加载');
      await wait("window.storyArrivalEvents.includes('story-unfold') && !document.querySelector('.story-arrival')", '纸飞机完整退出');
      assert.ok(await ev("window.storyArrivalEvents.includes('story-peel')"));
      const arrival = await ev('window.storyArrivalTiming');
      assert.ok(arrival['story-peel'].elapsed < arrival['story-unfold'].elapsed &&
        arrival['story-peel'].stamp <= arrival['story-unfold'].stamp, '纸幕先于飞机收起，且二者都完整结束');
      await cmd('Emulation.setEmulatedMedia', { features: [] });
      if (process.argv.includes('--writing')) {
        await require('../helpers/writing-flow.cjs')({ cmd, ev, click, wait, insert, button, layouts, press });
        assert.deepEqual(await ev('window.writingErrors'), []);
        return;
      }

      // 共创页：输入框左下角 + 资料 直接触发本地文件选择，不再展开内嵌托盘
      assert.ok(await ev("document.querySelector('.story-work-composer input[type=file]')?.multiple === true"), '+ 资料 绑定支持多选的本地文件上传控件');
      assert.equal(await ev("document.querySelector('[aria-label=添加创作资料]')?.hasAttribute('aria-expanded')"), false, '+ 资料 直接触发文件选择');
      const { root } = await cmd('DOM.getDocument');
      const { nodeId } = await cmd('DOM.querySelector', { nodeId: root.nodeId, selector: '.story-work-composer input[type=file]' });
      assert.ok(nodeId > 0, '找到本地资料上传输入框');
      await cmd('DOM.setFileInputFiles', { nodeId, files: [localSourceFile] });
      await wait("document.querySelector('.story-source-chips')?.innerText.includes('沿海站志摘录.txt')", '本地资料芯片已出现');
      assert.equal(await ev("!!document.querySelector('.story-source-tray')"), false, '共创页不再渲染资料托盘');
      // 验证资料摘要弹窗关闭时不会在退场动画中先清空正文
      await click('沿海站志摘录.txt', "document.querySelector('.story-source-chips .story-source-chip-main')");
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('普通车票两元')", '打开资料摘要弹窗');
      await click('关闭', "[...document.querySelectorAll('[role=dialog] button')].find(b=>b.innerText.trim()==='关闭')");
      await wait("!document.querySelector('[role=dialog]')", '关闭资料摘要弹窗');

      // 通过右侧「制作摘要」打开「创作设置」，分别检查文字与绘影设置
      await click('制作摘要', "document.querySelector('.story-work-notes .story-production')");
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('执笔模型')", '创作设置');
      const modelField = name => `[...document.querySelectorAll('[role=dialog] label')].find(l=>l.innerText.trim()===${JSON.stringify(name)})?.control`;
      const painterField = modelField('绘影模型');
      const director = modelField('画面导演');
      const writerField = modelField('执笔模型');
      const prose = modelField('正文思考等级');
      const analysis = modelField('规划与分析思考等级');
      const chooseWriter = async name => {
        const index = await ev('[...(' + writerField + ').options].find(o=>o.text.endsWith(" · "+' + JSON.stringify(name) + ')).value');
        await ev(setValue(writerField, index));
      };
      assert.equal(await ev('(' + prose + ').disabled'), true, '离线别名不猜测档位');
      await chooseWriter('gpt-5.4');
      assert.deepEqual(await ev('[...(' + prose + ').options].filter(o=>!o.disabled).map(o=>o.value)'), ['off', 'low', 'medium', 'high', 'xhigh']);
      await ev(setValue(prose, 'xhigh'));
      await ev(setValue(analysis, 'off'));
      await chooseWriter('gpt-5');
      assert.equal(await ev('(' + prose + ').value'), '');
      assert.ok(await ev('(' + prose + ').closest(".field").innerText.includes("超高")'));
      await chooseWriter('gpt-5.4');
      await wait('(' + prose + ').value==="xhigh" && (' + analysis + ').value==="off"', '切换后保留两个独立选择');
      for (const name of ['执笔模型', '绘影模型']) {
        assert.ok(await ev(`(${modelField(name)})?.getClientRects().length`), name + ' 有可见的关联控件');
      }
      assert.ok(await ev(`(${modelField('剧情导演')})?.getClientRects().length`), '剧情导演 有可见的关联控件');
      // 选了绘影模型后才展示画面导演
      assert.equal(await ev(`!!(${director})`), false, '未选绘影模型时隐藏画面导演');
      await click('启用绘影模型', painterField);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await wait(`!!(${painterField})?.value && !!(${director})?.getClientRects().length`, '选绘影模型后展示画面导演');
      for (const name of ['执笔模型', '剧情导演', '绘影模型', '画面导演']) {
        assert.ok(await ev(`(${modelField(name)})?.getClientRects().length`), name + ' 有可见的关联控件');
      }
      const directorField = modelField('剧情导演');
      const independent = modelField('剧情导演思考等级');
      const directorIndex = await ev('[...(' + directorField + ').options].find(o=>o.text.endsWith(" · gpt-5")).value');
      await ev(setValue(directorField, directorIndex));
      await wait('!!(' + independent + ')', '独立剧情导演显示对应档位');
      assert.deepEqual(await ev('[...(' + independent + ').options].filter(o=>!o.disabled).map(o=>o.value)'), ['minimal', 'low', 'medium', 'high']);
      assert.equal(await ev('(' + independent + ').value'), '', '新指定的导演不自动借用规划档');
      await ev(setValue(independent, 'minimal'));
      assert.equal(await ev('(' + analysis + ').value'), 'off');
      await ev('(' + writerField + ').scrollIntoView({block:"center"})');
      await layouts('creation-day', '.story-options');

      // 跳去「管理模型服务」验证清单、主题切换与新增 offline-visual
      await click('管理模型服务');
      await wait("!!document.querySelector('.config-catalog-page [role=group][aria-label=\"模型分类\"]')", '返回基础服务清单');
      await wait(`!!(${button('添加模型服务')})`, '服务清单加载完成，可添加模型');
      const services = await ev(`(() => {
        const categories = document.querySelector('[role=group][aria-label="模型分类"]');
        const page = categories.closest('.config-catalog-page');
        return {
          heading: page.innerText.includes('模型服务'),
          current: categories.querySelector('[aria-pressed=true]')?.innerText,
          options: [...categories.querySelectorAll('button')].map(b=>b.innerText),
          selected: !!page.querySelector('.config-service-list-row')?.getClientRects().length,
          add: !!(${button('添加模型服务')}),
          modal: [...document.querySelectorAll('[role=dialog]')].some(${visible}),
        };
      })()`);
      assert.deepEqual(new Set(services.options), new Set(['对话与通用', '语音', '生图']));
      assert.ok(services.heading && services.selected && services.add && !services.modal && services.current==='对话与通用',
        '返回基础服务清单，可选择现有服务或添加服务 ' + JSON.stringify(services));
      await layouts('pool-day', '.config-catalog-page');
      await theme('晚风电台', 'nightwave');
      await layouts('pool-night', '.config-catalog-page');
      await theme('白昼来信', 'daylight');
      await click('offline-chat', "document.querySelector('.config-service-row-main')");
      await click('编辑模型');
      await click('管理可选型号');
      await wait("document.querySelector('.model-directory-dialog')?.innerText.includes('offline-chat')", '当前服务已保存的型号');
      assert.doesNotMatch(await ev("document.querySelector('.model-directory-dialog').innerText"), /画面导演/);
      await click('新型号', "document.querySelector('.model-directory-add input')");
      await insert('offline-visual');
      await click('添加型号');
      await wait("[...document.querySelectorAll('.model-directory-item strong')].some(el=>el.innerText==='offline-visual')", '新增候选');
      await press('Escape', 27);
      await wait("!document.querySelector('.model-directory-dialog') && document.activeElement?.innerText==='管理可选型号'", '返回当前服务的纸笺');
      await press('Escape', 27);
      await wait("!document.querySelector('.config-sheet')", '退出服务纸笺');
      await click('返回故事');
      await wait("!document.querySelector('.studio-shell') && document.querySelector('[role=dialog]')?.getClientRects().length && document.activeElement?.closest('[role=dialog]')?.innerText.includes('执笔模型')", '返回原面板和键盘焦点')
        .catch(async error => { console.error('返回状态', await ev("[document.body.innerText.slice(-210),document.activeElement?.outerHTML.slice(0,90),document.querySelectorAll('[role=dialog]').length]")); throw error; });
      await wait(`(${director})?.options.length && [...(${director}).options].some(o=>o.text.includes('offline-visual'))`, '创作设置刷新服务候选');
      await click('指定本部画面导演', director);
      await press('End', 35);
      await press('Enter', 13);
      const selected = `(${director})?.selectedOptions[0].text.includes('offline-visual')`;
      await wait(selected, '画面导演已指定');
      assert.equal(await ev(`(${modelField('执笔模型')}).selectedOptions[0].text.endsWith(' · gpt-5.4')`), true);
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起创作设置');

      // 书架已取消独立夜间开关，由主应用「晚风电台 / 白昼来信」驱动故事昼夜
      await click('返回选书');
      assert.equal(await ev(`!!(${button('夜间模式')})`), false, '书架不应再有独立夜间开关');
      await click('返回扩展');
      await wait("document.activeElement?.matches('.extension-story button')", '从模型设置回到故事再退出，焦点回到书架入口');
      await click('打开互动故事书架');
      await click('继续创作');
      await click('制作摘要', "document.querySelector('.story-work-notes .story-production')");
      await wait(selected, '重开草稿保留本部画面导演');
      await wait('(' + independent + ')?.value==="minimal"', '重新进入保留独立剧情导演选择');
      await wait('(' + prose + ').value==="xhigh" && (' + analysis + ').value==="off"', '自动保存两个作品档位');
      // 在同一轮交互里输入并跳走，再经桌面重新打开，排除仅靠隐藏页内存保留文字。
      const writingStyle = modelField('写作偏好（选填）');
      await ev(`${setValue(writingStyle, '多写车站沿途的风景。')}; (${button('管理模型服务')}).click()`);
      await wait(`!!(${button('返回故事')})`, '从共创进入模型服务');
      await click('桌面');
      await wait("!!document.querySelector('.studio-shell[data-page=home]')", '离开故事并回到桌面');
      await click('更多', "document.querySelector('.ui-page-dock .ui-menu-trigger')");
      await click('扩展');
      await click('打开互动故事书架');
      await click('继续创作');
      await click('制作摘要', "document.querySelector('.story-work-notes .story-production')");
      await wait(`(${writingStyle})?.value==='多写车站沿途的风景。'`, '立即切走也保存最后输入的创作偏好');
      await click('管理模型服务');
      await theme('晚风电台', 'nightwave');
      await click('返回故事');
      await wait("document.querySelector('.story-app')?.dataset.uiPreset==='nightwave' && document.querySelector('[role=dialog]')?.getClientRects().length", '主应用夜间主题同步到故事');
      await wait(selected, '夜间主题下仍保留画面导演');
      await ev('(' + writerField + ').scrollIntoView({block:"center"})');
      await layouts('creation-night', '.story-options');
      await ev(setValue(directorField, ''));
      await wait('!(' + independent + ')', '取消独立导演后收起专用档位');
      // 还原绘影模型为「不启用绘影」，以便后续企划阶段验证从试画弹窗选服务时不自动开启自动绘影
      await click('停用绘影模型', painterField);
      await press('Home', 36);
      await press('Enter', 13);
      await wait(`!(${painterField})?.value`, '已暂关绘影模型');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '返回夜间共创');

      await click('给我几个灵感');
      await wait(`${transcript}?.innerText.includes('守灯人') && !${compose}.disabled`, '自由讨论备选');
      assert.equal(await ev(`!!(${button('确认并生成企划')})`), false);
      await click('回复搭档', compose);
      await insert('选第二个，想和修表师搭上末班车。');
      await press('Enter', 13);
      await wait(`${notes}?.innerText.includes('秦青') && !${compose}.disabled`, '提炼确定的方向');
      assert.doesNotMatch(await ev(`${notes}.innerText`), /守灯人/);
      const look = "document.querySelector('.story-work-notes .story-style-link')";
      await wait(`${look}?.innerText.includes('搭档推荐 · 精致轻厚涂')`, '画风建议独立显示');
      assert.equal(await ev(`!!document.querySelector('.story-work-notes .story-style-link img')`), false, '共创页作品画风行不再显示缩略图');
      assert.ok(await ev(`document.querySelector('.story-work-notes .story-style-link')?.classList.contains('is-text-only')`), '共创页作品画风行采用纯文字样式');
      assert.doesNotMatch(await ev(`${notes}.innerText`), /作品画风/);

      // 作品画风与试画：顶部双栏切换、视觉卡片栅格、收起的画风提示词 Disclosure、就地自定义画风
      await click('作品画风');
      const styleCard = name =>
        `[...document.querySelectorAll('.story-style-cards .story-style-card')].find(b=>b.querySelector('strong')?.innerText.trim()===${JSON.stringify(name)})`;
      const styleTab = name =>
        `[...document.querySelectorAll('.story-style-tabs .story-style-tab')].find(b=>b.innerText.trim()===${JSON.stringify(name)})`;
      const sceneLoaded = "((img)=>img?.naturalWidth>=1500 && Math.abs(img.naturalWidth/img.naturalHeight - 16/9)<0.01)(document.querySelector('.story-style-preview img'))";
      await wait(sceneLoaded, '离线横幅场景');
      assert.equal(await ev("document.querySelectorAll('.story-style-dialog textarea').length"), 0, '预设页默认不展开自定义输入框');
      assert.equal(await ev("document.querySelector('.story-style-dialog').innerText.includes('补充画法')"), false);
      assert.deepEqual(
        await ev("Array.from(document.querySelectorAll('.story-style-cards .story-style-card strong'), el=>el.innerText.trim())"),
        ['搭档推荐', '通透动画电影', '精致轻厚涂', '动画赛璐璐', '自定义', '跟随模型'],
      );
      const brush = "document.querySelector('.story-style-prompt-text')?.innerText";
      // 默认画风提示词 Disclosure 收起，展开后可检查内容
      assert.equal(await ev(`(${disclosure('画风提示词', '.story-style-dialog')})?.getAttribute('aria-expanded')`), 'false', '画风提示词默认收起');
      await openDisclosure('画风提示词', '.story-style-dialog');
      await wait(`${brush}?.includes('精致轻厚涂') && ${brush}?.includes('保留透明色层')`, '画风提示词含搭档实际采用的细节');
      await click('通透动画电影', styleCard('通透动画电影'));
      await wait(`(${styleCard('通透动画电影')})?.getAttribute('aria-pressed')==='true'`, '手选通透动画电影');
      const chosenBrush = await ev(brush);
      assert.match(chosenBrush, /通透动画电影.*空气透视/);
      assert.doesNotMatch(chosenBrush, /保留透明色层/);
      await click('描述试画', styleTab('描述试画'));
      assert.equal(await ev(`!!(${button('按描述试画')})`), false);
      const trialText = "document.querySelector('.story-style-dialog textarea[maxlength=\"1200\"]')";
      await size(600, 680);
      await wait("document.querySelector('.story-style-grid')?.scrollWidth<=document.querySelector('.story-style-grid')?.clientWidth", '窄窗试画无横向溢出');
      await click('填写画面描述', trialText);
      await insert('海边的白色灯塔');
      await click('按描述试画');
      await wait("document.querySelector('[role=alertdialog]')?.innerText.includes('不附作品资料或图片')", '提示试画资料范围');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=alertdialog]')", '取消描述试画');
      await click('按描述试画');
      await click('确认试画');
      await wait("document.querySelector('img[alt=描述试画结果]')?.naturalWidth===640", '企划前可用已配置的绘影型号试画');
      await openDisclosure('本次试画的画风提示词', '.story-style-dialog');
      assert.equal(await ev(brush), chosenBrush);
      await wait(`!document.querySelector('[role=alertdialog]') &&
        document.querySelector('img[alt=描述试画结果]').getBoundingClientRect().top>=0 &&
        document.querySelector('img[alt=描述试画结果]').getBoundingClientRect().bottom<=innerHeight`, '窄窗试画结果完整进入视野');
      await size(1280, 800);
      await click('查看大图');
      await wait("document.querySelector('.story-style-large img')?.naturalWidth===640", '放大检查试画');
      await press('Escape', 27);
      await wait("!document.querySelector('.story-style-large')", '收起大图');
      await click('对照样图');
      await wait(sceneLoaded + " && !!document.querySelector('img[alt=通透动画电影画风示例]')", '查阅通透动画电影场景');
      await click('预设画风', styleTab('预设画风'));
      await click('动画赛璐璐', styleCard('动画赛璐璐'));
      await wait(`(${styleCard('动画赛璐璐')})?.getAttribute('aria-pressed')==='true' && ${sceneLoaded}`, '动画赛璐璐场景');
      await openDisclosure('画风提示词', '.story-style-dialog');
      await wait(`${brush}?.includes('广告色厚涂')`, '动画赛璐璐画法');
      await click('自定义', styleCard('自定义'));
      await click('单独编辑画风', "document.querySelector('.story-style-custom-panel textarea')");
      await insert('淡墨与留白');
      await click('使用此画风');
      await wait(`(${styleCard('自定义')})?.getAttribute('aria-pressed')==='true' && ${brush}==='淡墨与留白'`, '自定义画风与画面描述分开');
      await click('通透动画电影', styleCard('通透动画电影'));
      await wait(`(${styleCard('通透动画电影')})?.getAttribute('aria-pressed')==='true' && ${sceneLoaded}`, '重新选择电影场景');
      await click('描述试画', styleTab('描述试画'));
      assert.equal(await ev(`${trialText}.value`), '海边的白色灯塔');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起作品画风');

      // 故事构想结构化分节编辑器：修改构想 + 添加「既成事实」分节
      await click('编辑故事构想');
      await click('修改第一分节', "document.querySelector('.story-idea-editor textarea')");
      await press('End', 35);
      await insert('\n慢节奏');
      await click('新增分节');
      await click('新分节标题', "[...document.querySelectorAll('.story-idea-section input')].at(-1)");
      await insert('既成事实');
      await click('新分节内容', "[...document.querySelectorAll('.story-idea-section textarea')].at(-1)");
      await insert('旧栈桥：在风暴中彻底坍塌。');
      await click('保存构想');
      await wait(`${notes}?.innerText.includes('慢节奏') && ${notes}?.innerText.includes('旧栈桥')`, '修改已显示');
      await click('返回选书');
      await click('继续创作', "document.querySelector('.story-prologue .story-cta')");
      await wait(`${transcript}?.innerText.includes('选第二个') && ${notes}?.innerText.includes('慢节奏')`, '对话和构想恢复');
      await size(720, 540);
      await wait(`Math.abs(${transcript}.scrollHeight - ${transcript}.scrollTop - ${transcript}.clientHeight) < 2`, '缩窗仍能看见最新回复');
      await click('查看构想并生成');
      await click('编辑故事构想');
      await click('保存构想');
      await wait("document.querySelectorAll('[role=dialog]').length===1 && !!document.querySelector('.story-notes-compact') && !document.querySelector('.story-notes-compact').closest('[inert]')", '修改后返回原构想位置');
      await wait("document.querySelector('[role=dialog] .story-style-link')?.innerText.includes('已选 · 通透动画电影')", '窄窗恢复手选画风');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('秦青')", '窄窗可核对构想');
      await wait(`(${button('确认并生成企划')})?.getBoundingClientRect().bottom <= innerHeight`, '窄窗确认按钮未被裁切');
      await click('确认并生成企划');

      // 首卷企划：永久变化默认展开
      await wait("document.querySelector('.story-sheet')?.innerText.includes('2 位人物')", '完成世界书与人物分稿');
      assert.equal(await ev("!!document.querySelector('.story-chat-toggle')?.getClientRects().length"), false, '窄窗仅保留切换对话入口');
      assert.ok(await ev("document.querySelector('.story-plan-nav').getBoundingClientRect().bottom <= document.querySelector('.story-commit').getBoundingClientRect().top"), '企划首屏显示分区导航');
      const factTextarea = "document.querySelector('[data-plan-field=\"facts\"] textarea')";
      await wait(`${factTextarea}?.value==='在风暴中彻底坍塌。'`, '只抄入已确认的开场事实');
      await click('添加永久变化');
      await wait("document.querySelector('.story-commit-issues[role=alert]')?.innerText.includes('永久变化')", '未填完时不能误存');
      await click('移除永久变化 2');
      await click('补充事实', factTextarea);
      await press('End', 35);
      await insert('仅存石墩。');
      await size(1280, 800);

      // 在企划「资料与核对」的创作资料弹窗读取公开网页，提供候车室候选图
      await click('资料与核对');
      await click('创作资料', "[...document.querySelectorAll('.story-sources-toolbar button')].find(b=>b.innerText.trim().startsWith('创作资料'))");
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('指定网页')", '打开企划创作资料弹窗');
      await click('指定网页', "document.querySelector('[role=dialog] input[type=url]')");
      await insert('https://station.invalid/');
      await click('读取网页');
      // 已有本地文档名也包含「沿海站志」，必须等到网页的候选图片实际到达。
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('station.invalid') && document.querySelector('[role=dialog]')?.innerText.includes('1 张候选图')", '企划弹窗读取网页资料');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '关闭创作资料弹窗');

      // 在「世界书与场景」内联参考图 InlineVisuals 中关联网页候选图
      await click('世界书与场景');
      const loreItem = name =>
        `[...document.querySelectorAll('.story-plan-directory .story-index-item')].find(b=>b.innerText.includes(${JSON.stringify(name)}))`;
      await click('车票条目', loreItem('车票'));
      const sourceMenu = "[...document.querySelectorAll('.story-plan-directory .visual-editor select')].find(s => s.options[0]?.text === '从本机选择')";
      await wait(`!!(${sourceMenu})`, '车票内联参考图选择器出现');
      await click('网页候选', sourceMenu);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await click('读取并关联网页图片');
      await wait("document.querySelector('.story-plan-directory .visual-record img')?.naturalWidth === 640", '网页候选图存为本机资料');

      // 「资料与核对」里的 WorldReviewPanel 检查与补充
      await click('资料与核对');
      await wait("document.querySelector('.story-plan-body')?.innerText.includes('沿海站志')", '企划查看资料');
      await click('检查与补充');
      await click('开始检查');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('值夜室')", '检查世界书并预览补充');
      await click('取消人物补充', "[...document.querySelectorAll('[role=dialog] label')].find(l => l.innerText.includes('补充人物'))?.querySelector('input[type=checkbox]')");
      await click('采纳 1 项');
      await wait("document.querySelector('.story-sheet')?.innerText.includes('4 条世界设定')", '按选择追加世界设定');

      // 「制作与画风」查看模型
      await click('制作与画风');
      await wait("document.querySelector('.story-plan-body')?.innerText.includes('执笔模型')", '企划查看模型');

      // 「人物与定妆」筛选与 PlanRecords 右侧就地编辑
      await click('人物与定妆');
      await wait("document.querySelector('.story-plan-directory')?.innerText.includes('林岚')", '提前建好未登场人物');
      await click('搜索资料', "document.querySelector('.story-plan-directory input[type=search]')");
      await insert('驿站主人');
      await wait("document.querySelectorAll('.story-plan-directory .story-index-item').length===1", '检索到一位驿站主人');
      await click('林岚档案', "document.querySelector('.story-plan-directory .story-index-item')");
      await click('编辑人物');
      await wait("document.querySelector('.story-plan-directory form input')?.value==='林岚'", '筛选后右侧就地编辑正确人物');
      await click('修改身份', "document.querySelector('.story-plan-directory form textarea')");
      await insert('保留输入');
      await click('世界书与场景');
      await click('继续编辑');
      await wait("document.querySelector('.story-plan-directory form textarea')?.value.includes('保留输入')", '切换企划分区前保护未保存档案');
      await click('取消', "[...document.querySelectorAll('.story-plan-directory button')].find(b=>b.innerText.trim()==='取消')");
      await wait("!document.querySelector('.story-plan-directory form')", '退出人物就地编辑');

      // PlanCover 分段切换按钮
      await wait("document.querySelector('.story-cover-preview img[alt=本地艺术封面]')?.naturalWidth>0", '未采用试画时优先展示本地封面');
      await click('画风样图', "[...document.querySelectorAll('.story-cover-switcher .story-cover-option')].find(b=>b.innerText.trim()==='画风样图')");
      await click('放大画风样图');
      await wait("document.querySelector('.story-style-large img')?.naturalWidth>0", '预览画风原图');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '关闭原图');

      // 制作与画风：试画与封面采用
      await click('制作与画风');
      await click('作品画风与试画');
      const painter = "[...document.querySelectorAll('[role=dialog] select')].find(s=>s.options[0]?.text==='不启用绘影')";
      await click('选择试画服务', painter);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await click('试画一张');
      await wait("document.querySelector('[role=alertdialog]')?.innerText.includes('不附参考图')", '试画前展示费用和参考资料');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=alertdialog]')", '放弃这次试画');
      assert.equal(await ev("document.querySelector('.story-style-dialog').innerText.includes('试画 1 次')"), false);
      await click('试画一张');
      await click('确认试画');
      await wait("document.querySelector('img[alt=首卷试画]')?.naturalWidth===640", '显示本机试画');
      await click('用作首卷封面');
      await click('用作画风参考');
      await click('允许并设为参考');
      await wait("document.querySelector('.story-style-reference')?.innerText.includes('随支持的绘影发送')", '指定画风参考');
      await click('关闭试画服务', painter);
      await press('Home', 36);
      await press('Enter', 13);
      await wait("document.querySelector('.story-style-reference')?.innerText.includes('暂不发送')", '停用后不发图');
      await click('返回企划');
      await wait("document.querySelector('.story-commit')?.innerText.includes('不再重复绘制')", '采用试画作为封面');
      await wait("document.querySelector('.story-cover-preview img')?.alt.includes('已选为封面')", '明确采用试画后预览跟随选择');
      await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      await click('开始故事');
      await wait(`!!${stage}`, '剧场出现');

      // 阅读器与统一右侧抽屉
      await wait(`!!(${button('下一段')})`, '开篇旁白显示完毕');
      await click('资料');
      await click('世界书标签', drawerTab('世界书'));
      await wait("document.querySelector('.story-record-image img[alt=车票当前参考], .visual-record img')?.naturalWidth === 640", '开演后车票条目显示本机当前图片');
      // 如有旧式缩略图预览则验证放大，否则跳过
      if (await ev("!!document.querySelector('[aria-label=放大车票当前参考]')")) {
        await click('放大车票当前参考');
        await wait("document.querySelector('.story-style-large img')?.naturalWidth===640", '在条目内查看完整图片');
        await press('Escape', 27);
        await wait("!document.querySelector('.story-style-large') && document.querySelector('.story-file h2')?.innerText==='车票'", '退出原图后仍停留在原条目');
      }
      await openDisclosure('对照原文', '.story-file');
      await wait("document.querySelector('.story-file')?.innerText.includes('普通车票两元，沿线有效。') && document.querySelector('.story-file')?.innerText.includes('「普通车票')", '条目关联资料原句');
      const categorySelect = "document.querySelector('.story-category-picker select')";
      const lifeIndex = await ev(`[...(${categorySelect})?.options ?? []].findIndex(o=>o.value==='生活')`);
      assert.ok(lifeIndex > 0, '世界书分类下拉包含生活分类');
      await click('分类筛选', categorySelect);
      for (let i = 0; i < lifeIndex; i++) await press('ArrowDown', 40);
      await press('Enter', 13);
      await wait("document.querySelector('.story-file h2')?.innerText.includes('沿途住宿')", '按分类查看世界书');
      await wait("document.querySelector('.story-file')?.innerText.includes('未附可核对的原文')", '没有原句时只作本篇设定');
      // 世界书切换「状态与事实」视图检查已发生的永久变化
      await click('状态与事实', "[...document.querySelectorAll('[role=group][aria-label=\"世界书视图\"] button')].find(b=>b.innerText.includes('状态与事实'))");
      await wait("document.querySelector('[aria-label=\"已发生的永久变化\"]')?.innerText.includes('在风暴中彻底坍塌。仅存石墩。')", '开演后仍有修正过的事实');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起世界书');

      // 从精简顶栏「更多」菜单进入阅读设置
      await click('更多阅读操作');
      await click('阅读设置');
      await click('作品画风');
      await wait("document.querySelector('.story-style-reference img')?.naturalWidth===640", '开演后读取独立参考图');
      await press('Escape', 27);
      await wait("!document.querySelector('.story-style-dialog')", '返回阅读设置');
      await wait('(' + prose + ')?.value==="xhigh" && (' + analysis + ')?.value==="off"', '阅读设置显示已保存档位');
      await ev(setValue(prose, 'medium'));
      await wait('!!document.querySelector(".story-save-bar")', '档位变化显示保存栏');
      await ev(setValue(prose, 'xhigh'));
      await wait('!document.querySelector(".story-save-bar")', '还原档位后无误报');
      await ev('(' + prose + ').scrollIntoView({block:"center"})');
      await layouts('reader-thinking', '.story-options');
      // 先选用绘影服务，验证画面导演沿用共创时选择的 offline-visual
      await click('绘影服务', painter);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await wait(`!!(${painter})?.value`, '键盘选用绘影服务');
      await wait(selected, '开演后沿用共创时选择的画面导演');
      const frequency = "[...document.querySelectorAll('[role=dialog] select')].find(s=>s.options[0]?.text==='全手动')";
      await wait(`(${frequency})?.value==='manual'`, '从试画选服务不自动开启付费绘影');
      await click('自动绘影', frequency);
      await press('ArrowDown', 40);
      await press('ArrowDown', 40);
      await press('Enter', 13);
      await wait(`(${frequency})?.value==='keyframes'`, '主动开启关键帧');
      await wait("!!document.querySelector('.story-save-bar')", '出现未保存底栏');
      await click('保存故事设置');
      await wait("document.querySelector('.story-saved-note')?.innerText.includes('已保存') && !document.querySelector('.story-save-bar')", '保存绘影设置');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '关闭阅读设置并返回正文');

      // 同一场内翻页不收走手动画面。再画只作用于当前段，删除后能看到原图。
      const art = "document.querySelector('.story-reader .story-art')";
      const drawn = `${art}?.naturalWidth===640 && ${art}.src.includes('/images/') && !document.querySelector('.story-reader > img[hidden]') && !!(${button('重画')})`;
      await click('绘制本幕');
      await wait(drawn, '开篇手动绘制完成');
      const firstScene = await ev(`${art}.src`);
      await click('下一段');
      await wait(`!!(${button('继续故事')})`, '开篇对白显示完毕');
      assert.equal(await ev(`${art}.src`), firstScene, '下一句继续显示同一场画面');
      await click('绘制本幕');
      await wait(`${drawn} && ${art}.src!==${JSON.stringify(firstScene)}`, '绘制下一段');
      await click('删除');
      await click('删除画面');
      await wait(`${art}.src===${JSON.stringify(firstScene)} && !!(${button('绘制本幕')})`, '上一段的原图未被覆盖');
      await click('删除');
      await click('删除画面');
      await wait(`${art}.src!==${JSON.stringify(firstScene)} && ${art}.naturalWidth>0 && getComputedStyle(${art}).opacity==='1'`, '删除后不再沿用已删除的原图');
      assert.doesNotMatch(await ev(`${art}.src`), /quiet[.-]/, '空档不回到蓝色默认海报');
      const bounds = selector => ev(`(() => {
        const {x,y,width,height} = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return {x,y,width,height};
      })()`);
      const bodyBox = () => bounds('.story-caption .story-body');
      const origin = await bodyBox();

      // 离线模型一次给出完整的单句旁白，观察实际可见部分，不把隐藏的占位文字算进去。
      await ev(`(() => {
        window.storyPrefixes = [];
        window.storyPositions = new Set();
        const observer = new MutationObserver(() => {
          const body = document.querySelector('.story-caption .story-body');
          const text = body?.innerText;
          if (!text || !text.startsWith('风') || window.storyPrefixes.at(-1) === text) return;
          const range = document.createRange();
          const first = document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode();
          range.setStart(first, 0);
          range.setEnd(first, 1);
          const {x,y} = range.getBoundingClientRect();
          const row = document.querySelector('.story-controls .story-row').getBoundingClientRect();
          window.storyPositions.add([x,y,row.x].join('/'));
          window.storyPrefixes.push(text);
          if (text.endsWith('。')) observer.disconnect();
        });
        observer.observe(document.querySelector('.story-reader'), { subtree: true, childList: true, characterData: true });
      })()`);
      await click('继续故事');
      await wait("document.querySelector('.story-caption')?.innerText.includes('风把我的车票吹进了轨道。')", '续写第一段');
      assert.deepEqual(await ev('window.storyPrefixes.slice(0,3)'), ['风', '风把', '风把我'], '旁白逐字显示');
      assert.equal(await ev('window.storyPositions.size'), 1, '首字和接管按钮在逐字显示期间不移动');
      assert.deepEqual(await bodyBox(), origin, '续写和配图不改变正文位置');
      await wait(drawn, '读取首帧后异步显示对应的动作图');
      const original = await ev(`${art}.src`);
      const captionWithArt = await ev("(() => { const r = document.querySelector('.story-caption').getBoundingClientRect(); return { left: r.left, width: r.width, bottom: r.bottom }; })()");
      await click('查看大图');
      await wait("document.querySelector('.story-style-large img')?.naturalWidth===640", '舞台查看大图');
      await press('Escape', 27);
      await wait("!document.querySelector('.story-style-large')", '关闭舞台大图');
      await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await wait("document.querySelector('.story-app')?.dataset.motion==='reduced'", '跟随系统减少动效');
      await click('下一段');
      await wait("!!document.querySelector('.story-speaker')", '进入秦青的对白');
      assert.deepEqual(await bodyBox(), origin, '旁白和对白共用同一正文起点');
      assert.equal(await ev("document.querySelector('.story-caption .story-body').innerText"), '“还有一班车。”', '减少动效时直接显示全文');
      await cmd('Emulation.setEmulatedMedia', { features: [] });
      await end();
      assert.equal(await ev(`${art}.src`), original, '动作结束后继续显示上一张原图');
      assert.equal(await ev(`getComputedStyle(${art}).filter`), 'none', '沿用原图不做虚化');
      assert.equal(await ev(`${art}.getAnimations().length`), 0, '前后两段不插入切换动效');
      assert.equal(await ev(`!!(${button('重画')})`), false, '绘制下一段不能覆盖沿用的原图');
      const captionAtRest = await ev("(() => { const r = document.querySelector('.story-caption').getBoundingClientRect(); return { left: r.left, width: r.width, bottom: r.bottom }; })()");
      assert.ok(Math.abs(captionWithArt.left - captionAtRest.left) <= 1 && Math.abs(captionWithArt.width - captionAtRest.width) <= 1 && Math.abs(captionWithArt.bottom - captionAtRest.bottom) <= 1,
        '切换对白并沿用插图时字幕坐标零位移: ' + JSON.stringify({ captionWithArt, captionAtRest }));
      assert.equal(await ev("[...document.querySelector('.story-reader').childNodes].some(n=>n.nodeType===3 && n.textContent.trim())"), false);
      if (await ev("!!document.querySelector('.story-tools[data-visible=false]')")) {
        await press('Escape', 27);
        await wait("!!document.querySelector('.story-tools[data-visible=true]')", '唤出剧场工具栏');
      }
      // 从「更多」菜单进入画册
      await click('更多阅读操作');
      await click('画册');
      await wait("!!document.querySelector('.story-gallery')", '打开画册');
      await wait(`[...document.querySelectorAll('.story-film img')].some(el=>el.src===${JSON.stringify(original)})`, '原图可回看');
      await wait(`document.querySelector('.story-picture')?.src===${JSON.stringify(original)}`, '画册选中沿用的原图');
      await click('设为画风参考');
      await wait("!!document.querySelector('[role=alertdialog]') && !!document.querySelector('.story-strip')?.closest('[inert]')", '授权对话框独占键盘');
      await press('ArrowLeft', 37);
      assert.equal(await ev("document.querySelector('.story-picture')?.src"), original, '确认期间不能切换画册图片');
      await click('允许并设为参考');
      await wait("!document.querySelector('[role=alertdialog]') && !document.querySelector('.story-strip')?.closest('[inert]')", '授权结束后画册恢复操作');
      await wait("document.querySelector('.story-gallery')?.innerText.includes('已设为参考')", '允许后可改用已读画册中的场景图');
      await press('ArrowLeft', 37);
      await wait(`!!(${button('重绘当前卷封面')})`, '试画封面可回看');
      await press('ArrowLeft', 37);
      await wait(`!!(${button('绘制当前分镜')})`, '保留当前分镜的绘制入口');
      await click('下一张');
      await wait(`!!(${button('重绘当前卷封面')})`, '切回封面');
      await click('下一张');
      await wait(`document.querySelector('.story-picture')?.src===${JSON.stringify(original)}`, '胶片选择显示正确图片');
      await click('放大故事插画');
      await wait("document.querySelector('.story-style-large img')?.naturalWidth===640", '画册放大原图');
      await press('Escape', 27);
      await wait("!document.querySelector('.story-style-large') && !!document.querySelector('.story-gallery')", '关闭画册原图后仍留在画册');
      await click('删除此图');
      await wait("!!document.querySelector('[role=alertdialog]')", '删除画册图片确认弹窗');
      await click('删除此图');
      await wait(`!document.querySelector('[role=alertdialog]') && ![...document.querySelectorAll('.story-film img')].some(el=>el.src===${JSON.stringify(original)})`, '确认删除后画册移除该图');
      await press('Escape', 27);
      await wait(`!document.querySelector('[role=dialog]') && ${art}.src!==${JSON.stringify(original)}`, '关闭画册不再显示已删除的图');

      await click('接管');
      await wait("!!document.querySelector('.story-compose[data-open=true]')", '展开接管后输入');
      assert.deepEqual(await bodyBox(), origin, '打开输入不抬升正文');
      const freeBox = await bounds('.story-entry textarea');
      await cmd('Input.insertText', { text: '第一行\n第二行' });
      await wait("document.querySelector('.story-entry textarea').value.includes('第二行')", '接管输入两行');
      assert.deepEqual(await bounds('.story-entry textarea'), freeBox, '输入换行时首行不动');
      assert.deepEqual(await bodyBox(), origin, '输入换行不挤压正文');
      await ev("(()=>{const t=document.querySelector('.story-entry textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'');t.dispatchEvent(new Event('input',{bubbles:true}));})()");
      await click('分段输入', "document.querySelector('.story-entry .player-toggle')");
      await wait("!!document.querySelector('.player-line textarea')", '故事可按段接管');
      const segmented = await bodyBox();
      assert.ok(segmented.y + segmented.height <= (await bounds('.story-entry')).y, '分段输入不遮挡正文');
      await click('加一段');
      await click('心理', "document.querySelector('.player-options [data-kind=thought]')");
      await wait("!!document.querySelector('.player-line[data-kind=thought]')", '私人心理');
      await ev("(()=>{const t=document.querySelector('.player-line textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'只记在本机');t.dispatchEvent(new Event('input',{bubbles:true}));})()");
      await ev("window.saveItem=Storage.prototype.setItem;Storage.prototype.setItem=function(key,v){if(key.endsWith(':notes'))throw new DOMException('Quota','QuotaExceededError');return window.saveItem.call(this,key,v)}");
      await click('仅记下');
      await wait("document.querySelector('.story-entry [role=alert]')?.innerText.includes('保存失败') && document.querySelector('.player-line textarea').value==='只记在本机'", '写入失败不发送且保留心理');
      await ev("Storage.prototype.setItem=window.saveItem;delete window.saveItem");
      await click('仅记下');
      await wait("document.querySelector('.player-preview')?.textContent.includes('只记在本机')", '纯心理保存在本机且没有推进');
      await click('收起本机记录');
      for (const [kind, value] of [['scene','周末上午，候车室'],['action','我把时刻表摊在窗台上。'],['thought','还没想好要不要告诉他。'],['speech','下一班车还停这一站吗？']]) {
        await click('加一段');
        await click(kind, "document.querySelector('.player-options [data-kind=" + kind + "]')");
        await wait("document.activeElement===document.querySelector('.player-line[data-kind=" + kind + "] textarea')", '新段聚焦 ' + kind);
        await cmd('Input.insertText', { text: value });
      }
      assert.deepEqual(await bodyBox(), segmented, '新增多段内容不推动正文');
      await layouts('ordered-input', '.story-entry');
      await click('预览', "document.querySelector('.player-add [aria-label=预览]')");
      await wait("!!document.querySelector('.player-preview p')", '故事预览');
      assert.equal(await ev("document.querySelector('.player-preview p').textContent"), '【场景：周末上午，候车室】（我把时刻表摊在窗台上。）“下一班车还停这一站吗？”');
      await click('收起预览');
      for (const n of [4,3,2,1]) {
        await click('第' + n + '段更多');
        await click('移除第' + n + '段');
      }
      await click('自由输入', "document.querySelector('.story-entry .player-toggle')");
      await wait("document.querySelector('[aria-label=接管主角]')?.value===''", '自由输入不带入心理');
      await click('行动灵感');
      await click('翻开时刻表。');
      const draft = "document.querySelector('[aria-label=接管主角]')";
      await wait(`${draft}?.value==='翻开时刻表。'`, '灵感只写入草稿');
      // 暂扣本次离线回复，稳定覆盖书写中打开阅读设置的路径。
      await ev(`(() => {
        const original = window.fetch;
        window.fetch = async (url, init) => {
          if (!String(url).endsWith('/turns')) return original(url, init);
          window.fetch = original;
          const response = await original(url, init);
          await new Promise(resolve => { window.releaseStoryTurn = resolve; });
          return response;
        };
      })()`);
      await press('Enter', 13);
      await wait("!!window.releaseStoryTurn", '正在等待接管回复');
      await click('更多阅读操作');
      await click('阅读设置');
      const manageModels = "[...document.querySelectorAll('.story-options button')].find(b=>b.innerText.trim()==='管理模型服务')";
      await wait(`(${manageModels})?.disabled && document.getElementById((${manageModels}).getAttribute('aria-describedby'))?.innerText.includes('停止书写')`,
        '书写中禁止跳走并说明如何停止');
      await ev('window.releaseStoryTurn(); delete window.releaseStoryTurn');
      await wait(`!!(${button('管理模型服务')})`, '接管落稿后恢复服务入口');
      await click('管理模型服务');
      await click('返回故事');
      await wait(`!!(${button('管理模型服务')})`, '返回原阅读设置');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起阅读设置');
      await wait("document.querySelector('.story-caption')?.textContent.includes('风把我的车票吹进了轨道')", '接管直接接上第一段回复');
      await wait("!document.querySelector('.story-elapsed')", '接管落稿');
      await end();
      await click('切到小说');
      await wait("!!document.querySelector('.story-novel')", '小说阅读');
      const paperBefore = await ev("document.querySelector('.story-reader')?.dataset.novelPaper");
      await click(paperBefore === 'xuan' ? '切到夜澜墨纸' : '切到暖宣纸');
      await wait(`document.querySelector('.story-reader')?.dataset.novelPaper===${JSON.stringify(paperBefore === 'xuan' ? 'night' : 'xuan')}`, '切换小说纸张色调');
      await click(paperBefore === 'xuan' ? '切到暖宣纸' : '切到夜澜墨纸');
      await wait(`document.querySelector('.story-reader')?.dataset.novelPaper===${JSON.stringify(paperBefore)}`, '恢复小说纸张色调');
      const text = "document.querySelector('.story-novel').innerText";
      assert.equal((await ev(text)).split('翻开时刻表。').length, 2);
      assert.doesNotMatch(await ev(text), /尚未揭晓的来信|backstage|@@/);
      await size(720, 540);
      await wait("innerWidth===720 && document.querySelector('.story-novel').getBoundingClientRect().right<=720", '窄窗排版');
      // 以受限阅读高度覆盖长文回看，离开设置后不应跳回末段。
      await ev("document.querySelector('.story-novel').style.maxHeight='84px'");
      await wait("document.querySelector('.story-novel').scrollTop>10", '长文跟随末段');
      await ev("document.querySelector('.story-novel').scrollTop=0");
      await click('更多阅读操作');
      await click('阅读设置');
      await click('管理模型服务');
      await click('返回故事');
      await wait(`!!(${button('管理模型服务')})`, '回到小说阅读设置');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '回到小说');
      assert.equal(await ev("document.querySelector('.story-novel').scrollTop"), 0, '保留小说回看位置');
      await ev("document.querySelector('.story-novel').style.maxHeight=''");
      await click('资料');
      await click('人物标签', drawerTab('人物'));
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('秦青')", '人物档案');
      await click('检索人物', "document.querySelector('input[aria-label=检索人物]')");
      await insert('驿站主人');
      await wait("document.querySelector('.story-file h2')?.innerText.includes('林岚')", '用身份查找人物');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '收起档案');
      await click('返回选书');
      await wait("document.querySelectorAll('.story-poster').length===1 && !document.querySelector('.story-count,.story-neighbor')", '单部故事全幅展示，隐藏计数与相邻入口');
      await wait(`!!(${button('剧场模式')}) && !!document.querySelector('.story-resume')`, '上次是小说时显示进度和剧场入口');
      await click('管理作品', "document.querySelector('.story-feature-actions [aria-haspopup]')");
      await click('重命名');
      await click('修改作品名称', "document.querySelector('[role=dialog] input')");
      await press('End', 35);
      await insert('续篇');
      await click('保存');
      await wait("document.querySelector('.story-heading h1')?.innerText.endsWith('续篇') && !document.querySelector('[role=dialog]')", '作品改名显示在封面');
      await click('继续阅读', "document.querySelector('.story-feature .story-cta')");
      await wait("document.querySelector('.story-novel')?.innerText.includes('翻开时刻表。')", '小说模式与原文恢复');
      await click('资料');
      await click('卷册标签', drawerTab('卷册'));
      await click('手写编年史');
      await click('编辑编年史', "document.querySelector('.story-drawer-body textarea')");
      await insert('本卷暂存');
      await press('Escape', 27);
      await click('暂存草稿');
      await wait("!document.querySelector('[role=dialog]')", '暂存并关闭卷册');
      await click('资料');
      await click('卷册标签', drawerTab('卷册'));
      await wait("document.querySelector('.story-drawer-body textarea')?.value.includes('本卷暂存')", '重新打开卷册恢复草稿');
      await click('继续本卷');
      await click('放弃草稿');
      await click('起草编年史');
      await click('确认并开新卷');
      await wait("document.querySelector('[role=dialog]')?.innerText.includes('港湾')", '封卷后开启下一卷');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '关闭卷册');
      await click('返回选书');
      await wait("!!document.querySelector('.story-feature .story-cta')", '等待书签写入');
      const ready = once(child, 'message');
      child.send('long-volume');
      assert.equal((await ready)[0], 'volume-ready');
      await size(720, 540);
      await click('继续阅读', "document.querySelector('.story-feature .story-cta')");
      const novel = "document.querySelector('.story-novel')";
      const history = "document.querySelector('.story-history')";
      const rows = host => `${host}?.querySelectorAll('p[data-turn]').length`;
      await wait(`${rows(novel)}===12 && ${novel}.innerText.includes('车站纪事第25轮') && ${novel}.scrollTop>40`, '长篇首屏只取最后一页');
      await wait(`${novel}.scrollTop+${novel}.clientHeight >= ${novel}.scrollHeight-2 && !document.querySelector('.story-return')`, '排版完成后仍跟随当前进度');
      const textTop = index => ev(`(() => {
        const host = ${novel};
        if (${index} === 0) host.scrollTop = 0;
        const range = document.createRange();
        range.selectNodeContents(host.querySelectorAll('p[data-turn]')[${index}]);
        return range.getBoundingClientRect().top;
      })()`);
      assert.ok(await ev("document.querySelector('[aria-label=更多阅读操作] svg').getBoundingClientRect().width > 10"), '窄窗仍能看到更多菜单图标');
      await click('更多阅读操作');
      await click('重新生成本轮');
      await wait("document.querySelector('[role=alertdialog]')?.innerText.includes('替换最新一轮')", '重写前展示覆盖范围');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=alertdialog]')", '取消重新生成');
      const originalTop = await textTop(0);
      await wait(`${rows(novel)}===24`, '小说上翻只补一页');
      assert.ok(Math.abs(await textTop(12) - originalTop) < 2, '补页时文字保持原位');
      const away = await ev(`${novel}.scrollTop`);
      await click('切到剧场');
      await click('切到小说');
      await wait(`${rows(novel)}===24 && Math.abs(${novel}.scrollTop - ${away}) < 2`, '切换模式保留小说回看位置');
      await click('回到进度', "document.querySelector('.story-return')");
      await wait(`${novel}.scrollTop+${novel}.clientHeight>=${novel}.scrollHeight-2`, '一键回到当前进度');
      await click('历史');
      await wait(`${rows(history)}===12 && ${history}.scrollTop>0`, '历史独立从最新一页开始');
      await ev(`${history}.scrollTop = 0`);
      await wait(`${rows(history)}===24 && ${history}.scrollTop>0`, '历史面板只补一页');
      await ev(`${history}.scrollTop = 0`);
      await wait(`${rows(history)}===25 && !${history}.querySelector('.story-page-control')`, '历史页到卷首停止');
      await click('脉络标签', drawerTab('脉络'));
      await click('历史标签', drawerTab('历史'));
      await wait(`${rows(history)}===25`, '返回历史保留已翻页部分');
      await click('搜索历史');
      await click('检索原文', "document.querySelector('input[aria-label=搜索已读正文]')");
      await insert('车站纪事');
      const hits = "document.querySelectorAll('.story-hit')";
      await wait(`${hits}.length===12`, '搜索已读正文只取一页');
      await click('加载更多结果');
      await wait(`${hits}.length===24`, '搜索沿游标翻页');
      await click('定位搜索命中', `${hits}[23]`);
      await wait(`${history}?.querySelector('mark')?.innerText==='车站纪事' && ${history}.innerText.includes('车站纪事第2轮')`, '定位早期命中并高亮');
      await click('返回搜索结果');
      await wait(`${hits}.length===24`, '返回搜索结果时保留分页');
      await click('返回原文');
      await click('回到当前进度');
      await wait(`${rows(history)}===12 && ${history}.innerText.includes('车站纪事第25轮')`, '返回最新已读正文');
      await click('脉络标签', drawerTab('脉络'));
      const entries = "document.querySelectorAll('.story-timeline article')";
      await wait(`${entries}.length===12`, '脉络只读一页摘要');
      await click('加载更早的经历');
      await wait(`${entries}.length===24`, '脉络追加一页');
      await click('设置标签', drawerTab('设置'));
      await wait("document.querySelector('.story-drawer-body').scrollTop===0 && document.querySelector('.story-archive-header').getBoundingClientRect().top>=0", '首次查看设置独立从页首开始');
      await click('脉络标签', drawerTab('脉络'));
      await wait(`${entries}.length===24`, '切回脉络保留两页记录');
      // desk 协议不会将代理请求列入资源计时，直接计数窗口发出的翻页请求。
      await ev(`(() => {
        const original = window.fetch;
        let count = 0;
        window.fetch = (url, init) => {
          if (String(url).includes('/volumes/2?')) count++;
          return original(url, init);
        };
        window.endPageCount = () => { window.fetch = original; delete window.endPageCount; return count; };
      })()`);
      await click('定位较早原文', `${entries}[0].querySelector('button')`);
      await wait(`${rows(history)}===12 && ${history}.innerText.includes('车站纪事第2轮')`, '跨页定位只读目标附近的正文');
      await click('加载后续正文');
      await wait(`${rows(history)}===24 && ${history}.innerText.includes('车站纪事第25轮')`, '接回已读范围并去重');
      assert.equal(await ev('window.endPageCount()'), 1, '已载入的当前页直接接回，不额外请求一次');
      await click('卷册标签', drawerTab('卷册'));
      await click('第一卷', "document.querySelector('[aria-label=全部卷册] button')");
      await click('回看原文');
      await wait(`${history}?.innerText.includes('翻开时刻表。') && !${history}.innerText.includes('车站纪事')`, '旧卷仅展示对应卷的正文');
      await press('Escape', 27);
      await wait("!document.querySelector('[role=dialog]')", '关闭历史');
      await click('返回选书');
      await wait("!!document.querySelector('.story-feature .story-cta')", '返回单部故事');
      const { books } = await (await fetch(base + '/v1/stories')).json();
      const pathToBook = base + '/v1/stories/' + books[0].id;
      const latest = await (await fetch(pathToBook)).json();
      assert.equal(latest.progress.turnId, latest.turns.at(-1).id, '回看不移动书签');
      const early = await (await fetch(pathToBook + '/volumes/2?after=0&limit=2')).json();
      const mark = { ...latest.progress, turnId: early.items[1].id };
      const saved = await fetch(pathToBook + '/progress', { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: latest.revision, mark }) });
      assert.ok(saved.ok);
      await click('继续阅读', "document.querySelector('.story-feature .story-cta')");
      await wait(`${rows(novel)}===1 && ${novel}.innerText.includes('车站纪事第2轮')`, '旧书签仅显示读到的位置');
      for (let n = 3; n <= 13; n++) {
        await click('下一段');
        await wait(`${novel}.innerText.includes('车站纪事第${n}轮')`, '按书签继续阅读');
      }
      await click('自动播放');
      await wait(`${novel}.innerText.includes('车站纪事第14轮') && !!(${button('暂停')})`, '自动播放跨分页边界继续');
      await click('暂停');
      assert.equal(await ev(rows(novel)), 1, '翻过分页边界后只显示下一页已读的第一轮');
      await click('历史');
      await wait(`${rows(history)}===1 && ${history}.innerText.includes('车站纪事第14轮')`, '跨页后重开历史也只展示已读正文');
      await click('加载更早的正文');
      await wait(`${rows(history)}===13 && !${history}.innerText.includes('车站纪事第15轮')`, '补回前页不提前显示后文');
      await click('搜索历史');
      await click('搜索未读文字', "document.querySelector('input[aria-label=搜索已读正文]')");
      await insert('车站纪事第15轮');
      await wait("document.querySelector('.story-history-results')?.innerText.includes('没有符合条件')", '全文检索也不暴露未读的轮次');
    });
    console.log('互动故事真实后端与 Electron 离线验收通过');
  } finally {
    fs.rmSync(sourceTempDir, { recursive: true, force: true });
    if (child.connected) child.send('close');
    await exited;
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
