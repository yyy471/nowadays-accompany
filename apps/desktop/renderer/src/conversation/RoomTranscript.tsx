import { WindowedList } from './WindowedList';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { RoomFace } from './RoomDirectory';
import { appearanceAssetUrl } from '../types';
import { Button, ControlButton, Icon, SearchInput, Select } from '../ui';
import { RoomChannels } from './RoomStory';
import { useHistorySearch } from './history-search';
import { dateLabel, dayKey, keyToDate, termsFor } from './history';
import { audienceNames, channelOf, nominationIssue, replyTarget, roomChannelLabels, roomHistoryLine, roomListeners } from './room-performance';
import { mergeRoomHistory, type Page, type RoomChannel, type Snapshot, type Turn } from './room-sync';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function Time({ value }: { value?: string }) {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const label = "消息记录时间 " + new Date(time).toLocaleString('zh-CN');
  return <time dateTime={value} title={label} aria-label={label}>{clock.format(time)}</time>;
}

export function AudienceDetails({ room, turn }: { room: Snapshot; turn: Turn }) {
  const view = turn.audience;
  const ids = view?.listenerIds ?? turn.witnesses;
  if (!ids) return null;
  const phone = channelOf(turn) === 'phone';
  const addressed = view?.addressedIds ?? turn.addressedTo;
  const origin = !view ? '来源未记录' : view.originKind === 'restricted_mobile' ? '真实移动端（受限授权）' :
    phone ? '桌面手机群聊' : '桌面同场对话';
  const reply = turn.replyToTurnId && room.turns.find(t => t.turnId === turn.replyToTurnId &&
    t.revision === (turn.replyToRevision ?? 1) && roomHistoryLine(t));
  return <details className="room-audience-details">
    <summary>{origin}{view && !phone && ' · ' + view.zoneLabel} · {ids.length} 位听众</summary>
    <div>{phone ? '当时可见' : '当时在场'}　{audienceNames(room, ids, turn) || '仅自己'}</div>
    {!!addressed?.length && <div>对谁说　{audienceNames(room, addressed, turn)}</div>}
    {reply && <div>回应　{reply.name} · {roomChannelLabels[channelOf(reply)]}</div>}
  </details>;
}

export function RoomHistory({ path, room, initial }: { path: string; room: Snapshot; initial: RoomChannel | 'all' }) {
  const [replay, setReplay] = useState<Page>({ turns: room.turns, nextBefore: room.nextBefore });
  const before = replay.nextBefore;
  useLayoutEffect(() => {
    setReplay(current => mergeRoomHistory(current, { turns: room.turns, nextBefore: room.nextBefore }));
  }, [room.turns, room.nextBefore]);
  const [filter, setFilter] = useState<RoomChannel | 'all'>(initial);
  const [query, setQuery] = useState('');
  const [speaker, setSpeaker] = useState('');
  const [date, setDate] = useState('');
  const [imageId, setImageId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  // 重连后回看范围可能重置，旧页不能再修改滚动位置或显示上一次的错误。
  useLayoutEffect(() => {
    setBusy(false);
    setError('');
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [before]);
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | null>(null);
  const previousTop = useRef(0);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight - (anchor.current ?? 0);
    previousTop.current = node.scrollTop;
    anchor.current = null;
  }, [before, filter, speaker, date, query]);
  async function older() {
    if (!before || busy || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const page = await api<Page>(path + '/history?before=' + before, { signal: controller.signal });
      if (page.nextBefore !== null && page.nextBefore >= before) throw new Error('无法继续往前读取，请重试。');
      const node = scroller.current;
      if (!controller.signal.aborted && node) {
        anchor.current = node.scrollHeight - node.scrollTop;
        setReplay(current => current.nextBefore === before
          ? { turns: page.turns.concat(current.turns), nextBefore: page.nextBefore }
          : current);
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '读取对话失败。');
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const day = date ? keyToDate(date) : null;
  const lookup = useHistorySearch<Page>(path + '/history/search', before, {
    query, channel: filter === 'all' ? undefined : filter, speaker: speaker || undefined,
    day: day ? [day.toISOString(), new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).toISOString()] : undefined
  });
  const records = useMemo(() => {
    const all = [...lookup.pages.flatMap(page => page.turns), ...replay.turns];
    return all.filter(roomHistoryLine).map(turn => ({
      turn,
      author: turn.speakerRoleId ? 'role:' + turn.speakerRoleId : turn.kind,
      day: turn.createdAt ? dayKey(turn.createdAt) : '',
      text: turn.content.toLocaleLowerCase(),
    }));
  }, [replay.turns, lookup.pages]);
  const names = new Map(records.map(({ author, turn }) => [author, turn.name]));
  const dates = [...new Set(records.map(row => row.day).filter(Boolean))].reverse();
  const terms = termsFor(query);
  const filtered = Boolean(terms.length || speaker || date);
  const turns = records.filter(row => (filter === 'all' || channelOf(row.turn) === filter) &&
    (!speaker || row.author === speaker) && (!date || row.day === date) && terms.every(term => row.text.includes(term)));
  return <div className="room-replay room-modal-content">
    <RoomChannels label="回看范围" value={filter} all change={value => { setFilter(value); setImageId(''); }}/>
    <div className="room-history-tools">
      <SearchInput label="搜索房间发言" placeholder="查找发言内容" value={query} onChange={event => setQuery(event.target.value)}
        clear={{ label: '清除关键词', onClear: () => setQuery('') }}/>
      <Select aria-label="发言人" value={speaker} onChange={event => setSpeaker(event.target.value)}>
        <option value="">全部发言人</option>
        {[...names].map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </Select>
      <Select aria-label="发言日期" value={date} onChange={event => setDate(event.target.value)}>
        <option value="">全部日期</option>
        {dates.map(day => <option key={day} value={day}>{dateLabel(day)}</option>)}
      </Select>
    </div>
    <div className="room-setting">
      <small role="status">{turns.length} 条发言{lookup.status && ' · ' + lookup.status}</small>
      {(filtered || filter !== 'all') && <Button size="sm" variant="ghost" onClick={() => {
        setDate(''); setSpeaker(''); setQuery(''); setFilter('all'); setImageId('');
      }}>清空条件</Button>}
    </div>
    <div className="room-history" ref={scroller} onScroll={event => {
      const top = event.currentTarget.scrollTop;
      if (!error && !filtered && top < previousTop.current && top <= 64) void older();
      previousTop.current = top;
    }}>
      {lookup.more && <Button size="sm" busy={lookup.busy} onClick={lookup.load}>{lookup.failed ? '重新查找' : '更早的匹配发言'}</Button>}
      {!lookup.active && before && <Button size="sm" busy={busy} onClick={() => void older()}>{error ? '重试' : '加载更早的对白'}</Button>}
      {error && <p role="alert">{error}</p>}
      {turns.length ? <WindowedList items={turns} identity={row => row.turn.turnId}>{({ turn, day }, index) =>
        <article key={turn.turnId}>
          {day && day !== turns[index - 1]?.day && <h4>{dateLabel(day)}</h4>}
          <header><strong>{turn.name}{turn.status === 'interrupted' && '（已中断）'}</strong>
            <span><Icon name={channelOf(turn) === 'phone' ? 'phone' : 'accounts'} size={15}/>{roomChannelLabels[channelOf(turn)]}</span>
            <Time value={turn.createdAt}/>
          </header>
          <p>{turn.content}</p>
          <AudienceDetails room={room} turn={turn}/>
          {turn.scene && <>
            <Button size="sm" icon="image" aria-expanded={imageId === turn.scene.assetId}
              onClick={() => setImageId(imageId === turn.scene?.assetId ? '' : turn.scene!.assetId)}>
              {imageId === turn.scene.assetId ? '收起过场图' : '查看过场图'}
            </Button>
            {imageId === turn.scene.assetId && <img src={path + '/images/' + encodeURIComponent(imageId)} alt="过场图"/>}
          </>}
        </article>}</WindowedList> : <p>{lookup.busy || lookup.failed ? lookup.status : before && !lookup.active ? '这段记录里还没有匹配的发言，可以继续往前查看。' : filtered ? '没有符合条件的发言。' : '还没有可以回看的发言。'}</p>}
    </div>
  </div>;
}

type DirectMember = (roleId: string) => (() => void) | undefined;

function MessageFace({ turn, room, directMember }: { turn: Turn; room: Snapshot; directMember: DirectMember }) {
  const id = turn.speakerRoleId;
  const seat = turn.seatSnapshot?.roleId === id ? turn.seatSnapshot : room.seats.find(person => person.roleId === id);
  const image = seat?.homeAssetId ?? turn.assetId ?? seat?.assetId;
  const face = <RoomFace name={turn.name} url={id && image ? appearanceAssetUrl(id, image) : undefined}/>;
  const open = id && directMember(id);
  return open ? <ControlButton className="room-private" title={'和' + turn.name + '单聊'}
    aria-label={'和' + turn.name + '单聊'} onClick={open}>{face}</ControlButton> : face;
}

// 新消息只在用户跟随末尾时滚入视口。上翻或收起手机时不替未读消息交棒。
export function RoomPhone({ room, atEnd, onEnd, history, position, directMember }: {
  directMember: DirectMember;
  position: { phoneScroll?: number };
  room: Snapshot; atEnd: boolean; onEnd: (end: boolean) => void; history: () => void;
}) {
  const messages = room.turns.filter(turn => channelOf(turn) === 'phone' && (roomHistoryLine(turn) ||
    (!turn.deleted && turn.status === 'generating' && turn.segments.length)));
  const last = messages.at(-1);
  const list = useRef<HTMLDivElement>(null);
  const latestId = useRef(last?.turnId);
  const follow = useRef(position.phoneScroll === undefined);
  useLayoutEffect(() => {
    const node = list.current;
    if (node && position.phoneScroll !== undefined) {
      node.scrollTop = position.phoneScroll;
      follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 24;
      onEnd(follow.current);
    }
  }, [position]);
  function latest() {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
    follow.current = true;
    position.phoneScroll = undefined;
    onEnd(true);
  }
  useLayoutEffect(() => {
    if (follow.current || (last?.kind === 'user' && last.turnId !== latestId.current)) latest();
    latestId.current = last?.turnId;
  }, [last?.turnId, last?.revision, last?.segments.length, last?.status]);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (follow.current || node.scrollHeight <= node.clientHeight) latest();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div className="room-phone">
    <div className="room-thread" role="log" aria-label="群消息" ref={list} onScroll={event => {
      const node = event.currentTarget;
      follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 24;
      position.phoneScroll = follow.current ? undefined : node.scrollTop;
      onEnd(follow.current);
    }}>
      {room.nextBefore && <Button size="sm" variant="ghost" icon="history" onClick={history}>回看更早的消息</Button>}
      {!messages.length && <div className="room-welcome">
        <Icon name="messages" size={26}/>
        <strong>{room.turns.length ? '在群里接着聊' : '第一条群消息'}</strong>
        <p>{room.premise && !room.turns.length ? room.premise : '在「成员」里选好一起聊天的人，就能发消息或点名让人先说。'}</p>
      </div>}
      {messages.map(turn => {
        const target = replyTarget(turn, room);
        return <article key={turn.turnId} data-kind={turn.kind}>
          {turn.kind === 'role' && <MessageFace turn={turn} room={room} directMember={directMember}/>}
          <div>
            <header><strong>{turn.name}</strong>{target && <span>回应 {target}</span>}
              {turn.audience?.originKind === 'restricted_mobile' && <span>受限移动端</span>}
              {turn.status === 'interrupted' && <span>已中断</span>}<Time value={turn.createdAt}/></header>
            <p>{turn.status === 'generating' ? turn.segments.map(segment => segment.text).join('') : turn.content}</p>
          </div>
        </article>;
      })}
    </div>
    {!atEnd && <Button className="room-latest" size="sm" icon="down" onClick={latest}>回到最新</Button>}
  </div>;
}

export function SceneLog({ room, display, nominate, position, directMember }: {
  directMember: DirectMember;
  position: { sceneScroll?: number };
  room: Snapshot; display?: Turn; nominate: (id: string) => void;
}) {
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(position.sceneScroll === undefined);
  const entries = room.turns.filter(turn => turn !== display && channelOf(turn) === 'scene' && roomHistoryLine(turn)).slice(-30);
  const last = entries.at(-1);
  useLayoutEffect(() => {
    const node = log.current;
    if (!node) return;
    if (position.sceneScroll !== undefined) node.scrollTop = position.sceneScroll;
    const observer = new ResizeObserver(() => {
      if (follow.current) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [position]);
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
  }, [last?.turnId, last?.revision]);
  return <div className="room-log" ref={log} onScroll={event => {
    const node = event.currentTarget;
    follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 24;
    position.sceneScroll = follow.current ? undefined : node.scrollTop;
  }}>
    {!room.nextBefore && room.premise && <p className="room-premise"><strong>故事起点</strong>{room.premise}</p>}
    {entries.map(turn => <p className="room-log-entry" key={turn.turnId}>
      {turn.speakerRoleId && <MessageFace turn={turn} room={room} directMember={directMember}/>}
      <span>
        {turn.speakerRoleId && roomListeners(room, 'scene').some(s => s.roleId === turn.speakerRoleId && !nominationIssue(s))
          ? <ControlButton data-no-advance title={'点名' + turn.name + '接话，会使用模型'} onClick={() => nominate(turn.speakerRoleId!)}>{turn.name}</ControlButton>
          : <strong>{turn.name}</strong>}{turn.status === 'interrupted' && '（已中断）'}　{turn.content}
      </span>
    </p>)}
  </div>;
}
