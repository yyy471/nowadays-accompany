import { useEffect, useId, useRef, useState } from 'react';
import { RoomPublicPosition } from './RoomPublicPosition';
import { api } from '../api';
import { Button, Field, Icon, Input, Modal, Select, Textarea, useConfirm } from '../ui';
import { audienceLabel, channelOf, replyTarget, roomChannelLabels, roomHistoryLine, roomPersonName, seatPresent } from './room-performance';
import type { RoomChannel, Snapshot, WorldbookOption, WorldbookRef } from './room-sync';

export function RoomMemoryNote() {
  return <div className="room-memory-note">
    <Icon name="messages" size={17}/>
    <p>每位角色都可能想起和你单聊过的事。要不要当众提起，取决于角色的性格、你们的关系和当时的场合。</p>
  </div>;
}

export function RoomChannels(props: {
  label: string; disabled?: boolean;
} & ({ all?: false; value: RoomChannel; change: (value: RoomChannel) => void } |
     { all: true; value: RoomChannel | 'all'; change: (value: RoomChannel | 'all') => void })) {
  const name = useId();
  const options = props.all ? ['all', 'scene', 'phone'] as const : ['scene', 'phone'] as const;
  return <div className="room-channels" role="radiogroup" aria-label={props.label}>
    {options.map(value => <label key={value} title={value === 'all' ? '全部' : roomChannelLabels[value]}>
      <Input className="sr-only" type="radio" name={name} value={value} checked={props.value === value} disabled={props.disabled}
        aria-label={value === 'all' ? '全部' : roomChannelLabels[value]}
        onChange={() => {
          if (value !== 'all') props.change(value);
          else if (props.all) props.change(value);
        }}/>
      <Icon name={value === 'all' ? 'history' : value === 'scene' ? 'accounts' : 'phone'} size={16}/>
      {value === 'all' ? '全部' : roomChannelLabels[value]}
    </label>)}
  </div>;
}

const openings = [
  ['雨夜末班车', '我们是多年没见的老同学。雨夜，末班车停在了一座地图上没有的车站。站牌背后写着我们的名字，少了一个。'],
  ['周末合租屋', '我们合租的老房子快到期了。今天房东说愿意降租，只要我们帮忙照顾那只从不让人碰的猫。'],
  ['迟到的明信片', '十年前，我们约好在海边再见。今天每个人都收到一张当年的明信片，背面的时间却是明天。'],
] as const;

export function RoomOpening({ premise, change, disabled }: { premise: string; change: (text: string) => void; disabled: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null);
  return <div className="room-opening">
    <Field label="故事起点（可选）" hint="写下你们的关系、身处的地方，或刚发生的一件事。所有成员都能知道这段背景。">
      <Textarea ref={input} aria-label="故事起点" rows={4} maxLength={2000} value={premise} disabled={disabled}
        placeholder="我们约好在旧车站碰面。有人提前到了，发来一张十年前的合照……" onChange={event => change(event.target.value)}/>
    </Field>
    {(!premise || openings.some(([, text]) => text === premise)) && <div className="room-inspiration">
      <span>试试</span>
      {openings.map(([title, text]) => <Button key={title} size="sm" variant="ghost" disabled={disabled}
        aria-pressed={text === premise} onClick={() => { change(text === premise ? '' : text); input.current?.focus(); }}>{title}</Button>)}
    </div>}
  </div>;
}

const bookKey = (book: WorldbookRef | null) => book ? JSON.stringify([book.roleId, book.bookId, book.revision]) : '';
const message = (error: unknown) => error instanceof Error ? error.message : '读取世界书失败，请重试。';

/** 用户只授权一个确定的来源和修订，书名相同、内容已变也需要重新选择。 */
export function useRoomBooks(roleIds: string[]) {
  const key = JSON.stringify(roleIds);
  const [loaded, setLoaded] = useState<{ key: string; items: WorldbookOption[]; error?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (key === '[]') return;
    const request = new AbortController();
    void api<{ items: WorldbookOption[] }>('/v1/rooms/worldbooks', {
      method: 'POST', body: { roleIds: JSON.parse(key) }, signal: request.signal,
    }).then(({ items }) => {
      if (!request.signal.aborted) setLoaded({ key, items });
    }).catch(error => {
      if (!request.signal.aborted) setLoaded({ key, items: [], error: message(error) });
    });
    return () => request.abort();
  }, [key, retry]);
  const result = loaded?.key === key ? loaded : undefined;
  const items = result?.items ?? [];
  return {
    items, error: result?.error, busy: !!roleIds.length && !result,
    refresh: () => { setLoaded(undefined); setRetry(value => value + 1); },
    valid: (selected: WorldbookRef | null) => !selected || items.some(book => bookKey(book) === bookKey(selected)),
  };
}

export function RoomBookField({ options, members, value, change, disabled }: {
  options: ReturnType<typeof useRoomBooks>; members: { roleId: string; name: string }[];
  value: WorldbookRef | null; change: (book: WorldbookRef | null) => void; disabled: boolean;
}) {
  const lost = !options.valid(value);
  const hint = value ? '群成员可共用这本书的已知条目和地点。隐藏条目、配图和其他书不会共享。'
    : !members.length ? '先选择成员，再从他们启用的世界书里选一本。'
    : options.busy ? '正在查找成员的世界书…'
    : options.items.length ? '可选一本成员的世界书，让大家知道相同的地点与设定。' : '成员目前没有可共享的世界书。';
  return <div className="room-book-field">
    <Field label="共同世界书" hint={hint} error={options.error || (!options.busy && lost ? '原书或版本已不可用，请重新选择。' : undefined)}>
      <Select name="sharedWorldbook" truncateLabel value={bookKey(value)}
        disabled={disabled || options.busy || (!value && !options.items.length)}
        onChange={event => {
          const book = options.items.find(item => bookKey(item) === event.target.value);
          change(book ? { roleId: book.roleId, bookId: book.bookId, revision: book.revision } : null);
        }}>
        <option value="">不共享世界书</option>
        {lost && <option value={bookKey(value)} disabled>之前选中的版本</option>}
        {options.items.map(book => <option value={bookKey(book)} key={bookKey(book)}>
          {book.name} · {members.find(member => member.roleId === book.roleId)?.name} · {book.entryCount} 条
        </option>)}
      </Select>
    </Field>
    {(options.error || lost) && <Button size="sm" variant="ghost" icon="refresh" disabled={disabled || options.busy}
      onClick={options.refresh}>刷新书目</Button>}
  </div>;
}

export function RoomStory({ room, path, close, apply }: {
  room: Snapshot; path: string; close: () => void; apply: (snapshot: Snapshot) => void;
}) {
  const confirm = useConfirm();
  const members = room.seats;
  const books = useRoomBooks(members.map(seat => seat.roleId));
  const book = room.sharedWorldbook ?? null;
  const [choice, setChoice] = useState<WorldbookRef | null | undefined>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const selected = choice === undefined ? book : choice;
  const dirty = bookKey(book) !== bookKey(selected);
  const locked = !!room.ready || !!room.pending || room.turns.at(-1)?.status === 'generating';
  const [open, setOpen] = useState(true);
  const ledger = room.ledger;
  const when = ledger?.timeAndScene;
  const where = [when?.storyTime, when?.location, when?.subLocation, when?.weather].filter(Boolean).join(' · ');
  const details = [when?.lightingAndEnv, when?.fixedAppearance, ledger?.spatialRelations].filter(Boolean);
  const exchanges = room.turns.filter(roomHistoryLine).flatMap(turn => {
    const target = replyTarget(turn, room);
    return target ? [{ turn, target }] : [];
  }).slice(-5).reverse();
  async function save() {
    if (!dirty || !books.valid(selected) || locked || saving) return;
    setSaving(true);
    setNotice('');
    setError('');
    try {
      const result = await api<Snapshot>(path + '/worldbook', { method: 'PUT',
        body: { sharedWorldbook: choice, expectedVersion: room.version } });
      apply(result);
      setChoice(undefined);
      setNotice(choice ? '共同世界书已更新。' : '已停止共享。');
    } catch (reason) { setError(message(reason)); books.refresh(); }
    finally { setSaving(false); }
  }
  async function leave() {
    if (saving) return;
    if (dirty && !await confirm({ title: '放弃更改？', description: '共同世界书还没有保存。', confirmLabel: '放弃更改', cancelLabel: '继续编辑' })) return;
    setOpen(false);
  }
  return <Modal title="故事手记" description={room.name} open={open} closeDisabled={saving} onClose={() => void leave()} onExited={close}>
    <div className="room-story room-modal-content">
      {room.premise && <section><h3><Icon name="pen" size={17}/>故事起点</h3><p>{room.premise}</p></section>}
      <section aria-label="故事世界">
        <h3><Icon name="notebook" size={17}/>故事世界</h3>
        {book && <p className="room-book-status" role={book.stale ? 'alert' : 'status'}>《{book.name}》{book.stale
          ? '已变更或不可用，暂停共享。请重新选择。' : ' · 共享中'}</p>}
        <RoomBookField options={books} members={members} value={selected} disabled={locked || saving}
          change={next => { setChoice(next); setNotice(''); setError(''); }}/>
        {locked && <p>等这一轮结束后可以更换世界书。</p>}
        {dirty && <Button size="sm" variant="primary" busy={saving} disabled={locked || !books.valid(selected)}
          onClick={() => void save()}>{choice ? '保存共同世界书' : '停止共享'}</Button>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
      </section>
      <RoomPublicPosition seats={members} version={room.version} disabled={locked || saving} onSaving={setSaving}
        save={async body => { apply(await api<Snapshot>(path + '/public-position', { method: 'POST', body })); }}/>
      <section>
        <h3><Icon name="locate" size={17}/>现场</h3>
        <p className="room-zone-label">{audienceLabel(room, 'scene', true)}</p>
        {room.spatialState?.zones.filter(zone => zone.zoneId !== room.spatialState?.focusZoneId).map(zone => {
          const names = members.filter(s => s.sceneJoined && room.spatialState?.assignments[s.roleId] === zone.zoneId)
            .map(s => s.name);
          return names.length > 0 && <p key={zone.zoneId}>{zone.name} · {names.join('、')}</p>;
        })}
        <p>{where || '时间和地点还未写明。'}</p>
        {details.map((detail, i) => <p key={i}>{detail}</p>)}
        {ledger?.positions.map((person, i) => {
          if (person.name.startsWith('role:') && !members.some(s =>
            'role:' + s.roleId === person.name && seatPresent(s, 'scene'))) return null;
          const description = [person.position, person.action, person.holding, person.appearanceDelta, person.mood].filter(Boolean).join(' · ');
          return description && <p key={i}><strong>{roomPersonName(person.name, members)}</strong>　{description}</p>;
        })}
        <p className="room-story-hint">同场对话里，换到新一天时可以写「【场景：周六晚上 南河老街】」。用「（心声：……）」写给自己看，只写心声时点「继续故事」让成员接话。群消息会按原文发出。</p>
      </section>
      <section>
        <h3><Icon name="branch" size={17}/>最近的互动</h3>
        {exchanges.length ? exchanges.map(({ turn, target }) => <article key={turn.turnId}>
          <strong>{turn.name} → {target}</strong><span>{roomChannelLabels[channelOf(turn)]}</span>
          <p>{turn.content}</p>
        </article>) : <p>角色回应彼此或向你搭话后，会在这里留下一段记录。</p>}
      </section>
      <RoomMemoryNote/>
    </div>
  </Modal>;
}
