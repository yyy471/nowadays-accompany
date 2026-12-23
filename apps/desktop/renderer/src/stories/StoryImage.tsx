import { useState } from 'react';
import { ControlButton, Modal } from '../ui';

/** 只查看本地原图，不更换封面、定妆或参考图。 */
export function StoryImage({ src, alt, cover = false }: { src: string; alt: string; cover?: boolean }) {
  const [large, show] = useState(false);
  const [failure, fail] = useState<string>();
  if (failure === src) return <div className={cover ? 'story-cover-failure' : undefined} role="status">
    {cover ? '这张图未能加载，请切换预览。' : '未能加载' + alt}
  </div>;
  return <>
    <ControlButton className={cover ? 'story-cover-preview' : 'story-image-preview'} aria-label={'放大' + alt}
      onClick={() => show(true)}>
      <img src={src} alt={alt} onError={() => fail(src)} />
    </ControlButton>
    <Modal open={large} title={alt} className="story-style-large" onClose={() => show(false)}>
      <div className="ui-modal-content"><img src={src} alt={alt} /></div>
    </Modal>
  </>;
}
