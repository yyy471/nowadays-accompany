import { useState } from 'react';
import { BustPicture } from '../components/BustPortrait';
import { appearanceAssetUrl } from '../types';
import { Button, ControlButton, Icon } from '../ui';
import { RoomAvatar } from './RoomAvatar';
import { roomChannelLabels } from './room-performance';
import type { Index } from './room-sync';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const date = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });

function ActivityTime({ value }: { value?: string }) {
  if (!value) return null;
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return null;
  const today = new Date();
  const label = at.toDateString() === today.toDateString() ? clock.format(at)
    : at.getFullYear() === today.getFullYear() ? date.format(at) : at.toLocaleDateString('zh-CN');
  return <time dateTime={value} title={at.toLocaleString('zh-CN')}>{label}</time>;
}

export function RoomFace({ url, name }: { url?: string; name?: string }) {
  const [broken, setBroken] = useState('');
  return url && broken !== url
    ? <BustPicture src={url} mode="head" className="room-member-face" onError={() => setBroken(url)} waitForFraming/>
    : <span className="room-member-face" aria-hidden="true">{name ? Array.from(name)[0] : <Icon name="person" size={18}/>}</span>;
}

export function filterRooms(items: Index[], query: string) {
  const term = query.trim().toLocaleLowerCase();
  return items.filter(room => {
    const members = room.summary?.members ?? [];
    return !term || [room.name, ...members.map(person => person.name)].some(name => name.toLocaleLowerCase().includes(term));
  }).sort((a, b) => (b.summary?.activityAt ?? b.createdAt ?? '').localeCompare(a.summary?.activityAt ?? a.createdAt ?? ''));
}

const creationDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });

/** 封面与右页共用目录数据。打开目录不会进入房间、订阅消息或消费未读。 */
export function RoomCover({ room, lastVisit, enter, disabled }: {
  room: Index; lastVisit: boolean; enter: () => void; disabled: boolean;
}) {
  const created = room.createdAt ? new Date(room.createdAt) : null;
  return <aside className="room-cover" aria-label={lastVisit ? '上次打开的群聊' : '群聊预览'}>
    <RoomAvatar room={room}/>
    {created && Number.isFinite(created.getTime()) && <time dateTime={room.createdAt}>始于 {creationDate.format(created)}</time>}
    <h3 title={room.name}>{room.name}</h3>
    {room.summary?.premise && <p>{room.summary.premise}</p>}
    <div className="room-cover-rule" aria-hidden="true"/>
    <Button variant="primary" disabled={disabled} onClick={enter}>进入房间<Icon name="chev-right" size={16}/></Button>
  </aside>;
}

export function RoomEntry({ room, repairing, enter }: { room: Index; repairing: string; enter: () => void }) {
  const { summary } = room;
  const members = summary?.members ?? [];
  const preview = room.unavailable ? repairing === room.roomId ? '正在重新读取…' : '无法读取，点击重试'
    : summary?.preview || (summary?.unread ? '有新的对白，进房接着读' : '还没有发言');
  return <ControlButton className="room-entry" aria-label={room.name} disabled={!!repairing}
    aria-busy={repairing === room.roomId} onClick={enter}>
    <span className="room-faces" aria-hidden="true">
      <RoomAvatar room={room} fallback={members.length ? members.slice(0, 3).map(person =>
        <RoomFace key={person.roleId} name={person.name}
          url={person.assetId ? appearanceAssetUrl(person.roleId, person.assetId) : undefined}/>) : <Icon name="accounts" size={24}/>}/>
    </span>
    <span className="room-entry-copy">
      <strong className="room-name" title={room.name}>{room.name}</strong>
      <span className="room-preview">{summary?.unread && summary.preview && <em>待续</em>}{preview}</span>
    </span>
    <span className="room-entry-meta">
      <ActivityTime value={summary?.activityAt ?? room.createdAt}/>
      {summary && <span><Icon name={summary.channel === 'phone' ? 'phone' : 'accounts'} size={15}/>{roomChannelLabels[summary.channel]}</span>}
    </span>
  </ControlButton>;
}
