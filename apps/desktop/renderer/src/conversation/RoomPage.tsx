import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { RoomDrafts } from './room-drafts';
import { segmentSpeechKey } from './segment-voice-key';
import { AUTO_DEBOUNCE_MS } from './segment-voice-player';
import { createTypingState } from './typing-state';
import { openEventStream } from './event-stream';
import { api, apiBinary } from '../api';
import { appearanceAssetUrl, type RoleListItem } from '../types';
import { BustPicture, useFrameSize, portraitMetrics } from '../components/BustPortrait';
import { Button, Checkbox, ControlButton, Field, Icon, IconButton, Input, Modal, useConfirm, Switch, Textarea, UiThemeScope, useMotionPolicy } from '../ui';
import { useRoleFaces } from '../components/use-role-faces';
import { TheaterLine, TheaterReply } from './TheaterLine';
import { decodeStageFrame } from './stage-frame';
import { useSpriteMotion } from './sprite-motion';
import { AsyncBoundary, Disclosure, DropdownMenu, Select } from '../ui';
import { useStudyAmbience } from './StudyAmbience';
import { useThemePreset } from '../ui/presets';
import { sendOnEnter } from './composer-keys';
import type { Resource } from '../components/config/settings-shared';
import { modelSetup, type OnboardingBinding, type OnboardingResource } from '../components/home/onboarding-steps';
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
  const unavailable = roles.filter(role => role.status !== 'ready');
  const faces = useRoleFaces(available.map(role => role.roleId), true);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    if (!roles.some(role => role.status === 'ready')) return;
    const resources = api<{ items: OnboardingResource[] }>('/v1/resources', { signal });
    void Promise.all(roles.filter(role => role.status === 'ready').map(async role => {
      const path = '/v1/roles/' + encodeURIComponent(role.roleId);
      try {
        const [models, bindings, activity] = await Promise.all([resources,
          api<{ items: OnboardingBinding[] }>(path + '/bindings', { signal }),
          api<{ activity: { state: string } }>(path + '/activity', { signal })]);
        const setup = modelSetup(models.items, bindings.items);
        const reason = setup.disabledServiceId ? '模型服务已停用' : !setup.hasChatBinding ? '未设置对话模型'
          : activity.activity.state === 'stopped' ? '已停止活动' : activity.activity.state === 'stopping' ? '正在收尾' : '';
        return [role.roleId, reason];
      } catch { return [role.roleId, '状态未知']; }
    })).then(entries => { if (!signal.aborted) setReasons(Object.fromEntries(entries)); });
    return () => request.abort();
  }, [roles]);
  if (!roles.length) return <p>还没有可以加入房间的角色。</p>;
  return <div className="room-members">{available.map(role => {
    const face = faces[role.roleId];
    return <label key={role.roleId}>
      {face ? <BustPicture className="room-member-face" src={face.url} mode="head"/>
        : <span className="room-member-face" aria-hidden="true"><Icon name="person" size={18}/></span>}
      <span>{role.displayName}{reasons[role.roleId] && <small>{reasons[role.roleId]}</small>}</span>
      <Checkbox checked={checked(role.roleId)} onChange={event => onChange(role.roleId, event.target.checked)}/>
    </label>;
  })}{unavailable.map(role => <small key={role.roleId}>{role.displayName} · {role.initError ? '初始化失败' : '正在准备'}</small>)}</div>;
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

function RoomHistory({ path, room }: { path: string; room: Snapshot }) {
  const [pages, setPages] = useState<Page[]>([]);
  const [imageId, setImageId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (!pages.length) node.scrollTop = node.scrollHeight;
    else if (anchor.current !== null) node.scrollTop = node.scrollHeight - anchor.current;
    anchor.current = null;
  }, [pages]);
  const before = pages.length ? pages[0]!.nextBefore : room.nextBefore;
  async function older() {
    if (!before || busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const page = await api<Page>(path + '/history?before=' + before, { signal: controller.signal });
      const node = scroller.current;
      if (!controller.signal.aborted && node) {
        anchor.current = node.scrollHeight - node.scrollTop;
        setPages(items => [page, ...items]);
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorText(reason));
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  const turns = [...pages.flatMap(page => page.turns), ...room.turns].filter(roomHistoryLine);
  return <div className="room-history room-modal-content" ref={scroller} onScroll={event => {
    if (!error && event.currentTarget.scrollTop <= 24) void older();
  }}>
    {before && <Button size="sm" busy={busy} onClick={() => void older()}>{error ? '重试' : '加载更早的对白'}</Button>}
    {error && <p role="alert">{error}</p>}
    {turns.length ? turns.map(turn =>
      <article key={turn.turnId}><strong>{turn.name}{turn.status === 'interrupted' && '（已中断）'}</strong><p>{turn.content}</p>
        {turn.scene && <>
          <Button size="sm" icon="image" aria-expanded={imageId === turn.scene.assetId}
            onClick={() => setImageId(imageId === turn.scene?.assetId ? '' : turn.scene!.assetId)}>
            {imageId === turn.scene.assetId ? '收起过场图' : '查看过场图'}
          </Button>
          {imageId === turn.scene.assetId && <img src={path + '/images/' + encodeURIComponent(imageId)} alt="过场图"/>}
        </>}
      </article>) : <p>还没有可以回看的对白。</p>}
  </div>;
}

export function RoomPage({roles,onBack,drafts}:{roles:RoleListItem[];onBack:()=>void;drafts:RoomDrafts}){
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
  const name = customName ?? members.map(id => roles.find(role => role.roleId === id)?.displayName).filter(Boolean).join('、').slice(0, 100);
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
      setSelected(room.roomId);setShowCreate(false);setName(null);setMembers([]);setAdvanced(false);setService('');setModel('');
      setPolicy('isolated');
    } catch(e){setError(errorText(e));}finally{setCreating(false);}
  }
  const formOpen = showCreate || (!loading && !listError && list.length === 0);
  return <UiThemeScope theme="xiacheng" className="dialogue-host">
    {selected?<RoomSession drafts={drafts} key={selected} id={selected} roles={roles} onBack={()=>{setLoading(true);setList([]);setSelected('');}}/>:<section className="room-library">
      <header className="room-heading">
        <IconButton icon="chev-left" variant="ghost" label={formOpen && list.length ? '返回房间列表' : '返回桌面'}
          disabled={creating} onClick={() => formOpen && list.length ? setShowCreate(false) : onBack()}/>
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
            <Field label="房间名称"><Input aria-label="房间名称" placeholder="选择成员后自动命名" maxLength={100}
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
          </form>
          <footer className="room-heading"><span className="room-count" role="status">已选 {members.length} 位</span>
            <Button form="room-create" type="submit" icon="plus" variant="primary" busy={creating}
              disabled={!name.trim() || !members.length || (!!service && !model.trim())}>创建房间</Button></footer>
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
  const [panel,setPanel]=useState<'settings'|'turn'|'stage'|null>(null);
  const [inputOpen,setInputOpen]=useState(false);
  const inputRef=useRef<HTMLTextAreaElement>(null);
  const path=roomsPath+'/'+encodeURIComponent(id);
  const [room,setRoom]=useState<Snapshot|null>(null),[error,setError]=useState('');
  const sync = useRef<ReturnType<typeof createRoomSync> | null>(null);
  const [clientId] = useState(() => crypto.randomUUID());
  const [avg,setAvg]=useState(()=>pref('avg')),[history,setHistory]=useState(false);
  const { text: draft, sending, error: sendError } = useSyncExternalStore(drafts.subscribe, () => drafts.get(id));
  const [voice,setVoice]=useState(()=>pref('voice'));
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
  const loadedScene = sceneUrl === readyScene ? sceneUrl : null;
  const visibleScene = showImages || manualScene === key ? loadedScene : null;
  const fullScene = !!visibleScene && scene?.layer === 'full_scene';
  const paused=hidden||renaming||directorOpen||confirming||panel!==null||history||membersOpen||imageMenu||expanded;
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
    if (await drafts.send(id, body => command('messages', body))) setInputOpen(false);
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
  const canContinue = room && room.waitReason !== 'ROOM_DIRECTOR_UNAVAILABLE' && !live && current?.status !== 'generating';
  const continueAction = canContinue && <Button size="sm" variant="ghost" icon="play"
    onClick={() => action('continue', { idempotencyKey: crypto.randomUUID() })}>继续互动</Button>;
  const advanceAction = avg && live && segment && display && (chars < charsTotal || index < display.segments.length - 1)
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
  const roomMenu = room && <DropdownMenu label={room.name.length > 12 ? room.name.slice(0, 11) + '…' : room.name} triggerAriaLabel={room.name + '的房间操作'}
    items={[
      { id: 'rename', label: '重命名房间', onSelect: () => setRenaming(true) },
      { id: 'director', label: '更换导演模型', onSelect: () => setDirectorOpen(true) },
      { id: 'stage', label: '群聊经历如何影响单人剧情', onSelect: () => setPanel('stage') },
      { id: 'end', label: '结束本场并封存', disabled: !current || current.sealed || current.status === 'generating',
        onSelect: () => void confirmTurn('end') },
    ]}/>;
  const toggleVoice=()=>{savePref('voice',!voice);setVoice(!voice);};
  const turnTools=<div className="room-turn-tools">
    {current?.kind==='role'&&current.status==='completed'&&!current.deleted&&<Button size="sm" icon="image" busy={drawing} onClick={()=>{setPanel(null);setImageMenu(true);}}>过场图</Button>}
    {loadedScene&&<Button size="sm" icon="expand" onClick={()=>{setPanel(null);setExpanded(true);}}>欣赏画面</Button>}
    {current&&!current.sealed&&!current.deleted&&current.status!=='generating'&&<>
      {current.speakerRoleId&&<Button size="sm" icon="refresh" onClick={()=>void confirmTurn('regenerate')}>让这位角色重新回答</Button>}
      <Button size="sm" icon="reset" onClick={()=>void confirmTurn('retract')}>撤回整段发言</Button></>}
  </div>;
  return <div className="room-session" data-layout={avg?'avg':'split'} ref={frame}>
    <header className="room-toolbar" inert={expanded}>
      {avg ? <>
        <div className="theater-strip"><IconButton variant="ghost" icon="chev-left" label="返回房间列表" onClick={onBack}/>{roomMenu}</div>
        {seatStrip}
        <div className="theater-strip">
          <IconButton variant="ghost" icon="history" label="回看" onClick={()=>setHistory(true)}/>
          <IconButton variant="ghost" icon="tune" label="演出设置" onClick={()=>setPanel('settings')}/>
        </div>
      </> : <>
        <Button variant="ghost" size="sm" icon="chev-left" onClick={onBack}>返回房间列表</Button>
        <div className="room-title">{roomMenu}</div>
        <Button variant="ghost" size="sm" icon="history" onClick={()=>setHistory(true)}>回看</Button>
        <IconButton variant="ghost" icon="tune" label="演出设置" onClick={()=>setPanel('settings')}/>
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
          <Icon name="more" size={16}/>这次发言
        </ControlButton>}
      </div>}
      <div className="room-reply">
        {current?.status==='generating'&&<small role="status">{current.name} 正在发言…</small>}
        {room?.waitReason==='TOOL_BACKGROUND'&&<small role="status">工具正在后台处理，结果返回后将继续这次发言。</small>}
        {room?.waitReason==='ROOM_DIRECTOR_UNAVAILABLE'&&<div className="room-setting"><small role="alert">指定导演不可用</small>
          <Button size="sm" variant="primary" onClick={() => setDirectorOpen(true)}>更换导演模型</Button></div>}
        {room?.waitReason==='ROLE_BUSY'&&<small role="status">正在等待角色空闲，可改点其他成员。</small>}
        {current?.status==='failed'&&<small role="status">角色生成失败，请检查模型后继续。</small>}
        {current?.status==='interrupted'&&<small role="status">发言已中断。</small>}
        {drawing&&<small role="status">{imageJob.status === 'queued' ? '过场图已排队…' : '正在绘制过场图…'}</small>}
        {imageJob?.status==='failed'&&<small role="status">过场图生成失败，可重新绘制。</small>}
        {(sendError || error) && <p role="alert">{sendError || error}</p>}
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
                drafts.edit(id, event.target.value);
                typing.current?.input();
              }}/>
            <Button type="submit" variant="primary" size="sm" icon="send" disabled={!draft.trim()} busy={sending}>发送</Button>
          </form>
        </TheaterReply>
      </div>
    </section>
    {expanded&&loadedScene&&<ControlButton autoFocus className="room-expanded" aria-label="返回当前对白" onClick={()=>setExpanded(false)}><img src={loadedScene} alt="过场图"/></ControlButton>}
    <Modal className="room-options-modal" open={panel==='settings'} title="演出设置" onClose={()=>setPanel(null)}>
      <div className="room-options room-modal-content">
        <Field label="对话布局"><Select value={avg ? 'avg' : 'book'} onChange={event => {
          const next = event.target.value === 'avg'; savePref('avg', next); setAvg(next);
        }}><option value="book">书页对白</option><option value="avg">传统 AVG 剧场</option></Select></Field>
        {ambience}
        <Switch layout="trailing" checked={voice} onCheckedChange={toggleVoice} label="自动播放语音" hideValue/>
        <Switch layout="trailing" checked={showImages} onCheckedChange={value => {
          savePref('scene', value); setShowImages(value); setManualScene('');
        }} label="自动展示已有过场图" hideValue/>
        <small>播放和展示偏好与单人对话共用。新图按发言角色的自动生成设置和房间冷却时间绘制，可能产生费用。</small>
        <div className="room-setting"><span>{seats.length} 位在场</span>
          <Button icon="accounts" size="sm" onClick={()=>{setPanel(null);setMembersOpen(true);}}>在场成员</Button>
        </div>
      </div>
    </Modal>
    {panel === 'stage' && room && <RoomStageDialog roomId={id} name={room.name} close={() => setPanel(null)}/>}
    <Modal className="room-options-modal" open={panel==='turn'} title="这次发言" onClose={()=>setPanel(null)}><div className="room-modal-content">{turnTools}</div></Modal>
    {directorOpen && room && <ChangeDirector room={room} close={() => setDirectorOpen(false)}
      resume={room.waitReason === 'ROOM_DIRECTOR_UNAVAILABLE'} onSaved={saved => {
        sync.current?.metadata(saved);
        if (room.waitReason === 'ROOM_DIRECTOR_UNAVAILABLE') action('continue', { idempotencyKey: crypto.randomUUID() });
      }}/>}
    {renaming && room && <RenameRoom room={room} close={() => setRenaming(false)}
      onSaved={saved => sync.current?.metadata(saved)}/>}
    <Modal open={membersOpen} title="在场成员" onClose={()=>setMembersOpen(false)}>
      <div className="room-options room-modal-content">
      <RoomMembers roles={roles} checked={id => seats.some(seat => seat.roleId === id)}
        onChange={(roleId, present) => action('presence', { idempotencyKey: crypto.randomUUID(), roleId, present })}/>
      </div>
    </Modal>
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
    <Modal open={history} title="房间回看" onClose={()=>setHistory(false)}>
      {history && room && <RoomHistory path={path} room={room}/>}
    </Modal>
  </div>;
}
