import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { RoomDrafts } from './room-drafts';
import { segmentSpeechKey } from './segment-voice-key';
import { AUTO_DEBOUNCE_MS } from './segment-voice-player';
import { createTypingState } from './typing-state';
import { openEventStream } from './event-stream';
import { api, apiBinary } from '../api';
import { appearanceAssetUrl, type RoleListItem } from '../types';
import { BustPicture, useFrameSize, portraitMetrics } from '../components/BustPortrait';
import { Button, ControlButton, Field, Icon, IconButton, Input, Modal, useConfirm, Switch, Textarea, UiThemeScope, useMotionPolicy } from '../ui';
import { RoomMembers, RoomPresence } from './RoomMembers';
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
import { channelOf, roomChannelLabels, roomHistoryLine, roomPerformance } from './room-performance';
import { RoomBookField, RoomChannels, RoomOpening, RoomStory, useRoomBooks } from './RoomStory';
import { RoomHistory, RoomPhone, SceneLog } from './RoomTranscript';
import { RoomStageDialog, StagePolicyField } from './RoomStageSettings';
import { stagePolicies, type StageEvidencePolicy } from './room-stage-policy';
import { createRoomSync, mergeMetadata, type Index, type RoomChannel, type RoomName, type Seat, type Snapshot, type WorldbookRef } from './room-sync';
const roomsPath='/v1/rooms';
import {readPreference as pref,savePreference as savePref} from './dialogue-preference';
function errorText(e:unknown){return e instanceof Error?e.message:'房间请求失败';}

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
    <Field label="导演模型服务"><Select name="directorService" value={service} disabled={disabled} onChange={event => {
      const id = event.target.value;
      const name = models.find(item => item.resourceId === id)?.config.modelName;
      setService(id);
      setModel(typeof name === 'string' ? name : '');
    }}>
      <option value="">自动选择</option>
      {service && !models.some(item => item.resourceId === service) && <option value={service}>当前服务（未列出）</option>}
      {models.map(item => <option value={item.resourceId} key={item.resourceId}>{item.name}</option>)}
    </Select></Field>
    {service && <SavedModelField label="导演模型" resourceId={service} saved={models.find(item => item.resourceId === service)?.textModels}
      value={model} onChange={setModel} maxLength={160} disabled={disabled}/>}
  </>;
}

function ChangeDirector({ room, close, onSaved, resume = false }: { room: Index; close: () => void; onSaved: (room: Index) => void; resume?: boolean }) {
  const confirm = useConfirm();
  const [service, setService] = useState(room.directorResourceId ?? '');
  const [model, setModel] = useState(room.directorModelName ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function cancel() {
    if (busy) return;
    const dirty = service !== (room.directorResourceId ?? '') || model !== (room.directorModelName ?? '');
    if (dirty && !await confirm({ title: '放弃更改？', description: '导演设置尚未保存。', confirmLabel: '放弃更改', cancelLabel: '继续编辑' })) return;
    close();
  }
  return <Modal open title="更换导演模型" onClose={() => void cancel()}>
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
      {!service && <p>优先使用在场成员的对话模型。没有可用模型时按本地规则轮流发言。</p>}
      {error && <p role="alert">{error}</p>}
      <Button type="submit" variant="primary" busy={busy} disabled={!!service && !model.trim()}>{resume ? '保存并继续' : '保存导演设置'}</Button>
    </form>
  </Modal>;
}

export function RoomPage({roles,onBack,drafts}:{roles:RoleListItem[];onBack:()=>void;drafts:RoomDrafts}){
  const confirm = useConfirm();
  const [showCreate, setShowCreate] = useState(false);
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
  const [customName, setName] = useState<string | null>(null);
  const [members,setMembers]=useState<string[]>([]);
  const [channel, setChannel] = useState<RoomChannel>('scene');
  const [premise, setPremise] = useState('');
  const [sharedWorldbook, setBook] = useState<WorldbookRef | null>(null);
  const books = useRoomBooks(members);
  const cast = members.flatMap(roleId => {
    const role = roles.find(role => role.roleId === roleId && role.status === 'ready');
    return role ? [{ roleId, name: role.displayName }] : [];
  });
  const name = customName ?? cast.map(member => member.name).join('、').slice(0, 100);
  const valid = name.trim() && members.length > 0 && members.length <= 32 && cast.length === members.length &&
    (!service || model.trim()) && books.valid(sharedWorldbook);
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
    if (creating || !valid) return;
    setCreating(true); setError('');
    try {
      const room=await api<Snapshot>(roomsPath,{method:'POST',body:{name:name.trim(),roleIds:members,stageEvidencePolicy:policy,
        channel, premise: premise.trim(), sharedWorldbook,
        ...(service ? { directorModelBinding: { resourceId: service, modelName: model.trim() } } : {})}});
      setSelected(room.roomId);setShowCreate(false);setName(null);setMembers([]);setAdvanced(false);setService('');setModel('');
      setPolicy('isolated');
      setChannel('scene'); setPremise(''); setBook(null);
    } catch(e){setError(errorText(e)); if (sharedWorldbook) books.refresh();}finally{setCreating(false);}
  }
  const formOpen = showCreate || (!loading && !listError && list.length === 0);
  async function back() {
    if (formOpen && list.length) return setShowCreate(false);
    if ((members.length || customName || premise || service || policy !== 'isolated') &&
      !await confirm({ title: '放弃新建群聊？', description: '尚未创建的房间和故事起点将不会保存。', confirmLabel: '放弃创建', cancelLabel: '继续编辑' })) return;
    onBack();
  }
  return <UiThemeScope theme="xiacheng" className="dialogue-host">
    {selected?<RoomSession drafts={drafts} key={selected} id={selected} roles={roles} onBack={()=>{setLoading(true);setList([]);setSelected('');}}/>:<section className="room-library">
      <header className="room-heading">
        <IconButton icon="chev-left" variant="ghost" label={formOpen && list.length ? '返回房间列表' : '返回桌面'}
          disabled={creating} onClick={() => void back()}/>
        <h2>{formOpen ? '新建群聊' : '群聊房间'}</h2>
        {!formOpen && list.length > 0 && <Button icon="plus" size="sm" variant="primary" onClick={() => setShowCreate(true)}>新建群聊</Button>}
      </header>
      {!formOpen ? <div className="room-directory room-list">
          <AsyncBoundary hasData={!!list.length} loading={loading} loadingText="正在读取群聊房间…" error={listError}
            onRetry={() => setRetry(value => value + 1)}
            empty={null}>
            {list.map(room => <div className="room-list-row" key={room.roomId}>
              <Button variant="entry" icon="messages" busy={repairing === room.roomId} disabled={!!repairing} onClick={() => void enter(room)}><span className="room-name">{room.name}{room.unavailable && " · 无法读取，点击重试"}</span></Button>
              <DropdownMenu label="操作" triggerAriaLabel={room.name + '的房间操作'}
                items={[{ id: 'rename', label: '重命名', onSelect: () => setRenaming(room) },
                  { id: 'stage', label: '群聊经历如何影响单人剧情', onSelect: () => setStageRoom(room) },
                  { id: 'director', label: '更换导演模型', onSelect: () => setChangingDirector(room) }]}/>
            </div>)}
          </AsyncBoundary>
        </div> : <div className="room-directory room-new">
          <form id="room-create" onSubmit={event => { event.preventDefault(); void create(); }}>
            <div className="room-new-cast">
            <Field label="房间名称"><Input aria-label="房间名称" placeholder="选择成员后自动命名" maxLength={100} disabled={creating}
              value={name} onChange={event => setName(event.target.value)}/></Field>
            <fieldset><legend>选择成员</legend>
              <RoomMembers roles={roles} disabled={creating} checked={id => members.includes(id)}
                onChange={(id, selected) => {
                  setMembers(ids => selected ? [...ids, id] : ids.filter(item => item !== id));
                  if (!selected && id === sharedWorldbook?.roleId) setBook(null);
                }}/>
              <p>默认大家都在群里，也都在现场。进房后点「成员」，可以只约几个人见面。</p>
            </fieldset>
            <div className="room-new-note">
              <Icon name="lock" size={17}/>
              <p>角色依然记得和你的关系。单聊内容默认保密，想让谁在群里提起某段往事，可以在「故事手记」里单独选。</p>
            </div>
            </div>
            <div className="room-new-story">
              <fieldset><legend>从哪里开始</legend>
                <RoomChannels label="开场方式" value={channel} change={setChannel} disabled={creating}/>
                <p>{channel === 'scene' ? '面对面说话，也能写下动作和场景。' : '先在群里发消息，约好见面再切到现场。'}两边是同一个故事。</p>
              </fieldset>
              <RoomOpening premise={premise} change={setPremise} disabled={creating}/>
              <RoomBookField members={cast} options={books} value={sharedWorldbook} change={setBook} disabled={creating}/>
            </div>
            <Disclosure title="高级选项" description={(service ? '导演模型 · ' + (model || '待填写') : '自动选择导演模型') +
              ' · ' + stagePolicies[policy].label} open={advanced} onOpenChange={setAdvanced}>
              {advanced && <div className="room-options">
                <DirectorFields service={service} setService={setService} model={model} setModel={setModel} disabled={creating}/>
                <StagePolicyField value={policy} change={setPolicy} disabled={creating}/>
              </div>}
            </Disclosure>
          </form>
          <footer className="room-heading">
            <span className="room-count" role="status">已选 {members.length} 位 · 进房后再决定谁先开口</span>
            {members.length > 32 ? <span role="alert">最多选择 32 位成员。</span> : error && <span role="alert">{error}</span>}
            <Button form="room-create" type="submit" icon="plus" variant="primary" busy={creating} disabled={!valid}>创建房间</Button>
          </footer>
        </div>}
      {stageRoom && <RoomStageDialog roomId={stageRoom.roomId} name={stageRoom.name} close={() => setStageRoom(null)}/>}
      {changingDirector && <ChangeDirector room={changingDirector} close={() => setChangingDirector(null)}
        onSaved={saved => setList(items => items.map(item => mergeMetadata(item, saved)))}/>}
      {renaming && <RenameRoom room={renaming} close={() => setRenaming(null)} onSaved={saved =>
        setList(items => items.map(item => mergeMetadata(item, saved)))}/>}
    </section>}
  </UiThemeScope>;
}

function RoomSession({id,onBack,roles,drafts}:{id:string;onBack:()=>void;roles:RoleListItem[];drafts:RoomDrafts}){
  const confirm = useConfirm();
  const [directorOpen, setDirectorOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const background = useRoomBackground();
  const [renaming, setRenaming] = useState(false);
  const motion=useMotionPolicy();
  const [membersOpen,setMembersOpen]=useState(false);
  const [panel,setPanel]=useState<'settings'|'turn'|'stage'|'story'|null>(null);
  const [inputOpen,setInputOpen]=useState(false);
  const inputRef=useRef<HTMLTextAreaElement>(null);
  const path=roomsPath+'/'+encodeURIComponent(id);
  const [room,setRoom]=useState<Snapshot|null>(null),[error,setError]=useState('');
  const sync = useRef<ReturnType<typeof createRoomSync> | null>(null);
  const [clientId] = useState(() => crypto.randomUUID());
  const [avgSetting,setAvg]=useState(()=>pref('avg'));
  const [history, setHistory] = useState<'all' | 'phone' | null>(null);
  const [choice, setChoice] = useState<RoomChannel>();
  const channel = choice ?? room?.channel ?? 'scene';
  const phone = channel === 'phone';
  const avg = avgSetting && !phone;
  const other = phone ? 'scene' : 'phone';
  const [atEnd, setAtEnd] = useState(false);
  const [performing, setPerforming] = useState<RoomChannel>();
  const [requesting, setRequesting] = useState(false);
  const requestLock = useRef(false);
  const { text: draft, sending, error: sendError } = useSyncExternalStore(drafts.subscribe, () => drafts.get(id, channel));
  const otherDraft = useSyncExternalStore(drafts.subscribe, () => drafts.get(id, other));
  const [voice,setVoice]=useState(()=>pref('voice'));
  const typing = useRef<ReturnType<typeof createTypingState> | null>(null);
  const composing = useRef<number | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const ambience = useStudyAmbience(!!room && !history && !phone, speaking);
  const [hidden, setHidden] = useState(() => document.hidden);
  function endComposition() {
    if (composing.current !== null) window.clearInterval(composing.current);
    composing.current = null;
  }
  function stopTyping() {
    endComposition();
    typing.current?.stop();
  }
  function switchChannel(next: RoomChannel, play = false) {
    // 浏览另一边的记录是本地操作。切换本身不提交空消息，也不代替玩家续写。
    if (composing.current !== null) return;
    setChoice(next);
    setAtEnd(false);
    setPerforming(play ? next : undefined);
    setInputOpen(false);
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
  const [imageMenu,setImageMenu]=useState(false),[expanded,setExpanded]=useState(false);
  const [sceneOptions,setSceneOptions]=useState<{layers:('background'|'full_scene')[];reason?:string}|null>(null);
  const [showImages, setShowImages] = useState(() => pref('scene'));
  const [manualScene, setManualScene] = useState('');
  const [frame,size]=useFrameSize<HTMLDivElement>();
  const leadPortrait = useRef<HTMLButtonElement>(null);
  const restored = useRef<string | null>(null);
  const [readyImages,setReadyImages]=useState<Set<string>>(new Set());
  const [frameKey,setFrameKey]=useState(''), [read,setRead]=useState({key:'',index:0,chars:0});
  const ack=useRef(''),[retry,setRetry]=useState(0);
  const [progressError, setProgressError] = useState<{ turn: string; text: string }>();
  const spoken=useRef('');
  const audio=useRef<{player:HTMLAudioElement;turnId:string;revision:number;release():void}|null>(null);
  const { current, seats, hasAudience, nextSpeaker, newest, display, key, live, unread, index, chars, segment, charsTotal, progress, speech, scene, place } = roomPerformance(room, read, channel);
  const elsewhere = current && channelOf(current) !== channel;
  const waitingToRead = live && performing !== channel;
  useEffect(() => {
    // 一轮已交回玩家后，其他窗口的新发言不能借用本次播放许可。
    if (room?.waitReason === 'PLAYER' && !unread) setPerforming(undefined);
  }, [room?.waitReason, unread]);
  const imageJob = room?.imageJob;
  const drawing = imageJob?.status === 'queued' || imageJob?.status === 'generating';
  const lineSpeaker = segment?.kind === 'narration' || display?.kind === 'narrator'
    ? undefined : segment?.otherSpeaker ?? display?.name;
  const empty = !!room && seats.length === 0;
  const lead=display?.speakerRoleId;
  const previous=newest?.find(t=>t.speakerRoleId&&t.speakerRoleId!==lead&&t.status==='completed')?.speakerRoleId;
  const recipients = display?.addressedTo?.filter(id => seats.some(s => s.roleId === id && s.available)) ?? [];
  const focused=[lead,...recipients,previous,...seats.map(s=>s.roleId)].filter((v,i,a)=>v&&a.indexOf(v)===i&&seats.some(s=>s.roleId===v));
  const visible = phone ? [] : seats.length>3||size.width<=720?seats.filter(s=>focused.slice(0,2).includes(s.roleId)):seats;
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
  const loadedScene = sceneUrl === readyScene ? sceneUrl : null;
  const visibleScene = showImages || manualScene === key ? loadedScene : null;
  const fullScene = !!visibleScene && scene?.layer === 'full_scene';
  const paused=hidden||renaming||directorOpen||confirming||panel!==null||history||membersOpen||imageMenu||expanded||
    waitingToRead || (phone && !atEnd);
  const signature=JSON.stringify(sources);
  const visualKey=key+'/'+index+'/'+signature;
  const poseUrl = lead && segment?.assetId ? appearanceAssetUrl(lead, segment.assetId) : null;
  useSpriteMotion({
    host: leadPortrait, actor: lead ?? '', segmentId: segment?.segmentId,
    sprite: poseUrl && readyImages.has(poseUrl) ? segment?.assetId : null,
    motion: segment?.spriteMotion, ready: frameKey === visualKey,
    live: !phone && current === display && !paused && !fullScene && !segment?.otherSpeaker &&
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
          // 只在进房时采用房间上次使用的方式，别处发来的新消息不能替用户切换输入框。
          setChoice(snapshot.channel ?? 'scene');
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
          const info = data as Pick<Snapshot, keyof Index | 'version' | 'memoryCounts' | 'seats' | 'sharedWorldbook'>;
          if (info?.roomId === id && Number.isSafeInteger(info.metadataRevision) && typeof info.name === 'string' && Array.isArray(info.seats))
            session.metadata(info, info.seats, info.sharedWorldbook);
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
      if (active) setProgressError({ turn: key, text: errorText(e) });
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
  useLayoutEffect(() => () => { audio.current?.release(); }, [path, voice, channel]);
  async function command(route:string,body:unknown){
    const snap=await api<Snapshot>(path+'/'+route,{method:'POST',body});
    sync.current?.receive(snap);
    if (['messages', 'nominate', 'continue', 'regenerate'].includes(route)) setPerforming(channel);
  }
  function action(route:string,body:unknown){void command(route,body).catch(e=>setError(errorText(e)));}
  async function invite(roleId?: string) {
    if (!room || !hasAudience || requestLock.current || sending || otherDraft.sending) return;
    if (roleId && !seats.some(seat => seat.available && seat.roleId === roleId)) return;
    requestLock.current = true;
    setRequesting(true);
    try {
      await command(roleId ? 'nominate' : 'continue', {
        idempotencyKey: crypto.randomUUID(), channel,
        ...(roleId && { roleId, basedOnTurnId: current?.turnId ?? null, basedOnRevision: current?.revision ?? null }),
      });
    } catch (reason) { setError(errorText(reason)); }
    finally { requestLock.current = false; setRequesting(false); }
  }
  function nominate(roleId: string) { void invite(roleId); }
  function advance(){
    if (waitingToRead) {
      setRead({ key, index, chars: charsTotal });
      setPerforming(channel);
      return;
    }
    if(document.hidden||!live||paused||frameKey!==visualKey||!display)return;
    if(chars<charsTotal)setRead({key,index,chars:charsTotal});
    else if(index<display.segments.length-1)setRead({key,index:index+1,chars:0});
    else setRetry(n=>n+1);
  }
  async function send(){
    const text = draft.trim();
    if (!room || !hasAudience || !text || sending || otherDraft.sending || requestLock.current || composing.current !== null) return;
    stopTyping();
    if (phone && /[（(【*]\s*(?:心声[：:]|心理[：:]|内心独白|(?:我)?(?:心想|心里想|心中暗想|暗想|在心里(?:想|说|默念)))/u.test(text)) {
      requestLock.current = true;
      setConfirming(true);
      try {
        const sendAll = await confirm({
          title: '连同心声一起发到群里？',
          description: '手机群聊会发送整条消息，括号里的心声也会被大家看见。只有同场对话会隐藏心声。',
          confirmLabel: '按原文发送', cancelLabel: '返回修改',
        });
        if (!sendAll || drafts.get(id, channel).text.trim() !== text) return;
      } finally {
        requestLock.current = false;
        setConfirming(false);
      }
    }
    if (await drafts.send(id, body => command('messages', body), channel) && !phone) setInputOpen(false);
  }
  const visibleText=frameKey!==visualKey?'':live ? (waitingToRead ? segment?.text : Array.from(segment?.text??'').slice(0,chars).join('')) :display?.content;
  const roomLine = segment?.text ?? display?.content ?? '';
  const revealed = frameKey !== visualKey ? '' : live && segment ? visibleText ?? '' : roomLine;
  const showTurnTools = !elsewhere && current && !current.deleted && current.status !== 'generating' &&
    (!current.sealed || (!phone && current.kind === 'role' && current.status === 'completed'));
  const seatStrip = <div className="room-seats" role="group" aria-label={phone ? '群聊席签' : '在场席签'}>
    {empty ? <span className="room-seat-label">{phone ? '群里还没有人' : '现场还没有人'}</span>
      : !avg && <span className="room-seat-label">点名</span>}
    {seats.map(seat => {
      const speaking = seat.roleId === lead;
      const nominated = seat === nextSpeaker;
      return <ControlButton key={seat.roleId} className="room-seat" data-no-advance disabled={!seat.available || requesting || sending || otherDraft.sending}
        data-speaking={speaking || undefined} aria-pressed={nominated} aria-label={nominated ? seat.name + "，下一位发言" : "点名" + seat.name}
        title={nominated ? '下一位发言 · ' + seat.name : '点名' + seat.name}
        onClick={() => nominate(seat.roleId)}>
        {nominated ? <Icon name="check" size={15}/> : speaking && <Icon name={phone ? 'messages' : 'speaker'} size={15}/>}
        <span>{seat.name}</span>
      </ControlButton>;
    })}
  </div>;
  const opening = !current;
  const canContinue = room && !room.ready && !unread && room.waitReason !== 'ROOM_DIRECTOR_UNAVAILABLE' && current?.status !== 'generating';
  const continueAction = unread && elsewhere
    ? <Button size="sm" icon="play" onClick={() => switchChannel(other, true)}>{phone ? '回现场接着读' : '去群里接着读'}</Button>
    : waitingToRead ? <Button size="sm" icon="play" onClick={advance}>接着读</Button>
    : room && !hasAudience ? <Button size="sm" icon="accounts" onClick={() => setMembersOpen(true)}>
        {!empty ? '调整成员' : phone ? '选择群成员' : '约人见面'}</Button>
    : canContinue && <Button size="sm" variant={opening ? 'default' : 'ghost'} icon="play"
        disabled={sending || otherDraft.sending} busy={requesting}
        title={'让成员在' + roomChannelLabels[channel] + '中自由接话，会使用模型'}
        onClick={() => void invite()}>{opening ? '让他们开场' : phone ? '让他们接着聊' : '继续故事'}</Button>;
  const advanceAction = avg && !waitingToRead && live && segment && display && (chars < charsTotal || index < display.segments.length - 1)
    ? <Button size="sm" variant="ghost" onClick={advance}>{chars < charsTotal ? '显全本句' : '继续下一句'}<Icon name="chev-right" size={16}/></Button>
    : null;
  async function confirmTurn(kind: 'end'|'retract'|'regenerate') {
    if (!current) return;
    const active = current;
    setConfirming(true);
    const accepted = await confirm(kind === 'end'
      ? { title: '结束本场并封存？', description: '本次发言会成为在场成员的经历，封存后不能撤回或重新回答。房间仍可继续使用。', confirmLabel: '确认封存' }
      : kind === 'retract'
        ? { title: '撤回整段发言？', description: '这次发言的所有句子都会撤回。', confirmLabel: '确认撤回', tone: 'danger' }
        : { title: '让这位角色重新回答？', description: '新回答将替换这次发言的全部内容。', confirmLabel: '重新回答' });
    setConfirming(false);
    if (!accepted) return;
    setPanel(null);
    action(kind, { idempotencyKey: crypto.randomUUID(), turnId: active.turnId, revision: active.revision });
  }
  const titleWidth = size.width < 960 ? 6 : 12;
  const roomMenu = room && <DropdownMenu label={room.name.length > titleWidth ? room.name.slice(0, titleWidth - 1) + '…' : room.name} triggerAriaLabel={room.name + '的房间操作'}
    items={[
      { id: 'rename', label: '重命名房间', onSelect: () => setRenaming(true) },
      { id: 'director', label: '更换导演模型', onSelect: () => setDirectorOpen(true) },
      { id: 'stage', label: '群聊经历如何影响单人剧情', onSelect: () => setPanel('stage') },
      { id: 'end', label: '结束本场并封存', disabled: !current || current.sealed || current.status === 'generating',
        onSelect: () => void confirmTurn('end') },
    ]}/>;
  const short = size.width > 0 && size.width < 960;
  const compactTools = short && !phone && !avg;
  const toggleVoice=()=>{savePref('voice',!voice);setVoice(!voice);};
  const draw = !phone && current?.kind === 'role' && current.status === 'completed' && !current.deleted &&
    <Button size="sm" icon="image" busy={drawing} onClick={() => { setPanel(null); setImageMenu(true); }}>过场图</Button>;
  const turnTools=<div className="room-turn-tools">
    {!compactTools && draw}
    {loadedScene&&<Button size="sm" icon="expand" onClick={()=>{setPanel(null);setExpanded(true);}}>欣赏画面</Button>}
    {current&&!current.sealed&&!current.deleted&&current.status!=='generating'&&<>
      {current.speakerRoleId&&<Button size="sm" icon="refresh" onClick={()=>void confirmTurn('regenerate')}>让这位角色重新回答</Button>}
      <Button size="sm" icon="reset" onClick={()=>void confirmTurn('retract')}>撤回整段发言</Button></>}
  </div>;
  const recentScene = phone && room?.turns.filter(turn => channelOf(turn) === 'scene' && roomHistoryLine(turn) && !(turn === current && unread)).at(-1);
  const recentMessage = !phone && current && elsewhere && !unread && roomHistoryLine(current) ? current : null;
  const welcome = empty ? '在「成员」里勾选到场的人，就能面对面聊了。' : current ? '回到现场，接着刚才的故事。' : '写下第一句话，或点名一位成员先开口。';
  const tools = showTurnTools && (!compactTools || !current.sealed || loadedScene) && <ControlButton className="theater-turn-tools" onClick={() => setPanel('turn')}>
    <Icon name="more" size={16}/>这次发言
  </ControlButton>;
  return <div className="room-session" data-layout={avg ? 'avg' : phone ? 'phone' : 'split'} ref={frame}>
    <header className="room-toolbar" inert={expanded}>
      <div className="theater-strip room-title">
        {avg ? <IconButton variant="ghost" icon="chev-left" label="返回房间列表" onClick={onBack}/>
          : <Button variant="ghost" size="sm" icon="chev-left" title="返回房间列表" onClick={onBack}><span className={short ? 'sr-only' : undefined}>返回房间列表</span></Button>}
        {roomMenu}
      </div>
      <RoomChannels label="参与方式" value={channel} change={switchChannel} disabled={!room} compact={avg && short} draft={otherDraft.text ? other : undefined}/>
      {avg && seatStrip}
      <div className="theater-strip room-nav">
        {avg ? <>
          <IconButton variant="ghost" icon="accounts" label="房间成员" disabled={!room} onClick={() => setMembersOpen(true)}/>
          <IconButton variant="ghost" icon="notebook" label="故事手记" disabled={!room} onClick={() => setPanel('story')}/>
          <IconButton variant="ghost" icon="history" label="回看" disabled={!room} onClick={()=>setHistory('all')}/>
        </> : <>
          <Button variant="ghost" size="sm" icon="accounts" disabled={!room} aria-label="房间成员"
            title="分别选择到场和参与群聊的人" onClick={() => setMembersOpen(true)}>成员</Button>
          <Button variant="ghost" size="sm" icon="notebook" disabled={!room} title="故事手记" onClick={() => setPanel('story')}><span className={short ? 'sr-only' : undefined}>故事手记</span></Button>
          <Button variant="ghost" size="sm" icon="history" title="回看" disabled={!room} onClick={()=>setHistory('all')}><span className={short ? 'sr-only' : undefined}>回看</span></Button>
        </>}
        <IconButton variant="ghost" icon="tune" label="演出设置" onClick={()=>setPanel('settings')}/>
      </div>
    </header>
    {phone ? <aside className="room-phone-side" aria-label="故事一角">
      <img src={background} alt=""/>
      <div>
        <h2>{room?.name}</h2>
        <span>{seats.length} 位群成员{room?.ledger?.timeAndScene.location && ' · ' + room.ledger.timeAndScene.location}</span>
        {recentScene ? <><h3>上次见面 · {recentScene.name}</h3><p>{recentScene.content}</p></>
          : room?.premise ? <><h3>故事起点</h3><p>{room.premise}</p></> : <p>群里的约定，见面时也可以接着聊。</p>}
      </div>
    </aside> : <section className="room-stage" aria-label="房间舞台" inert={expanded} style={{backgroundImage:'url('+(visibleScene||backdrop)+')'}}>
      <ControlButton className="room-stage-advance" aria-label="从舞台推进对白" disabled={!live} onClick={advance}/>
      {!fullScene&&visible.map(s=>{const target=imageFor(s);const url=target&&readyImages.has(target)?target:homeFor(s);return <ControlButton key={s.roleId} className="room-portrait" data-no-advance
        ref={s.roleId === lead ? leadPortrait : undefined}
        data-speaker={s.roleId===lead} aria-label={'点名'+s.name} disabled={!s.available || requesting || sending || otherDraft.sending} onClick={()=>nominate(s.roleId)}>
        {url&&readyImages.has(url)&&<BustPicture src={url} mode={avg || visible.length > 1 ? "theater" : "bust"} className="room-bust"/>}<span className="room-face-target" aria-hidden="true"/><span>{s.name}</span></ControlButton>;})}
    </section>}
    <section className={avg ? "room-dialogue theater-panel" : "room-dialogue"} inert={expanded} aria-label={phone ? '手机群聊' : '房间对白'}>
      {!avg && seatStrip}
      {phone ? room && <RoomPhone room={room} atEnd={atEnd} onEnd={setAtEnd} history={() => setHistory('phone')}/> : <>
        {!avg && room && <SceneLog room={room} display={recentMessage ? undefined : display} nominate={nominate}/>}
        {recentMessage ? <ControlButton className="room-line room-transition" onClick={() => switchChannel('phone')} title="查看群消息">
          <strong><Icon name="phone" size={16}/>刚才在群里 · {recentMessage.name}<Icon name="chev-right" size={16}/></strong>
          <span>{recentMessage.content}</span>
        </ControlButton> : <ControlButton className="room-line" data-theater-scroll={avg || undefined} onClick={advance} aria-label={live ? '推进当前对白' : undefined}>
          {!display ? <span className="room-welcome">{room ? avg && room.premise ? room.premise : welcome : '正在打开房间…'}</span>
            : !avg ? <><strong>{live ? lineSpeaker ?? '旁白' : display.name}</strong><span>{visibleText}</span></>
            : <TheaterLine key={key + '/' + index} speaker={lineSpeaker} text={roomLine} visible={revealed}
                next={live && index < display.segments.length - 1}/>}
        </ControlButton>}
      </>}
      {!avg && !phone && !short && showTurnTools && turnTools}
      {avg && <div className="room-line-tools">
        {nextSpeaker && <span className="room-pending" role="status">下一位 · {nextSpeaker.name}</span>}
        {tools}
      </div>}
      <div className="room-reply">
        <div className="room-feedback">
        {current?.status==='generating'&&<small role="status">{current.name} {channelOf(current) === 'phone' ? '正在输入…' : '正在发言…'}</small>}
        {room?.ready && !room.waitReason && current?.status !== 'generating' && <small role="status">正在等成员接话…</small>}
        {room && !hasAudience && !empty && <small role="status">选中的成员暂时都收不到消息。</small>}
        {hasAudience && room?.waitReason==='PLAYER' && current?.status === 'completed' && <small role="status">等你接话</small>}
        {room?.waitReason==='ROLE_UNAVAILABLE'&&<small role="status">这位成员暂时无法发言，可以改点其他人。</small>}
        {room?.sharedWorldbook?.stale && <Button size="sm" variant="ghost" icon="warning"
          onClick={() => setPanel('story')}>世界书暂停共享，重新选择</Button>}
        {room?.waitReason==='TOOL_BACKGROUND'&&<small role="status">工具正在后台处理，结果返回后将继续这次发言。</small>}
        {room?.waitReason==='ROOM_DIRECTOR_UNAVAILABLE'&&<div className="room-setting"><small role="alert">指定导演不可用</small>
          <Button size="sm" variant="primary" onClick={() => setDirectorOpen(true)}>更换导演模型</Button></div>}
        {room?.waitReason==='ROLE_BUSY'&&<small role="status">正在等待角色空闲，可改点其他成员。</small>}
        {current?.status==='failed'&&<small role="status">角色生成失败，请检查模型后继续。</small>}
        {current?.status==='interrupted'&&<small role="status">发言已中断。</small>}
        {drawing&&<small role="status">{imageJob.status === 'queued' ? '过场图已排队…' : '正在绘制过场图…'}</small>}
        {imageJob?.status==='failed'&&<small role="status">过场图生成失败，可重新绘制。</small>}
        {(sendError || error) && <p role="alert">{sendError || error}</p>}
        {live && progressError?.turn === key && <>
          <span role="alert">{progressError.text}</span>
          <Button size="sm" onClick={() => { setProgressError(undefined); setRetry(value => value + 1); }}>重试阅读确认</Button>
        </>}
        {!avg && nextSpeaker && <small role="status">下一位 · {nextSpeaker.name}</small>}
        {compactTools && showTurnTools && draw}
        {(phone || compactTools) && tools}
        {!avg && continueAction}
        </div>
        <TheaterReply theater={avg} open={inputOpen} hasDraft={!!draft} input={inputRef}
          onOpenChange={setInputOpen} secondary={avg ? advanceAction ?? continueAction : null}>
          <form onSubmit={event => { event.preventDefault(); void send(); }}>
            <Textarea ref={inputRef} aria-label={phone ? '群消息' : '房间消息'} maxLength={32000} disabled={!room}
              placeholder={!hasAudience ? '可以先写草稿，选好成员后再发送…' : phone ? '发一条群消息…' : '说点什么，或写下动作…（心声：只有自己可见）'} variant={avg ? 'inline' : 'default'}
              onKeyDown={event => sendOnEnter(event, composing.current !== null, () => event.currentTarget.form?.requestSubmit())}
              onCompositionStart={() => {
                endComposition();
                typing.current?.input();
                composing.current = window.setInterval(() => typing.current?.input(), 500);
              }}
              onCompositionEnd={() => { endComposition(); typing.current?.input(); }}
              onBlur={stopTyping}
              rows={avg ? 1 : 2} value={draft} onChange={event => {
                drafts.edit(id, event.target.value, channel);
                typing.current?.input();
              }}/>
            <Button type="submit" variant="primary" size="sm" icon="send" disabled={!hasAudience || !draft.trim() || otherDraft.sending || requesting}
              busy={sending}>{phone ? '发到群里' : '发送'}</Button>
          </form>
        </TheaterReply>
      </div>
    </section>
    {expanded&&loadedScene&&<ControlButton autoFocus className="room-expanded" aria-label="返回当前对白" onClick={()=>setExpanded(false)}><img src={loadedScene} alt="过场图"/></ControlButton>}
    <Modal className="room-options-modal" open={panel==='settings'} title="演出设置" onClose={()=>setPanel(null)}>
      <div className="room-options room-modal-content">
        <Field label="同场对话布局"><Select value={avgSetting ? 'avg' : 'book'} onChange={event => {
          const next = event.target.value === 'avg'; savePref('avg', next); setAvg(next);
        }}><option value="book">书页对白</option><option value="avg">传统 AVG 剧场</option></Select></Field>
        {ambience}
        <Switch layout="trailing" checked={voice} onCheckedChange={toggleVoice} label="自动播放语音" hideValue/>
        <Switch layout="trailing" checked={showImages} onCheckedChange={value => {
          savePref('scene', value); setShowImages(value); setManualScene('');
        }} label="自动展示已有过场图" hideValue/>
        <small>同场对话与单人对话共用播放和展示偏好。新图按发言角色的自动生成设置和房间冷却时间绘制，可能产生费用。手机群聊仅显示文字。</small>
        <div className="room-setting"><span>{seats.length} 位{phone ? '在群里' : '在场'}</span>
          <Button icon="accounts" size="sm" disabled={!room} onClick={()=>{setPanel(null);setMembersOpen(true);}}>管理成员</Button>
        </div>
      </div>
    </Modal>
    {panel === 'stage' && room && <RoomStageDialog roomId={id} name={room.name} close={() => setPanel(null)}/>}
    {panel === 'story' && room && <RoomStory room={room} path={path} close={() => setPanel(null)}
      apply={snapshot => sync.current?.receive(snapshot)}/>}
    <Modal className="room-options-modal" open={panel==='turn'} title="这次发言" onClose={()=>setPanel(null)}><div className="room-modal-content">{turnTools}</div></Modal>
    {directorOpen && room && <ChangeDirector room={room} close={() => setDirectorOpen(false)}
      resume={room.waitReason === 'ROOM_DIRECTOR_UNAVAILABLE'} onSaved={saved => {
        sync.current?.metadata(saved);
        if (room.waitReason === 'ROOM_DIRECTOR_UNAVAILABLE') void invite();
      }}/>}
    {renaming && room && <RenameRoom room={room} close={() => setRenaming(false)}
      onSaved={saved => sync.current?.metadata(saved)}/>}
    {membersOpen && room && <RoomPresence room={room} roles={roles} channel={channel} close={() => setMembersOpen(false)}
      locked={requesting || sending || otherDraft.sending || current?.status === 'generating' || (!!room.ready && !room.waitReason)}
      save={body => command('presence', body)}/>}
    <Modal className="room-options-modal" open={imageMenu} title="房间过场图" onClose={()=>setImageMenu(false)}>
      <div className="room-options room-modal-content">
        {sceneOptions?.reason && <p>{sceneOptions.reason}</p>}
        {sceneOptions?.layers.map(layer=><Button key={layer} disabled={drawing && imageJob.layer === layer} onClick={()=>{
        if(!display || display !== current || current.status !== 'completed')return;
        setImageMenu(false);
        setManualScene(key);
        action('scene',{turnId:display.turnId,revision:display.revision,layer});
      }}>{layer==='background'?'只换背景':'人物与背景'}</Button>)}</div>
    </Modal>
    <Modal open={!!history} title="房间回看" onClose={()=>setHistory(null)}>
      {history && room && <RoomHistory path={path} room={room} initial={history}/>}
    </Modal>
  </div>;
}
