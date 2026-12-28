import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Modal, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import type { Index } from './room-sync';

const formats = ['image/png', 'image/jpeg', 'image/webp'];
const edge = 384;

export function roomAvatarUrl(room: Index) {
  return room.avatarId ? '/v1/rooms/' + encodeURIComponent(room.roomId) + '/avatar/' + encodeURIComponent(room.avatarId) : '';
}

export function RoomAvatar({ room, fallback = null }: { room: Index; fallback?: React.ReactNode }) {
  const src = roomAvatarUrl(room);
  const [broken, setBroken] = useState('');
  return src && src !== broken
    ? <img key={src} className="room-avatar" src={src} alt="" onError={() => setBroken(src)}/>
    : fallback;
}

export function RoomAvatarDialog({ current, close, save }: {
  current: string; close: () => void; save: (value: string | null) => Promise<void | false>;
}) {
  const confirm = useConfirm();
  const file = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [position, setPosition] = useState(50);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const busy = reading || saving;

  useEffect(() => () => image?.close(), [image]);
  useLayoutEffect(() => {
    const ctx = preview.current?.getContext('2d');
    if (!image || !ctx) return;
    const side = Math.min(image.width, image.height);
    const x = (image.width - side) * position / 100;
    const y = (image.height - side) * position / 100;
    ctx.clearRect(0, 0, edge, edge);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, x, y, side, side, 0, 0, edge, edge);
  }, [image, position]);

  async function choose(source: File) {
    if (!formats.includes(source.type) || !source.size || source.size > 8 * 1024 * 1024) {
      setError('请选择不超过 8 MiB 的 PNG、JPEG 或 WebP 图片。');
      return;
    }
    setReading(true);
    setError('');
    try {
      const bitmap = await createImageBitmap(source);
      if (!file.current) return bitmap.close();
      if (bitmap.width * bitmap.height > 24_000_000) {
        bitmap.close();
        setError('请将图片缩小到 2400 万像素以内再试。');
        return;
      }
      setImage(bitmap);
      setPosition(50);
    } catch {
      setError('无法读取图片，请换一张再试。');
    } finally { setReading(false); }
  }

  async function apply(remove: boolean) {
    if (busy) return;
    if (remove && !await confirm({ title: '移除群头像？', description: '房间将恢复默认排版，原始图片不受影响。',
      confirmLabel: '移除', cancelLabel: '保留', tone: 'danger' })) return;
    setSaving(true);
    setError('');
    try {
      // 只提交裁剪后的方形小图，新建房间时先存为草稿。
      let avatar: string | null = null;
      if (!remove) {
        const canvas = preview.current;
        if (!canvas?.getContext('2d')) throw new Error('无法裁剪这张图片，请重新选择。');
        avatar = canvas.toDataURL('image/png');
      }
      if (await save(avatar) === false) setSaving(false);
      else close();
    } catch (reason) {
      setError(errorText(reason));
      setSaving(false);
    }
  }

  return <Modal open title={current ? '更换群头像' : '上传群头像'} onClose={close} closeDisabled={saving} className="room-avatar-modal">
    <div className="room-avatar-editor room-modal-content">
      <input type="file" hidden ref={file} aria-label="群头像图片" accept={formats.join(',')} disabled={busy}
        onChange={event => {
          const source = event.target.files?.[0];
          event.target.value = '';
          if (source) void choose(source);
        }}/>
      {image ? <canvas ref={preview} width={edge} height={edge} role="img" aria-label="群头像预览"/>
        : current && <img src={current} alt="当前群头像"/>}
      {image && image.width !== image.height && <label>
        {image.width > image.height ? '左右取景' : '上下取景'}
        <input type="range" min={0} max={100} value={position} disabled={busy}
          onChange={event => setPosition(event.target.valueAsNumber)}/>
      </label>}
      <Button icon="upload" busy={reading} disabled={saving} onClick={() => file.current?.click()}>
        {image ? '重新选择' : '选择图片'}
      </Button>
      <small>支持 PNG、JPEG、WebP，最大 8 MiB。</small>
      {error && <p role="alert">{error}</p>}
      <footer>
        {current && <Button variant="ghost" disabled={busy} onClick={() => void apply(true)}>移除头像</Button>}
        <Button disabled={saving} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!image || reading} busy={saving} onClick={() => void apply(false)}>使用头像</Button>
      </footer>
    </div>
  </Modal>;
}
