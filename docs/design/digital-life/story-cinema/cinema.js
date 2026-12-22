const $=s=>document.querySelector(s), main=$('main'), panel=$('dialog')
const paths={
 image:'M3 4h18v16H3ZM3 17l6-6 5 5 3-3 4 4M17 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
 pin:'M20 10q0 5-8 12Q4 15 4 10a8 8 0 0 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
 person:'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21v-2a8 6 0 0 1 16 0v2',
 target:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 12l9-9',
 fold:'M2 4h20v16H2ZM9 4v16M17 9l-3 3 3 3',open:'M2 4h20v16H2ZM9 4v16M14 9l3 3-3 3',
 star:'M12 1 Q13 11 23 12 Q13 13 12 23 Q11 13 1 12 Q11 11 12 1Z',
 logo:'M12 1 Q13 11 23 12 Q13 13 12 23 Q11 13 1 12 Q11 11 12 1Z M5 10a7.5 7.5 0 0 1 5-5 M14 5a7.5 7.5 0 0 1 5 5 M19 14a7.5 7.5 0 0 1-5 5 M10 19a7.5 7.5 0 0 1-5-5 M4 20l4-4 M16 8l4-4',
 pen:'M14 5l5 5M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15Z',
 next:'M3 12h18m-7-7 7 7-7 7',back:'M10 5l-7 7 7 7M3 12h18',right:'M9 5l7 7-7 7',
 sun:'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',
 moon:'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12Z',
 book:'M12 6Q6 3 2 5v14q4-2 10 1 6-3 10-1V5q-4-2-10 1v14',
 film:'M2 5h20v14H2Z M9 9v6l6-3Z',
 globe:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M2 12h20M12 2Q3 12 12 22Q21 12 12 2',
 clock:'M3 5v5h5M3 10a9 9 0 1 1 2 8M12 7v5l3 2',
 more:'M4 12h.4M12 12h.4M20 12h.4',close:'M5 5l14 14M5 19 19 5',
 send:'M3 11 21 3l-7 18-3-8-8-2ZM11 13 21 3'
}
const icon=k=>'<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+paths[k]+'" '+(k==='more'?'style="stroke-width:4"':'')+'/></svg>'
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const btn=(a,t,k='',cls='')=>'<button class="'+cls+'" data-act="'+a+'">'+(k?icon(k):'')+t+'</button>'
const ib=(a,t,k)=>'<button class="icon" title="'+t+'" aria-label="'+t+'" data-act="'+a+'">'+icon(k)+'</button>'
const cta=(a,t)=>btn(a,t+icon('next'),'','primary')
const stories=[
 {title:'潮声以北',genre:'海上奇幻',vol:'第一卷',ep:'第七幕',scene:'灯塔来信',art:'tide',where:'北岬灯塔 · 黄昏',person:'岑遥',
 hook:'七年前沉没的城，今晚又亮起了灯。',focus:'找出是谁点亮了沉城的灯',fact:'北岬灯塔的备用钥匙由岑遥保管。',team:'守灯人',bond:'同行',
 history:[['','风暴退到海平线以外。顺着廊桥望过去，教堂的尖顶刚刚露出水面，塔下的街道还沉在海里。'],['','岑遥把一封滴着水的信塞进我手里。信封上没有邮戳，只画了一盏灯。'],['我','“你从哪儿捡到的？”'],['','她没回答，伸手挡住了我的眼睛。远处，没入水下的长街一盏接一盏亮了起来。'],['岑遥','“别数。上一次有人数到第十三盏，海里就多了一扇窗。”']],
 beats:['她松开手，掌心里留着一小片碎玻璃。','“你听，钟声是从水底下传上来的。”','廊桥尽头，沉寂了七年的渡船缓缓靠岸。']},
 {title:'云上慢车',genre:'异境旅行',vol:'第二卷',ep:'第三幕',scene:'失物招领',art:'sky',where:'浮岛环线 · 正午',person:'列车长',
 hook:'这趟列车，专程送人回到错过的夏天。',focus:'找回遗落在夏天的行李',fact:'列车只在有风的午后停靠浮岛。',team:'环岛旅团',bond:'初识',
 history:[['','火车从云里钻了出来。车厢里空得很，只有行李架上放着一只我小时候用过的皮箱。'],['我','“这趟车到哪儿去？”'],['列车长','“你先看看那张车票。背面写的哪一年，我们就在哪一年停。”']],
 beats:['车票背面，一行浅蓝色的字慢慢浮了上来。','“那是你第一次来这儿的日子。”','列车滑入云层，窗外传来一声蝉鸣。']},
 {title:'日食观测社',genre:'校园群像',vol:'第一卷',ep:'第一幕',scene:'天台之约',art:'eclipse',where:'旧教学楼 · 午后',person:'林初',
 hook:'毕业前的最后一天，太阳消失了两次。',focus:'核对天台上两台相机的时间',fact:'天文社在旧楼顶层有一间暗房。',team:'天文社',bond:'同窗',
 history:[['','操场上的欢呼声渐渐小了。太阳恢复了原来的样子，只有天台上那架相机还在不停地响。'],['我','“不是结束了吗？”'],['林初','“等一下，先别收三脚架。刚才那张照片里，有两个月亮。”']],
 beats:['快门又响了一声。','“底片还在，你要一起去看看吗？”','楼道的照明灯一层一层亮了起来。']}
]
for(const s of stories)Object.assign(s,{draft:'',manual:0,probe:false,step:0,mode:0,pace:1,frames:1,director:false,downgrade:true,level:1,lock:false})
let index=0,view='hall',idea='',project=''
const current=()=>stories[index], day=()=>document.body.classList.contains('day')
const theme=()=>ib('theme',day()?'切换至夜间':'切换至白昼',day()?'moon':'sun')
const art=(s,extra='')=>illustrated(s)?'<div aria-hidden="true" class="art '+s.art+' '+extra+'"></div>':extra?'<em class="number">0'+(stories.indexOf(s)+1)+'</em>':ornament(s)
const cue=s=>s.probe?'再次继续，将交给导演推进。':s.manual>=[1,2,4][s.pace]?'已驻留在此刻。本次继续只会细写眼前。':''
const last=s=>s.history.at(-1)
function render(focus){
 const s=current(),read=view==='reader'
 main.className=view+(!illustrated(s)&&view!=='studio'?' unpainted':'')+(folded?' folded':'')
 main.dataset.story=s.art
 if(view==='hall'){
 main.innerHTML=art(s)+'<header><div class="brand">'+icon('logo')+'世界故事</div><nav>'+visualSwitch()+btn('studio','创作工作区','pen')+'<i></i>'+theme()+'</nav></header>'+
 '<section class="hero"><div class="over">'+s.genre+'　/　'+s.vol+' · '+s.ep+'</div><h1 class="'+(s.title.length>4?'long':'')+'">'+s.title+'</h1><p>'+s.hook+'</p>'+cta('enter','进入故事')+'</section>'+
 '<section class="shelf"><div class="row">我的故事 <span class="count">0'+stories.length+'</span></div><div class="rail">'+stories.map((s,i)=>'<button class="pick" aria-pressed="'+(i===index)+'" data-act="pick'+i+'">'+art(s,'thumb')+'<span><b>'+s.title+'</b><small>'+s.ep+'　'+s.scene+'</small></span></button>').join('')+'</div></section>'
 }else if(view==='studio'){
 main.innerHTML='<header>'+btn('home','选厅','back')+'<span>故事创作工作区</span>'+theme()+'</header><div class="spread"><div class="still">'+art(stories[1])+'<div class="over">独立草稿</div><h2>新的旅程</h2></div><div class="textpane"><div><h2>故事从哪里开始？</h2><p class="note">这份构想只留在创作工作区，不会发到伴侣对话。</p><label class="field">暂定片名<input id="name" maxlength="32" placeholder="例如，雨季邮局" value="'+esc(project)+'"></label><label class="field">故事构想<textarea rows="4" id="idea" placeholder="写下主角、世界，或一件打破日常的事。">'+esc(idea)+'</textarea></label><div class="actions">'+cta('plan','预览企划')+'<small>样片演示 · 不会调用模型</small></div></div></div></div>'
 }else{
 const input='<footer><div class="compose"><div class="entry">'+icon('pen')+'<textarea rows="1" aria-label="说话或行动" placeholder="说点什么，或写下你的行动…">'+esc(s.draft)+'</textarea>'+ib('send','发送','send')+'</div>'+cta('go','继续故事')+'</div><div role="status" class="'+(cue(s)?'cue':'')+'">'+cue(s)+'</div></footer>'
 main.innerHTML=stage(s,read,input)
 syncDraft()
 if(read)$('article').scrollTop=s.scroll??$('article').scrollHeight
 }
 if(focus)$('[data-act="'+focus+'"]')?.focus({preventScroll:true})
}
function syncDraft(){
 const d=!!current().draft.trim()
 $('[data-act=send]').disabled=!d
 $('[data-act=go]').disabled=d
 $('[data-act=go]').title=d?'请先发送或清空草稿':cue(current())
}
const group=(title,txt)=>'<section class="group"><h3>'+title+'</h3>'+txt+'</section>'
const para=txt=>'<p>'+esc(txt)+'</p>'
const choice=(act,label)=>btn(act,label+icon('right'),'','choice')
const select=(key,title,options)=>'<label class="field">'+title+'<select data-key="'+key+'">'+options.map((t,i)=>'<option '+(current()[key]===i?'selected':'')+'>'+t+'</option>').join('')+'</select></label>'
const toggle=(key,title)=>'<label><input type="checkbox" data-key="'+key+'" '+(current()[key]?'checked':'')+'> '+title+'</label>'
function show(title,html){
 panel.innerHTML='<div class="row"><h2 id="panelTitle">'+title+'</h2>'+ib('close','关闭','close')+'</div><div class="content">'+html+'</div>'
 panel.setAttribute('aria-labelledby','panelTitle')
 if(!panel.open)panel.showModal()
 panel.querySelector('button').focus()
}
function drawer(a,s){
 const m=moments[s.art],i=s.beat||0
 switch(a){
 case 'world':show('此刻的世界',group(s.where,para(m.atmosphere)+para(m.events[s.event||0]))+group('主角焦点',para(s.focus)+btn('focus','改写焦点','pen'))+group('世界大势',para(m.news)+select('level','背景动向',['活跃主线','背景传闻','静默暂停'])+toggle('lock','锁定当前档位'))+group('队伍',s.team)+choice('cast','关联角色 · '+s.person)+group('暗线动向','上帝视角已关闭。')+choice('log','世界更新日志'));break
 case 'focus':show('改写焦点','<label class="field">接下来，想做什么？<textarea rows="3" id="focus">'+esc(s.focus)+'</textarea></label><small>下一次继续故事时生效，不改变已发生的事。</small><br>'+btn('savefocus','保存焦点','','primary'));break
 case 'savefocus':if($('#focus').value.trim())s.focus=$('#focus').value.trim();drawer('world',s);break
 case 'more':show('故事菜单',choice('world','此刻的世界')+choice('cast','人物图鉴')+choice('album','剧集画册')+choice('archive','卷册与编年史')+choice('log','世界更新日志')+choice('rules','世界书')+choice('settings','导演与绘影'));break
 case 'history':show('回看 · '+s.scene,s.history.slice().reverse().map(([who,text])=>group(who||'旁白',para(text))).join(''));break
 case 'cast':show('在场人物',group(s.person+' · '+m.role,para('与你的关系　'+s.bond)+para(m.actions[i])+'<small>'+esc(s.where)+'</small>')+group('我',para(m.self)+para(m.clue))+group('队伍',s.team)+choice('history','回看原文'));break
 case 'album':show('剧集画册',missing.has(s.art)?group(s.scene,'本幕尚无画面，仍可继续阅读。'):group(s.scene,'<img alt="'+s.where+'" src="'+s.art+'.jpg">'+s.where));break
 case 'archive':show('卷册与编年史',group(s.vol+' · 连载中',s.ep+'　'+s.scene)+group('卷末编年史','本卷尚未结束。卷末可以核对编年史和下卷开场，再决定是否封卷。'));break
 case 'log':show('世界更新日志',group(s.ep+' · 世界书自动修订',para(s.fact)+'<small>样例记录 · 撤回修订只恢复条目原文，保留已发生的剧情。</small>')+choice('rules','查看世界书'));break
 case 'rules':show('世界书',group('常驻设定',s.genre+' · '+s.title)+group('本幕触发',para(s.fact))+group('关联条目',s.team)+choice('log','世界更新日志'));break
 case 'settings':show('导演与绘影',group('叙事节奏',select('pace','推进方式',['驻留细品','正常追番','紧凑推进'])+toggle('director','独立导演控拍')+toggle('downgrade','临时故障时改用一体化导演'))+group('场景绘影',select('frames','自动生图',['电影全帧沉浸 · 费用较高','自动关键帧 · 推荐','仅新地点自动画','全手动绘影'])+'<small>后台绘影不打断阅读。此样片仅演示选项，不会发起请求。</small>'));break
 case 'plan':show('企划预览',group(esc(project||'未命名故事'),para(idea||'还没有填写构想。'))+group('企划内容','世界支柱、主角与角色弧光、首卷大纲和初始五板块。')+group('发行前','程序校验、独立审稿、六场试演。样片不会实际发行。')+btn('close','继续编辑'));break
 }
}
function act(a){
 const s=current()
 if(a.startsWith('pick')){index=Number(a.slice(4));render(a);return}
 if(a==='art'||a==='brief'){
  if(view==='reader')s.scroll=$('article').scrollTop
  if(a==='art')textOnly=!textOnly;else folded=!folded
  render(a);if(a==='art'&&!textOnly)checkArtwork();return
 }
 if(a==='theme'){document.body.classList.toggle('day');$('[data-act=theme]').outerHTML=theme();$('[data-act=theme]').focus();return}
 if(a==='close'){panel.close();return}
 if((a==='home'||a==='layout')&&view==='reader')s.scroll=$('article').scrollTop
 if(a==='home'){const from=view;view='hall';render(from==='studio'?'studio':'pick'+index);return}
 if(a==='studio'){view='studio';render('home');return}
 if(a==='enter'){view=s.mode?'reader':'film';render('layout');return}
 if(a==='layout'){s.mode=1-s.mode;view=s.mode?'reader':'film';render('layout');return}
 if(a==='send'||a==='go'){
  if(a==='send'){
   if(!s.draft.trim())return
   s.history.push(['我',s.draft.trim()]);s.draft=''
   s.manual=s.probe?Math.max(s.manual,[1,2,4][s.pace]):s.manual+1;s.probe=false
  }else{
   if(s.draft.trim())return
   s.probe=!s.probe&&s.manual>=[1,2,4][s.pace]
   if(!s.probe)s.manual=0
  }
  const step=s.probe?0:s.step++%(s.manual?2:3)
  s.beat=step+1
  s.event=Math.max(s.event||0,s.beat)
  s.scroll=null
  s.history.push([step===1?s.person:'',s.beats[step]])
  render(a==='go'?'go':null);if(a==='send')$('.entry textarea').focus()
  return
 }
 drawer(a,s)
}
document.addEventListener('click',e=>{const b=e.target.closest('[data-act]');if(b)act(b.dataset.act)})
document.addEventListener('input',({target:t})=>{
 if(t.matches('.entry textarea')){current().draft=t.value;syncDraft()}
 if(t.id==='name')project=t.value
 if(t.id==='idea')idea=t.value
 if(t.dataset.key)current()[t.dataset.key]=t.type==='checkbox'?t.checked:t.selectedIndex
})
panel.addEventListener('close',()=>{
 if($('.now'))$('.now [data-act=focus] strong+span').textContent=current().focus
 if($('.compose')){const el=$('footer [role=status]');el.textContent=cue(current());el.className=el.textContent?'cue':''}})
document.addEventListener('keydown',e=>{
 if(e.isComposing||e.keyCode===229||panel.open)return
 if(e.target.matches('.pick')&&e.key==='Enter'){
  e.preventDefault();if(!e.repeat){index=Number(e.target.dataset.act.slice(4));act('enter')}
 }else if(e.target.matches('.pick')&&['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){
  e.preventDefault();act('pick'+({Home:0,End:2,ArrowLeft:(index+2)%3,ArrowRight:(index+1)%3}[e.key]))
 }else if(e.target.matches('.entry textarea')&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();if(!e.repeat)act('send')}
 else if(e.key==='Escape'&&view!=='hall'){
  if(e.target.matches('input,textarea'))e.target.blur();else act('home')
 }
})
render()
// 实际断图走相同的排版路径，保留输入和焦点。
function checkArtwork(){
 for(const s of stories.filter(illustrated)){
  const img=new Image()
  img.onerror=()=>{
   missing.add(s.art)
   if(textOnly||(view==='studio'?s!==stories[1]:view!=='hall'&&current()!==s))return
   const focus=document.activeElement
   const start=focus.selectionStart,end=focus.selectionEnd
   if(view==='reader')s.scroll=$('article').scrollTop
   if(panel.open){panel.addEventListener('close',()=>render(),{once:true});return}
   render(focus.dataset.act)
   const field=focus.id?document.getElementById(focus.id):$('.entry textarea')
   if(start!=null&&field){
    field.focus();field.setSelectionRange(start,end)
   }
  }
  img.src=s.art+'.jpg'
 }
}
if(!textOnly)checkArtwork()
