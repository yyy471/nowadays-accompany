import { useState } from 'react';

import type { RoleFaceImage } from './role-face-image';
export type { RoleFaceImage } from './role-face-image';
import { BustImage, useFrameSize } from './BustPortrait';
import '../styles/role-face.css';

/**
 * 小圆头像：只露脸与少许肩（`BustPortrait` 的 head 取景）。
 * 用户导入的整身立绘以前在这里被 `object-fit: contain` 整张缩进圆圈，
 * 现在统一按头部定位，和票面用的是同一次度量结果。
 */
export function RoleFace({ name, image }: { name: string; image?: RoleFaceImage }) {
  const [broken, setBroken] = useState('');
  const [ref, size] = useFrameSize<HTMLSpanElement>();
  const url = image && image.url !== broken ? image.url : '';
  return <span className="role-face" ref={ref} aria-hidden="true">
    {url
      ? <BustImage src={url} alt="" size={size} mode="head" onError={() => setBroken(url)}/>
      : Array.from(name.trim())[0] || '角'}
  </span>;
}
