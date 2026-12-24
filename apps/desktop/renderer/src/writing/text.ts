import { writingStyle, type Technique, type WritingStyle } from '../../../../backend/src/domain/writing-style';

export function blankStyle(): WritingStyle {
  return { id: crypto.randomUUID(), name: '', core: '', dialogue: '', short: '', narrative: '', avoid: '', techniques: [] };
}
export const scopeNames = { narrative: '叙述', dialogue: '对白', both: '通用', scene: '情景', story: '故事', short: '短对白' };
const sections = { name: '名称', core: '总则', dialogue: '对白', short: '短消息', shortExample: '短对白示例', scene: '情景', sceneExample: '现场示例', narrative: '叙述', storyExample: '故事示例', avoid: '避免' };
const splitSections = new RegExp('(?=^【(?:' + Object.values(sections).join('|') + '|手法)】$)', 'gmu');

export function styleText(card: WritingStyle) {
  const parts = Object.entries(sections).filter(([key]) => card[key as keyof typeof sections] !== undefined).map(([key, name]) =>
    '【' + name + '】\n' + (card[key as keyof typeof sections] || ''));
  for (const t of card.techniques) {
    parts.push(['【手法】', '情境 ' + t.when, '范围 ' + scopeNames[t.scope], '触发词 ' + t.cues.join('、'),
      '写法 ' + t.how, '示例 ' + t.sample].join('\n'));
  }
  return parts.join('\n\n') + '\n';
}

export function parseStyleText(text: string, fileName: string): WritingStyle {
  const value = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim();
  const result = blankStyle();
  result.name = fileName.replace(/\.[^.]+$/u, '').slice(0, 48);
  if (fileName.toLowerCase().endsWith('.json') || value.startsWith('{')) {
    try {
      const card = writingStyle.safeParse({ ...JSON.parse(value), id: result.id });
      if (card.success) return card.data;
    } catch { /* 交由下方统一提示 */ }
    throw new Error('文风 JSON 不完整，请核对名称、总则与手法。');
  }
  if (!/^【(?:总则|名称)】$/mu.test(value)) result.core = value;
  else {
    for (const section of value.split(splitSections)) {
      const [title, ...lines] = section.split('\n');
      const key = (Object.keys(sections) as (keyof typeof sections)[]).find(k => title === '【' + sections[k] + '】');
      if (key) result[key] = lines.join('\n').trim();
      if (title !== '【手法】') continue;
      const fields = new Map<string, string>();
      let current = '';
      for (const line of lines) {
        const pair = /^(情境|范围|触发词|写法|示例)(?:\s+(.*))?$/u.exec(line);
        if (pair) { current = pair[1]!; fields.set(current, pair[2] ?? ''); }
        else if (current) fields.set(current, (fields.get(current) ?? '') + '\n' + line);
      }
      const field = (key: string) => fields.get(key)?.trim() ?? '';
      const scope = (Object.keys(scopeNames) as Technique['scope'][]).find(k => scopeNames[k] === field('范围'));
      if (!scope) throw new Error('请核对手法范围。');
      result.techniques.push({ scope, when: field('情境'), cues: field('触发词').split(/[、，,]/u).map(k => k.trim()).filter(Boolean),
        how: field('写法'), sample: field('示例') });
    }
  }
  const parsed = writingStyle.safeParse(result);
  if (!parsed.success) throw new Error('请检查文风格式。总则需 1 至 1200 字，短对白示例最多 160 字，现场示例最多 800 字，故事示例最多 1200 字，手法最多 48 条，每条都要有情境和写法。');
  return parsed.data;
}

export function exportStyle(card: WritingStyle, json = false) {
  downloadText(card.name, json ? JSON.stringify(card, null, 2) : styleText(card), json);
}

export function downloadText(name: string, text: string, json = false) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name.replace(/[\\/:*?"<>|]/gu, '_') + (json ? '.json' : '.txt');
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
