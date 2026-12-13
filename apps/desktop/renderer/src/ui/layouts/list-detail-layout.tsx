import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../foundation';
import { canReceiveFocus } from '../focus';

export type ListDetail = {
  key: string | number;
  title: ReactNode;
  description?: ReactNode;
  headerActions?: ReactNode;
  content: ReactNode;
  footer?: ReactNode;
};

export type ListDetailLayoutProps = {
  listTitle: string;
  /** 业务清单切换时回到清单顶部，保留未换项的详情组件与阅读状态。 */
  listKey?: string | number;
  listTools?: ReactNode;
  list: (openDetail: (trigger: HTMLElement) => void) => ReactNode;
  detail?: ListDetail;
  emptyDetail?: ReactNode;
  className?: string;
};

const SPLIT_MIN_WIDTH = 640;

/** 调用方持有选中项；在更新选中项的同一次交互里传入真实触发点。 */
export function ListDetailLayout({ listTitle, listKey, listTools, list, detail, emptyDetail, className }: ListDetailLayoutProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const listPanel = useRef<HTMLElement>(null);
  const detailPanel = useRef<HTMLElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const listBody = useRef<HTMLDivElement>(null);
  const detailBody = useRef<HTMLDivElement>(null);
  const lastWidthMode = useRef<boolean | undefined>(undefined);
  const backActions = useRef<HTMLDivElement>(null);
  const focusAfterWidening = useRef(false);
  const returnPoint = useRef<{ trigger: HTMLElement; scrollTop: number } | null>(null);
  const [wide, setWide] = useState(true);
  const [opened, setOpened] = useState(false);
  const compactDetail = !wide && opened && detail !== undefined;
  const detailKey = detail?.key;

  useLayoutEffect(() => {
    if (listKey === undefined) return;
    returnPoint.current = null;
    if (listBody.current) listBody.current.scrollTop = 0;
    setOpened(false);
  }, [listKey]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => {
      const next = element.clientWidth >= SPLIT_MIN_WIDTH;
      if (lastWidthMode.current === next) return;
      lastWidthMode.current = next;
      if (!next) {
        if (returnPoint.current && listBody.current) returnPoint.current.scrollTop = listBody.current.scrollTop;
        if (listPanel.current?.contains(document.activeElement)) setOpened(false);
        else if (detailPanel.current?.contains(document.activeElement)) setOpened(true);
      } else {
        focusAfterWidening.current = backActions.current?.contains(document.activeElement) ?? false;
      }
      setWide(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (detailBody.current) detailBody.current.scrollTop = 0;
    if (detailKey === undefined) setOpened(false);
  }, [detailKey]);

  useLayoutEffect(() => {
    if (compactDetail && !detailPanel.current?.contains(document.activeElement)) detailHeading.current?.focus({ preventScroll: true });
  }, [compactDetail]);

  function openDetail(trigger: HTMLElement) {
    returnPoint.current = { trigger, scrollTop: listBody.current?.scrollTop ?? 0 };
    // 标记进入窄版详情。宽版选择沿用当前键盘焦点。
    setOpened(true);
  }

  function returnToList() {
    setOpened(false);
  }

  const wasCompactDetail = useRef(false);
  useLayoutEffect(() => {
    if (wasCompactDetail.current && !compactDetail && !wide) {
      const previous = returnPoint.current;
      if (previous && listBody.current) listBody.current.scrollTop = previous.scrollTop;
      const target = previous?.trigger;
      (target && listPanel.current?.contains(target) && canReceiveFocus(target) ? target : listHeading.current)?.focus({ preventScroll: true });
    } else if (wide && focusAfterWidening.current) {
      detailHeading.current?.focus({ preventScroll: true });
      focusAfterWidening.current = false;
    }
    wasCompactDetail.current = compactDetail;
  }, [compactDetail, wide]);

  return <div ref={root} className={['ui-list-detail', className].filter(Boolean).join(' ')} data-layout={wide ? 'split' : 'single'}>
    <section aria-labelledby={`${id}-list`} className="ui-layout-frame" ref={listPanel} hidden={compactDetail}>
      <header className="ui-layout-header ui-list-detail-list-header">
        <h2 ref={listHeading} id={`${id}-list`} tabIndex={-1}>{listTitle}</h2>
        {listTools}
      </header>
      <div className="ui-layout-scroll" ref={listBody}>{list(openDetail)}</div>
    </section>
    <section aria-labelledby={detail ? `${id}-detail` : undefined} className="ui-layout-frame" ref={detailPanel} hidden={!wide && !compactDetail}>
      {detail
        ? <>
            <header className="ui-layout-header">
              {compactDetail && <div ref={backActions}><Button onClick={returnToList}>返回清单</Button></div>}
              <div>
                <h2 ref={detailHeading} id={`${id}-detail`} tabIndex={-1}>{detail.title}</h2>
                {detail.description && <div className="ui-layout-description">{detail.description}</div>}
              </div>
              {detail.headerActions && <div className="ui-layout-actions">{detail.headerActions}</div>}
            </header>
            <div className="ui-layout-scroll" ref={detailBody}>{detail.content}</div>
            {detail.footer && <footer className="ui-layout-footer">{detail.footer}</footer>}
          </>
        : <div className="ui-layout-scroll">{emptyDetail}</div>}
    </section>
  </div>;
}
