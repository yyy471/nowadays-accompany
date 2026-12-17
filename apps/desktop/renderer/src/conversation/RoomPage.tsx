import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { segmentSpeechKey } from './segment-voice-key';
import { AUTO_DEBOUNCE_MS } from './segment-voice-player';
import { createTypingState } from './typing-state';
import { openEventStream } from './event-stream';
import { api, apiBinary } from '../api';
import { appearanceAssetUrl, type RoleListItem } from '../types';
import { BustPicture, useFrameSize, portraitMetrics } from '../components/BustPortrait';
import { Button, Checkbox, ControlButton, Field, Icon, IconButton, Input, ListDetailLayout, Modal, Switch, Textarea, UiThemeScope, useMotionPolicy } from '../ui';
import { useRoleFaces } from '../components/use-role-faces';
import { TheaterLine, TheaterReply } from './TheaterLine';
import { decodeStageFrame } from './stage-frame';
import { useSpriteMotion } from './sprite-motion';
import { AsyncBoundary, Disclosure, DropdownMenu, Select } from '../ui';
import { useStudyAmbience } from './StudyAmbience';
import { useThemePreset } from '../ui/presets';
import { sendOnEnter } from './composer-keys';
import type { Resource } from '../components/config/settings-shared';
import { SavedModelField } from '../components/model/SavedModelField';
import nightBackground from '../assets/themes/study/dialogue-night.webp';
import dayBackground from '../assets/themes/study/dialogue-day.webp';
import indoor from '../assets/scene-backgrounds/indoor.webp';
import street from '../assets/scene-backgrounds/street.webp';
import outdoor from '../assets/scene-backgrounds/outdoor.webp';
import cafe from '../assets/scene-backgrounds/cafe.webp';
import neutral from '../assets/scene-backgrounds/neutral.webp';
import './rooms.css';
const sceneCategories={indoor,street,outdoor,cafe,neutral};
import { roomHistoryLine, roomPerformance } from './room-performance';
import { RoomStageDialog, StagePolicyField } from './RoomStageSettings';
import { stagePolicies, type StageEvidencePolicy } from './room-stage-policy';
import { createRoomSync, mergeMetadata, type Index, type RoomName, type Page, type Seat, type Snapshot } from './room-sync';
const roomsPath='/v1/rooms';
import {readPreference as pref,savePreference as savePref} from './dialogue-preference';
function errorText(e:unknown){return e instanceof Error?e.message:'房间请求失败';}

function RoomMembers({ roles, checked, onChange }: {
  roles: RoleListItem[];
  checked: (id: string) => boolean;
  onChange: (id: string, selected: boolean) => void;
}) {
  const available = roles.filter(role => role.status === 'ready');
  const faces = useRoleFaces(available.map(role => role.roleId), true);
  if (!available.length) return <p>还没有可以加入房间的角色。</p>;
  return <div className="room-members">{available.map(role => {
    const face = faces[role.roleId];
    return <label key={role.roleId}>
      {face ? <BustPicture className="room-member-face" src={face.url} mode="head"/>
        : <span className="room-member-face" aria-hidden="true"><Icon name="person" size={18}/></span>}
      <span>{role.displayName}</span>
      <Checkbox checked={checked(role.roleId)} onChange={event => onChange(role.roleId, event.target.checked)}/>
    </label>;
  })}</div>;
}

function useRoomBackground() {
  return useThemePreset().preset === 'nightwave' ? nightBackground : dayBackground;
}

function RenameRoom({ room, close, onSaved }: { room: Index; close: () => void; onSaved: (room: RoomName) => void }) {
  const [name, setName] = useState(room.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Modal open title="重命名房间" onClose={() => { if (!busy) close(); }}>
    <form className="room-options room-modal-content" onSubmit={event => {
      event.preventDefault();
      if (busy || !name.trim()) return;
      setBusy(true);
      void api<RoomName>(roomsPath + '/' + encodeURIComponent(room.roomId) + '/rename', { method: 'POST', body: { name: name.trim() } })
        .then(saved => { onSaved(saved); close(); })
        .catch(reason => { setError(errorText(reason)); setBusy(false); });
    }}>
      <Field label="新房间名称"><Input autoFocus value={name} disabled={busy} maxLength={100} onChange={event => setName(event.target.value)}/></Field>
      {error && <p role="alert">{error}</p>}
      <Button type="submit" variant="primary" busy={busy} disabled={!name.trim() || name.trim() === room.name}>保存名称</Button>
    </form>
  </Modal>;
}

function DirectorFields({ service, setService, model, setModel, disabled }: {
  service: string; setService: (id: string) => void; model: string; setModel: (name: string) => void; disabled: boolean;
}) {
  const [models, setModels] = useState<Resource[]>([]);
  const [modelError, setModelError] = useState('');
  useEffect(() => {
    const request = new AbortController();
    setModelError('');
    void api<{ items: Resource[] }>('/v1/resources', { signal: request.signal })
      .then(result => { if (!request.signal.aborted) setModels(result.items.filter(item => item.kind === 'model' && item.enabled)); })
      .catch(reason => { if (!request.signal.aborted) setModelError(errorText(reason)); });
    return () => request.abort();
  }, []);
  return <>
    {modelError && <p role="alert">{modelError}</p>}
    <Field label="导演模型服务"><Select value={service} disabled={disabled} onChange={event => {
      const id = event.target.value;
      const name = models.find(item => item.resourceId === id)?.config.modelName;
      setService(id);
      setModel(typeof name === 'string' ? name : '');
    }}>
      <option value="">自动选择</option>
      {service && !models.some(item => item.resourceId === service) && <option value={service}>当前服务（未列出）</option>}
      {models.map(item => <option value={item.resourceId} key={item.resourceId}>{item.name}</option>)}
    </Select></Field>
    {service && <SavedModelField label="导演模型" resourceId={service} value={model} onChange={setModel} maxLength={160} disabled={disabled}/>}
  </>;
}

function ChangeDirector({ room, close, onSaved }: { room: Index; close: () => void; onSaved: (room: Index) => void }) {
  const [service, setService] = useState(room.directorResourceId ?? '');
  const [model, setModel] = useState(room.directorModelName ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Modal open title="导演模型" onClose={() => { if (!busy) close(); }}>
    <form className="room-options room-modal-content" onSubmit={event => {
      event.preventDefault();
      if (busy || (service && !model.trim())) return;
      setBusy(true);
      const directorModelBinding = service ? { resourceId: service, modelName: model.trim() } : null;
      void api<Index>(roomsPath + '/' + encodeURIComponent(room.roomId) + '/director', { method: 'POST', body: { directorModelBinding, metadataRevision: room.metadataRevision } })
        .then(saved => { onSaved(saved); close(); })
        .catch(reason => { setError(errorText(reason)); setBusy(false); });
    }}>
      <DirectorFields service={service} setService={setService} model={model} setModel={setModel} disabled={busy}/>
      {!room.directorResourceId && room.directorModelName && <p role="alert">原导演服务已失效。请选择新服务，或保存自动选择以解除绑定。</p>}
      {!service && <p>按角色编号依次检查在场且可用的成员，使用第一个可用的对话模型。没有可用模型时按本地规则轮转。</p>}
      {error && <p role="alert">{error}</p>}
      <Button type="submit" variant="primary" busy={busy} disabled={!!service && !model.trim()}>保存导演设置</Button>
    </form>
  </Modal>;
}

function RoomHistory({ path, room }: { path: string; room: Snapshot }) {
  const [pages, setPages] = useState<Page[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const before = pages.length ? pages[0]!.nextBefore : room.nextBefore;
  async function older() {
    if (!before || busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const page = await api<Page>(path + '/history?before=' + before, { signal: controller.signal });
      if (!controller.signal.aborted) setPages(items => [page, ...items]);
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorText(reason));
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  const turns = [...pages.flatMap(page => page.turns), ...room.turns].filter(roomHistoryLine);
  return <div className="room-history room-modal-content">
    {before && <Button size="sm" busy={busy} onClick={() => void older()}>加载更早的对白</Button>}
    {error && <p role="alert">{error}</p>}
    {turns.length ? turns.map(turn =>
      <article key={turn.turnId}><strong>{turn.name}{turn.status === 'interrupted' && '（已中断）'}</strong><p>{turn.content}</p></article>) : <p>还没有可以回看的对白。</p>}
  </div>;
}

export function RoomPage({roles,onBack}:{roles:RoleListItem[];onBack:()=>void}){
  const background = useRoomBackground();
  const [list,setList]=useState<Index[]>([]), [selected,setSelected]=useState('');
  const [renaming, setRenaming] = useState<Index | null>(null);
  const [changingDirector, setChangingDirector] = useState<Index | null>(null);
  const [stageRoom, setStageRoom] = useState<Index | null>(null);
  const [policy, setPolicy] = useState<StageEvidencePolicy>('isolated');
  const [repairing, setRepairing] = useState('');
  const [listError, setListError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [advanced, setAdvanced] = useState(false);
  const [service, setService] = useState('');
  const [model, setModel] = useState('');
  const [name,setName]=useState(''), [members,setMembers]=useState<string[]>([]);
  const [error,setError]=useState(''),[creating,setCreating]=useState(false);
  useEffect(() => {
    if (selected) return;
    const c = new AbortController();
    setListError('');
    setLoading(true);
    void api<{items: Index[]}>(roomsPath, { signal: c.signal })
      .then(result => { if (!c.signal.aborted) setList(result.items); })
      .catch(reason => { if (!c.signal.aborted) setListError(errorText(reason)); })
      .finally(() => { if (!c.signal.aborted) setLoading(false); });
    return () => c.abort();
  }, [selected, retry]);
  async function enter(room: Index) {
    if (!room.unavailable) return setSelected(room.roomId);
    setRepairing(room.roomId);
    setListError('');
    try {
      await api(roomsPath + '/' + encodeURIComponent(room.roomId) + '/retry', { method: 'POST' });
      setSelected(room.roomId);
    } catch (reason) { setListError(errorText(reason)); }
    finally { setRepairing(''); }
  }
  async function create(){
    if(creating || (service && !model.trim()))return; setCreating(true);setError('');
    try {
      const room=await api<Snapshot>(roomsPath,{method:'POST',body:{name,roleIds:members,stageEvidencePolicy:policy,
        ...(service ? { directorModelBinding: { resourceId: service, modelName: model.trim() } } : {})}});
      setSelected(room.roomId);setName('');setMembers([]);setAdvanced(false);setService('');setModel('');
      setPolicy('isolated');
    } catch(e){setError(errorText(e));}finally{setCreating(false);}
  }
  return <UiThemeScope theme="xiacheng" className="dialogue-host">
    {selected?<RoomSession key={selected} id={selected} roles={roles} onBack={()=>{setLoading(true);setList([]);setSelected('');}}/>:<section className="room-library">
      <header><Button icon="chev-left" size="sm" variant="ghost" onClick={onBack}>返回单人对话</Button></header>
      <ListDetailLayout className="room-directory" listTitle="群聊房间"
        list={open => <div className="room-list">
          <div className="room-create-link"><Button icon="plus" onClick={event => open(event.currentTarget)}>新建房间</Button></div>
          <AsyncBoundary hasData={!!list.length} loading={loading} loadingText="正在读取群聊房间…" error={listError}
            onRetry={() => setRetry(value => value + 1)}
            empty={<div className="room-list-empty">
              <img src={background} alt=""/>
              <p>还没有房间。选几位角色，一起聊聊吧。</p>
            </div>}>
            {list.map(room => <div className="room-list-row" key={room.roomId}>
              <Button variant="entry" icon="messages" busy={repairing === room.roomId} disabled={!!repairing} onClick={() => void enter(room)}><span className="room-name">{room.name}{room.unavailable && " · 无法读取，点击重试"}</span></Button>
              <DropdownMenu label="操作" triggerAriaLabel={room.name + '的房间操作'}
                items={[{ id: 'rename', label: '重命名', onSelect: () => setRenaming(room) },
                  { id: 'stage', label: '主线阶段证物策略', onSelect: () => setStageRoom(room) },
                  { id: 'director', label: '导演模型', onSelect: () => setChangingDirector(room) }]}/>
            </div>)}
          </AsyncBoundary>
        </div>}
        detail={{
          key: 'new-room', title: '新建房间',
          content: <form id="room-create" onSubmit={event => { event.preventDefault(); void create(); }}>
            <Field label="房间名称"><Input aria-label="房间名称" placeholder="给房间起个名字" maxLength={100}
              value={name} onChange={event => setName(event.target.value)}/></Field>
            <fieldset><legend>选择成员</legend>
              <RoomMembers roles={roles} checked={id => members.includes(id)}
                onChange={(id, selected) => setMembers(ids => selected ? [...ids, id] : ids.filter(item => item !== id))}/>
            </fieldset>
            <Disclosure title="高级选项" description={(service ? '导演模型 · ' + (model || '待填写') : '自动选择导演模型') +
              ' · ' + stagePolicies[policy].label} open={advanced} onOpenChange={setAdvanced}>
              {advanced && <div className="room-options">
                <DirectorFields service={service} setService={setService} model={model} setModel={setModel} disabled={creating}/>
                <StagePolicyField value={policy} change={setPolicy} disabled={creating}/>
              </div>}
            </Disclosure>
            {error && <p role="alert">{error}</p>}
          </form>,
          footer: <><span className="room-count" role="status">已选 {members.length} 位</span>
            <Button form="room-create" type="submit" icon="plus" variant="primary" busy={creating}
              disabled={!name.trim() || !members.length || (!!service && !model.trim())}>创建房间</Button></>
        }}/>
      {stageRoom && <RoomStageDialog roomId={stageRoom.roomId} name={stageRoom.name} close={() => setStageRoom(null)}/>}
      {changingDirector && <ChangeDirector room={changingDirector} close={() => setChangingDirector(null)}
        onSaved={saved => setList(items => items.map(item => mergeMetadata(item, saved)))}/>}
      {renaming && <RenameRoom room={renaming} close={() => setRenaming(null)} onSaved={saved =>
        setList(items => items.map(item => mergeMetadata(item, saved)))}/>}
    </section>}
  </UiThemeScope>;
}

function RoomSession({id,onBack,roles}:{id:string;onBack:()=>void;roles:RoleListItem[]}){
  const background = useRoomBackground();
  const [renaming, setRenaming] = useState(false);
  const motion=useMotionPolicy();
  const [membersOpen,setMembersOpen]=useState(false);
  const [panel,setPanel]=useState<'settings'|'turn'|'stage'|null>(null);
  const [inputOpen,setInputOpen]=useState(false);
  const inputRef=useRef<HTMLTextAreaElement>(null);
  const path=roomsPath+'/'+encodeURIComponent(id);
  const [room,setRoom]=useState<Snapshot|null>(null),[error,setError]=useState('');
  const sync = useRef<ReturnType<typeof createRoomSync> | null>(null);
  const [clientId] = useState(() => crypto.randomUUID());
  const [avg,setAvg]=useState(()=>pref('avg')),[history,setHistory]=useState(false);
  const [draft,setDraft]=useState(''),[sending,setSending]=useState(false),[voice,setVoice]=useState(()=>pref('voice'));
  const typing = useRef<ReturnType<typeof createTypingState> | null>(null);
  const composing = useRef<number | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const ambience = useStudyAmbience(!!room && !history, speaking);
  const [hidden, setHidden] = useState(() => document.hidden);
  function endComposition() {
    if (composing.current !== null) window.clearInterval(composing.current);
    composing.current = null;
  }
  function stopTyping() {
    endComposition();
    typing.current?.stop();
  }
  useEffect(() => {
    const update = (active: boolean) => api(path + '/input-state', { method: 'POST', body: { clientId, active } });
    const state = createTypingState({ update, clear: () => update(false) });
    typing.current = state;
    function visibility() {
      setHidden(document.hidden);
      if (document.hidden) stopTyping();
    }
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      endComposition();
      typing.current = null;
      void state.close();
    };
  }, [path]);
  const submission=useRef<{text:string;key:string}|null>(null);
  const [imageMenu,setImageMenu]=useState(false),[expanded,setExpanded]=useState(false);
  const [sceneOptions,setSceneOptions]=useState<{layers:('background'|'full_scene')[];reason?:string}|null>(null);
  const autoScene=useRef(''),autoSceneEnabled=pref('scene');
  const [frame,size]=useFrameSize<HTMLDivElement>();
  const leadPortrait = useRef<HTMLButtonElement>(null);
  const restored = useRef<string | null>(null);
  const [readyImages,setReadyImages]=useState<Set<string>>(new Set());
  const [frameKey,setFrameKey]=useState(''), [read,setRead]=useState({key:'',index:0,chars:0});
  const ack=useRef(''),[retry,setRetry]=useState(0);
  const spoken=useRef('');
  const audio=useRef<{player:HTMLAudioElement;turnId:string;revision:number;release():void}|null>(null);
  const { current, newest, display, key, live, index, chars, segment, charsTotal, progress, speech, scene } = roomPerformance(room, read);
  const imageJob = room?.imageJob;
  const drawing = imageJob?.status === 'queued' || imageJob?.status === 'generating';
  const lineSpeaker = segment?.kind === 'narration' || display?.kind === 'narrator'
    ? undefined : segment?.otherSpeaker ?? display?.name;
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
  const sceneUrl=scene?path+'/images/'+encodeURIComponent(scene.assetId):null;
  const place=segment?.background??display?.before?.background;
  const placeUrl=place?.assetId?'/v1/roles/'+encodeURIComponent(place.roleId)+'/worldbook-images/'+encodeURIComponent(place.assetId):null;
  const backdrop=placeUrl&&readyImages.has(placeUrl)?placeUrl:place?sceneCategories[place.category]:background;
  if(placeUrl)sources.push(placeUrl);
  const [readyScene, setReadyScene] = useState<string | null>(null);
  useEffect(() => {
    if (!sceneUrl) return;
    const controller = new AbortController();
    void decodeStageFrame(sceneUrl, 5000, controller.signal).then(ok => {
      if (ok && !controller.signal.aborted) setReadyScene(sceneUrl);
    });
    return () => controller.abort();
  }, [sceneUrl]);
  const visibleScene = sceneUrl === readyScene ? sceneUrl : null;
  const fullScene = !!visibleScene && scene?.layer === 'full_scene';
  const paused=hidden||renaming||panel!==null||history||membersOpen||imageMenu||expanded;
  useEffect(() => {
    if (!autoSceneEnabled || !live || display?.status !== 'completed' || display.kind !== 'role' ||
        display.scene || imageJob || autoScene.current === key) return;
    autoScene.current = key;
    let active = true;
    void api<{layers:string[]}>(path+'/turns/'+display.turnId+'/scene-options?revision='+display.revision).then(async options => {
      if (active && options.layers.length) await command('scene', {turnId:display.turnId,revision:display.revision,layer:options.layers[0]});
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [key, path, autoSceneEnabled, display?.status, live, imageJob?.status]);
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
    const session = createRoomSync({
      roomId: id,
      fetchSnapshot: signal => api<Snapshot>(path, { signal }),
      onError: () => setError('正在重新同步房间…'),
      apply(snapshot) {
        if (restored.current === null) {
          const last = snapshot.turns.at(-1);
          const shown = last && snapshot.presented === last.turnId + '/' + last.revision;
          restored.current = (shown ? last.segments.at(-1) : last?.segments[0])?.segmentId ?? '';
        }
        setRoom(snapshot);
        setError('');
      },
    });
    sync.current = session;
    const receive = session.receive;
    const stream = openEventStream({
      path: () => path + '/events',
      events: {
        snapshot: receive,
        delta: receive,
        metadata(data) {
          const info = data as Index & {seats: Seat[]};
          if (info?.roomId === id && Number.isSafeInteger(info.metadataRevision) && typeof info.name === 'string' && Array.isArray(info.seats))
            session.metadata(info, info.seats);
        },
      },
      connection: state => { if (state !== 'open') setError('正在重新连接房间…'); }
    });
    return () => { session.close(); sync.current = null; stream.close(); };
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
    const timer=setTimeout(()=>{if(!document.hidden)setRead({key,index,chars:motion.reduced?charsTotal:Math.min(chars+2,charsTotal)});},28);
    return ()=>clearTimeout(timer);
  },[paused,live,segment?.segmentId,frameKey,visualKey,index,chars,charsTotal,motion.reduced]);
  useEffect(()=>{
    if (document.hidden || paused || frameKey !== visualKey || !progress || !segment) return;
    // 生成中已读和完成后交棒是两次不同的确认，即使两次都是同一末段。
    const token = segment.segmentId + '/' + (progress.finalSegmentId ? progress.expectedVersion : 'read');
    if (ack.current === token) return;
    ack.current = token;
    let active = true;
    void command('presented', { ...progress, clientId }).catch(e => {
      if (ack.current === token) ack.current = '';
      if (active) setError(errorText(e));
    });
    return () => { active = false; };
  }, [live, paused, frameKey, visualKey, segment?.segmentId, index, chars, charsTotal, path, retry,
    progress?.expectedVersion, progress?.finalSegmentId, clientId]);
  // 群聊由服务端读取对应修订的台词与语气。补标只替换尚未开始的请求。
  const speechKey = speech ? segmentSpeechKey(speech) : null;
  useLayoutEffect(() => {
    const playing = audio.current;
    if (!playing) return;
    const source = room?.turns.find(t => t.turnId === playing.turnId);
    if (!source || source.deleted || source.revision !== playing.revision || source.status === 'interrupted') playing.release();
  }, [room]);
  useLayoutEffect(() => {
    if (!speechKey || !voice || paused || !live || frameKey !== visualKey || !display || !segment ||
        spoken.current === segment.segmentId) return;
    const controller = new AbortController();
    let cancelCandidate: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      void apiBinary(path + '/speech', { method: 'POST', signal: controller.signal,
        body: { turnId: display.turnId, revision: display.revision, segmentId: segment.segmentId } })
        .then(async blob => {
          if (controller.signal.aborted || document.hidden || !blob.size) return;
          const player = new Audio();
          const url = URL.createObjectURL(blob);
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            player.onplaying = player.onpause = player.onended = player.onerror = null;
            player.pause();
            URL.revokeObjectURL(url);
            if (audio.current?.player === player) { audio.current = null; setSpeaking(false); }
          };
          cancelCandidate = release;
          player.onpause = () => { if (audio.current?.player === player) setSpeaking(false); };
          player.onended = player.onerror = release;
          player.onplaying = () => {
            if (audio.current?.player === player) { setSpeaking(true); return; }
            if (released || controller.signal.aborted || document.hidden) { release(); return; }
            cancelCandidate = undefined;
            audio.current?.release();
            spoken.current = segment.segmentId;
            audio.current = { player, release, turnId: display.turnId, revision: display.revision };
            setSpeaking(true);
          };
          player.src = url;
          await player.play();
        }).catch(() => cancelCandidate?.());
    }, AUTO_DEBOUNCE_MS);
    return () => { window.clearTimeout(timer); controller.abort(); cancelCandidate?.(); };
  }, [voice, paused, frameKey, visualKey, speechKey, path]);
  useEffect(() => {
    const player = audio.current?.player;
    if (!player || player.ended || spoken.current !== segment?.segmentId) return;
    if (hidden) player.pause();
    else if (voice && player.paused) void player.play().catch(() => {});
  }, [hidden, voice, segment?.segmentId]);
  useLayoutEffect(() => () => { audio.current?.release(); }, [path, voice]);
  async function command(route:string,body:unknown){
    const snap=await api<Snapshot>(path+'/'+route,{method:'POST',body});
    sync.current?.receive(snap);
  }
  function action(route:string,body:unknown){void command(route,body).catch(e=>setError(errorText(e)));}
  function nominate(roleId:string){action('nominate',{roleId,idempotencyKey:crypto.randomUUID(),basedOnTurnId:current?.turnId??null,basedOnRevision:current?.revision??null});}
  function advance(){
    if(document.hidden||!live||paused||frameKey!==visualKey||!display)return;
    if(chars<charsTotal)setRead({key,index,chars:charsTotal});
    else if(index<display.segments.length-1)setRead({key,index:index+1,chars:0});
    else setRetry(n=>n+1);
  }
  async function send(){
    const text=draft.trim();if(!text||sending||composing.current!==null)return;
    stopTyping();
    if(submission.current?.text!==text)submission.current={text,key:crypto.randomUUID()};
    setSending(true);
    try{await command('messages',{submissionId:submission.current.key,text});setDraft(d=>d.trim()===text?'':d);setInputOpen(false);submission.current=null;}
    catch(e){setError(errorText(e));}finally{setSending(false);}
  }
  const visibleText=frameKey!==visualKey?'':live?Array.from(segment?.text??'').slice(0,chars).join(''):display?.content;
  const nextSpeaker = seats.find(seat => seat.roleId === room?.pending);
  const roomLine = segment?.text ?? display?.content ?? '';
  const revealed = frameKey !== visualKey ? '' : live && segment ? visibleText ?? '' : roomLine;
  const showTurnTools = display === current && current?.status === 'completed' && !current.deleted
    && (visibleScene || !current.sealed || current.kind === 'role');
  const seatStrip = <div className="room-seats" role="group" aria-label="在场席签">
    {seats.map(seat => {
      const speaking = seat.roleId === lead;
      const nominated = seat === nextSpeaker;
      return <ControlButton key={seat.roleId} className="room-seat" data-no-advance disabled={!seat.available}
        data-speaking={speaking || undefined} aria-pressed={nominated} aria-label={nominated ? seat.name + "，下一位发言" : "点名" + seat.name}
        title={nominated ? '下一位发言 · ' + seat.name : '点名' + seat.name}
        onClick={() => nominate(seat.roleId)}>
        {nominated ? <Icon name="check" size={15}/> : speaking && <Icon name="speaker" size={15}/>}
        <span>{seat.name}</span>
      </ControlButton>;
    })}
  </div>;
  const canContinue = room && !live && current?.status !== 'generating';
  const continueAction = canContinue && <Button size="sm" variant="ghost" icon="play"
    onClick={() => action('continue', { idempotencyKey: crypto.randomUUID() })}>继续互动</Button>;
  const advanceAction = avg && live && segment && display && (chars < charsTotal || index < display.segments.length - 1)
    ? <Button size="sm" variant="ghost" onClick={advance}>{chars < charsTotal ? '显全本句' : '继续下一句'}<Icon name="chev-right" size={16}/></Button>
    : null;
  const changeLayout=()=>{savePref('avg',!avg);setAvg(!avg);setPanel(null);};
  const toggleVoice=()=>{savePref('voice',!voice);setVoice(!voice);};
  const turnTools=<div className="room-turn-tools">
    {current?.kind==='role'&&current.status==='completed'&&!current.deleted&&<Button size="sm" icon="image" busy={drawing} onClick={()=>{setPanel(null);setImageMenu(true);}}>过场图</Button>}
    {visibleScene&&<Button size="sm" icon="expand" onClick={()=>{setPanel(null);setExpanded(true);}}>欣赏画面</Button>}
    {current&&!current.sealed&&!current.deleted&&current.status!=='generating'&&<>
      {current.speakerRoleId&&<Button size="sm" icon="refresh" onClick={()=>{setPanel(null);action('regenerate',{idempotencyKey:crypto.randomUUID(),turnId:current.turnId,revision:current.revision});}}>重演</Button>}
      <Button size="sm" icon="reset" onClick={()=>{setPanel(null);action('retract',{idempotencyKey:crypto.randomUUID(),turnId:current.turnId,revision:current.revision});}}>撤回</Button></>}
  </div>;
  return <div className="room-session" data-layout={avg?'avg':'split'} ref={frame}>
    <header className="room-toolbar" inert={expanded}>
      {avg ? <>
        <div className="theater-strip"><IconButton variant="ghost" icon="chev-left" label="返回房间列表" onClick={onBack}/><strong title={room?.name}>{room?.name}</strong></div>
        {seatStrip}
        <div className="theater-strip">
          <IconButton variant="ghost" icon="history" label="回看" onClick={()=>setHistory(true)}/>
          <IconButton variant="ghost" icon="tune" label="演出设置" onClick={()=>setPanel('settings')}/>
        </div>
      </> : <>
        <Button variant="ghost" size="sm" icon="chev-left" onClick={onBack}>返回房间列表</Button>
        <strong className="room-name" title={room?.name}>{room?.name}</strong>
        <Button size="sm" icon="image" onClick={changeLayout}>传统 AVG 剧场</Button>
        <Button variant="ghost" size="sm" icon="accounts" onClick={()=>setMembersOpen(true)}>在场成员</Button>
        <Button variant="ghost" size="sm" icon="history" onClick={()=>setHistory(true)}>回看</Button>
        <IconButton variant="ghost" icon="tune" label="演出设置" onClick={()=>setPanel('settings')}/>
        <Button variant={voice ? 'default' : 'ghost'} size="sm" icon="speaker" aria-pressed={voice} onClick={toggleVoice}>语音</Button>
      </>}
    </header>
    <section className="room-stage" aria-label="房间舞台" inert={expanded} style={{backgroundImage:'url('+(visibleScene||backdrop)+')'}}>
      <ControlButton className="room-stage-advance" aria-label="从舞台推进对白" onClick={advance}/>
      {!fullScene&&visible.map(s=>{const target=imageFor(s);const url=target&&readyImages.has(target)?target:homeFor(s);return <ControlButton key={s.roleId} className="room-portrait" data-no-advance
        ref={s.roleId === lead ? leadPortrait : undefined}
        data-speaker={s.roleId===lead} aria-label={'点名'+s.name} disabled={!s.available} onClick={()=>nominate(s.roleId)}>
        {url&&readyImages.has(url)&&<BustPicture src={url} mode={avg || visible.length > 1 ? "theater" : "bust"} className="room-bust"/>}<span className="room-face-target" aria-hidden="true"/><span>{s.name}</span></ControlButton>;})}
    </section>
    <section className={avg ? "room-dialogue theater-panel" : "room-dialogue"} inert={expanded} aria-label="房间对白">
      {!avg && seatStrip}
      {!avg&&!display&&<p className="room-welcome">点名一位成员，或写下第一句话。</p>}
      {!avg&&<div className="room-log">{room?.turns.filter(t=>t!==display&&roomHistoryLine(t)).slice(-30).map(t=><p key={t.turnId}>
        {t.speakerRoleId&&t.assetId&&<img src={appearanceAssetUrl(t.speakerRoleId,t.assetId)} alt="" width={32} height={32}/>}
        {t.speakerRoleId&&seats.some(s=>s.roleId===t.speakerRoleId&&s.available)?<ControlButton data-no-advance onClick={()=>nominate(t.speakerRoleId!)}>{t.name}</ControlButton>:<strong>{t.name}</strong>}{t.status==='interrupted'&&'（已中断）'}　{t.content}</p>)}</div>}
      <ControlButton className="room-line" data-theater-scroll={avg || undefined} onClick={advance} aria-label="推进当前对白">
        {!avg ? <><strong>{live ? lineSpeaker ?? '旁白' : display?.name}</strong><span>{visibleText}</span></>
          : display ? <TheaterLine key={key + '/' + index} speaker={lineSpeaker} text={roomLine} visible={revealed}
              next={live && index < display.segments.length - 1}/>
          : <span className="room-welcome">点名一位成员，或写下第一句话。</span>}
      </ControlButton>
      {!avg && turnTools}
      {avg && <div className="room-line-tools">
        {nextSpeaker && <span className="room-pending" role="status">下一位 · {nextSpeaker.name}</span>}
        {showTurnTools && <ControlButton className="theater-turn-tools" onClick={() => setPanel('turn')}>
          <Icon name="more" size={16}/>本句操作
        </ControlButton>}
      </div>}
      <div className="room-reply">
        {current?.status==='generating'&&<small role="status">{current.name} 正在发言…</small>}
        {room?.waitReason==='TOOL_BACKGROUND'&&<small role="status">工具正在后台处理，结果返回后将继续本棒。</small>}
        {room?.waitReason==='ROOM_DIRECTOR_UNAVAILABLE'&&<small role="alert">指定导演不可用，请在房间列表的操作菜单更换导演后继续。</small>}
        {room?.waitReason==='ROLE_BUSY'&&<small role="status">正在等待角色空闲，可改点其他成员。</small>}
        {current?.status==='failed'&&<small role="status">角色生成失败，请检查模型后继续。</small>}
        {current?.status==='interrupted'&&<small role="status">发言已中断。</small>}
        {drawing&&<small role="status">{imageJob.status === 'queued' ? '过场图已排队…' : '正在绘制过场图…'}</small>}
        {imageJob?.status==='failed'&&<small role="status">过场图生成失败，可重新绘制。</small>}
        {error && <p role="alert">{error}</p>}
        <TheaterReply theater={avg} open={inputOpen} hasDraft={!!draft} input={inputRef}
          onOpenChange={setInputOpen} secondary={advanceAction ?? continueAction}>
          <form onSubmit={event => { event.preventDefault(); void send(); }}>
            <Textarea ref={inputRef} aria-label="房间消息" placeholder="说点什么…" variant={avg ? 'inline' : 'default'}
              onKeyDown={event => sendOnEnter(event, composing.current !== null, () => event.currentTarget.form?.requestSubmit())}
              onCompositionStart={() => {
                endComposition();
                typing.current?.input();
                composing.current = window.setInterval(() => typing.current?.input(), 500);
              }}
              onCompositionEnd={() => { endComposition(); typing.current?.input(); }}
              onBlur={stopTyping}
              rows={avg ? 1 : 3} value={draft} onChange={event => {
                setDraft(event.target.value);
                typing.current?.input();
              }}/>
            <Button type="submit" variant="primary" size="sm" icon="send" disabled={!draft.trim()} busy={sending}>发送</Button>
          </form>
        </TheaterReply>
      </div>
    </section>
    {expanded&&visibleScene&&<ControlButton autoFocus className="room-expanded" aria-label="返回当前对白" onClick={()=>setExpanded(false)}><img src={visibleScene} alt="过场图"/></ControlButton>}
    <Modal className="room-options-modal" open={panel==='settings'} title="演出设置" onClose={()=>setPanel(null)}>
      <div className="room-options room-modal-content">
        <div className="room-setting"><span>切换布局</span><Button size="sm" icon="notebook" onClick={changeLayout}>{avg ? '书页对白' : '传统 AVG 剧场'}</Button></div>
        {ambience}
        <Switch layout="trailing" checked={voice} onCheckedChange={toggleVoice} label="自动播放语音" hideValue/>
        <Button size="sm" onClick={() => setPanel('stage')}>主线阶段证物策略</Button>
        <div className="room-setting"><span>{seats.length} 位在场</span>
          <Button icon="accounts" size="sm" onClick={()=>{setPanel(null);setMembersOpen(true);}}>在场成员</Button>
        </div>
      </div>
    </Modal>
    {panel === 'stage' && room && <RoomStageDialog roomId={id} name={room.name} close={() => setPanel(null)}/>}
    <Modal className="room-options-modal" open={panel==='turn'} title="本句操作" onClose={()=>setPanel(null)}><div className="room-modal-content">{turnTools}</div></Modal>
    {renaming && room && <RenameRoom room={room} close={() => setRenaming(false)}
      onSaved={saved => sync.current?.metadata(saved)}/>}
    <Modal open={membersOpen} title="在场成员" onClose={()=>setMembersOpen(false)}>
      <div className="room-options room-modal-content">
      <Button size="sm" disabled={!room} onClick={() => setRenaming(true)}>重命名房间</Button>
      <RoomMembers roles={roles} checked={id => seats.some(seat => seat.roleId === id)}
        onChange={(roleId, present) => action('presence', { idempotencyKey: crypto.randomUUID(), roleId, present })}/>
      {current&&!current.sealed&&current.status!=='generating'&&<Button onClick={()=>{action('end',{idempotencyKey:crypto.randomUUID()});setMembersOpen(false);}}>结束本场并封存</Button>}
      </div>
    </Modal>
    <Modal className="room-options-modal" open={imageMenu} title="房间过场图" onClose={()=>setImageMenu(false)}>
      <div className="room-options room-modal-content">
        {sceneOptions?.reason && <p>{sceneOptions.reason}</p>}
        {sceneOptions?.layers.map(layer=><Button key={layer} disabled={drawing && imageJob.layer === layer} onClick={()=>{
        if(!display || display !== current || current.status !== 'completed')return;
        setImageMenu(false);
        action('scene',{turnId:display.turnId,revision:display.revision,layer});
      }}>{layer==='background'?'只换背景':'人物与背景'}</Button>)}</div>
    </Modal>
    <Modal open={history} title="房间回看" onClose={()=>setHistory(false)}>
      {history && room && <RoomHistory path={path} room={room}/>}
    </Modal>
  </div>;
}
