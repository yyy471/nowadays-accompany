import type { ReactNode } from 'react';
import { Icon } from '../ui';
import './theater.css';

/** 已揭示文字与排版底稿占同一格，逐字过程中说话人和正文首行保持原位。 */
export function TheaterLine({ speaker, text, visible, render, next }: {
  speaker?: string;
  text: string;
  visible: string;
  render?: (text: string) => ReactNode;
  next?: boolean;
}) {
  const print = render ?? (value => value);
  return <span className="theater-line">
    {speaker && <strong className="theater-name">{speaker}</strong>}
    <span className="theater-type">
      {visible !== text && <span className="theater-measure" aria-hidden="true">{print(text)}</span>}
      <span className="theater-visible">{print(visible)}{next && visible === text && <i className="theater-next" aria-hidden="true"/>}</span>
    </span>
  </span>;
}

export function TurnActions({theater, children}: {theater:boolean; children:ReactNode}) {
  if (!theater) return <>{children}</>;
  return <details className="theater-actions" data-no-advance><summary>本句操作</summary>{children}</details>;
}

export function TheaterInputToggle({open, draft, onToggle}: {open:boolean; draft:string; onToggle:()=>void}) {
  return <button type="button" className="theater-input-toggle" aria-expanded={open} onClick={onToggle}>
    <Icon name={open ? 'close' : 'messages'} size={15}/>{open ? '收起输入' : draft ? '继续草稿' : '说点什么'}
  </button>;
}
