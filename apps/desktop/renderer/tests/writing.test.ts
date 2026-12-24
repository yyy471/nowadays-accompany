import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinWritingStyles } from '../../../backend/src/domain/writing-style.ts';
import { blankStyle, parseStyleText, styleText } from '../src/writing/text.ts';
import { newProject } from '../src/stories/preferences.ts';

test('文风导出为可编辑文本，保留多行、手法、空字段和短消息节奏，导入生成新标识', () => {
  const card = { ...builtinWritingStyles[0]!, short: '只回一句。', avoid: '', narrative: '第一行\n第二行' };
  for (const [name, text] of [['文风.txt', styleText(card)], ['文风.json', JSON.stringify(card)]] as const) {
    const copy = parseStyleText('\uFEFF' + text.replace(/\n/g, '\r\n'), name);
    assert.notEqual(copy.id, card.id);
    assert.deepEqual({ ...copy, id: card.id }, card);
  }
  const plain = { ...blankStyle(), name: '简单', core: '接住对方最在意的事。' };
  assert.equal(parseStyleText(plain.core, '简单.md').name, '简单');
  assert.equal(parseStyleText(styleText(plain), '简单.txt').core, plain.core);
  assert.throws(() => parseStyleText('{bad}', '错误.json'), /不完整/);
  assert.throws(() => parseStyleText('台词'.repeat(601), '超长.txt'), /1200/);
});

test('故事新建时使用共享的系统文风，不影响旧企划与绘画风格', () => {
  const options = newProject([]).options;
  assert.equal(options.writing?.card.id, 'natural');
  assert.equal(options.style, '');
  assert.equal(options.painter, null);
});

test('完整现场示例可导入多段动作和对白，旧文风缺省不补写示例', () => {
  const sceneExample = '*她把衣领立起来。*\n\n“风很大。”\n\n*指尖还捏着那排纽扣。*';
  const card = { ...blankStyle(), name: '现场', core: '人物优先。', sceneExample };
  const txt = styleText(card);
  assert.match(txt, /【现场示例】/);
  assert.equal(parseStyleText(txt, '现场.txt').sceneExample, sceneExample);
  const old = txt.replace('【现场示例】\n' + sceneExample + '\n\n', '');
  assert.equal(parseStyleText(old, '旧版.txt').sceneExample, undefined);
  assert.throws(() => parseStyleText(txt.replace(sceneExample, '字'.repeat(801)), '过长.txt'), /800/);
});
