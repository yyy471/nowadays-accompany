import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { PhotoImage } from '../../ui/photo-development';

/** 只为进入可视区域的套装请求主页缩略图。改选主页或退出时取消前一个请求。 */
export function WardrobeThumbnail({ source, roleId, id, homeKey, name }: {
  source: string; roleId: string; id: string; homeKey: string; name: string;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const node = anchor.current;
    if (!node) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void api<{ preview: { image: string } }>('/v1/role-module-imports/item-preview', {
        method: 'POST', signal: controller.signal,
        body: { source, roleId, entry: 'outfits', module: 'outfits', id, homeKey },
      }).then(result => {
        if (!controller.signal.aborted) setImage(result.preview.image);
      }, () => {
        if (!controller.signal.aborted) setImage('');
      });
    });
    observer.observe(node);
    return () => { observer.disconnect(); controller.abort(); };
  }, [source, roleId, id, homeKey]);
  return image ? <PhotoImage className="nd-import-thumb" src={image} alt={`${name}的立绘预览`}/> :
    <span ref={anchor} className="nd-import-thumb">{image === '' ? '预览失败' : '…'}</span>;
}
