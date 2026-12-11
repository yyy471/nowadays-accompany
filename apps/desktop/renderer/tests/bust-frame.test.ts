import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bustFrame,
  bustTransform,
  headRatioFor,
  type BustMetrics,
} from '../src/components/BustPortrait';

/** 与测试立绘同构的整身图：1024×1536，人物包围盒约 696×1500（含散布的长发）。 */
function standingFigure(overrides: Partial<BustMetrics> = {}): BustMetrics {
  return {
    width: 1024,
    height: 1536,
    x0: 162,
    y0: 12,
    x1: 858,
    y1: 1512,
    alpha: true,
    headRatio: headRatioFor(1500 / 696),
    // 长发偏左，头部中心不在人物包围盒的正中。
    headCenterX: 0.236,
    ...overrides,
  };
}

/** 画框里实际能看到的人物高度（像素）。 */
function visibleFigureHeight(metrics: BustMetrics, frame: BustBoxLike, frameHeight: number): number {
  const figureHeight = metrics.y1 - metrics.y0;
  const scale = (frame.width / metrics.width);
  return Math.min(frameHeight, figureHeight * scale);
}

interface BustBoxLike {
  width: number;
  height: number;
  left: number;
  top: number;
}

test('人物纵横比决定头部比例，整身与半身分档', () => {
  assert.equal(headRatioFor(2.16), 0.17);
  assert.equal(headRatioFor(1.6), 0.26);
  assert.equal(headRatioFor(1.1), 0.42);
});

test('胸像取景只露头胸，而不是把整身缩进画框', () => {
  const metrics = standingFigure();
  const frame = bustFrame(metrics, 230, 259, 'bust');
  const figureHeight = metrics.y1 - metrics.y0;
  // 关键回归：以前这里会把整身缩到画框里（可见高度接近 100%）。
  assert.ok(visibleFigureHeight(metrics, frame, 259) < figureHeight * 0.5, '胸像仍然把整身塞进了画框');
  // 头部占画框高度 40%，头顶落在 7% 处。
  const headTop = frame.top + metrics.y0 * (frame.width / metrics.width);
  const headBottom = frame.top + (metrics.y0 + metrics.headRatio * figureHeight) * (frame.width / metrics.width);
  assert.ok(Math.abs(headTop - 259 * 0.07) < 0.5, `头顶留白不对: ${headTop}`);
  assert.ok(Math.abs((headBottom - headTop) - 259 * 0.4) < 0.5, `头部高度不对: ${headBottom - headTop}`);
});

test('小圆头像按头部定位，并让脸居中而不是人物包围盒居中', () => {
  const metrics = standingFigure();
  const frame = bustFrame(metrics, 26, 26, 'head');
  const headHeight = metrics.headRatio * (metrics.y1 - metrics.y0);
  const scale = frame.width / metrics.width;
  assert.ok(Math.abs(headHeight * scale - 26 * 0.74) < 0.5, '头像里的头太小或太大');
  const headCenter = metrics.x0 + metrics.headCenterX * (metrics.x1 - metrics.x0);
  assert.ok(Math.abs(frame.left + headCenter * scale - 26 / 2) < 0.5, '头像没有对准头部中心');
});

test('头像取景在头发偏一侧时不会被包围盒中心带偏', () => {
  const metrics = standingFigure({ headCenterX: 0.9 });
  const centered = bustFrame(metrics, 26, 26, 'head');
  const left = bustFrame(standingFigure(), 26, 26, 'head');
  assert.ok(centered.left < left.left, '头部偏右时图片应向左移');
});

test('整身取景仍然装得下整个人物，脚踩画框下沿', () => {
  const metrics = standingFigure();
  const frame = bustFrame(metrics, 230, 259, 'full');
  const scale = frame.width / metrics.width;
  // 原图上下留白不算在人物里，只要求人物本身装得进画框。
  assert.ok((metrics.y1 - metrics.y0) * scale <= 259 * 0.98 + 0.5, '整身超出画框');
  assert.ok((metrics.x1 - metrics.x0) * scale <= 230 * 0.96 + 0.5, '整身超出画框');
  const bottom = frame.top + metrics.y1 * scale;
  assert.ok(Math.abs(bottom - 259 * 0.98) < 0.6, `脚没有落在下沿: ${bottom}`);
});

test('没有透明通道时按原图纵横比取景，不会退回整身缩小', () => {
  // 一张不透明的整身 JPEG：量不出边界，只能按整图纵横比推算头部。
  const metrics: BustMetrics = {
    width: 800,
    height: 1600,
    x0: 0,
    y0: 0,
    x1: 800,
    y1: 1600,
    alpha: false,
    headRatio: headRatioFor(2),
    headCenterX: 0.5,
  };
  const frame = bustFrame(metrics, 230, 259, 'bust');
  assert.ok(visibleFigureHeight(metrics, frame, 259) < 1600 * 0.5, '不透明图仍然被整身缩小');
});

test('人物比画框窄时放大到铺满，不露透明边', () => {
  // 极瘦的立绘：包围盒只有 200 宽，画框 230 宽。
  const metrics = standingFigure({ x0: 400, x1: 600, headCenterX: 0.5 });
  const frame = bustFrame(metrics, 230, 259, 'bust');
  const scale = frame.width / metrics.width;
  assert.ok((metrics.x1 - metrics.x0) * scale >= 230 - 0.01, '人物没有铺满画框宽度');
});

test('选角在同一张底边居中的全身图上推近，横图和竖图都与胸像框重合', () => {
  const fixtures = [
    standingFigure(),
    standingFigure({ width: 2000, height: 1200, x0: 60, x1: 1940, y0: 0, y1: 1200, headRatio: .42, headCenterX: .63 }),
  ];
  for (const metrics of fixtures) {
    for (const [w, h] of [[122, 142], [224, 284], [248, 220]]) {
      const frame = bustFrame(metrics, w, h);
      const pose = bustTransform(metrics, w, h);
      assert.ok(pose);
      const factor = Math.min(w / metrics.width, h / metrics.height) * pose.scale;
      assert.ok(Math.abs(w / 2 + pose.dx - metrics.width * factor / 2 - frame.left) < .01);
      assert.ok(Math.abs(h + pose.dy - metrics.height * factor - frame.top) < .01);
      assert.ok(Math.abs(metrics.width * factor - frame.width) < .01);
    }
  }
});

test('选角画框还没有尺寸时保留全身图，避免无效缩放', () => {
  assert.equal(bustTransform(standingFigure(), 0, 280), undefined);
  assert.equal(bustTransform(standingFigure(), 180, 0), undefined);
});
