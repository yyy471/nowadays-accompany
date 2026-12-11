import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type InputHTMLAttributes, type KeyboardEvent } from 'react';
import { Input } from './controls';

export type EditableComboboxProps = Pick<InputHTMLAttributes<HTMLInputElement>,
  'id' | 'disabled' | 'placeholder' | 'maxLength' | 'aria-label' | 'aria-describedby' | 'aria-invalid'> & {
  value: string;
  onChange: (value: string) => void;
  options: readonly string[];
  filterOptions?: (options: readonly string[], query: string) => readonly string[];
  listLabel: string;
  className?: string;
};

function matchOptions(options: readonly string[], query: string): string[] {
  const term = query.trim().toLowerCase();
  return [...new Set(options)].filter(option => option && option.toLowerCase().includes(term));
}

function clippingAncestors(element: HTMLElement): HTMLElement[] {
  const ancestors: HTMLElement[] = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflowY !== 'visible') ancestors.push(parent);
  }
  return ancestors;
}

/** 输入值即时交给调用方，搜索词只决定当前看到的候选。 */
export function EditableCombobox({
  value, onChange, options, filterOptions = matchOptions, listLabel, className, disabled, ...inputProps
}: EditableComboboxProps) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const composing = useRef(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string>();
  const visibleOptions = useMemo(() => filterOptions(options, query), [filterOptions, options, query]);
  const expanded = open && !disabled && visibleOptions.length > 0;
  const activeIndex = expanded && active !== undefined ? visibleOptions.indexOf(active) : -1;
  const selectedIndex = expanded ? visibleOptions.indexOf(value) : -1;

  useLayoutEffect(() => {
    if (!disabled) return;
    setOpen(false);
    setActive(undefined);
    composing.current = false;
  }, [disabled]);

  useLayoutEffect(() => {
    const anchor = input.current;
    const panel = list.current;
    if (!expanded || !anchor || !panel) return;
    const clipping = clippingAncestors(anchor);
    const gap = 4;
    function place() {
      if (!anchor || !panel) return;
      const trigger = anchor.getBoundingClientRect();
      let top = 0;
      let bottom = window.innerHeight;
      for (const parent of clipping) {
        const box = parent.getBoundingClientRect();
        top = Math.max(top, box.top + parent.clientTop);
        bottom = Math.min(bottom, box.top + parent.clientTop + parent.clientHeight);
      }
      if (trigger.bottom <= top || trigger.top >= bottom) {
        setOpen(false);
        setActive(undefined);
        return;
      }
      const above = Math.max(0, trigger.top - top - gap);
      const below = Math.max(0, bottom - trigger.bottom - gap);
      const listHeight = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
      const upward = below < listHeight && above > below;
      panel.toggleAttribute('data-opens-up', upward);
      panel.style.setProperty('--combobox-available-height', `${upward ? above : below}px`);
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    for (const parent of clipping) observer.observe(parent);
    window.addEventListener('resize', place);
    const onScroll = (event: Event) => { if (event.target !== panel) place(); };
    document.addEventListener('scroll', onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [expanded, visibleOptions]);

  useEffect(() => {
    const panel = list.current;
    const option = panel?.children.item(activeIndex >= 0 ? activeIndex : selectedIndex);
    if (!panel || !option) return;
    const panelBox = panel.getBoundingClientRect();
    const optionBox = option.getBoundingClientRect();
    // 只移动候选列表，避免带着外层弹窗或配置页一起滚动。
    if (optionBox.top < panelBox.top) panel.scrollTop += optionBox.top - panelBox.top;
    else if (optionBox.bottom > panelBox.bottom) panel.scrollTop += optionBox.bottom - panelBox.bottom;
  }, [activeIndex, selectedIndex, visibleOptions]);

  function close() {
    setOpen(false);
    setActive(undefined);
  }

  function showAll() {
    setQuery('');
    setActive(undefined);
    setOpen(true);
  }

  function choose(option: string) {
    onChange(option);
    close();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const { key } = event;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const candidates = open ? visibleOptions : filterOptions(options, '');
      if (!candidates.length) return;
      event.preventDefault();
      if (!open) showAll();
      const step = key === 'ArrowDown' ? 1 : -1;
      const firstIndex = step > 0 ? 0 : candidates.length - 1;
      const index = activeIndex < 0
        ? firstIndex
        : Math.max(0, Math.min(candidates.length - 1, activeIndex + step));
      setActive(candidates[index]);
    } else if (key === 'Enter' && activeIndex >= 0) {
      event.preventDefault();
      choose(visibleOptions[activeIndex]!);
    } else if (key === 'Escape') {
      if (expanded) {
        event.preventDefault();
        event.stopPropagation();
      }
      close();
    } else if (key === 'Tab') {
      close();
    }
  }

  return <div className={className ? `ui-editable-combobox ${className}` : 'ui-editable-combobox'}>
    <Input {...inputProps} ref={input} value={value} disabled={disabled} autoComplete="off" spellCheck={false}
      role="combobox" aria-autocomplete="list" aria-expanded={expanded}
      aria-controls={expanded ? listId : undefined}
      aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
      onFocus={showAll} onClick={() => { if (!open) showAll(); }}
      onChange={event => {
        const next = event.target.value;
        onChange(next);
        setQuery(next);
        setOpen(true);
        setActive(undefined);
      }}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onKeyDown={onKeyDown} onBlur={() => {
        composing.current = false;
        close();
      }} />
    {expanded && <ul ref={list} id={listId} className="ui-combobox-options" role="listbox" aria-label={listLabel}>
      {visibleOptions.map((option, index) => <li key={option} id={`${listId}-${index}`} role="option"
        aria-selected={option === value} data-active={index === activeIndex ? '' : undefined}
        onMouseDown={event => { event.preventDefault(); }}
        onClick={() => choose(option)}>
        {option}
      </li>)}
    </ul>}
  </div>;
}
