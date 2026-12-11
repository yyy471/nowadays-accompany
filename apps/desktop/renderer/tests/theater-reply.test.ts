import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom' });
after(() => vite.close());
const { Field, Textarea } = await vite.ssrLoadModule('/src/ui/controls.tsx');
const { IconButton } = await vite.ssrLoadModule('/src/ui/actions.tsx');
const { TheaterLine, TheaterReply } = await vite.ssrLoadModule('/src/conversation/TheaterLine.tsx');

test('内嵌回复保留字段和提示关联，普通文本框、图标按钮沿用原变体', () => {
  const field = render(h(Field, { id: 'reply', label: '回复', hint: '输入内容', error: '请再试一次' },
    h(Textarea, { variant: 'inline', 'aria-describedby': 'keyboard' })));
  assert.match(field, /<label[^>]*for="reply"/u);
  assert.match(field, /aria-describedby="keyboard reply-hint reply-error"/u);
  assert.match(field, /aria-invalid="true".*class="ui-textarea-inline"/u);
  assert.match(render(h(Textarea)), /class="ui-textarea"/u);
  const icon = { icon: 'history', label: '回看' };
  assert.match(render(h(IconButton, icon)), /class="ui-icon-button"/u);
  const ghost = render(h(IconButton, { ...icon, variant: 'ghost' }));
  assert.match(ghost, /ui-icon-button-ghost/u);
  assert.match(ghost, /aria-label="回看"/u);
});

test('逐字显示的底稿不被朗读，完整句才标出可推进状态', () => {
  const line = { speaker: '小雨', text: '到家了。', next: true };
  const partial = render(h(TheaterLine, { ...line, visible: '到' }));
  assert.match(partial, /theater-measure" aria-hidden="true">到家了。/u);
  assert.doesNotMatch(partial, /theater-next/u);
  const complete = render(h(TheaterLine, { ...line, visible: line.text }));
  assert.doesNotMatch(complete, /theater-measure/u);
  assert.match(complete, /theater-next/u);
  const narration = render(h(TheaterLine, { text: '风停了。', visible: '风停了。' }));
  assert.match(narration, /旁白/u);
  assert.doesNotMatch(narration, /<strong/u);
});

test('收起时只隐藏编辑区，切换书页后直接显示同一份表单', () => {
  const props = { theater: true, open: false, hasDraft: true, input: {current: null}, onOpenChange() {} };
  const form = h('form', null, h(Textarea, {defaultValue: '草稿'}));
  const collapsed = render(h(TheaterReply, props, form));
  assert.match(collapsed, /aria-expanded="false" aria-controls="([^"]+)".*继续草稿.*id="\1" class="theater-editor" hidden="".*草稿/u);
  const expanded = render(h(TheaterReply, { ...props, open: true }, form));
  assert.match(expanded, /aria-expanded="true".*收起输入/u);
  assert.doesNotMatch(expanded, / hidden=""/u);
  assert.equal(render(h(TheaterReply, { ...props, theater: false }, form)), render(form));
});
