import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { ControlButton, Icon } from '../ui';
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
  const caret = useRef<HTMLSpanElement>(null);
  const body = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [text]);
  // 底稿预占整段高度。长句只跟随已揭示的末字，不能先滚到空白的末行。
  useLayoutEffect(() => {
    const end = caret.current;
    const viewport = body.current;
    if (!end || !viewport) return;
    const overflow = end.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom;
    if (overflow > 0) {
      const lineHeight = Number.parseFloat(getComputedStyle(viewport).lineHeight);
      viewport.scrollTop += Math.ceil(overflow / lineHeight) * lineHeight;
    }
  }, [visible]);

  return <span className="theater-line">
    {speaker ? <strong className="theater-name" title={speaker}>{speaker}</strong> : <span className="theater-narrator">旁白</span>}
    <span className="theater-type" ref={body}>
      {visible !== text && <span className="theater-measure" aria-hidden="true">{print(text)}</span>}
      <span className="theater-visible">{print(visible)}{visible !== text && <span ref={caret} aria-hidden="true" className="theater-caret"/>}{next && visible === text && <i className="theater-next" aria-hidden="true"/>}</span>
    </span>
  </span>;
}

export function TurnActions({theater, children, user, failure}: {theater:boolean; children:ReactNode; user?:boolean; failure?:string}) {
  const details = useRef<HTMLDetailsElement>(null);
  const previous = useRef(failure);
  useLayoutEffect(() => {
    if (details.current && failure && !previous.current) details.current.open = true;
    previous.current = failure;
  }, [failure]);
  if (!theater) return <>{children}</>;
  return <details ref={details} className="theater-actions" data-no-advance onClick={event => {
    if ((event.target as Element).closest('button:not(:disabled)')) event.currentTarget.open = false;
  }}>
    <summary className="theater-turn-tools"><Icon name="more" size={16}/>{user ? '这条消息' : '这条回复'}</summary>
    {children}
  </details>;
}

/** 回复和邀请输入共用底栏。收起时保留原表单、附件和输入法上下文。 */
export function TheaterReply({ theater, open, hasDraft, input, onOpenChange, children, secondary }: {
  theater: boolean;
  open: boolean;
  hasDraft: boolean;
  input: RefObject<HTMLTextAreaElement | null>;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  secondary?: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  useLayoutEffect(() => {
    if (moveFocus.current && theater) (open ? input.current : trigger.current)?.focus({ preventScroll: true });
    moveFocus.current = false;
  }, [theater, open, input]);
  if (!theater) return <>{children}{secondary}</>;

  function toggle() {
    moveFocus.current = true;
    onOpenChange(!open);
  }
  return <div className="theater-reply" data-open={open || undefined} data-no-advance
    onKeyDown={event => {
      if (!open || event.defaultPrevented || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    }}>
    <ControlButton className="theater-input-toggle" ref={trigger} aria-expanded={open} aria-controls={id}
      title={open ? '收起输入 (Esc)' : undefined} onClick={toggle}>
      <Icon name={open ? 'close' : 'edit'} size={17}/>
      <span className={open ? 'sr-only' : undefined}>{open ? '收起输入' : hasDraft ? '继续草稿' : '说点什么'}</span>
    </ControlButton>
    <div id={id} className="theater-editor" hidden={!open}>{children}</div>
    {!open && secondary}
  </div>;
}
