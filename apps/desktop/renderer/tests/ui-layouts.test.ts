import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom' });
after(() => vite.close());
const { GroupedEditorLayout, EditorGroup } = await vite.ssrLoadModule('/src/ui/layouts/grouped-editor-layout.tsx');
const { ListDetailLayout } = await vite.ssrLoadModule('/src/ui/layouts/list-detail-layout.tsx');

test('分组编辑为标题、操作、可滚动正文与独立页脚提供语义位置', () => {
  const html = renderToStaticMarkup(createElement(GroupedEditorLayout, {
    title: '新建配置',
    description: '说明',
    headerActions: createElement('button', null, '重置'),
    footer: createElement('button', null, '保存'),
    headingLevel: 3,
    children: createElement(EditorGroup, { title: '高级选项', headingLevel: 4, children: '正文' })
  }));

  const layoutTitle = html.match(/<h3 id="([^"]+)">新建配置<\/h3>/u)?.[1];
  const groupTitle = html.match(/<h4 id="([^"]+)">高级选项<\/h4>/u)?.[1];
  assert.ok(layoutTitle && groupTitle);
  assert.ok(html.includes(`aria-labelledby="${layoutTitle}"`));
  assert.ok(html.includes(`aria-labelledby="${groupTitle}"`));
  assert.match(html, /<header[^>]*>.*重置.*<\/header><div class="ui-layout-scroll">.*正文.*<\/div><footer[^>]*>.*保存.*<\/footer>/u);
});

test('清单详情在并列模式使用独立区域、标题和滚动正文', () => {
  const html = renderToStaticMarkup(createElement(ListDetailLayout, {
    listTitle: '目录',
    listTools: createElement('input', { 'aria-label': '筛选' }),
    list: () => createElement('ul', null, createElement('li', null, '条目')),
    detail: { key: 'sample', title: '详情', content: '详情正文', footer: '详情操作' }
  }));

  assert.match(html, /data-layout="split"/u);
  assert.match(html, /<section aria-labelledby="[^"]+-list".*<h2 id="[^"]+-list" tabindex="-1">目录<\/h2>.*筛选.*<div class="ui-layout-scroll"><ul><li>条目<\/li><\/ul><\/div><\/section>/u);
  assert.match(html, /<section aria-labelledby="[^"]+-detail".*<h2 id="[^"]+-detail" tabindex="-1">详情<\/h2>.*<div class="ui-layout-scroll">详情正文<\/div><footer[^>]*>详情操作<\/footer>/u);
  assert.doesNotMatch(html, /返回清单/u);
});
