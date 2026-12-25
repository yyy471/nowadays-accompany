import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { publicPlayerText, scanPlayerInput, type PlayerKind, type PlayerPart } from '../../../../backend/src/domain/player-input';

export const labels = { speech: '言语', action: '动作', thought: '心理', scene: '场景' };

export const kinds = Object.keys(labels) as PlayerKind[];
export type Line = PlayerPart & { id: number };
type Note = { at: number; text: string };
type Panel = 'add' | 'public' | 'self' | 'notes';
type Draft = { scope: string; enabled: boolean; value: string; lines: Line[]; notes: Note[]; panel?: Panel; error: string; recoveredPublic?: string };

export function linesOf(value: string): Line[] {
  const parts = scanPlayerInput(value).map(({ kind, text }, id) => ({ kind, text, id }));
  return parts.length ? parts : [{ id: 0, kind: 'speech', text: '' }];
}

function load(scope: string, value: string): Draft {
  let enabled = false;
  let notes: Note[] = [];
  let lines = linesOf(value);
  const recoveredPublic = lines.some(p => p.kind === 'thought') ? publicPlayerText(lines) : undefined;
  try {
    enabled = localStorage.getItem(scope) === '1';
    const history = JSON.parse(localStorage.getItem(scope + ':notes') ?? '[]');
    if (Array.isArray(history)) notes = history.filter(n => Number.isFinite(n?.at) && typeof n.text === 'string');
    const pending = JSON.parse(sessionStorage.getItem(scope) ?? 'null');
    if (pending?.value === value && Array.isArray(pending.lines) && pending.lines.length &&
        pending.lines.every((p: Line) => kinds.includes(p?.kind) && typeof p.text === 'string' && Number.isInteger(p.id))) {
      lines = pending.lines;
    }
  } catch { /* 不可用时仍能输入公开内容。 */ }
  return { scope, enabled, value, lines, notes, error: '', recoveredPublic };
}

/** 私人段只在桌面编辑器和本机笔记中出现。会话草稿、书签、引用、重试共用公开稿。 */
export function usePlayerComposer(key: string, value: string, change: (text: string) => void, limit: number, input: RefObject<HTMLTextAreaElement | null>) {
  const scope = 'nowadays:player:' + key;
  const [state, setState] = useState(() => load(scope, value));
  const active = state.scope === scope && state.value === value ? state : load(scope, value);
  if (active !== state) setState(active);
  // 外部恢复的原始草稿也要经过同样的私密边界，再交回宿主用于发送或续写。
  useLayoutEffect(() => {
    if (active.recoveredPublic === undefined) return;
    update({ ...active, value: active.recoveredPublic, recoveredPublic: undefined });
    change(active.recoveredPublic);
  }, [active, change]);
  const { lines, enabled, notes } = active;
  const caret = useRef<{ scope: string; text: string; start: number; end: number } | null>(null);
  const selected = useRef(0);
  const nextFocus = useRef<number | null>(null);
  function focus(index = selected.current) {
    nextFocus.current = index;
  }
  // 与行更新在同一次提交中恢复光标，下一帧不能再抢走用户刚打开的菜单焦点。
  useLayoutEffect(() => {
    const index = nextFocus.current;
    if (index === null) return;
    nextFocus.current = null;
    const fields = input.current?.closest('.player-lines')?.querySelectorAll('textarea');
    const target = fields?.[Math.min(index, fields.length - 1)] ?? input.current;
    if (!target) return;
    target.focus({ preventScroll: true });
    if (fields) target.scrollIntoView({ block: 'nearest' });
    else if (caret.current?.scope === scope && caret.current.text === target.value) {
      target.setSelectionRange(caret.current.start, caret.current.end);
    }
  });
  const thoughts = lines.filter(p => p.kind === 'thought' && p.text.trim());
  const privateOnly = thoughts.length > 0 && !value.trim();
  const over = value.length > limit;
  function update(next: Draft) {
    setState(next);
    try {
      if (next.enabled !== enabled) localStorage.setItem(scope, next.enabled ? '1' : '0');
      if (next.lines.some(p => p.text && (next.enabled || p.kind === 'thought'))) {
        sessionStorage.setItem(scope, JSON.stringify({value: next.value, lines: next.lines}));
      }
      else sessionStorage.removeItem(scope);
    } catch { /* 当前窗口保留尚未提交的内容。 */ }
  }
  function edit(parts: Line[], raw?: string) {
    const canonical = raw ?? publicPlayerText(parts);
    // 只调整私密段、空行或展开预览时，保留自由输入的标点、空格和换行。
    const text = raw ?? (canonical === publicPlayerText(lines) ? value : canonical);
    if (text.length > limit) {
      setState({ ...active, error: '公开内容超出 ' + limit + ' 字，未应用本次修改。' });
      return false;
    }
    update({ ...active, lines: parts, value: text, error: '', panel: undefined });
    if (text !== value) change(text);
    return true;
  }
  function free(text: string) {
    // 只在明确识别心声时生成公开稿，不在输入过程中切换编辑器。
    const spans = scanPlayerInput(text);
    const raw = spans.some(p => p.kind === 'thought') ? publicPlayerText(spans) : text;
    const parsed = spans.length ? spans.map(({ kind, text }, id) => ({ kind, text, id })) : linesOf('');
    const kept = thoughts.map((p, i) => ({ ...p, id: parsed.length + i }));
    edit([...parsed, ...kept], raw);
  }
  function toggle() {
    const field = input.current;
    if (!enabled && field) caret.current = { scope, text: value, start: field.selectionStart, end: field.selectionEnd };
    update({ ...active, enabled: !enabled, panel: undefined });
    focus();
  }
  function show(panel?: Panel, returnFocus = true) {
    const next = panel === active.panel && panel !== 'self' && panel !== 'public' ? undefined : panel;
    setState({ ...active, panel: next });
    if (!next && returnFocus) focus();
  }
  function store(next: Note[]) {
    try { localStorage.setItem(scope + ':notes', JSON.stringify(next)); }
    catch {
      setState({ ...active, error: '本机记录保存失败，心理内容仍留在草稿中。' });
      return false;
    }
    return true;
  }
  function remember() {
    if (over) return false;
    if (!thoughts.length) return true;
    const next = [...notes, { at: Date.now(), text: thoughts.map(p => p.text).join('\n') }];
    if (!store(next)) return false;
    update({ ...active, lines: lines.filter(p => p.kind !== 'thought'), notes: next, error: '' });
    return true;
  }
  function clear() {
    const next = load(scope, '');
    update({ ...next, enabled, lines: linesOf(''), panel: privateOnly && enabled ? 'notes' : undefined });
    if (privateOnly) change('');
  }
  function remove(index: number) {
    const next = notes.filter((_, i) => i !== index);
    if (store(next)) update({ ...active, notes: next });
  }
  return { ...active, edit, free, remember, clear, remove, toggle, privateOnly, over,
    hasThought: !!thoughts.length, privateCount: thoughts.length, show, focus, selected };
}
