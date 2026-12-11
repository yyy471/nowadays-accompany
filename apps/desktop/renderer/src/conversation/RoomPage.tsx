import { useEffect, useRef, useState } from 'react';
import { api, apiBinary } from '../api';
import { appearanceAssetUrl, type RoleListItem } from '../types';
import { BustPicture, useFrameSize, portraitMetrics } from '../components/BustPortrait';
import { Button, Checkbox, ControlButton, Input, Modal, Textarea, UiThemeScope,useMotionPolicy } from '../ui';
import { TheaterLine, TheaterInputToggle } from './TheaterLine';
import { IconButton } from '../ui';
import { decodeStageFrame } from './stage-frame';
import { useSpriteMotion } from './sprite-motion';
import background from '../assets/themes/study/dialogue-day.webp';
import indoor from '../assets/scene-backgrounds/indoor.webp';
import street from '../assets/scene-backgrounds/street.webp';
import outdoor from '../assets/scene-backgrounds/outdoor.webp';
import cafe from '../assets/scene-backgrounds/cafe.webp';
import neutral from '../assets/scene-backgrounds/neutral.webp';
import './rooms.css';
const sceneCategories={indoor,street,outdoor,cafe,neutral};
type Place={roleId:string;assetId?:string;category:keyof typeof sceneCategories};

type Seat = {roleId:string; name:string; present:boolean; available:boolean; homeAssetId?:string|null; assetId:string|null};
type Turn = {turnId:string; revision:number; addressedTo?:string[]; speakerRoleId:string|null; name:string; content:string; seatSnapshot?:Seat; before?:{background?:Place|null}; scene?:{assetId:string;layer:'background'|'full_scene'}|null; assetId:string|null;
  kind:'role'|'user'|'narrator'; status:string; segments:{segmentId:string;text:string;kind?:string;otherSpeaker?:string;spriteMotion?:import('../types').SpriteMotion;assetId?:string;homeAssetId?:string;background?:Place}[]; sealed:boolean; deleted?:boolean};
type Index = {roomId:string; name:string};
type Snapshot = Index & {version:number; seats:Seat[]; turns:Turn[]; used:number; pending:string|null; presented:string|null; waitReason:string|null};
const roomsPath='/v1/rooms';
import {readPreference as pref,savePreference as savePref} from './dialogue-preference';
function errorText(e:unknown){return e instanceof Error?e.message:'房间请求失败';}

export function RoomPage({roles,onBack}:{roles:RoleListItem[];onBack:()=>void}){
  const [list,setList]=useState<Index[]>([]), [selected,setSelected]=useState('');
  const [name,setName]=useState(''), [members,setMembers]=useState<string[]>([]);
  const [error,setError]=useState(''),[creating,setCreating]=useState(false);
  useEffect(()=>{
    if(selected)return;
    const c=new AbortController();
    void api<{items:Index[]}>(roomsPath,{signal:c.signal}).then(r=>setList(r.items)).catch(e=>{if(!c.signal.aborted)setError(errorText(e));});
    return ()=>c.abort();
  },[selected]);
  async function create(){
    if(creating)return; setCreating(true);setError('');
    try {
      const room=await api<Snapshot>(roomsPath,{method:'POST',body:{name,roleIds:members}});
      setSelected(room.roomId);setName('');setMembers([]);
    } catch(e){setError(errorText(e));}finally{setCreating(false);}
  }
  return <UiThemeScope theme="xiacheng" className="dialogue-host">
    {selected?<RoomSession key={selected} id={selected} roles={roles} onBack={()=>setSelected('')}/>:<section className="room-library">
      <header><ControlButton onClick={onBack}>返回单人对话</ControlButton><h2>群聊房间</h2></header>
      {list.map(room=><Button key={room.roomId} onClick={()=>setSelected(room.roomId)}>{room.name}</Button>)}
      <form onSubmit={e=>{e.preventDefault();void create();}}>
        <h3>新建房间</h3><Input aria-label="房间名称" placeholder="房间名称" maxLength={100} value={name} onChange={e=>setName(e.target.value)}/>
        <fieldset><legend>选择成员</legend>{roles.filter(r=>r.status==='ready').map(r=><label key={r.roleId}><Checkbox checked={members.includes(r.roleId)}
          onChange={e=>setMembers(ids=>e.target.checked?[...ids,r.roleId]:ids.filter(id=>id!==r.roleId))}/>{r.displayName}</label>)}</fieldset>
        <Button type="submit" disabled={!name.trim()||!members.length||creating}>创建房间</Button>
      </form>{error&&<p role="alert">{error}</p>}
    </section>}
  </UiThemeScope>;
}

function RoomSession({id,onBack,roles}:{id:string;onBack:()=>void;roles:RoleListItem[]}){
  const motion=useMotionPolicy();
  const [membersOpen,setMembersOpen]=useState(false);
  const [panel,setPanel]=useState<'settings'|'turn'|null>(null);
  const [inputOpen,setInputOpen]=useState(false);
  const inputRef=useRef<HTMLTextAreaElement>(null);
  const path=roomsPath+'/'+encodeURIComponent(id);
  const [room,setRoom]=useState<Snapshot|null>(null),[error,setError]=useState('');
  const [avg,setAvg]=useState(()=>pref('avg')),[history,setHistory]=useState(false);
  const [draft,setDraft]=useState(''),[sending,setSending]=useState(false),[voice,setVoice]=useState(()=>pref('voice'));
  const client=useRef(crypto.randomUUID()),submission=useRef<{text:string;key:string}|null>(null);
  const [imageMenu,setImageMenu]=useState(false),[expanded,setExpanded]=useState(false),[drawing,setDrawing]=useState(false);
  const [sceneOptions,setSceneOptions]=useState<{layers:('background'|'full_scene')[];reason?:string}|null>(null);
  const autoScene=useRef(''),autoSceneEnabled=pref('scene');
  const [frame,size]=useFrameSize<HTMLDivElement>();
  const leadPortrait = useRef<HTMLButtonElement>(null);
  const restored = useRef<string | null>(null);
  const [readyImages,setReadyImages]=useState<Set<string>>(new Set());
  const [frameKey,setFrameKey]=useState(''), [read,setRead]=useState({key:'',index:0,chars:0});
  const ack=useRef(''),[retry,setRetry]=useState(0);
  const spoken=useRef('');
  const audio=useRef<{player:HTMLAudioElement;url:string}|null>(null);
  const current=room?.turns.at(-1);
  const newest=room?.turns.filter(t=>!t.deleted).reverse();
  const display=!current?.deleted&&current?.status==='completed'?current:newest?.find(t=>t.status==='completed');
  const key=display?display.turnId+'/'+display.revision:'';
  const live=current===display && !!key && room?.presented!==key;
  const index=live ? (key===read.key?read.index:0) : Math.max(0,(display?.segments.length??1)-1);
  const chars=key===read.key?read.chars:0;
  const segment=display?.segments[index];
  const lineSpeaker = segment?.kind === 'narration' || display?.kind === 'narrator'
    ? undefined : segment?.otherSpeaker ?? display?.name;
  const charsTotal=segment?Array.from(segment.text).length:0;
  const seats=room?.seats.filter(s=>s.present)??[];
  const lead=display?.speakerRoleId;
  const previous=newest?.find(t=>t.speakerRoleId&&t.speakerRoleId!==lead&&t.status==='completed')?.speakerRoleId;
  const recipients = display?.addressedTo?.filter(id => seats.some(s => s.roleId === id && s.available)) ?? [];
  const focused=[lead,...recipients,previous,...seats.map(s=>s.roleId)].filter((v,i,a)=>v&&a.indexOf(v)===i&&seats.some(s=>s.roleId===v));
  const visible=seats.length>3||size.width<=720?seats.filter(s=>focused.slice(0,2).includes(s.roleId)):seats;
  function imageFor(s:Seat){
    const segmentAsset=s.roleId===lead?(segment?.assetId??display?.seatSnapshot?.assetId):null;
    const asset=segmentAsset??newest?.find(t=>t.status==='completed'&&t.speakerRoleId===s.roleId)?.assetId??s.assetId;
    return asset?appearanceAssetUrl(s.roleId,asset):null;
  }
  function homeFor(s:Seat){
    const asset=s.roleId===lead?(segment?.homeAssetId??display?.seatSnapshot?.homeAssetId):s.homeAssetId;
    return asset?appearanceAssetUrl(s.roleId,asset):null;
  }
  const sources=visible.flatMap(s=>[imageFor(s),homeFor(s)]).filter((v):v is string=>!!v);
  const sceneUrl=display?.scene?path+'/images/'+encodeURIComponent(display.scene.assetId):null;
  const place=segment?.background??display?.before?.background;
  const placeUrl=place?.assetId?'/v1/roles/'+encodeURIComponent(place.roleId)+'/worldbook-images/'+encodeURIComponent(place.assetId):null;
  const backdrop=placeUrl&&readyImages.has(placeUrl)?placeUrl:place?sceneCategories[place.category]:background;
  if(placeUrl)sources.push(placeUrl);
  if(sceneUrl)sources.push(sceneUrl);
  const visibleScene=sceneUrl&&readyImages.has(sceneUrl)?sceneUrl:null;
  const fullScene=!!visibleScene&&display?.scene?.layer==='full_scene';
  const paused=panel!==null||history||membersOpen||imageMenu||expanded||drawing;
  useEffect(()=>{
    if(!autoSceneEnabled||!live||!display||display.kind!=='role'||display.scene||autoScene.current===key)return;
    autoScene.current=key;let active=true;setDrawing(true);
    void api<{layers:string[]}>(path+'/turns/'+display.turnId+'/scene-options?revision='+display.revision).then(async options=>{
      if(!active||!options.layers.length)return;
      await command('scene',{turnId:display.turnId,revision:display.revision,layer:options.layers[0]});
    }).catch(e=>{if(active)setError(errorText(e));}).finally(()=>{if(active)setDrawing(false);});
    return ()=>{active=false;setDrawing(false);};
  },[key,path,autoSceneEnabled]);
  const signature=JSON.stringify(sources);
  const visualKey=key+'/'+index+'/'+signature;
  const poseUrl = lead && segment?.assetId ? appearanceAssetUrl(lead, segment.assetId) : null;
  useSpriteMotion({
    host: leadPortrait, actor: lead ?? '', segmentId: segment?.segmentId,
    sprite: poseUrl && readyImages.has(poseUrl) ? segment?.assetId : null,
    motion: segment?.spriteMotion, ready: frameKey === visualKey,
    live: current === display && !paused && !fullScene && !segment?.otherSpeaker &&
      display?.kind === 'role' && segment?.segmentId !== restored.current,
  });
  useEffect(()=>{
    if(!imageMenu||!display)return;
    let active=true;setSceneOptions(null);
    void api<{layers:('background'|'full_scene')[];reason?:string}>(path+'/turns/'+display.turnId+'/scene-options?revision='+display.revision)
      .then(o=>{if(active)setSceneOptions(o);}).catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[imageMenu,key,path]);
  useEffect(()=>{
    if(!expanded)return;
    const esc=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setExpanded(false);}};
    window.addEventListener('keydown',esc,true);return ()=>window.removeEventListener('keydown',esc,true);
  },[expanded]);
  useEffect(()=>{
    let live=true;
    const stream=new EventSource(path+'/events');
    function accept(snapshot:Snapshot){
      if (!live) return;
      if (restored.current === null) {
        const last = snapshot.turns.at(-1);
        const shown = last && snapshot.presented === last.turnId + '/' + last.revision;
        restored.current = (shown ? last.segments.at(-1) : last?.segments[0])?.segmentId ?? '';
      }
      setRoom(r=>!r||snapshot.version>=r.version?snapshot:r);
    }
    stream.addEventListener('snapshot',e=>{accept(JSON.parse((e as MessageEvent).data));setError('');});
    stream.onerror=()=>{if(live)setError('正在重新连接房间…');};
    void api<Snapshot>(path).then(accept).catch(e=>{if(live)setError(errorText(e));});
    return ()=>{live=false;stream.close();};
  },[path]);
  useEffect(()=>{
    let active=true;
    const urls=JSON.parse(signature) as string[];
    void Promise.all(urls.map(async url=>{
      const portrait=url.includes('/appearance/assets/');
      const ready=Promise.all([decodeStageFrame(url,200),portrait?portraitMetrics(url).catch(()=>null):null]).then(([ok])=>ok);
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{return {url,ok:await Promise.race([ready,new Promise<boolean>(r=>{timer=setTimeout(()=>r(false),200);})])};}
      finally{clearTimeout(timer);}
    })).then(results=>{
      if(active){setReadyImages(new Set(results.filter(r=>r.ok).map(r=>r.url)));setFrameKey(visualKey);}
    });
    return ()=>{active=false;};
  },[visualKey]);
  useEffect(()=>{
    if(paused||!live||!segment||frameKey!==visualKey||chars>=charsTotal)return;
    const timer=setTimeout(()=>setRead({key,index,chars:motion.reduced?charsTotal:Math.min(chars+2,charsTotal)}),28);
    return ()=>clearTimeout(timer);
  },[paused,live,segment?.segmentId,frameKey,visualKey,index,chars,charsTotal,motion.reduced]);
  useEffect(()=>{
    if(!live||paused||frameKey!==visualKey||!display||!segment||index!==display.segments.length-1||chars<charsTotal||ack.current===key)return;
    ack.current=key;
    let active=true;
    void api(path+'/presented',{method:'POST',body:{turnId:display.turnId,revision:display.revision,segmentId:segment.segmentId}})
      .catch(e=>{if(ack.current===key)ack.current='';if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[live,paused,frameKey,visualKey,segment?.segmentId,index,chars,charsTotal,path,retry]);
  useEffect(()=>{
    if(!voice||paused||!live||frameKey!==visualKey||!display?.speakerRoleId||!segment||segment.otherSpeaker||segment.kind==='narration'||spoken.current===segment.segmentId)return;
    const c=new AbortController();let candidate:HTMLAudioElement|null=null,url='';
    const timer=window.setTimeout(()=>{void apiBinary(path+'/speech',{method:'POST',signal:c.signal,body:{turnId:display.turnId,revision:display.revision,segmentId:segment.segmentId}})
      .then(async blob=>{
        if(c.signal.aborted)return;
        url=URL.createObjectURL(blob);candidate=new Audio(url);
        const player=candidate;
        player.onplaying=()=>{if(audio.current?.player===player)return;if(c.signal.aborted){player.pause();return;}
          if(audio.current){audio.current.player.pause();URL.revokeObjectURL(audio.current.url);}
          spoken.current=segment.segmentId;audio.current={player,url};};
        await player.play();
      }).catch(()=>{/* 语音不可用时仍可阅读。 */});},220);
    return ()=>{window.clearTimeout(timer);c.abort();if(candidate&&candidate!==audio.current?.player){candidate.pause();URL.revokeObjectURL(url);}};
  },[voice,paused,frameKey,visualKey,segment?.segmentId,path]);
  useEffect(()=>()=>{if(audio.current){audio.current.player.pause();URL.revokeObjectURL(audio.current.url);audio.current=null;}},[path,voice]);
  async function command(route:string,body:unknown){
    const snap=await api<Snapshot>(path+'/'+route,{method:'POST',body});
    setRoom(r=>!r||snap.version>=r.version?snap:r);setError('');
  }
  function action(route:string,body:unknown){void command(route,body).catch(e=>setError(errorText(e)));}
  function nominate(roleId:string){action('nominate',{roleId,idempotencyKey:crypto.randomUUID(),basedOnTurnId:current?.turnId??null,basedOnRevision:current?.revision??null});}
  function advance(){
    if(!live||paused||frameKey!==visualKey||!display)return;
    if(chars<charsTotal)setRead({key,index,chars:charsTotal});
    else if(index<display.segments.length-1)setRead({key,index:index+1,chars:0});
    else setRetry(n=>n+1);
  }
  async function send(){
    const text=draft.trim();if(!text||sending)return;
    if(submission.current?.text!==text)submission.current={text,key:crypto.randomUUID()};
    setSending(true);
    try{await command('messages',{submissionId:submission.current.key,text});setDraft(d=>d.trim()===text?'':d);setInputOpen(false);submission.current=null;}
    catch(e){setError(errorText(e));}finally{setSending(false);}
  }
  const visibleText=frameKey!==visualKey?'':live?Array.from(segment?.text??'').slice(0,chars).join(''):display?.content;
  const seatStrip=<div className="room-seats" aria-label="在场席签">{seats.map(s=><ControlButton key={s.roleId} data-no-advance disabled={!s.available}
    data-speaking={s.roleId===lead || undefined} aria-pressed={room?.pending===s.roleId} onClick={()=>nominate(s.roleId)}>{s.name}</ControlButton>)}</div>;
  const changeLayout=()=>{savePref('avg',!avg);setAvg(!avg);setPanel(null);};
  const toggleVoice=()=>{savePref('voice',!voice);setVoice(!voice);};
  const turnTools=<>
    {current?.kind==='role'&&current.status==='completed'&&!current.deleted&&<ControlButton onClick={()=>{setPanel(null);setImageMenu(true);}}>过场图</ControlButton>}
    {visibleScene&&<ControlButton onClick={()=>{setPanel(null);setExpanded(true);}}>欣赏画面</ControlButton>}
    {current&&!current.sealed&&!current.deleted&&current.status!=='generating'&&<>
      {current.speakerRoleId&&<ControlButton onClick={()=>{setPanel(null);action('regenerate',{idempotencyKey:crypto.randomUUID(),turnId:current.turnId,revision:current.revision});}}>重演</ControlButton>}
      <ControlButton onClick={()=>{setPanel(null);action('retract',{idempotencyKey:crypto.randomUUID(),turnId:current.turnId,revision:current.revision});}}>撤回</ControlButton></>}
  </>;
  return <div className="room-session" data-layout={avg?'avg':'split'} ref={frame}>
    <header className="room-toolbar" inert={expanded}>
      {avg ? <>
        <div className="theater-strip"><IconButton icon="chev-left" label="返回房间列表" onClick={onBack}/><strong>{room?.name}</strong></div>
        {seatStrip}
        <div className="theater-strip">
          <IconButton icon="history" label="回看" onClick={()=>setHistory(true)}/>
          <IconButton icon="tune" label="演出设置" onClick={()=>setPanel('settings')}/>
        </div>
      </> : <>
        <ControlButton onClick={onBack}>返回房间列表</ControlButton><strong>{room?.name}</strong>
        <ControlButton onClick={changeLayout}>传统 AVG 剧场</ControlButton>
        {turnTools}
        <ControlButton onClick={()=>setMembersOpen(true)}>在场成员</ControlButton>
        <ControlButton onClick={()=>setHistory(true)}>回看</ControlButton>
        <ControlButton aria-pressed={voice} onClick={toggleVoice}>语音</ControlButton>
      </>}
    </header>
    <section className="room-stage" aria-label="房间舞台" inert={expanded} style={{backgroundImage:'url('+(visibleScene||backdrop)+')'}}>
      <button type="button" className="room-stage-advance" aria-label="从舞台推进对白" onClick={advance}/>
      {!fullScene&&visible.map(s=>{const target=imageFor(s);const url=target&&readyImages.has(target)?target:homeFor(s);return <button type="button" key={s.roleId} className="room-portrait" data-no-advance
        ref={s.roleId === lead ? leadPortrait : undefined}
        data-speaker={s.roleId===lead} aria-label={'点名'+s.name} disabled={!s.available} onClick={()=>nominate(s.roleId)}>
        {url&&readyImages.has(url)&&<BustPicture src={url} mode={avg?"theater":"bust"} className="room-bust"/>}<span className="room-face-target" aria-hidden="true"/><span>{s.name}</span></button>;})}
    </section>
    <section className="room-dialogue" inert={expanded} aria-label="房间对白">
      {!avg && seatStrip}
      {!avg&&<div className="room-log">{room?.turns.filter(t=>!t.deleted&&t!==display&&t.status==='completed').slice(-30).map(t=><p key={t.turnId}>
        {t.speakerRoleId&&t.assetId&&<img src={appearanceAssetUrl(t.speakerRoleId,t.assetId)} alt="" width={32} height={32}/>}
        {t.speakerRoleId&&seats.some(s=>s.roleId===t.speakerRoleId&&s.available)?<ControlButton data-no-advance onClick={()=>nominate(t.speakerRoleId!)}>{t.name}</ControlButton>:<strong>{t.name}</strong>}　{t.content}</p>)}</div>}
      <button type="button" className="room-line" onClick={advance} aria-label="推进当前对白">{avg ? <TheaterLine speaker={lineSpeaker}
        text={segment?.text??''} visible={frameKey!==visualKey?'':live?(visibleText??''):(segment?.text??'')} next={live&&index<(display?.segments.length??0)-1}/>
        : <><strong>{live ? lineSpeaker ?? '旁白' : display?.name}</strong><span>{visibleText}</span></>}</button>
      {avg && display===current && current?.status==='completed' && !current.deleted && (visibleScene || !current.sealed || current.kind==='role') && <button className="theater-turn-tools" type="button" onClick={()=>setPanel('turn')}>本句操作</button>}
      {current?.status==='generating'&&<small role="status">{current.name} 正在发言…</small>}
      {room?.waitReason==='TOOL_BACKGROUND'&&<small role="status">工具正在后台处理，结果返回后将继续本棒。</small>}
      {room?.waitReason==='ROLE_BUSY'&&<small role="status">正在等待角色空闲，可改点其他成员。</small>}
      {current?.status==='failed'&&<small role="status">角色生成失败，请检查模型后继续。</small>}
      {avg&&<TheaterInputToggle open={inputOpen} draft={draft} onToggle={()=>{
        setInputOpen(!inputOpen);
        if(!inputOpen)requestAnimationFrame(()=>inputRef.current?.focus());
      }}/>}
      <form hidden={avg&&!inputOpen} onSubmit={e=>{e.preventDefault();void send();}}>
        <Textarea ref={inputRef} aria-label="房间消息" value={draft} onChange={e=>{setDraft(e.target.value);
          void api(path+'/input-state',{method:'POST',body:{clientId:client.current,active:!!e.target.value}}).catch(()=>{});}}/>
        <Button type="submit" disabled={!draft.trim()||sending}>发送</Button>
        </form>
      {room&&!live&&current?.status!=='generating'&&<ControlButton onClick={()=>action('continue',{idempotencyKey:crypto.randomUUID()})}>继续互动</ControlButton>}{error&&<p role="alert">{error}</p>}
    </section>
    {expanded&&visibleScene&&<button autoFocus type="button" className="room-expanded" aria-label="返回当前对白" onClick={()=>setExpanded(false)}><img src={visibleScene} alt="过场图"/></button>}
    <Modal open={panel==='settings'} title="演出设置" onClose={()=>setPanel(null)}>
      <ControlButton onClick={changeLayout}>书页对白</ControlButton>
      <ControlButton aria-pressed={voice} onClick={toggleVoice}>语音</ControlButton>
      <ControlButton onClick={()=>{setPanel(null);setMembersOpen(true);}}>在场成员</ControlButton>
    </Modal>
    <Modal open={panel==='turn'} title="本句操作" onClose={()=>setPanel(null)}>{turnTools}</Modal>
    <Modal open={membersOpen} title="在场成员" onClose={()=>setMembersOpen(false)}>
      {roles.filter(r=>r.status==='ready').map(r=><label key={r.roleId}><Checkbox checked={seats.some(s=>s.roleId===r.roleId)}
        onChange={e=>action('presence',{idempotencyKey:crypto.randomUUID(),roleId:r.roleId,present:e.target.checked})}/>{r.displayName}</label>)}
      {current&&!current.sealed&&current.status!=='generating'&&<Button onClick={()=>{action('end',{idempotencyKey:crypto.randomUUID()});setMembersOpen(false);}}>结束本场并封存</Button>}
    </Modal>
    <Modal open={imageMenu} title="房间过场图" onClose={()=>setImageMenu(false)}>
      {sceneOptions?.reason&&<p>{sceneOptions.reason}</p>}
      {sceneOptions?.layers.map(layer=><Button key={layer} disabled={drawing} onClick={async()=>{
        if(!display)return;
        setDrawing(true);
        try{await command('scene',{turnId:display.turnId,revision:display.revision,layer});setImageMenu(false);}
        catch(e){setError(errorText(e));}finally{setDrawing(false);}
      }}>{layer==='background'?'只换背景':'人物与背景'}</Button>)}
    </Modal>
    <Modal open={history} title="房间回看" onClose={()=>setHistory(false)}>{room?.turns.filter(t=>!t.deleted&&t.status==='completed').map(t=><p key={t.turnId}><b>{t.name}</b>　{t.content}</p>)}</Modal>
  </div>;
}
