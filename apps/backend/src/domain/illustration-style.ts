/** 画法跨卷沿用。时段、场景、人物状态和相机位置由当前镜头提供。 */
export const illustrationPresets = ["cinematic", "anime", "cel", "watercolor", "realistic", "custom", "model"] as const;
export type IllustrationPreset = typeof illustrationPresets[number];
export const presetNames: Record<IllustrationPreset, string> = {
  cinematic: "半厚涂电影 CG", anime: "日系动画电影", cel: "精致赛璐璐", watercolor: "水彩绘本",
  realistic: "写实电影", custom: "自定义", model: "跟随模型",
};
const brushes: Record<IllustrationPreset, string> = {
  cinematic: "高预算半厚涂二次元动画电影质感，纤细有力的轮廓，分层笔触和细腻材质，克制的冷暖对比与空间透视。",
  anime: "日系动画电影，轻盈手绘线稿，柔和自然的色阶，通透的空气透视，细致的手绘背景。",
  cel: "精致赛璐璐，清晰匀净的线条，纯色块平涂，明暗分区边缘干净，高光简洁。",
  watercolor: "水彩绘本，保留纸张纹理和纸白高光，透明色层，水痕、湿画晕染与干笔边缘交替。",
  realistic: "写实电影剧照，真实的空间透视、比例、材质和光学层次，自然胶片质感。",
  custom: "", model: "",
};

export interface IllustrationStyle { preset: IllustrationPreset; detail?: string | undefined }

export function brushText(style: IllustrationStyle): string {
  if (style.preset === "model") return "";
  return [brushes[style.preset], style.detail?.trim()].filter(Boolean).join(" ");
}

// 故事独立选择画法。旧编号仍可读，不能把以前的分镜重新解释成新画法。
export const defaultStoryPreset = "luminous";
const storyPaints = [defaultStoryPreset, "painterly", "animationCel"] as const;
function isStoryPaint(preset: StoryPreset): preset is typeof storyPaints[number] {
  return storyPaints.some(value => value === preset);
}
export const storyPresets = [...storyPaints, "custom", "model"] as const;
export const storedStoryPresets = [...storyPaints, ...illustrationPresets] as const;
export type StoryPreset = typeof storedStoryPresets[number];
export const storyPresetNames: Record<StoryPreset, string> = {
  ...presetNames, luminous: "通透动画电影", painterly: "精致轻厚涂", animationCel: "动画赛璐璐",
};
// 空镜只取场景画法，避免五官、衣饰等词让模型在纯景中添人。
const storyBrushes: Record<typeof storyPaints[number], { scene: string; figure: string }> = {
  luminous: {
    scene: "通透动画电影，纤细收锋的彩色线稿，手绘色块铺满画幅。用前景遮挡、中景投影和远景空气透视拉开空间，远处逐层降低对比与细节。保留通透的环境反光，焦点边缘最清晰。",
    figure: "有人物时，眉眼和嘴角刻画细微表情，肤色分两到三层赛璐璐明暗，发束边缘点缀细发，衣料与肤色映入周围光色。",
  },
  painterly: {
    scene: "精致轻厚涂，完整手绘场景。用冷暖色块塑造体积，近景保留细腻笔触与材质反光，远景逐层柔化边缘。高光保留固有色，暗部透出环境色。",
    figure: "有人物时，五官用干净的动画线稿，面部以柔和的两三层色阶塑形。发束亮边穿插细丝，衣料柔边、薄纱透叠，金属点少量锐利反光。",
  },
  animationCel: {
    scene: "动画赛璐璐，日系二维动画原画，深色细线勾勒轮廓，转折处略有粗细变化。用广告色厚涂绘出完整背景，以大块明暗和远近色阶区分景深，投影方向统一。",
    figure: "有人物时，平涂底色配一层边缘清晰的阴影和少量块状高光。发束概括成大形，衣褶用利落折线，剪影与背景分明。",
  },
};
interface StoryStyle { preset: StoryPreset; detail?: string | undefined }

export function storyBrush(style?: StoryStyle, environment = false): string {
  const preset = style?.preset ?? "cinematic";
  const detail = style?.detail;
  if (isStoryPaint(preset)) {
    const { scene, figure } = storyBrushes[preset];
    return [scene + (environment ? "" : figure), detail?.trim()].filter(Boolean).join(" ");
  }
  return brushText({ preset, detail });
}

export function sameBrush(a?: StoryStyle, b?: StoryStyle) {
  return (a?.preset ?? "cinematic") === (b?.preset ?? "cinematic") && storyBrush(a) === storyBrush(b);
}

/** 只允许向明确选择的同一服务和型号附送。切换后需要重新授权。 */
export function allowsStyleImage(model?: { referenceLimit: number; protocol: string } | null) {
  return !!model && model.protocol !== "comfyui" && model.referenceLimit > 0;
}

export function activeStyleImage(options: {
  painter: { resourceId: string; modelName: string; endpoint?: string | undefined } | null;
  artReference?: { asset: string; painter: { resourceId: string; modelName: string; endpoint?: string | undefined } } | undefined;
}) {
  const { painter, artReference } = options;
  return painter && artReference && painter.endpoint === artReference.painter.endpoint &&
    painter.resourceId === artReference.painter.resourceId && painter.modelName === artReference.painter.modelName
    ? artReference.asset : undefined;
}
