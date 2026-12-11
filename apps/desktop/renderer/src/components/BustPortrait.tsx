import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ImgHTMLAttributes, RefObject } from 'react';

/**
 * 立绘取景（DL-147 / B3）：先量人物轮廓，再按「头」定位。
 *
 * 用户导入的主页立绘多半是整身图，还带透明边。直接 `object-fit: cover/contain`
 * 的结果不是把人缩成小竖条，就是把整身塞进画框——看起来只是做了缩放。
 * 这里在离屏画布上量出不透明包围盒与头顶横向中心，再按取景模式换算：
 *
 * - `full`：整身等比缩进画框，脚踩画框下沿；
 * - `bust`：头部占画框高度 40%，露出头、颈与胸口；
 * - `head`：头部占画框高度 74%，小圆头像只留脸与少许肩。
 *
 * 头部高度按人物纵横比推算（见 `headRatioFor`），无透明通道时同样按原图纵横比
 * 推算，因此即便量不出边界也不会退回「整身缩小」。
 */

export interface BustMetrics {
  /** 原图像素尺寸。 */
  width: number;
  height: number;
  /** 不透明内容的包围盒（原图像素）。 */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** 是否真的找到了透明边界；整张不透明时为 false。 */
  alpha: boolean;
  /** 头部高度占人物包围盒高度的比例。 */
  headRatio: number;
  /** 头部横向中心在包围盒内的相对位置（0~1）。 */
  headCenterX: number;
}

export interface BustBox {
  width: number;
  height: number;
  left: number;
  top: number;
}

export type BustMode = 'theater' | 'full' | 'bust' | 'head';

/** 各取景模式：头部占画框高度的比例，以及头顶上方的留白。 */
const FRAMING = { bust: { fill: 0.4, pad: 0.07 }, head: { fill: 0.74, pad: 0.08 } } as const;
const ALPHA_FLOOR = 8;
const MEASURE_MAX = 256;

/**
 * 人物纵横比 → 头部占人物高度的比例。
 *
 * 站立整身约 7.5 头身，含发顶约 0.17；三点之身（坐姿、半身）头更大；
 * 已经是大头照时头部本身就占很大一块。这三档只决定「裁多高」，不决定画面里
 * 放多大——缩放由画框反推，所以三档之间的边界不会让头像突然变小。
 */
export function headRatioFor(aspect: number): number {
  if (aspect >= 1.9) return 0.17;
  if (aspect >= 1.35) return 0.26;
  return 0.42;
}

const measured = new Map<string, BustMetrics>();
const cache = new Map<string, Promise<BustMetrics>>();

/** 量不出透明边界时，用原图尺寸走等比放大。 */
function loadSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(new Error('image'));
    image.src = src;
  });
}

/** 兜底度量：整张图当作人物，头部按纵横比推算。 */
function opaqueMetrics(width: number, height: number): BustMetrics {
  return {
    width,
    height,
    x0: 0,
    y0: 0,
    x1: width,
    y1: height,
    alpha: false,
    headRatio: headRatioFor(height / Math.max(1, width)),
    headCenterX: 0.5,
  };
}

async function measure(src: string): Promise<BustMetrics> {
  let bitmap: ImageBitmap | null = null;
  let width = 0;
  let height = 0;
  try {
    const response = await fetch(src);
    if (!response.ok) throw new Error('image');
    bitmap = await createImageBitmap(await response.blob());
    width = bitmap.width;
    height = bitmap.height;
  } catch {
    const size = await loadSize(src);
    return opaqueMetrics(size.width, size.height);
  }
  try {
    return measureFigure(bitmap, width, height);
  } finally {
    bitmap.close();
  }
}

/** 选角时已有解码完成的同源图片，直接复用它取景，避免再次请求、解码整张立绘。 */
export function decodedPortraitMetrics(src: string, image: HTMLImageElement): BustMetrics {
  const existing = measured.get(src);
  if (existing) return existing;
  const metrics = measureFigure(image, image.naturalWidth, image.naturalHeight);
  measured.set(src, metrics);
  cache.set(src, Promise.resolve(metrics));
  return metrics;
}

function measureFigure(source: HTMLImageElement | ImageBitmap, width: number, height: number): BustMetrics {
  const scale = Math.min(1, MEASURE_MAX / Math.max(width, height));
  const canvasWidth = Math.max(1, Math.round(width * scale));
  const canvasHeight = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return opaqueMetrics(width, height);
  let pixels: Uint8ClampedArray;
  try {
    context.drawImage(source, 0, 0, canvasWidth, canvasHeight);
    pixels = context.getImageData(0, 0, canvasWidth, canvasHeight).data;
  } catch {
    // 画布被跨域污染时按不透明图处理。
    return opaqueMetrics(width, height);
  }
  // 逐行记左右边界：既能求包围盒，也能求头顶这一段（含头发）的横向中心。
  const rowLeft = new Int32Array(canvasHeight).fill(-1);
  const rowRight = new Int32Array(canvasHeight).fill(-1);
  for (let y = 0; y < canvasHeight; y += 1) {
    let left = -1;
    let right = -1;
    const row = y * canvasWidth;
    for (let x = 0; x < canvasWidth; x += 1) {
      if (pixels[(row + x) * 4 + 3] > ALPHA_FLOOR) {
        if (left < 0) left = x;
        right = x;
      }
    }
    rowLeft[y] = left;
    rowRight[y] = right;
  }
  let top = -1;
  let bottom = -1;
  let left = canvasWidth;
  let right = -1;
  for (let y = 0; y < canvasHeight; y += 1) {
    if (rowLeft[y] < 0) continue;
    if (top < 0) top = y;
    bottom = y;
    if (rowLeft[y] < left) left = rowLeft[y];
    if (rowRight[y] > right) right = rowRight[y];
  }
  if (right < 0) {
    // 全透明：交给等比例兜底，至少还能显示点什么。
    return opaqueMetrics(width, height);
  }
  const sx = width / canvasWidth;
  const sy = height / canvasHeight;
  const box = {
    x0: left * sx,
    y0: top * sy,
    x1: (right + 1) * sx,
    y1: (bottom + 1) * sy,
  };
  const figureWidth = box.x1 - box.x0;
  const figureHeight = box.y1 - box.y0;
  const alpha = figureWidth < width * 0.98 || figureHeight < height * 0.98;
  const headRatio = headRatioFor(figureHeight / Math.max(1, figureWidth));
  // 头顶到头部下沿这一段的水平跨度，取它的中点作为头部中心：长发常常偏在一侧，
  // 用人物包围盒的中点会让人脸歪向一边。
  const bandEnd = Math.min(bottom, top + Math.max(1, Math.round((bottom - top + 1) * headRatio)));
  let headLeft = canvasWidth;
  let headRight = -1;
  for (let y = top; y <= bandEnd; y += 1) {
    if (rowLeft[y] < 0) continue;
    if (rowLeft[y] < headLeft) headLeft = rowLeft[y];
    if (rowRight[y] > headRight) headRight = rowRight[y];
  }
  const headCenter = headRight < 0
    ? box.x0 + figureWidth / 2
    : (headLeft + headRight + 1) / 2 * sx;
  return {
    width,
    height,
    ...box,
    alpha,
    headRatio,
    headCenterX: Math.min(1, Math.max(0, (headCenter - box.x0) / Math.max(1, figureWidth))),
  };
}

/** 同一地址只量一次；失败不缓存，下次进页还能重试。 */
export function portraitMetrics(src: string): Promise<BustMetrics> {
  const cached = cache.get(src);
  if (cached) return cached;
  const job = measure(src).then(metrics => { measured.set(src, metrics); return metrics; });
  cache.set(src, job);
  job.catch(() => cache.delete(src));
  return job;
}

/**
 * 计算图片在给定画框内的尺寸与偏移。
 *
 * 缩放由「头部要占画框多高」反推，再保证人物横向铺满画框，所以同一张整身图在
 * 26px 圆头像、230×259 票面、260×392 藏书票里都是同一个构图，只是像素不同。
 */
export function bustFrame(
  metrics: BustMetrics,
  frameWidth: number,
  frameHeight: number,
  mode: BustMode = 'bust',
): BustBox {
  const { width, height, x0, y0, x1, y1, headRatio, headCenterX } = metrics;
  const figureWidth = Math.max(1, x1 - x0);
  const figureHeight = Math.max(1, y1 - y0);
  if (mode === 'full') {
    // 整身：等比缩到画框内，脚踩下沿（示例的票面站立姿态）。
    const scale = Math.min(frameWidth * 0.96 / figureWidth, frameHeight * 0.98 / figureHeight);
    return {
      width: width * scale,
      height: height * scale,
      left: frameWidth / 2 - (x0 + figureWidth / 2) * scale,
      top: frameHeight * 0.98 - y1 * scale,
    };
  }
  const { fill, pad } = mode === 'theater' ? { fill: 0.29, pad: 0.04 } : FRAMING[mode];
  const headHeight = Math.max(1, headRatio * figureHeight);
  // 头部在画框里占固定高度；人物比画框窄时再放大到铺满，避免两侧透空。
  const scale = mode === 'theater' ? Math.min(frameHeight * fill / headHeight, frameWidth / figureWidth)
    : Math.max(frameHeight * fill / headHeight, frameWidth / figureWidth);
  const headCenter = x0 + headCenterX * figureWidth;
  return {
    width: width * scale,
    height: height * scale,
    left: frameWidth / 2 - headCenter * scale,
    top: frameHeight * pad - y0 * scale,
  };
}

/**
 * 选角票始终以底边居中的 contain 全身图为底。围绕同一底边中心平移、缩放到胸像，
 * 中途换人时浏览器可以从当前进度反向过渡，画框和图片节点都无需重建。
 */
export function bustTransform(metrics: BustMetrics, width: number, height: number) {
  if (!width || !height) return undefined;
  const frame = bustFrame(metrics, width, height);
  const fullWidth = Math.min(width, height * metrics.width / metrics.height);
  const dx = frame.left + (frame.width - width) / 2;
  const dy = frame.top + frame.height - height;
  return { dx, dy, scale: frame.width / fullWidth };
}

/** 读一次元素的内容盒尺寸，窗口或布局变化时跟着更新。 */
export function useFrameSize<T extends HTMLElement>(enabled = true): readonly [RefObject<T | null>, { width: number; height: number }] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!enabled || !node) return;
    const read = () => setSize(previous => (
      previous.width === node.clientWidth && previous.height === node.clientHeight
        ? previous
        : { width: node.clientWidth, height: node.clientHeight }
    ));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);
  return [ref, size] as const;
}

function useBustMetrics(src: string | null): BustMetrics | null | undefined {
  const [result, setResult] = useState<{ src: string; metrics: BustMetrics | null }>();
  useEffect(() => {
    if (!src) return;
    let live = true;
    portraitMetrics(src).then(metrics => { if (live) setResult({ src, metrics }); }, () => { if (live) setResult({ src, metrics: null }); });
    return () => { live = false; };
  }, [src]);
  return result?.src === src ? result.metrics : src ? measured.get(src) : undefined;
}

type BustImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  src: string;
  size: { width: number; height: number };
  mode?: BustMode;
  waitForFraming?: boolean;
};

/**
 * 自带画框的取景图片：画框尺寸由外部 CSS 决定，这里只负责量它并按模式取景。
 * 用于左侧身份栏、《换一位》列表这类「框是布局的一部分」的位置。
 */
export function BustPicture({ src, alt = '', mode = 'head', className }: {
  src: string;
  alt?: string;
  mode?: BustMode;
  className?: string;
}) {
  const [ref, size] = useFrameSize<HTMLSpanElement>();
  return <span className={className} ref={ref}><BustImage src={src} alt={alt} size={size} mode={mode}/></span>;
}

/** 按取景模式渲染的图片；量不出来时退回 CSS 的 cover 取景。 */
export function BustImage({ src, size, style, alt = '', mode = 'bust', waitForFraming = false, ...rest }: BustImageProps) {
  const metrics = useBustMetrics(src);
  const frame = metrics && size.width > 0 && size.height > 0 ? bustFrame(metrics, size.width, size.height, mode) : null;
  return <img
    {...rest}
    src={src}
    alt={alt}
    draggable={false}
    style={{ ...style, ...(frame ? { width: frame.width, height: 'auto', left: frame.left, top: frame.top } : null),
      ...(waitForFraming && metrics !== null && !frame ? { visibility: 'hidden' } : null) }}
  />;
}
