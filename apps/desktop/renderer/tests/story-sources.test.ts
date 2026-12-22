import assert from 'node:assert/strict';
import test from 'node:test';
import { textDocuments, worldbookText } from '../src/stories/reference-files';

test('创作资料只导入世界书正文，不带开关、嵌入图片或脚本', async () => {
  const file = new File([JSON.stringify({ character_book: { entries: [
    { comment: '船票', content: '一天一次', image: 'base64', script: '禁止带入' },
    { title: '停用内容', content: '废弃', enabled: false },
  ] } })], '沿海.json');
  const sources = await textDocuments(file, '远航');
  assert.equal(sources[0]!.content, '船票\n一天一次');
  assert.deepEqual(sources[0]!.images, []);
  assert.equal(worldbookText('{"entries":{"3":{"title":"新内容","content":"原文"}}}'), '新内容\n原文');
  await assert.rejects(textDocuments(new File(['xxx'], 'xx.png'), ''), /文本文档/u);
});
