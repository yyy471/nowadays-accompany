import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PerformanceSnapshot, PerfScene } from './performance';
import type { PerfRow } from './history';
import type { PerformanceAnchor } from './performance-controller';
import type { SegmentBackground } from './api-types';
import { spriteForRow } from './window-model';
import { useSpriteMotion } from './sprite-motion';
import { shouldAdvanceFromClick } from './advance';
import { BustImage, useFrameSize } from '../components/BustPortrait';
import { ControlButton, Icon, IconButton, useMotionPolicy } from '../ui';
import { createMotionScope, readMotionTiming } from '../ui/motion';
import { PhotoDevelopment } from '../ui/photo-development';

export interface StageSources {
  /** 当前默认背景（随明暗主题）。 */
  backgroundUrl: string;
  /** 句段当轮保存的主页立绘快照。 */
  segmentHomeUrl?: string | null;
  /** 当前服饰的主页立绘。 */
  outfitUrl?: string | null;
  /** 主题角色图。 */
  themeUrl?: string | null;
  /** 句段差分素材按真实素材编号解析为图片地址。 */
  resolveSprite?: (assetId: string) => string;
}

/**
 * 父层预解码完成的角色直出帧（DL-206）。
 * 只在图片已可绘制时传入；舞台在同一次 render 中直接切换，不再等待解码或渐变。
 * `undefined` 表示父层未接入同步帧管理，舞台沿用默认立绘回退链（含差分）；
 * `null` 表示已接入但当前帧未就绪/无差分，实时演出只走句段主页 → 服饰 → 主题回退，
 * 不再把未就绪差分交给旧交叉渐变，避免新句后迟到切换。
 */
export interface StageCharacterFrame {
  /** 已完成解码的角色图地址。 */
  url: string;
  /** 帧标识（差分素材或句段编号），仅用于 React 元素定位与父层缓存。 */
  key?: string;
}

/** 角色图回退链：预解码直出帧 → 句段差分 → 句段主页立绘 → 当前服饰 → 主题图，重复地址只保留首个。 */
export function characterFallbackChain(frameUrl: string | null, options: {
  poseUrl: string | null;
  segmentHomeUrl?: string | null;
  outfitUrl?: string | null;
  themeUrl?: string | null;
}): string[] {
  const chain: string[] = [];
  for (const src of [frameUrl, options.poseUrl, options.segmentHomeUrl ?? null, options.outfitUrl ?? null, options.themeUrl ?? null]) {
    if (typeof src === 'string' && src.length > 0 && !chain.includes(src)) chain.push(src);
  }
  return chain;
}

/** 跳过已读取失败的地址；整条链都失败时返回 null，由舞台显示空画面。 */
export function firstUsableCharacter(chain: readonly string[], failed: ReadonlySet<string>): string | null {
  return chain.find(src => !failed.has(src)) ?? null;
}

/** 双缓冲图层：新图解码成功后淡入，旧图留在非活动缓冲槽。 */
function CrossfadeLayer({ src, alt, className, sceneAsset, onDecodeError, onReady }: { src: string | null; alt: string; className: string; sceneAsset?: string | null; onDecodeError?: (src: string) => void; onReady?: (src: string) => void }) {
  const [slots, setSlots] = useState<[string, string]>([src ?? '', '']);
  const [active, setActive] = useState(0);
  const generation = useRef(0);
  const errorRef = useRef(onDecodeError);
  errorRef.current = onDecodeError;
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  useEffect(() => {
    const version = ++generation.current;
    if (!src) { if (slots[0] || slots[1]) setSlots(['', '']); if (active !== 0) setActive(0); return; }
    const current = slots[active];
    const other = slots[1 - active];
    if (src === current) { readyRef.current?.(src); return; }
    // 目标图仍在另一缓冲槽时直接切回，不必重新解码。
    if (src === other) { setActive(1 - active); readyRef.current?.(src); return; }
    const image = new Image();
    image.onload = () => {
      if (generation.current !== version) return;
      const nextActive = 1 - active;
      const nextSlots: [string, string] = [...slots];
      nextSlots[nextActive] = src;
      setSlots(nextSlots);
      setActive(nextActive);
      readyRef.current?.(src);
    };
    image.onerror = () => { if (generation.current === version) errorRef.current?.(src); };
    image.src = src;
    return () => {
      generation.current += 1;
      image.onload = image.onerror = null;
      image.removeAttribute('src');
    };
  }, [src, slots, active]);
  const first = active === 0;
  return <div className={className} aria-hidden="true">
    {slots[0] ? <img className={`layer-image${first ? ' active' : ''}`} data-scene-art={first && slots[0] === sceneAsset || undefined} src={slots[0]} alt={first ? alt : ''} onError={() => onDecodeError?.(slots[0])} /> : null}
    {slots[1] ? <img className={`layer-image${first ? '' : ' active'}`} data-scene-art={!first && slots[1] === sceneAsset || undefined} src={slots[1]} alt={first ? '' : alt} onError={() => onDecodeError?.(slots[1])} /> : null}
  </div>;
}


export function ConversationStage({
  theater = false,
  roleName,
  actorKey,
  animateSprite,
  speaking,
  snapshot,
  current,
  sources,
  visibleScene,
  live,
  cue,
  waitingOutfit = false,
  waitingText,
  notice,
  onConfigureAppearance,
  onDismiss,
  onExpand,
  sceneExpanded = false,
  frameLoading = false,
  regenerating,
  sceneFailure,
  characterFrame,
  locationBackground,
  backgroundPreloads,
  inert = false,
  canAdvance = false,
  onAdvance,
}: {
  theater?: boolean;
  roleName?: string;
  actorKey: string;
  animateSprite: boolean;
  speaking?: PerformanceAnchor | null;
  snapshot: PerformanceSnapshot | null;
  current: PerfRow | null;
  sources: StageSources;
  visibleScene: PerfScene | null;
  /** 是否处于实时演出（非回看、非历史）。 */
  live: boolean;
  /** 上一段为动作时点亮舞台提示。 */
  cue: boolean;
  /** 外观同步中或尚未选装且缺少可用预览时，在空舞台上显示过渡提示。 */
  waitingOutfit?: boolean;
  waitingText?: string;
  /** 外观缺项提示（如缺少主页立绘或差分）。在舞台上就地呈现，不额外占用对话行。 */
  notice?: string | null;
  onConfigureAppearance?: () => void;
  onDismiss?: () => void;
  onExpand?: (scene: PerfScene) => void;
  sceneExpanded?: boolean;
  frameLoading?: boolean;
  regenerating: boolean;
  sceneFailure?: string | null;
  /** 父层预解码好的句段角色图；回看冻结时父层不更新该值。 */
  characterFrame?: StageCharacterFrame | null;
  locationBackground?: { category: SegmentBackground['category']; genericUrl: string; customUrl?: string };
  backgroundPreloads?: readonly string[];
  inert?: boolean;
  canAdvance?: boolean;
  onAdvance?: () => void;
}) {
  const [portraitBox, portraitSize] = useFrameSize<HTMLDivElement>(theater);
  const policy = useMotionPolicy();
  const visible = visibleScene;
  const full = visible?.mode === 'full_scene';
  // 差分按句段素材编号使用：已有标注就应用，不再要求句段带 outfitId。
  const poseId = snapshot ? spriteForRow(snapshot.messages, current) : null;
  const [failedSources, setFailedSources] = useState<ReadonlySet<string>>(() => new Set());
  const [readySceneAsset, setReadySceneAsset] = useState<string | null>(null);
  const [failedFullSceneAsset, setFailedFullSceneAsset] = useState<string | null>(null);
  const poseUrl = poseId !== null ? sources.resolveSprite?.(poseId) ?? null : null;
  const frameUrl = characterFrame?.url ?? null;
  // 父层接入同步帧管理时（characterFrame 为 undefined 表示未接入）由它决定当前差分是否可直出。
  const managedFrame = characterFrame !== undefined;
  // DL-206：实时演出里当前差分未就绪/失败时走回退链，不再把它交给旧 Crossfade 迟到切换；
  // 非实时回看或未接入同步帧时仍保留差分回退。
  const fallbackPoseUrl = live && managedFrame ? null : poseUrl;
  // 预解码帧优先直出；读取失败或缺省时按差分 → 句段主页快照 → 当前服饰立绘 → 主题图回退。
  const chain = characterFallbackChain(frameUrl, {
    poseUrl: fallbackPoseUrl,
    segmentHomeUrl: sources.segmentHomeUrl ?? null,
    outfitUrl: sources.outfitUrl ?? null,
    themeUrl: sources.themeUrl ?? null,
  });
  const directUrl = frameUrl !== null && frameUrl.length > 0 && !failedSources.has(frameUrl) ? frameUrl : null;
  const characterUrl = firstUsableCharacter(chain, failedSources);
  const sceneAsset = visible?.assetUrl ?? null;
  const showFullScene = full && sceneAsset !== null && failedFullSceneAsset !== sceneAsset;
  const fullSceneReady = showFullScene && readySceneAsset === sceneAsset;
  useSpriteMotion({
    host: portraitBox, actor: actorKey, segmentId: current?.segmentId,
    sprite: directUrl === poseUrl ? poseId : null, motion: current?.spriteMotion,
    ready: !frameLoading,
    live: live && animateSprite && !!directUrl && !showFullScene && !sceneExpanded &&
      current?.role === 'assistant' && !current.otherSpeaker && !current.format,
  });
  // 语音仅为当前静态台词加一次轻微起伏。换帧、回看、减弱动效或音频结束立即取消，不补播。
  const [voiceMotion] = useState(createMotionScope);
  const consumed = useRef<PerformanceAnchor | null>(null);
  const voiceVisible = live && !frameLoading && !showFullScene && !sceneExpanded && !current?.spriteMotion &&
    !!speaking && speaking.messageId === current?.messageId && speaking.segmentId === current.segmentId &&
    speaking.ordinal === current.ordinal;
  useLayoutEffect(() => {
    if (!speaking || consumed.current === speaking) return;
    consumed.current = speaking;
    const image = portraitBox.current?.querySelector('img');
    if (!voiceVisible || !image || policy.reduced) return;
    voiceMotion.transition(image, [{ translate: 'none' }, { translate: '0 -0.35%' }, { translate: 'none' }], {
      ...readMotionTiming(image, 'page', 'enter'), slot: 'voice', reduced: policy.reduced,
    });
    return () => voiceMotion.cancelAll();
  }, [speaking, voiceVisible, policy.reduced, portraitBox, voiceMotion, characterUrl, theater]);
  const backgroundSrc = visible && !full ? sceneAsset : null;
  const [failedLocations, setFailedLocations] = useState<ReadonlySet<string>>(() => new Set());
  const handleLocationError = (url: string) => setFailedLocations(previous =>
    previous.has(url) ? previous : new Set([...previous, url]));
  const genericUrl = locationBackground?.genericUrl;
  const customUrl = locationBackground?.customUrl;
  // 保留预热的图片元素，切换时直接显影已解码的元素。
  const locationImages = [...new Set([genericUrl, customUrl, ...(backgroundPreloads ?? [])])]
    .filter((url): url is string => !!url && !failedLocations.has(url));
  const showCue = !policy.reduced && current?.action && live && cue;
  // 任一层图片读取失败时标记该地址，下一次渲染继续尝试后面的回退图。
  const handleCharacterError = (src: string) => {
    if (!chain.includes(src)) return;
    setFailedSources(previous => {
      if (previous.has(src)) return previous;
      const next = new Set(previous);
      next.add(src);
      return next;
    });
  };
  const advanceFromStageClick = (event: React.MouseEvent<HTMLElement>) => {
    if (!canAdvance || !onAdvance) return;
    const selection = window.getSelection();
    const hasSelection = selection !== null && !selection.isCollapsed;
    if (!shouldAdvanceFromClick(event.target, hasSelection)) return;
    onAdvance();
  };
  return <section className="dialogue-stage" inert={inert} data-scene={visible?.mode ?? ''} data-scene-expanded={sceneExpanded || undefined}
    data-full-scene={showFullScene || undefined} data-full-scene-ready={fullSceneReady || undefined}
    data-stage-loading={frameLoading || undefined} data-can-advance={canAdvance ? 'true' : undefined}
    onClick={advanceFromStageClick} aria-label="背景与角色独立的演出画布">
    <div className="dialogue-background" aria-hidden="true" data-location-background=""
      data-background-category={locationBackground?.category}>
      <img className="layer-image active" src={sources.backgroundUrl} alt="" />
      {locationImages.map(url => <img key={url} className={url === genericUrl || url === customUrl ? 'layer-image active' : 'layer-image'}
        src={url} alt="" decoding="sync" onError={() => handleLocationError(url)} />)}
    </div>
    {backgroundSrc ? <CrossfadeLayer className="dialogue-background" src={backgroundSrc} sceneAsset={backgroundSrc} alt=""
      onReady={src => { if (src === backgroundSrc) setReadySceneAsset(src); }} /> : null}
    {theater ? <div className="dialogue-theater-portrait" ref={portraitBox}>{characterUrl &&
      <BustImage mode="theater" waitForFraming src={characterUrl} size={portraitSize} alt="角色立绘" onError={() => handleCharacterError(characterUrl)} />}</div> : directUrl
      ? <div className="dialogue-character" ref={portraitBox} aria-hidden="true">
        <img key={characterFrame?.key ?? directUrl} className="layer-image active" src={directUrl} alt="角色立绘"
          decoding="sync" onError={() => handleCharacterError(directUrl)} />
      </div>
      : <CrossfadeLayer className="dialogue-character" src={characterUrl} alt="角色立绘" onDecodeError={handleCharacterError} />}
    {waitingOutfit && characterUrl === null && !full ? <div className="dialogue-stage-arriving" role="status">
      {!policy.reduced ? <span className="dialogue-waiting-dots" aria-hidden="true"><i /><i /><i /></span> : null}
      <span>{waitingText || '角色正在换装，即将赶来…'}</span>
    </div> : null}
    {showFullScene && sceneAsset ? <div className="dialogue-scene-full"><img src={sceneAsset} data-scene-art alt="过场图"
      onLoad={() => setReadySceneAsset(sceneAsset)} onError={() => setFailedFullSceneAsset(sceneAsset)} /></div> : null}
    {visible && sceneAsset && !sceneExpanded && readySceneAsset === sceneAsset && !regenerating && !sceneFailure ? <PhotoDevelopment key={sceneAsset} state="developed" /> : null}
    {!theater && !showFullScene && roleName && <div className="dialogue-stage-identity">
      <strong title={roleName}>{roleName}</strong><span>现场</span>
    </div>}
    {notice && onConfigureAppearance && !showFullScene && !waitingOutfit &&
      <div className="dialogue-stage-note" data-no-advance="">
        <span role="status">{notice}</span>
        <ControlButton onClick={onConfigureAppearance}>配置外观<Icon name="chev-right" size={14} /></ControlButton>
      </div>}
    <div key={showCue ? current?.id : undefined} className="dialogue-stage-cue" aria-hidden="true" data-live={showCue ? 'cue' : ''} />
    {/* 生成、查看/收起与重画均在所属回复末尾；舞台右上角仅保留展开按钮（DL-228）。 */}
    {visible && sceneAsset && readySceneAsset === sceneAsset && failedFullSceneAsset !== sceneAsset && onExpand
      ? <div className="dialogue-scene-actions">
        <IconButton icon="expand" label="展开画面" size={16} aria-haspopup="dialog" onClick={() => onExpand(visible)} />
      </div> : null}
  </section>;
}
