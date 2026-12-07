import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Fragment, type ReactNode } from 'react';
import type { PerfRow } from './history';

type RenderPart = (part: string, offset: number) => ReactNode;

export function InlineDialogue({ text, renderPart }: { text: string; renderPart?: RenderPart }) {
  return renderInlineDialogue(text, renderPart);
}

function renderInlineDialogue(text: string, renderPart: RenderPart = part => part, offset = 0) {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/\*\*([^*\n]+)\*\*|__([^_\n]+)__|(\u2014{2,})|`([^`\n]+)`|\[([^\]\n]+)\]\([^\s)\n]+\)/gu)) {
    const start = match.index;
    nodes.push(<Fragment key={cursor}>{renderPart(text.slice(cursor, start), offset + cursor)}</Fragment>);
    if (match[3]) {
      nodes.push(<span className="dialogue-em-dash" key={`dash-${start}`}>{renderPart(match[3], offset + start)}</span>);
    } else if (match[4]) {
      nodes.push(<code className="dialogue-inline-code" key={`code-${start}`}>{renderPart(match[4], offset + start + 1)}</code>);
    } else if (match[5]) {
      nodes.push(<span className="dialogue-inline-link" key={`link-${start}`}>{renderPart(match[5], offset + start + 1)}</span>);
    } else {
      nodes.push(<strong className="dialogue-inline-emphasis" key={`em-${start}`}>{renderPart(match[1] ?? match[2], offset + start + 2)}</strong>);
    }
    cursor = start + match[0].length;
  }
  nodes.push(<Fragment key={cursor}>{renderPart(text.slice(cursor), offset + cursor)}</Fragment>);
  return nodes;
}

export function StorySpeech({ text, renderPart, speech = false }: { text: string; renderPart?: RenderPart; speech?: boolean }) {
  if (speech) return <strong className="dialogue-story-speech">{renderInlineDialogue(text, renderPart)}</strong>;
  // 旧故事可能把对白与叙述保存在同一个句段，只强调其中保留了引号的部分。
  let offset = 0;
  const parts = text.split(/(“[^”]+”|「[^」]+」|『[^』]+』)/u);
  return <>{parts.map((part, index) => {
    const content = renderInlineDialogue(part, renderPart, offset);
    offset += part.length;
    return index % 2 === 1 ? <strong className="dialogue-story-speech" key={index}>{content}</strong>
      : <Fragment key={index}>{content}</Fragment>;
  })}</>;
}

/** 模型返回的标签、链接和图片只在对话中阅读，外部内容不自动加载。 */
export function ReplyContent({ row, story = false }: { row: PerfRow; story?: boolean }) {
  if (row.format === 'literal') return <pre className="dialogue-document">{row.text}</pre>;
  if (row.format !== 'markdown') {
    if (story && row.role === 'assistant') {
      return <StorySpeech text={row.text} speech={row.wholeStorySpeech} />;
    }
    return row.role === 'assistant' ? <InlineDialogue text={row.text} /> : <>{row.text}</>;
  }
  return <div className="dialogue-document"><Markdown remarkPlugins={[remarkGfm]} components={{
    img: ({ alt }) => <span>{alt}</span>,
    a: ({ children, href }) => <span>{children}{href && <>（{href}）</>}</span>,
  }}>{row.text}</Markdown></div>;
}
