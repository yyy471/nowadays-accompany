import { useState } from 'react';
import { BustPicture } from '../components/BustPortrait';
import { appearanceAssetUrl } from '../types';
import { Button, ControlButton, Icon } from '../ui';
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

export function filterRooms(items: Index[], query: string, member: string) {
  const term = query.trim().toLocaleLowerCase();
  return items.filter(room => {
    const members = room.summary?.members ?? [];
    if (member && !members.some(person => person.roleId === member)) return false;
    return !term || [room.name, ...members.map(person => person.name)].some(name => name.toLocaleLowerCase().includes(term));
  }).sort((a, b) => (b.summary?.activityAt ?? b.createdAt ?? '').localeCompare(a.summary?.activityAt ?? a.createdAt ?? ''));
}

function CoverPortrait({ url }: { url: string }) {
  const [missing, setMissing] = useState(false);
  return missing ? null : <BustPicture src={url} className="room-cover-person" mode="theater"
    waitForFraming onError={() => setMissing(true)}/>;
}

/** 封面与右页共用目录数据。打开目录不会进入房间、订阅消息或消费未读。 */
export function RoomCover({ room, background, lastVisit, enter, disabled }: {
  room: Index; background: string; lastVisit: boolean; enter: () => void; disabled: boolean;
}) {
  const cast = room.summary?.members.flatMap(member => member.assetId ? [appearanceAssetUrl(member.roleId, member.assetId)] : []) ?? [];
  return <aside className="room-cover" aria-label={lastVisit ? '上次打开的群聊' : '群聊预览'}>
    <div className="room-print">
      <div className="room-cover-scene" aria-hidden="true" style={{ backgroundImage: 'url(' + background + ')' }}>
        {cast.slice(0, 3).map(url => <CoverPortrait key={url} url={url}/>)}
      </div>
      <div className="room-print-caption">
        <span>{lastVisit ? '上次打开' : '房间预览'}</span>
        <h3 title={room.name}>{room.name}</h3>
        {room.summary?.premise && <p>{room.summary.premise}</p>}
      </div>
    </div>
    <Button icon="messages" disabled={disabled} onClick={enter}>进入房间<Icon name="chev-right" size={16}/></Button>
  </aside>;
}

export function RoomEntry({ room, repairing, enter }: { room: Index; repairing: string; enter: () => void }) {
  const { summary } = room;
  const members = summary?.members ?? [];
  const names = members.map(member => member.name).join('、');
  const preview = room.unavailable ? repairing === room.roomId ? '正在重新读取…' : '无法读取，点击重试'
    : summary?.preview || (summary?.unread ? '有新的对白，进房接着读' : '还没有发言');
  return <ControlButton className="room-entry" aria-label={room.name} disabled={!!repairing}
    aria-busy={repairing === room.roomId} onClick={enter}>
    <span className="room-faces" aria-hidden="true">
      {members.length ? members.slice(0, 3).map(person => <RoomFace key={person.roleId} name={person.name}
        url={person.assetId ? appearanceAssetUrl(person.roleId, person.assetId) : undefined}/>) : <Icon name="accounts" size={24}/>}
    </span>
    <span className="room-entry-copy">
      <strong className="room-name" title={room.name}>{room.name}</strong>
      {summary && <span className="room-entry-members" title={names}>{members.length} 位成员{names && ' · ' + names}</span>}
      <span className="room-preview">{summary?.unread && summary.preview && <em>待续</em>}{preview}</span>
    </span>
    <span className="room-entry-meta">
      <ActivityTime value={summary?.activityAt ?? room.createdAt}/>
      {summary && <span><Icon name={summary.channel === 'phone' ? 'phone' : 'accounts'} size={15}/>{roomChannelLabels[summary.channel]}</span>}
    </span>
  </ControlButton>;
}
