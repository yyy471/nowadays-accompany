import { useEffect, useRef, useState } from 'react';
import { Button, Icon, readMotionPx, useMotionPolicy } from '../../ui';
import scene from '../../assets/themes/xiacheng/scene-ink.png';
import nightScene from '../../assets/themes/xiacheng/scene-night.png';
import { useThemePreset, type ThemePreset } from '../../ui/presets';
import { createOutfitDisplay, type DisplayedOutfit } from '../../outfit-display';

type SceneArt = { decoded: boolean; ready: Promise<void> };

export function HomeScene({ outfitHomeUrl, ready, onConfigureAppearance, locked }: {
  outfitHomeUrl?: string | null; ready: boolean; onConfigureAppearance: () => void; locked?: boolean;
}) {
  const { preset } = useThemePreset();
  const policy = useMotionPolicy();
  const reduced = useRef(policy.reduced);
  reduced.current = policy.reduced;
  const [artPreset, setArtPreset] = useState(preset);
  const artReady = useRef(new Map<ThemePreset, SceneArt>());
  // 已预热的画面随主题提交同帧替换；还在解码时继续展示最后一张就绪的图。
  const artNight = (artReady.current.get(preset)?.decoded ? preset : artPreset) === 'nightwave';
  const [failed, setFailed] = useState(false);
  const [artRetry, setArtRetry] = useState(0);
  const display = useRef(createOutfitDisplay());
  const [displayedOutfit, setDisplayedOutfit] = useState<DisplayedOutfit | null>(null);
  const [failedOutfit, setFailedOutfit] = useState<string | null>(null);
  const [outfitRetry, setOutfitRetry] = useState(0);
  const figure = useRef<HTMLElement>(null);
  const frame = useRef<number | undefined>(undefined);
  const reset = () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    figure.current?.style.setProperty('--home-parallax-x', '0px');
    figure.current?.style.setProperty('--home-parallax-y', '0px');
  };
  useEffect(() => {
    if (policy.reduced) reset();
  }, [policy.reduced]);
  useEffect(() => {
    const hidden = () => { if (document.hidden) reset(); };
    const blur = () => reset();
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('blur', blur);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('blur', blur);
      reset();
    };
  }, []);
  useEffect(() => {
    let current = true;
    // 当前主题优先解码，另一套原画等首屏稳定后再预热。
    const warm = (selected: ThemePreset) => {
      const cached = artReady.current.get(selected);
      if (cached) return cached.ready;
      const image = new Image();
      image.src = selected === 'nightwave' ? nightScene : scene;
      const asset: SceneArt = { decoded: false, ready: image.decode().then(() => { asset.decoded = true; }) };
      artReady.current.set(selected, asset);
      void asset.ready.catch(() => { artReady.current.delete(selected); });
      return asset.ready;
    };
    let idle: number | undefined;
    void warm(preset).then(() => {
      if (!current) return;
      setArtPreset(preset);
      setFailed(false);
      idle = window.requestIdleCallback?.(() => { void warm(preset === 'nightwave' ? 'daylight' : 'nightwave').catch(() => {}); });
    }).catch(() => { if (current) setFailed(true); });
    return () => {
      current = false;
      if (idle !== undefined) window.cancelIdleCallback?.(idle);
    };
  }, [preset, artRetry]);
  useEffect(() => {
    let active = true;
    void display.current.load(outfitHomeUrl, null, url => {
      const image = new Image();
      image.src = url;
      return image.decode();
    }).then(next => {
      if (!active) return;
      setDisplayedOutfit(next);
      // 切换服饰失败时仍可保留上张图，但要让用户知道新图可以重试。
      setFailedOutfit(outfitHomeUrl && next?.url !== outfitHomeUrl ? outfitHomeUrl : null);
    });
    return () => { active = false; };
  }, [outfitHomeUrl, outfitRetry]);
  const outfitFailed = !!outfitHomeUrl && failedOutfit === outfitHomeUrl;
  return <figure ref={figure} className="home-scene" aria-label="角色主页" onPointerLeave={reset} onPointerMove={event => {
    if (event.pointerType !== 'mouse' || reduced.current) { reset(); return; }
    const box = event.currentTarget.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = Math.max(-1, Math.min(1, (event.clientX - box.left) / box.width * 2 - 1));
    const y = Math.max(-1, Math.min(1, (event.clientY - box.top) / box.height * 2 - 1));
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      const element = figure.current;
      if (!element || reduced.current) return;
      const distance = readMotionPx(element, '--nd-semantic-motion-detail-page-offset', 4);
      element.style.setProperty('--home-parallax-x', `${x * distance}px`);
      element.style.setProperty('--home-parallax-y', `${y * distance}px`);
    });
  }}>
    <div className="home-scene-art">
      {failed ? <div className="home-art-fallback">
        <Icon name="user" size={40} /><p>主题插画暂时不可用</p>
        <Button size="sm" onClick={() => { artReady.current.delete(preset); setArtRetry(value => value + 1); }}>重试</Button>
      </div> : <img className="home-scene-background" src={artNight ? nightScene : scene} alt="" onError={() => setFailed(true)} />}
      {!failed && ready && outfitHomeUrl && displayedOutfit && <img className="home-scene-character" src={displayedOutfit.url} alt="角色主页立绘"
        onError={() => {
          setDisplayedOutfit(display.current.fail(displayedOutfit.url));
          setFailedOutfit(displayedOutfit.url);
        }} />}
      {!failed && ready && (!outfitHomeUrl || outfitFailed) && <div className="home-scene-empty">
        <span role="status">{outfitFailed ? '主页立绘加载失败' : '暂无主页立绘'}</span>
        {outfitFailed
          ? <Button variant="ghost" size="sm" onClick={() => { setFailedOutfit(null); setOutfitRetry(value => value + 1); }}>重试</Button>
          : <Button variant="ghost" size="sm" disabled={locked} onClick={onConfigureAppearance}>配置外观<Icon name="chev-right" size={14} /></Button>}
      </div>}
    </div>
  </figure>;
}
