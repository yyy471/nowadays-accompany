'use strict';
const assert=require('node:assert/strict');
const {fork}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const fs=require('node:fs');
const {backendDir,testResultsDir,xiachengPortraitFixture}=require('../helpers/paths.cjs');
const {withDesktop,until}=require('../helpers/live-desktop.cjs');

async function run(){
  const child=fork(path.join(backendDir,'tests/fixtures/room-desktop-server.ts'),[xiachengPortraitFixture],{
    cwd:backendDir,execArgv:['--import','tsx'],stdio:['ignore','inherit','inherit','ipc'],windowsHide:true,
  });
  const exited=once(child,'exit');
  try {
    const [{base,roleId,secondId,delayedSprite,coatHome}]=await Promise.race([once(child,'message'),exited.then(()=>{throw Error('房间后端提前退出');})]);
    await withDesktop(base,async({cmd,ev,wait,ws})=>{
      const consoleErrors = [];
      ws.addEventListener('message', ({data}) => {
        const { method, params } = JSON.parse(data);
        if (method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(params.type))
          consoleErrors.push(params.args.map(arg => arg.value ?? arg.description).join(' '));
      });
      await cmd('Runtime.enable');
      const capture = async name => {
        fs.mkdirSync(testResultsDir, { recursive: true });
        fs.writeFileSync(path.join(testResultsDir, name + '.png'), Buffer.from((await cmd('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      };
      await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
      await wait("!document.hidden && document.hasFocus()", "群聊演出窗口前台可见");
      const dock = "[...document.querySelectorAll('.ui-dock-item')].find(b=>b.textContent.includes('对话'))";
      const click=async label=>{
        if (['单聊','群聊'].includes(label) && await ev("!!document.querySelector('.studio-shell[data-page=conversation]')")) {
          await ev(dock + '.click()');
          await wait("!!document.querySelector('.ui-page-dock [aria-orientation=horizontal]:not([inert])')", '页内再次选择对话方式');
        }
        const button=`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)} || (b.matches('.room-entry') && b.getAttribute('aria-label')===${JSON.stringify(label)}))`;
        await wait(button+" && !("+button+").disabled",label);await ev("("+button+").click()");};
      const input=async(selector,value)=>ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await wait("!!document.querySelector('.ui-dock-item')","桌面");
      await wait("!!document.title && !!document.querySelector('.home-rooms') && !document.querySelector('vite-error-overlay')", '桌面加载完成');
      await ev(`window.roomErrors = [];
        window.addEventListener('error', event => roomErrors.push(event.message));
        window.addEventListener('unhandledrejection', event => roomErrors.push(String(event.reason)));`);
      await cmd('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
      await require('../helpers/sprite-motion.cjs').observeSpriteMotion(ev);
      await ev(`(() => {
        window.studyTracks = [];
        window.studyGains = [];
        const create = AudioContext.prototype.createBufferSource;
        AudioContext.prototype.createBufferSource = function() {
          const source = create.call(this);
          const start = source.start;
          source.start = function(...args) {
            if (this.loop) {
              const track = { duration: this.buffer.duration, stopped: false };
              studyTracks.push(track);
              this.addEventListener('ended', () => track.stopped = true);
            }
            return start.apply(this, args);
          };
          return source;
        };
        const ramp = AudioParam.prototype.linearRampToValueAtTime;
        AudioParam.prototype.linearRampToValueAtTime = function(value, time) {
          studyGains.push(value);
          return ramp.call(this, value, time);
        };
      })()`);
      await ev(dock+'.click()');
      await wait("!!document.querySelector('[data-menu-value=single]') && !document.querySelector('.conversation-switch')", '首次点击展开横向选择');
      assert.deepEqual(await ev("[...document.querySelectorAll('.ui-page-dock [role=menu] button')].map(b=>b.innerText)"), ['单聊','群聊']);
      await wait("[...document.querySelectorAll('.ui-page-dock [role=menu]')].every(e=>!e.getAnimations().some(a=>a.playState==='running'))", '横向菜单完成入场');
      await capture('dialogue-dock');
      await ev("document.querySelector('[data-menu-value=single]').click()");
      await wait("!!document.querySelector('[aria-label=演出设置]')", "直聊演出设置");
      await ev("document.querySelector('[aria-label=演出设置]').click()");
      await wait("document.querySelector('select[aria-label=书房环境音]')?.value==='off'", "环境音默认关闭");
      assert.deepEqual(await ev("studyTracks"), []);
      await ev(`(() => {
        const choice = document.querySelector('select[aria-label=书房环境音]');
        choice.value = 'standard';
        choice.dispatchEvent(new Event('change', { bubbles:true }));
      })()`);
      await wait("studyTracks.length === 1 && studyGains.at(-1) === 0.28", "直聊开启标准档并解码循环");
      assert.ok(await ev("Math.abs(studyTracks[0].duration - 28) < 0.02"));
      const closeDialog = async () => {
        await ev("document.querySelector('[role=dialog] [aria-label=关闭弹窗]').click()");
        await wait("!document.querySelector('[role=dialog]')", "关闭弹窗");
      };
      await closeDialog();
      await ev("document.querySelector('.dialogue-phone-trigger button').click()");
      await wait("studyTracks[0].stopped && studyGains.at(-1) === 0", "查看短信淡出暂停");
      await closeDialog();
      await wait("studyTracks.length === 2", "回现场续播");
      await ev(`(() => {
        const original = window.fetch;
        window.fetch = async (url, init) => {
          if (!String(url).endsWith('/v1/rooms')) return original(url, init);
          await new Promise(resolve => window.failRoomList = resolve);
          window.fetch = original;
          return new Response(JSON.stringify({ error: { code: 'TEMPORARY', message: '暂时断开' } }), { status: 503 });
        };
      })()`);
      assert.equal(await ev("!!document.querySelector('.dialogue-pane-switches')"), false);
      await ev("document.querySelector('.ui-studio-brand[aria-label=返回桌面]').click()");
      await wait("!!document.querySelector('.home-rooms:not(:disabled)')", '群聊从桌面直接进入');
      await wait("document.querySelector('.home-rooms')?.innerText==='群聊'", '桌面明确标出群聊');
      await wait("!document.querySelector('.studio-home-content').getAnimations({subtree:true}).some(a=>a.playState==='running' && a.effect.getComputedTiming().endTime < Infinity)", '桌面完成入场');
      await capture('room-home');
      await ev("document.querySelector('.home-rooms').click()");
      await wait("studyTracks[1].stopped", "离开现场后房间清单没有循环");
      await wait("!!window.failRoomList && !!document.querySelector('.room-list [role=status]')","等待房间列表");
      assert.equal(await ev("!!document.querySelector('#room-create')"),false);
      await ev('window.failRoomList()');
      await wait("document.querySelector('.room-list')?.textContent.includes('读取失败')", "列表读取失败可以重试");
      assert.equal(await ev("!!document.querySelector('#room-create')"),false);
      await click('重试');
      await wait("!!document.querySelector('#room-create')","成功读取后显示空态");
      for(const person of ['阿澄','晓枫','小雨','远山'])await ev(`[...document.querySelectorAll('.room-library label')].find(l=>l.textContent.startsWith(${JSON.stringify(person)})).querySelector('input').click()`);
      assert.equal(await ev("document.querySelector('[aria-label=房间名称]').value"),'阿澄、晓枫、小雨、远山');
      await input('[aria-label="房间名称"]','离线候车室');
      await ev("document.querySelector('#room-create .ui-disclosure-trigger').click()");
      await wait("document.querySelector('#room-create select[name=directorService]')?.options.length>1", "读取可用导演服务");
      const choosePolicy = value => ev(`(() => {
        const field = document.querySelector('select[name=stageEvidencePolicy]');
        field.value = ${JSON.stringify(value)};
        field.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await wait("document.querySelector('#room-create select[name=stageEvidencePolicy]')?.value==='isolated' && document.querySelector('#room-create').textContent.includes('群聊经历保留，主线阶段独立')", '默认主线独立');
      await choosePolicy('allow_main_review');
      await wait("document.querySelector('#room-create').textContent.includes('待确认建议')", '创建时选择人工确认');
      await ev("const directorSelect = document.querySelector('#room-create select[name=directorService]');directorSelect.selectedIndex=1;directorSelect.dispatchEvent(new Event('change',{bubbles:true}))");
      await wait("!!document.querySelector('#room-create [role=combobox]')", "导演型号");
      await input('#room-create [role=combobox]', 'offline-chat');
      await click('创建房间');await wait("!!document.querySelector('.room-line')","房间舞台");
      await wait("document.querySelectorAll('.room-portrait').length===2 && document.querySelector('.room-where')?.textContent.includes('4 人')","四人场景保留两位半身与人数");
      await wait("studyTracks.length === 3 && studyGains.at(-1) === 0.28", "群聊沿用直聊档位");
      await wait("document.querySelectorAll('.room-portrait img').length === 2", '桌面房间双人立绘');
      await capture('room-opening');
      for (const [theme, image] of [['白昼来信','dialogue-day'],['晚风电台','dialogue-night']]) {
        await ev("[...document.querySelectorAll('.ui-theme-switcher button')].find(button=>button.textContent.includes('"+theme+"')).click()");
        await wait("document.querySelector('.room-stage')?.style.backgroundImage.includes('"+image+"') && !document.documentElement.hasAttribute('data-switching')", theme + '默认群聊背景');
      }
      await wait("studyTracks.length === 4 && studyTracks[2].stopped && !studyTracks[3].stopped", "切换晚风并结束白昼循环");
      const { measureThemeCadence } = require('../helpers/theme-cadence.cjs');
      for (const to of ['daylight', 'nightwave']) {
        const stats = await measureThemeCadence(ev, to);
        console.log('群聊昼夜帧间隔', JSON.stringify(stats));
      }
      await ev(`window.roomAudioEvents=[]; const NativeAudio=window.Audio; let serial=0;
        window.Audio=class extends NativeAudio {constructor(url){super(url);this.testId=++serial;this.addEventListener('playing',()=>roomAudioEvents.push(['playing',this.testId]));}
        pause(){roomAudioEvents.push(['pause',this.testId]);super.pause();}};`);
      await ev(`const RealImage=window.Image;
        window.Image=class extends RealImage{set src(url){if(String(url).includes(${JSON.stringify(delayedSprite)})){window.delayedRoomImageAt??=performance.now();setTimeout(()=>{super.src=url;window.roomImageDelivered=true;},850);}else super.src=url;}get src(){return super.src;}};`);
      await ev(`(() => {
        const original = window.fetch;
        window.inputStates = [];
        window.roomProgress = [];
        window.fetch = async (url, init) => {
          if (String(url).endsWith('/presented')) roomProgress.push(JSON.parse(init.body));
          if (!String(url).endsWith('/input-state')) return original(url, init);
          inputStates.push(JSON.parse(init.body).active);
          if (inputStates.length === 1) await new Promise(resolve => window.releaseInput = resolve);
          return original(url, init);
        };
        const input = document.querySelector('[aria-label=房间消息]');
        input.focus();
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      })()`);
      await wait('!!window.releaseInput', '输入法开始组词');
      await ev('new Promise(resolve=>setTimeout(resolve, 600))');
      assert.deepEqual(await ev('inputStates'), [true], '上一条请求未返回时不并发续期');
      await input('[aria-label="房间消息"]','组词中');
      const enter = flags => ev("document.querySelector('[aria-label=房间消息]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,"+flags+"}))");
      assert.equal(await enter(''),true,'组词回车留给输入法');
      await ev('window.releaseInput()');
      await wait('inputStates.length>=3', '中文组词超过一秒持续续期');
      assert.ok(await ev('inputStates.every(Boolean)'));
      await ev("document.querySelector('[aria-label=房间消息]').dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))");
      await wait('inputStates.at(-1)===false', '停止输入一秒后退出输入态');
      const roomSettings = async () => {
        await ev("document.querySelector('[aria-label=演出设置]').click()");
        await wait("!!document.querySelector('.room-options-modal select')", '房间设置');
      };
      const layout = async value => {
        await roomSettings();
        await ev("(() => {const field=document.querySelector('.room-options-modal select');field.value='" + value + "';field.dispatchEvent(new Event('change',{bubbles:true}));})()");
        await closeDialog();
      };
      await roomSettings();
      await click('自动播放语音');
      await click('自动展示已有过场图');
      await closeDialog();
      await input('[aria-label="房间消息"]','下一班车到了吗？');
      assert.equal(await enter('shiftKey:true'),true);
      assert.equal(await enter('repeat:true'),false);
      assert.equal(await enter(''),false);
      await wait("document.querySelector('.room-line strong')?.textContent==='阿澄'","第一位演员");
      await wait("roomAudioEvents.some(e=>e[0]==='playing')","第一位演员实际开始播放");
      await wait("document.querySelector('.room-line span')?.textContent==='听见了。' && document.querySelector('.room-reply')?.textContent.includes('正在发言') && roomProgress.length>0", "模型仍在生成时已能读、听、确认首句");
      await ev(`window.roomDropouts = [];
        window.observeRoomFrame = () => {
          const lead = document.querySelector('.room-portrait[data-speaker=true] img');
          const line = document.querySelector('.theater-visible') ?? document.querySelector('.room-line > span');
          if (!lead?.naturalWidth || !line?.textContent.includes('听见了')) roomDropouts.push([lead?.src, line?.textContent]);
          window.roomFrameWatch = requestAnimationFrame(observeRoomFrame);
        };
        observeRoomFrame();`);
      assert.ok(await ev("roomProgress.every(p => p.throughOrdinal===0 && !p.finalSegmentId)"));
      await ev("document.querySelector('[aria-label=房间成员]').click()");
      await wait("document.querySelectorAll('.room-presence input:disabled').length >= 8 && !document.querySelector('.room-presence input:enabled')",
        '正在生成时只能查看名单，不能改变已领取发言的见证人');
      await closeDialog();
      child.send('finish-actor');
      await wait("!document.querySelector('.room-reply')?.textContent.includes('正在发言')", "演员交付尾段");
      await wait("studyGains.some(g => Math.abs(g - 0.056) < 0.001)", "群聊语音播报压低环境音");
      assert.deepEqual(await ev("spriteRuns"), [{motion:'sprite-lean', speaker:'点名阿澄', target:'IMG'}]);
      await layout('avg');
      await cmd('Emulation.setDeviceMetricsOverride',{width:720,height:540,deviceScaleFactor:1,mobile:false});
      await wait("document.querySelectorAll('.room-portrait img').length===2 && document.querySelector('.theater-visible')?.textContent.includes('听见了')","窄窗两位立绘与当前对白");
      await wait("!!document.querySelector('.theater-reply .room-nominate') && !document.querySelector('.room-toolbar .room-seats')", "收起剧场输入框也可点名");
      assert.deepEqual(await ev("[...document.querySelectorAll('.room-portrait')].map(p=>p.getAttribute('aria-label'))"),
        ['点名阿澄','点名远山'], '窄窗同时显示发言人和导演指定的第四席受话人');
      const group = (await (await fetch(base + '/v1/rooms')).json()).items[0];
      const actors = group.summary.members.filter(member => ['阿澄', '远山'].includes(member.name));
      assert.deepEqual(await ev("[...document.querySelectorAll('.room-portrait img')].map(img=>img.src.split('/roles/')[1].split('/')[0])"),
        actors.map(member => member.roleId), '发言人与受话人加载各自的素材');
      await ev('cancelAnimationFrame(roomFrameWatch)');
      assert.deepEqual(await ev('roomDropouts'), [], '在同一句的推流、设置、布局及窗口尺寸变化过程中，人物和已读文字持续可见');
      assert.equal(await ev("document.querySelector('.room-dialogue textarea').getClientRects().length"),0);
      fs.mkdirSync(testResultsDir, { recursive: true });
      fs.writeFileSync(path.join(testResultsDir,'avg-room-720.png'),Buffer.from((await cmd('Page.captureScreenshot',{format:'png'})).data,'base64'));
      await require('../helpers/theater-reply.cjs').verifyTheaterReply({cmd, ev, wait});
      assert.match(await ev("document.querySelector('.room-audience').textContent"), /同场对话.*阿澄、晓枫.*4 位.*小雨、远山仅旁听/u);
      await click('说点什么');
      await input('[aria-label="房间消息"]','保留这句草稿');
      await click('收起输入');
      await click('继续草稿');
      assert.equal(await ev("document.querySelector('[aria-label=房间消息]').value"),'保留这句草稿');
      await click('收起输入');
      const roomIndex = await (await fetch(base+'/v1/rooms')).json();
      const autoProbe = await (await fetch(base+'/v1/rooms/'+roomIndex.items[0].roomId)).json();
      assert.equal(autoProbe.imageJob, null, '仅打开已有图展示时未创建新任务');
      await ev("document.querySelector('[aria-label=演出设置]').click()");
      await click('更换导演模型');
      await wait("document.querySelectorAll('[role=dialog]').length===1 && !!document.querySelector('[role=dialog] [role=combobox]')", '设置退场后显示导演模型');
      await closeDialog();
      assert.equal(await ev("document.querySelector('[aria-label=房间消息]').value"),'保留这句草稿');
      await click('这次发言');
      await click('过场图');
      await click('只换背景');
      await wait("!document.querySelector('[role=dialog]')","背景已生成");
      await click('这次发言');
      await click('欣赏画面');
      await wait("document.querySelector('.room-dialogue').inert && document.querySelector('.room-stage').inert","纯享画面冻结命中");
      await ev("document.querySelector('.room-expanded').click()");
      await wait("!document.querySelector('.room-expanded') && document.querySelector('.room-line strong').textContent==='阿澄'","首次点击留在原句");
      await ev("document.querySelector('[aria-label=回看]').click()");
      await wait("studyTracks.at(-1).stopped", "群聊回看暂停循环");
      const info=await (await fetch(base+'/v1/rooms')).json();
      assert.equal(info.items[0].directorModelName, 'offline-chat');
      const url=base+'/v1/rooms/'+info.items[0].roomId;
      const snapshot=async()=>await (await fetch(url)).json();
      assert.equal((await snapshot()).turns.length,2);
      await wait("!!document.querySelector('.room-audience-details summary')", "历史消息可核对当时范围");
      await ev("document.querySelector('.room-audience-details summary').click()");
      assert.match(await ev("document.querySelector('.room-audience-details[open]').textContent"), /桌面同场对话.*4 位听众.*阿澄.*晓枫/u);
      await ev("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
      await wait("!document.querySelector('[role=dialog]')","退出回看");
      await click('点名');
      await wait("document.querySelectorAll('.room-seats button').length === 4", "点名包含全部到场成员");
      assert.equal(await ev("document.querySelector('.room-seats [aria-label=点名小雨]').disabled"), true, '缺少模型的成员仍在场但不能点名');
      assert.equal(await ev("document.querySelector('.room-seats [aria-label=点名晓枫]').disabled"), false, '可发言成员仍能点名');
      await ev("document.querySelector('.room-seats [aria-label=点名晓枫]').click()");
      await until(async()=>(await snapshot()).pending===secondId,"点名已预约");
      const pendingAudience = (await snapshot()).pendingAudience;
      assert.equal(pendingAudience.channel, 'scene');
      assert.deepEqual(pendingAudience.addressedIds, [secondId]);
      await wait("document.querySelector('.room-pending')?.textContent.includes('晓枫') && !document.querySelector('.room-seats')", "点名后回到当前对白并显示下一位");
      await click('点名');
      await wait("document.querySelector('.room-seat[aria-pressed=true]')?.getAttribute('aria-label')==='点名晓枫' && document.querySelector('[role=dialog]').getAnimations().every(a=>a.playState!=='running')", '再次打开仍标出下一位');
      await capture('room-nominate-720');
      await closeDialog();
      assert.equal(await ev("document.querySelector('.room-line strong').textContent"), '阿澄', '点名保留当前说话人');
      assert.equal((await snapshot()).turns.length,2);
      await layout('book');
      // 同步模拟系统隐藏，保证定时器回调和末段确认也不会越过可见帧。
      await ev(`(() => {
        document.querySelector('.room-stage-advance').click();
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      })()`);
      await ev('new Promise(resolve=>setTimeout(resolve, 500))');
      assert.equal(await ev("document.querySelector('.room-line span')?.textContent"), '', '隐藏时新段不推进');
      await wait("studyTracks.at(-1).stopped", "窗口隐藏停止循环");
      assert.equal((await snapshot()).turns.length, 2);
      await ev("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))");
      await wait("document.querySelector('.room-line span')?.textContent.includes('换好雨衣')","同棒内换装后的对白");
      const actorImage="document.querySelector('.room-portrait[data-speaker=true] img')?.src";
      assert.ok(await ev(actorImage+"?.includes("+JSON.stringify(coatHome)+")"),"超时后使用新服饰主页图");
      await wait("window.roomImageDelivered","慢差分在截止时间后到达");
      assert.ok(await ev(actorImage+"?.includes("+JSON.stringify(coatHome)+")"),"本段迟到的差分不补切");
      await ev("document.querySelector('.room-line').click()");
      await until(async()=>{const state=await snapshot();return state.turns.length===3&&state.turns[2].status==='completed';},"末段确认并领取下一棒");
      const state=await snapshot();
      for(const [i,speaker] of [[1,roleId],[2,secondId]]){
        const turn=state.turns[i];assert.equal(turn.speakerRoleId,speaker);
        const response=await fetch(url+'/speech',{method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({turnId:turn.turnId,revision:turn.revision,segmentId:turn.segments[0].segmentId})});
        assert.equal(response.status,200);assert.equal(new Uint8Array(await response.arrayBuffer())[44],i);
      }
      await wait("roomAudioEvents.filter(e=>e[0]==='playing').length>=2","新段开始播放");
      const events=await ev("roomAudioEvents");
      const first=events.find(e=>e[0]==='playing')[1];
      const next=events.findIndex(e=>e[0]==='playing'&&e[1]!==first);
      assert.ok(next>=0&&events.findIndex(e=>e[0]==='pause'&&e[1]===first)>next,JSON.stringify(events));
      const second = state.turns[2];
      assert.equal(second.speakerRoleId,secondId);assert.equal(state.used,1);
      assert.deepEqual(state.turns[1].segments.slice(0,2).map(s=>[s.voice,s.spriteMotion]),[['带笑轻声','lean'],['欢快','hop']]);
      assert.equal(second.segments[0].voice,'小声回应');
      assert.equal(second.segments[0].spriteMotion,'back');
      assert.equal(second.segments[1].voice,undefined);
      assert.equal(second.segments[1].spriteMotion,undefined);
      assert.equal(second.segments[1].otherSpeaker,'店员');
      assert.equal(second.segments[2].kind,'narration');
      for(const segment of second.segments.slice(1,3)){
        const response=await fetch(url+'/speech',{method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({turnId:second.turnId,revision:second.revision,segmentId:segment.segmentId})});
        assert.equal(response.status,404);
      }
      await wait("document.querySelector('.room-line strong')?.textContent==='晓枫' && document.querySelector('.room-line span')?.textContent==='听见了。'","晓枫接话");
      await ev("document.querySelector('.room-line').click()");
      await wait("document.querySelector('.room-line strong')?.textContent==='店员' && document.querySelector('.room-line span')?.textContent==='车到了。'","书页呈现临时说话人");
      await layout('avg');
      await wait("document.querySelector('.room-line strong')?.textContent==='店员' && document.querySelector('.theater-visible')?.textContent.includes('车到了')","剧场保留同一配角的台词");
      await ev("document.querySelector('.room-line').click()");
      await wait("document.querySelector('.theater-visible')?.textContent.includes('写着“打烊”的招牌。') && !document.querySelector('.room-line strong')","招牌文字连同引号留在旁白");
      await layout('book');
      await wait("document.querySelector('.room-line strong')?.textContent==='旁白' && document.querySelector('.room-line span')?.textContent.includes('写着“打烊”的招牌。')","书页在同一段显示旁白署名");
      assert.deepEqual(await ev('spriteRuns'), [
        {motion:'sprite-lean',speaker:'点名阿澄',target:'IMG'},
        {motion:'sprite-back',speaker:'点名晓枫',target:'IMG'},
      ], '仅当前演员换到及时就绪的表情时做动作，迟到、重排、配角与同图旁白不补播');
      await click('过场图');
      await click('只换背景');
      await wait("!document.querySelector('[role=dialog]') && document.querySelector('.room-reply')?.textContent.includes('正在绘制')", "异步绘图关闭纸笺");
      const beforeVoice = await ev("roomAudioEvents.filter(e => e[0]==='playing').length");
      await ev("document.querySelector('.room-line').focus()");
      for (const type of ['keyDown','keyUp']) await cmd('Input.dispatchKeyEvent', { type, key:' ', code:'Space', windowsVirtualKeyCode:32 });
      await wait("document.querySelector('.room-line span')?.textContent==='我们在这里等下一班车。'", "绘图期间空格推进");
      await wait("roomAudioEvents.filter(e => e[0]==='playing').length>" + beforeVoice, "绘图期间继续配音");
      assert.equal((await snapshot()).imageJob.status, 'generating');
      await ev("document.querySelector('.room-line').click()");
      // 这轮问答可能已经把发言权交还玩家。明确请求接续，不能靠绘图任务触发额外的一棒。
      await until(async () => {
        const next = await snapshot();
        return next.waitReason === 'PLAYER' || !!next.turns[3];
      }, '末段已读，等待玩家或下一棒');
      if (!(await snapshot()).turns[3]) await click('继续故事');
      await until(async () => (await snapshot()).turns[3]?.status === 'completed', '绘图期间仍正常交棒');
      assert.ok(!(await snapshot()).turns[2].scene, '接棒无需等待上一张图返回');
      child.send('finish-image');
      await until(async () => !!(await snapshot()).turns[2].scene, '迟到画面回填原棒');
      const late = (await snapshot()).turns[2].scene.assetId;
      assert.ok(!(await ev("document.querySelector('.room-stage').style.backgroundImage")).includes(late));
      await roomSettings();
      await click('自动展示已有过场图');
      await closeDialog();
      await click('回看');
      await wait("!!document.querySelector('.room-history button[aria-expanded=false]')", '图层展示关闭后仍可查看已有图');
      await ev("document.querySelector('.room-history button[aria-expanded=false]').click()");
      await wait("!!document.querySelector('.room-history img')?.naturalWidth", '历史图加载成功');
      await closeDialog();
      await click('返回房间列表');
      await wait('studyTracks.every(t => t.stopped)', '退出群聊清理全部音源');
      await wait("!!document.querySelector('.room-list-row .ui-menu-trigger')", "房间菜单");
      assert.equal(await ev("!!document.querySelector('#room-create')"), false);
      await ev("document.querySelector('.room-list-row .ui-menu-trigger').click()");
      await click('重命名');
      await wait("!!document.querySelector('[role=dialog] input')", "改名输入");
      await input('[role=dialog] input','新的候车室');
      await click('保存名称');
      await wait("document.querySelector('.room-list-row .room-name')?.textContent==='新的候车室'", "原房间名称更新");
      assert.equal((await (await fetch(url)).json()).name, '新的候车室');
      // 新增的导演操作沿用菜单的方向键、弹窗退出和保存行为。
      const press = async (key, windowsVirtualKeyCode) => {
        for (const type of ['keyDown','keyUp']) await cmd('Input.dispatchKeyEvent', {
          type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode,
          ...(type === 'keyDown' && key === ' ' && { text: ' ' }),
          ...(type === 'keyDown' && key === 'Enter' && {text: '\r', unmodifiedText: '\r'}),
        });
      };
      const openDirector = async () => {
        await ev("document.querySelector('.room-list-row .ui-menu-trigger').focus()");
        await press('ArrowUp', 38);
        await wait("document.activeElement?.textContent.trim()==='更换导演模型'", '键盘定位导演设置');
        await press('Enter', 13);
        await wait("document.querySelector('[role=dialog] select')?.options.length>1 && !!document.querySelector('[role=dialog] [role=combobox]')", '读回显式导演');
      };
      const openPolicy = async () => {
        await ev("document.querySelector('.room-list-row .ui-menu-trigger').focus()");
        await press('ArrowDown', 40);
        await wait("document.activeElement?.textContent.trim()==='重命名'", '键盘打开操作菜单');
        await press('ArrowDown', 40);
        await wait("document.activeElement?.textContent.trim()==='上传群头像'", '键盘定位头像');
        await press('ArrowDown', 40);
        await wait("document.activeElement?.textContent.trim()==='群聊经历如何影响单人剧情'", '键盘定位策略');
        await press('Enter', 13);
        await wait("document.querySelector('[role=dialog] select[name=stageEvidencePolicy]')?.value==='allow_main_review'", '读回创建时选择的策略');
        await wait("document.querySelector('[role=dialog]').getAnimations().every(a=>a.playState!=='running')", '策略弹窗入场完成');
      };
      const capturePolicy = async name => fs.writeFileSync(path.join(testResultsDir, 'room-stage-' + name + '-720.png'),
        Buffer.from((await cmd('Page.captureScreenshot', { format:'png' })).data, 'base64'));
      const originalDirector = (await (await fetch(url)).json()).directorResourceId;
      assert.ok(originalDirector);
      for (const theme of ['晚风电台','白昼来信']) {
        await ev("[...document.querySelectorAll('.ui-theme-switcher button')].find(button=>button.textContent.includes('"+theme+"')).click()");
        await wait("!document.documentElement.hasAttribute('data-switching')", theme + '完成主题切换');
        await openDirector();
        for (const [width,height] of [[1440,840],[1280,800],[720,540]]) {
          await cmd('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
          await wait(`innerWidth===${width} && [...document.querySelectorAll('[role=dialog] form')].some(form =>
            form.scrollWidth <= form.clientWidth+1 && form.getBoundingClientRect().left>=0 &&
            form.getBoundingClientRect().right <= innerWidth+1)`, theme+' 导演设置 '+width+' 宽度可用');
        }
        await press('Escape',27);
        await wait("!document.querySelector('[role=dialog]')", 'Esc 放弃更换导演');
        assert.equal((await (await fetch(url)).json()).directorResourceId, originalDirector);
        await openPolicy();
        await ev("document.querySelector('.room-stage-settings select').focus()");
        await press(' ', 32);
        await wait("!!document.querySelector('.room-stage-settings select:open')", '空格展开策略');
        await press('Escape', 27);
        await wait("!!document.querySelector('.room-stage-settings select:not(:open)')", 'Esc 先收起选项并保留弹窗');
        await press(' ', 32);
        await wait("!!document.querySelector('.room-stage-settings select:open')", '再次展开策略');
        await press('ArrowDown', 40);
        await press('Enter', 13);
        await wait("document.querySelector('.room-stage-settings')?.textContent.includes('可能自动改变角色主线阶段')", '键盘选择自动档并显示风险提示');
        await press('Tab', 9);
        await wait("document.activeElement?.textContent.trim()==='保存策略'", theme + ' Tab 到保存');
        for (const [width,height] of [[1440,840],[1280,800],[720,540]]) {
          await cmd('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
          await wait(`innerWidth===${width} && innerHeight===${height} &&
            [...document.querySelectorAll('.room-stage-settings, .room-stage-settings select, .room-stage-settings button')].every(el => {
              const box = el.getBoundingClientRect();
              return el.scrollWidth<=el.clientWidth+1 && box.left>=0 && box.right<=innerWidth+1 && box.top>=0 && box.bottom<=innerHeight+1;
            })`, theme + ' 主线策略 ' + width + ' 宽度可用');
        }
        await capturePolicy(theme === '晚风电台' ? 'night' : 'day');
        await press('Escape',27);
        await click('放弃更改');
        await wait("!document.querySelector('[role=dialog]') && document.activeElement===document.querySelector('.room-list-row .ui-menu-trigger')", 'Esc 取消并还焦');
        assert.equal((await snapshot()).stageEvidencePolicy, 'allow_main_review');
      }
      await openDirector();
      await ev("(() => {const field=document.querySelector('[role=dialog] select');field.value='';field.dispatchEvent(new Event('change',{bubbles:true}));})()");
      await wait("!document.querySelector('[role=dialog] [role=combobox]')", '自动选择无需指定型号');
      await click('保存导演设置');
      await wait("!document.querySelector('[role=dialog]')", '已解除显式导演');
      const updated = await (await fetch(url)).json();
      assert.equal(updated.directorResourceId,null);
      assert.equal(updated.directorModelName,null);
      assert.equal(updated.name,'新的候车室');
      for (const decision of ['拒绝','确认推进']) {
        const response = await fetch(url+'/messages', {method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({submissionId:crypto.randomUUID(), text:'阿澄，我亲手交出蓝色凭证。'})});
        assert.equal(response.status,200);
        await until(async () => (await (await fetch(url+'/stage-evidence')).json()).suggestions.length === 1, '待确认建议入库');
        await openPolicy();
        await wait("document.querySelector('.room-stage-settings article')?.textContent.includes('蓝色凭证') && document.querySelector('.room-stage-settings article').textContent.includes('候车 → 同行')", '查看实际来源和前后阶段');
        if (decision === '拒绝') await capturePolicy('review');
        await ev(`[...document.querySelectorAll('.room-stage-settings article button')].find(el=>el.textContent.trim()===${JSON.stringify(decision)}).focus()`);
        await press('Enter',13);
        await wait("!document.querySelector('.room-stage-settings article') && !!document.querySelector('.room-stage-settings [role=status]')", decision + '后刷新建议');
        await press('Escape',27);
        await wait("!document.querySelector('[role=dialog]')", '审核完毕');
      }
      await openPolicy();
      await choosePolicy('isolated');
      await click('保存策略');
      await wait("document.querySelector('.room-stage-settings [role=status]')?.textContent.includes('策略已保存')", '保存主线独立');
      assert.equal((await snapshot()).stageEvidencePolicy, 'isolated');
      await press('Escape',27);
      await wait("!document.querySelector('[role=dialog]')", '关闭主线设置');
      await click('新的候车室');
      await wait("!!document.querySelector('[aria-label=房间消息]:not(:disabled)')", '房间输入框');
      await ev(`(() => {
        const original = window.fetch;
        window.roomSubmissions = [];
        window.fetch = async (url, init) => {
          if (!String(url).endsWith('/messages') || init?.method !== 'POST') return original(url, init);
          roomSubmissions.push(JSON.parse(init.body).submissionId);
          const response = await original(url, init);
          await new Promise(resolve => window.releaseRoomMessage = resolve);
          window.fetch = original;
          return response;
        };
      })()`);
      await input('[aria-label=房间消息]', '退房前发出的一句');
      await enter('');
      await wait('!!window.releaseRoomMessage', '房间消息已受理，暂缓回执');
      await click('返回房间列表');
      await click('新的候车室');
      await wait("document.querySelector('[aria-label=房间消息]')?.value==='退房前发出的一句'", '在途消息仍可见');
      await enter('');
      assert.equal(await ev('roomSubmissions.length'), 1, '退房重入未重复提交');
      await ev('window.releaseRoomMessage()');
      await wait("document.querySelector('[aria-label=房间消息]')?.value===''", '迟到回执清除已发草稿');
      await click('返回房间列表');
      await require('../helpers/room-story.cjs').verifyRoomStory({ base, roleId, cmd, ev, wait, click, input, closeDialog, press });
      const prior = once(child, 'message');
      child.send('old-room');
      const [old] = await prior;
      assert.ifError(old.error);
      assert.equal(old.original, null, '入房时没有立绘');
      await click('返回房间列表');
      await wait("document.querySelectorAll('.room-entry').length===3", '新旧房间共存');
      await cmd('Emulation.setDeviceMetricsOverride', {width:720,height:540,deviceScaleFactor:1,mobile:false});
      await wait("document.querySelector('.room-list').scrollWidth <= document.querySelector('.room-list').clientWidth + 1", '超长房名不挤出房间菜单');
      await click(old.name);
      await wait(`[...document.querySelectorAll('.room-portrait img')].some(img=>img.naturalWidth && img.src.endsWith('/roles/${old.roleId}/appearance/assets/${old.asset}'))`,
        '缺图旧房间取回本人的新立绘');
      await wait("document.querySelector('.room-title').getBoundingClientRect().right <= document.querySelector('.room-toolbar .room-nav').getBoundingClientRect().left + 1",
        '窄窗长房名不遮挡切换渠道');
      await wait("document.querySelector('.room-portrait img')?.naturalWidth && document.querySelectorAll('.room-portrait').length===1 && document.querySelector('.room-intro p')?.getBoundingClientRect().bottom <= document.querySelector('.room-intro').getBoundingClientRect().bottom + 1",
        '窄窗动态单人构图，长房名仍能看见开场的成员名单');
      await capture('room-long-name-720');
      await ev("document.querySelector('.room-menu-title').click()");
      await wait("document.querySelector('.room-title [role=menu]')?.getAnimations().every(a=>a.playState!=='running')", '房间快切菜单');
      await capture('room-switch-720');
      await click('雨城相约');
      await wait("document.querySelector('.room-menu-title')?.textContent.includes('雨城相约')", '不回目录直接换房');
      await ev("[...document.querySelectorAll('.ui-dock-item')].find(b=>b.textContent.includes('桌面')).click()");
      await wait("!!document.querySelector('.home-rooms')", '从房间回到桌面');
      await ev(dock+'.click()');
      await wait("document.querySelector('.room-menu-title')?.textContent.includes('雨城相约') && !document.querySelector('.ui-page-dock [role=menu]')", '从其它页点对话恢复最后进入的群聊');
      assert.deepEqual(await ev("roomErrors"), [], '未出现渲染异常或未处理的异步错误');
      assert.deepEqual(consoleErrors, [], '群聊窗口没有异常或警告');
    });
    console.log('群聊真实后端 Electron 验收通过');
  } finally {if(child.connected)child.send('close');await exited;}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
