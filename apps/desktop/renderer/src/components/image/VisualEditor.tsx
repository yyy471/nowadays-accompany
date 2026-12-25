import { useRef, useState } from 'react';
import { Button, ControlButton, Field, Input, Modal, Select, useConfirm } from '../../ui';
import { errorText } from '../../lib/error-text';
import type { VisualInfo, VisualUse, VisualEdit } from '../../../../../backend/src/domain/visual-library';
import './visual-editor.css';

type Add = Extract<VisualEdit, { action: 'add' }>;
type Change = Exclude<VisualEdit, Add> | Omit<Add, 'target' | 'subject'>;
export type VisualChoice = { title: string; input: Exclude<Add['input'], { from: 'upload' }> };
const kinds = { person: '人物', place: '地点与场景', creature: '生物', item: '物品', faction: '势力', other: '其他' };
const useNames = { display: '仅查看', local: '允许本机绘影', cloud: '允许本机和云端绘影' };

const uploadMB = 8;
const bytesPerMiB = 1024 * 1024;

async function referenceCopy(file: File, limit: number) {
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('无法解码图片，请选择有效的静态图。'); });
  try {
    if (bitmap.width * bitmap.height > 16000000) throw new Error('图片超过 1600 万像素，请先缩小尺寸。');
    for (const pixels of [2048, 1536, 1024]) {
      const scale = Math.min(1, pixels / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
      const context = canvas.getContext('2d');
      if (!context) break;
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const copy = await canvas.convertToBlob({ type: 'image/webp', quality: 0.92 });
      if (copy.size && copy.size <= limit) return copy;
    }
    throw new Error('无法生成适合世界书的副本，请缩小图片后重试。');
  } finally { bitmap.close(); }
}

export async function readVisualFile(file: File, maxMB = uploadMB) {
  if (!file.size || file.size > uploadMB * bytesPerMiB || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('请选择不超过 ' + uploadMB + ' MiB 的 PNG、JPEG 或 WebP 静态图片。');
  }
  // 陪伴世界书使用更小的单张预算。仅对原本无法保存的大图生成本地副本。
  const limit = maxMB * bytesPerMiB;
  const source = file.size > limit ? await referenceCopy(file, limit) : file;
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('图片读取失败，请重新选择。'));
    reader.readAsDataURL(source);
  });
}

interface Props {
  rows: (VisualInfo & { src: string; expired?: boolean })[];
  kind?: VisualInfo['kind'];
  fixed?: boolean;
  choices?: VisualChoice[];
  maxMB?: number;
  onReading?: (active: boolean) => void;
  disabled?: boolean;
  change: (value: Change) => Promise<void> | void;
}

function UseField({ value, change, disabled }: { value: VisualUse; change: (v: VisualUse) => void; disabled: boolean }) {
  return <Field label="图片用途"><Select value={value} disabled={disabled}
    onChange={e => change(e.target.value as VisualUse)}>
    {Object.entries(useNames).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
  </Select></Field>;
}

export function VisualEditor({ rows, choices = [], maxMB = uploadMB, onReading, change, disabled = false, kind = 'person', fixed }: Props) {
  const confirm = useConfirm();
  const [busy, wait] = useState(false);
  const [message, report] = useState('');
  const [version, write] = useState('');
  const [selection, choose] = useState('');
  const [category, classify] = useState(kind);
  const [permission, use] = useState<VisualUse>('display');
  const [zoomed, setZoomed] = useState<{ src: string; alt: string }>();
  const file = useRef<HTMLInputElement>(null);
  const choice = choices[Number(selection) - 1];
  const blocked = busy || disabled;

  async function run(task: () => Promise<void> | void) {
    if (blocked) return;
    wait(true); report('');
    try { await task(); }
    catch (e) { report(errorText(e)); }
    finally { wait(false); }
  }

  async function add(selected?: File) {
    await run(async () => {
      if (selected) onReading?.(true);
      try {
        const input = selected ? { from: 'upload' as const, data: await readVisualFile(selected, maxMB) } : choice?.input;
        if (!input || (selected && !file.current)) return;
        await change({ action: 'add', input, kind: category, version: version.trim(), permission });
        write(''); choose(''); use('display');
      } finally { if (selected) onReading?.(false); }
    });
  }

  return <section className="visual-editor" aria-label="关联图片">
    {!!rows.length && <div className="visual-record-list">
      {rows.map((row, i) => {
        const alt = row.version || kinds[row.kind] + '参考图 ' + (i + 1);
        return <div className="visual-record" key={row.id}>
          <ControlButton className="visual-record-zoom" aria-label={'放大' + alt}
            onClick={() => setZoomed({ src: row.src, alt })}>
            <img src={row.src} alt={alt} loading="lazy" />
          </ControlButton>
          <div className="visual-details">
            <div className="visual-record-head">
              <strong>{row.version || kinds[row.kind] + ' · ' + (i + 1)}</strong>
              {(row.expired || row.current) && <span className={row.expired ? 'visual-badge is-expired' : 'visual-badge'}>
                {row.expired ? '旧版' : '当前'}
              </span>}
            </div>
            <small>{row.origin}</small>
            <UseField value={row.permission} disabled={blocked} change={permission => run(() =>
              change({ action: 'permission', id: row.id, permission }))} />
            <div className="visual-actions">
              {(!row.current || row.expired) && <Button size="sm" disabled={blocked} onClick={() => run(async () => {
                if (row.expired && !await confirm({ title: '重新采用这张旧图？', description: '人物或世界已经变化。请确认图片依然符合当前事实。',
                  confirmLabel: '确认仍适用' })) return;
                await change({ action: 'select', id: row.id });
              })}>设为当前</Button>}
              <Button size="sm" variant="ghost" disabled={blocked} onClick={() => run(async () => {
                if (await confirm({ title: '移除这张关联图？', description: '会移除这份参考，保留原来的画册和其他版本。',
                  tone: 'danger', confirmLabel: '移除' })) await change({ action: 'remove', id: row.id });
              })}>移除</Button>
            </div>
          </div>
        </div>;
      })}
    </div>}
    {rows.length < 6 ? <div className="visual-add-panel">
      {maxMB < uploadMB && <small>可选 {uploadMB} MiB 以内的静态图。超过 {maxMB} MiB 时在本机生成压缩副本，原文件保留。</small>}
      <div className="visual-fields">
        {!fixed && <Field label="画面对象"><Select value={category} disabled={blocked}
          onChange={e => classify(e.target.value as VisualInfo['kind'])}>
          {Object.entries(kinds).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </Select></Field>}
        <Field label="版本说明"><Input value={version} maxLength={120} disabled={blocked} placeholder="可选，如冬季制服"
          onChange={e => write(e.target.value)} /></Field>
        <UseField value={permission} change={use} disabled={blocked} />
      </div>
      {!!choices.length && <Field label="图片来源"><Select value={selection} disabled={blocked} onChange={e => choose(e.target.value)}>
        <option value="">从本机选择</option>
        {choices.map((value, index) => <option key={index} value={String(index + 1)}>{value.title}</option>)}
      </Select></Field>}
      <div className="visual-actions">
        <input type="file" hidden ref={file} accept="image/png,image/jpeg,image/webp" onChange={e => {
          const selected = e.target.files?.[0]; e.target.value = ''; if (selected) void add(selected);
        }} />
        <Button size="sm" disabled={disabled} busy={busy} icon="plus" onClick={() => choice ? add() : file.current?.click()}>
          {choice ? choice.input.from === 'page' ? '读取并关联网页图片' : '关联画册图片' : '选择关联图'}
        </Button>
        <small>{rows.length} / 6　只有当前版本可以参与绘影。</small>
      </div>
    </div> : <small>已关联六张图片。移除旧图后可添加其他版本。</small>}
    {message && <p role="alert">{message}</p>}
    <Modal open={!!zoomed} title={zoomed?.alt ?? '参考图'} className="story-style-large" onClose={() => setZoomed(undefined)}>
      <div className="ui-modal-content">{zoomed && <img src={zoomed.src} alt={zoomed.alt} />}</div>
    </Modal>
  </section>;
}
