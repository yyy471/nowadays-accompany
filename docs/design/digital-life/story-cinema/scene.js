// 仅使用样片中的公开事实。每段变化同时投影到摘要与详情。
const moments={
 tide:{
  self:'手持一封湿信',role:'守灯人',
  actions:['挡住你的视线','掌心留着碎玻璃','提醒你听钟声','望向廊桥尽头'],
  events:['沉城的街灯接连亮起','沉城的街灯接连亮起','水下传来钟声','旧渡船靠岸'],
  news:'风暴已退，沉城一带重新露出水面。',atmosphere:'风暴刚过，教堂尖顶露出水面。', clue:'信封没有邮戳，只画着一盏灯。'
 },
 sky:{
  self:'拿着旧车票',role:'环线乘务员',
  actions:['指向车票背面','看着票上的字迹','解释票上的年份','随车穿过云层'],
  events:['列车驶出云层','票面浮现字迹','车票指向初访那年','窗外传来蝉鸣'],
  news:'浮岛环线正穿越云海。',atmosphere:'正午阳光照进空车厢。',clue:'行李架上的皮箱和我小时候用过的那只一样。'
 },
 eclipse:{
  self:'在天台看底片',role:'观测社成员',
  actions:['叫住了你','还在检查相机','邀请你去暗房','站在天台门口'],
  events:['照片里有两个月亮','快门再次响起','原始底片仍在','楼道的灯逐层亮起'],
  news:'日食结束，操场上的人群渐渐安静。',atmosphere:'太阳已经复原，操场渐渐安静。',clue:'另一个月亮只在照片里出现。'
 }
}
let textOnly=location.hash==='#text', folded=false
const missing=new Set(['eclipse'])
const illustrated=s=>!textOnly&&!missing.has(s.art)
function visualSwitch(){
 const label=textOnly?'显示插画':'无图预览'
 return '<button data-act="art" title="'+label+'" aria-label="'+label+'">'+icon('image')+'<span>'+label+'</span></button>'
}
// 以同一套弧线、刻度、圆盘和曲线排出三种章节纹样，离线无需任何封面文件。
function ornament(s){
 const sea=s.art==='tide',sky=s.art==='sky'
 const seq=(n,fn)=>Array.from({length:n},(_,i)=>fn(i)).join('')
 const stars=seq(43,i=>{
   const x=(i*191+117)%720,y=34+(i*83+i*i*7)%270
   return '<circle cx="'+x+'" cy="'+y+'" r="'+(i%9===0?2:1)+'" fill="currentColor" opacity="'+(0.25+i%5*.12)+'"/>'
 })
 const ticks=seq(61,i=>'<path transform="rotate('+(i*3-90)+' 360 278)" d="M360 46v'+(i%10===0?16:5)+'"/>')
 const waves=seq(36,i=>{
  const a=sea?22:sky?55:8,b=sea?32:sky?70:15
  const line=seq(101,j=>{
   const x=j*7.2, y=278+i*3.2+a*Math.sin(x/94+i*.055)+b*Math.sin(x/53+(sky?3:0)-i*.034)+9*Math.cos(x/30+i*.055)
   return (j?'L':'M')+x.toFixed(1)+' '+y.toFixed(1)
  })
  return '<path d="'+line+(i?'':' L720 438 H0Z')+'" opacity="'+(1-i/40)+'"/>'
 })
 return '<svg class="ornament" viewBox="0 0 720 438" aria-hidden="true"><defs>'+
 '<linearGradient id="disc" x2="0" y2="1"><stop stop-color="var(--sun)"/><stop offset="1" stop-color="var(--haze)"/></linearGradient>'+
 '<linearGradient id="shore" x2="0" y2="1"><stop stop-color="var(--water)"/><stop offset="1" stop-color="var(--base)"/></linearGradient></defs>'+
 '<g stroke="none">'+stars+'</g><g opacity=".5">'+ticks+'<path d="M145 278a215 215 0 0 1 430 0 M195 278a165 165 0 0 1 330 0 M360 15v303 M40 222h640"/>'+
 '<ellipse cx="360" cy="214" rx="315" ry="76" transform="rotate(-19 360 214)"/></g>'+
 '<circle cx="360" cy="211" r="108" stroke="none" fill="url(#disc)"/>'+
 (sea?'':sky?'<circle cx="470" cy="111" r="30" fill="var(--sun)"/>':'<circle cx="375" cy="204" r="105" fill="var(--base)"/>')+
 '<path d="M360 14l4 13 13 4-13 4-4 13-4-13-13-4 13-4Z" fill="currentColor"/>'+
 '<g stroke="var(--foam)" stroke-width="1.15">'+waves.replace('/>',' fill="url(#shore)" fill-rule="nonzero"/>')+'</g></svg>'
}
function sceneInfo(s){
 const m=moments[s.art],i=s.beat||0
 const row=(a,k,heading,detail,sub='')=>btn(a,'<span><strong>'+esc(heading)+'</strong><span>'+esc(detail)+'</span>'+sub+'</span>'+icon('right'),k,'fact')
 return '<aside class="now" aria-label="人物与世界近况">'+
 row('world','pin',s.where,m.events[s.event||0])+
 row('cast','person',s.person+' · '+s.bond,m.actions[i],'<span class="self">我 · '+m.self+'</span>')+
 row('focus','target','当前目标',s.focus)+'</aside>'
}
function recap(s){
 const prev=s.history.slice(0,-1).slice(-2)
 return '<div class="recap"><div class="over">'+s.vol+'　/　'+s.ep+'</div><h1>'+s.scene+'</h1><div class="previous">'+prev.map(([n,line])=>'<p>'+(n?esc(n)+'　':'')+esc(line)+'</p>').join('')+'</div></div>'
}
function stage(s,read,input){
 const hasImage=illustrated(s)
 const head='<header><div class="context">'+btn('home','选厅','back')+'<i></i>'+s.title+(hasImage?'<small>'+s.ep+' · '+s.scene+'</small>':'')+'</div><nav>'+
 btn('layout',read?'剧场':'书页',read?'film':'book')+btn('brief',folded?'展开近况':'收起近况',folded?'open':'fold')+
 btn('history','回看','clock')+'<i></i>'+visualSwitch()+theme()+ib('more','更多操作','more')+'</nav></header>'
 const summary=folded?'':sceneInfo(s)
 const aside='<div class="stage-side">'+(hasImage?'':ornament(s))+summary+'</div>'
 const text=read?'<div class="textpane"><article tabindex="0"><h2>'+s.scene+'</h2>'+s.history.map(([who,line])=>'<p>'+(who?'<b>'+who+'</b>':'')+esc(line)+'</p>').join('')+'</article>'+input+'</div>':
 '<section class="live">'+(hasImage?'':recap(s))+'<div aria-live="polite"><div class="by">'+icon('star')+(last(s)[0]||'旁白')+'</div><div class="line" tabindex="0">'+esc(last(s)[1])+'</div></div>'+input+'</section>'
 if(!hasImage)return head+'<div class="typeset">'+aside+text+'</div>'
 if(!read)return art(s)+head+summary+text
 return head+'<div class="spread"><div class="still">'+art(s)+'</div>'+summary+text+'</div>'
}
