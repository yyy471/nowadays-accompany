import { useLayoutEffect, useRef } from 'react';

/** 按书名体实际排版逐档收小，字体解码完成或栏宽变化后重新测量。 */
export function HomeRoleName({ name }: { name: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const element = heading.current;
    if (!element) return;
    const fit = () => {
      if (!element.isConnected || !element.clientWidth) return;
      const lines = () => Math.round(element.scrollHeight / parseFloat(getComputedStyle(element).lineHeight));
      delete element.dataset.fit;
      if (lines() > 1) element.dataset.fit = 'hero';
      if (lines() > 2) element.dataset.fit = 'page';
      if (lines() > 2) {
        element.dataset.fit = 'clipped';
        element.tabIndex = 0;
      } else {
        element.removeAttribute('tabindex');
      }
    };
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(element);
    document.fonts.addEventListener('loadingdone', fit);
    return () => {
      resize.disconnect();
      document.fonts.removeEventListener('loadingdone', fit);
    };
  }, [name]);
  return <div className="home-account">
    <h2 ref={heading}><span>{name}</span></h2>
  </div>;
}
