import { useState } from 'react';
import { ControlButton, Icon } from '../ui';

/** 纸飞机既是书脊上的印记，也是从扩展进入时的一次性转场。 */
export function PaperPlane() {
  return <span className="story-plane" aria-hidden="true" />;
}

export function StoryBrand({ title, back, label, disabled }: { title: string; back?: () => void; label: string; disabled?: boolean }) {
  return <span className="story-brand">
    {back && <ControlButton className="story-link" aria-label={label} title={label} disabled={disabled} onClick={back}>
      <Icon name="arrow-left" />
    </ControlButton>}
    <PaperPlane />{title}
  </span>;
}

export function StoryEntrance({ reduced }: { reduced: boolean }) {
  const [finished, finish] = useState(reduced);
  if (finished || reduced) return null;
  // 纸幕伪元素比飞机先收起，两段动画的事件目标都是容器。
  return <div className="story-arrival" aria-hidden="true"
    onAnimationEnd={event => { if (event.animationName === 'story-unfold') finish(true); }}>
    <div className="story-flight"><PaperPlane /></div>
  </div>;
}
