import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Fragment, type ReactNode } from 'react';
import type { PerfRow } from './history';

export function StorySpeech({ text, renderPart }: { text: string; renderPart?: (part: string, offset: number) => ReactNode }) {
  // 旧故事可能把对白与叙述保存在同一个句段，只强调其中保留了引号的部分。
  let offset = 0;
  return <>{text.split(/(“[^”]+”|「[^」]+」|『[^』]+』)/u).map((part, index) => {
    const content = renderPart ? renderPart(part, offset) : part;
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
      return <StorySpeech text={row.text} />;
    }
    return <>{row.text}</>;
  }
  return <div className="dialogue-document"><Markdown remarkPlugins={[remarkGfm]} components={{
    img: ({ alt }) => <span>{alt}</span>,
    a: ({ children, href }) => <span>{children}{href && <>（{href}）</>}</span>,
  }}>{row.text}</Markdown></div>;
}
