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

type Crop = { x: number; y: number; zoom: number };
const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

// 坐标始终以原图像素计算。拖动、滑杆和滚轮共用边界，提交的就是画布中的取景。
function AvatarCrop({ image, preview, disabled }: {
  image: ImageBitmap; preview: React.RefObject<HTMLCanvasElement | null>; disabled: boolean;
}) {
  const side = Math.min(image.width, image.height);
  const origin = { x: (image.width - side) / 2, y: (image.height - side) / 2, zoom: 1 };
  const [crop, setCrop] = useState<Crop>(origin);
  const drag = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const width = side / crop.zoom;
  function scale(next: number, x = 0.5, y = 0.5) {
    const zoom = Math.max(1, Math.min(4, Math.round(next * 100) / 100));
    const size = side / zoom;
    setCrop({
      x: clamp(crop.x + (width - size) * x, image.width - size),
      y: clamp(crop.y + (width - size) * y, image.height - size), zoom
    });
  }

  useLayoutEffect(() => {
    const ctx = preview.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, edge, edge);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, crop.x, crop.y, width, width, 0, 0, edge, edge);
  }, [image, crop, width, preview]);
  useEffect(() => {
    const canvas = preview.current;
    if (!canvas || disabled) return;
    function wheel(event: WheelEvent) {
      if (event.ctrlKey || !event.deltaY || !canvas) return;
      event.preventDefault();
      const box = canvas.getBoundingClientRect();
      scale(crop.zoom * Math.exp(-event.deltaY * (event.deltaMode ? 0.04 : 0.0015)),
        (event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
    }
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => canvas.removeEventListener('wheel', wheel);
  }, [crop, disabled, image, preview]);

  function pan(axis: 'x' | 'y') {
    const max = (axis === 'x' ? image.width : image.height) - width;
    if (max <= 0) return null;
    return <label>{axis === 'x' ? '左右取景' : '上下取景'}
      <input type="range" min={0} max={100} value={Math.round(100 * crop[axis] / max)} disabled={disabled}
        onChange={event => setCrop({ ...crop, [axis]: max * event.target.valueAsNumber / 100 })}/>
    </label>;
  }
  return <div className="room-avatar-crop">
    <canvas ref={preview} width={edge} height={edge} role="img" aria-label="群头像预览，可拖动取景、滚轮缩放"
      onPointerDown={event => {
        if (disabled || event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onPointerMove={event => {
        const from = drag.current;
        if (disabled || !from || event.pointerId !== from.pointer) return;
        const ratio = width / event.currentTarget.getBoundingClientRect().width;
        const dx = (event.clientX - from.x) * ratio, dy = (event.clientY - from.y) * ratio;
        from.x = event.clientX; from.y = event.clientY;
        setCrop(old => ({ ...old, x: clamp(old.x - dx, image.width - width), y: clamp(old.y - dy, image.height - width) }));
      }}/>
    <div>
      <small>拖动取景，滚轮缩放</small>
      <label>缩放 <input type="range" min={1} max={4} step={0.01} value={crop.zoom} disabled={disabled}
        aria-valuetext={Math.round(crop.zoom * 100) + '%'} onChange={event => scale(event.target.valueAsNumber)}/></label>
      {pan('x')}{pan('y')}
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setCrop(origin)}>恢复默认取景</Button>
    </div>
  </div>;
}

export function RoomAvatarDialog({ current, close, save }: {
  current: string; close: () => void; save: (value: string | null) => Promise<void | false>;
}) {
  const confirm = useConfirm();
  const file = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const [imageVersion, setImageVersion] = useState(0);
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [invalidSelection, setInvalidSelection] = useState(false);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const busy = reading || saving;

  useEffect(() => () => image?.close(), [image]);

  async function choose(source: File) {
    setInvalidSelection(true);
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
      setInvalidSelection(false);
      setImageVersion(version => version + 1);
      setImage(bitmap);
    } catch {
      setError('无法读取图片，请换一张再试。');
    } finally { setReading(false); }
  }

  async function apply(remove: boolean) {
    if (busy || (!remove && invalidSelection)) return;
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
      {image ? <AvatarCrop key={imageVersion} image={image} preview={preview} disabled={busy}/>
        : current && <img src={current} alt="当前群头像"/>}
      <Button icon="upload" busy={reading} disabled={saving} onClick={() => file.current?.click()}>
        {image ? '重新选择' : '选择图片'}
      </Button>
      <small>支持 PNG、JPEG、WebP，最大 8 MiB。</small>
      {error && <p role="alert">{error}
        {invalidSelection && image && <Button size="sm" variant="ghost" onClick={() => {
          setInvalidSelection(false); setError('');
        }}>保留上一张取景</Button>}
      </p>}
      <footer>
        {current && <Button variant="ghost" disabled={busy} onClick={() => void apply(true)}>移除头像</Button>}
        <Button disabled={saving} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!image || reading || invalidSelection} busy={saving} onClick={() => void apply(false)}>使用头像</Button>
      </footer>
    </div>
  </Modal>;
}
