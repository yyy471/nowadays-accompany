import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { openEventStream } from '../../conversation/event-stream';
import { readShareNotifications, receiveShare, type ShareNotice } from '../../conversation/share-notice';
import { appearanceAssetUrl, type RoleListItem } from '../../types';
import { Button, IconButton, UiThemeScope } from '../../ui';
import { useSurfaceDismiss } from '../../ui/surface-dismiss';
import '../../styles/share-slip.css';

export function ShareSlip({ sender, notice, onDismiss, onOpen }: {
  sender: RoleListItem;
  notice: ShareNotice;
  onDismiss: () => void;
  onOpen: (notice: ShareNotice, dismiss: () => void) => void;
}) {
  const [brokenImage, setBrokenImage] = useState(false);
  const { surface, closing, close } = useSurfaceDismiss<HTMLElement>(onDismiss);
  return <UiThemeScope theme="xiacheng" className="share-slip">
    <aside ref={surface} className="ui-floating-surface" aria-label={sender.isBuiltin ? "主角色分享" : sender.displayName + "的分享"} data-closing={closing || undefined} inert={closing}>
      <div className="share-slip-summary">
        {notice.homeAssetId && !brokenImage ? <img alt="" src={appearanceAssetUrl(sender.roleId, notice.homeAssetId)} onError={() => setBrokenImage(true)} /> :
          <span className="share-monogram" aria-hidden="true">{Array.from(sender.displayName)[0]}</span>}
        <div aria-live="polite"><strong>{sender.displayName}</strong><p>{notice.channel === 'phone' ? '收到新短信' : notice.summary}</p></div>
        <IconButton icon="close" label="关闭分享提示" onClick={close}/>
      </div>
      <Button onClick={() => onOpen(notice, close)}>{notice.channel === 'phone' ? '查看短信' : '查看对话'}</Button>
    </aside>
  </UiThemeScope>;
}

export function useShareNotices(roles: RoleListItem[], visibleWindow: string | null) {
  const [pending, setPending] = useState<ShareNotice[]>([]);
  const seen = useRef(new Set<string>());
  const receive = useEffectEvent((data: unknown) => {
    const item = receiveShare(data as Partial<ShareNotice>, roles, seen.current);
    if (!item) return;
    const { source, roleId, windowId, messageId } = item;
    // 当前对话也可能已最小化。主进程依据原生窗口状态决定是否弹窗。
    window.nowadaysDesk?.notifyShare({ source, roleId, windowId, messageId, channel: item.channel ?? 'scene',
      displayName: roles.find(role => role.roleId === roleId)?.displayName });
    if (windowId !== visibleWindow) setPending(previous => [...previous, item]);
  });
  useEffect(() => {
    if (visibleWindow) setPending(previous => previous.filter(item => item.windowId !== visibleWindow));
  }, [visibleWindow]);
  useEffect(() => {
    window.nowadaysDesk?.setShareNotifications(readShareNotifications());
    let cursor = '';
    const stream = openEventStream({
      path: () => '/v1/share-events' + (cursor ? '?after=' + encodeURIComponent(cursor) : ''),
      events: {
        ready: (_, event) => { cursor = event.lastEventId; },
        share: (data, event) => {
          cursor = event.lastEventId;
          receive(data);
        }
      }
    });
    return () => stream.close();
  }, []);

  const notice = pending.find(item => item.windowId !== visibleWindow &&
    roles.some(role => role.roleId === item.roleId && role.defaultWindowId === item.windowId));
  const sender = roles.find(role => role.roleId === notice?.roleId);
  return { notice, sender, dismiss: () => setPending(previous => previous.filter(item => item !== notice)) };
}
