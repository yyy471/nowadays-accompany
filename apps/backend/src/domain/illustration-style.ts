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

export function storyBrush(style?: IllustrationStyle): string {
  return brushText(style ?? { preset: "cinematic" });
}

export function sameBrush(a?: IllustrationStyle, b?: IllustrationStyle) {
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
