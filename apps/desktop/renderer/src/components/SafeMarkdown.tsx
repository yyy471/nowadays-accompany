import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** 仅渲染可阅读的内容，原始 HTML 不参与解析，链接及图片没有资源地址。 */
export function SafeMarkdown({ text }: { text: string }) {
  return <Markdown remarkPlugins={[remarkGfm]} skipHtml components={{
    img: ({ alt }) => <span>{alt || '图片'}</span>,
    a: ({ children, href }) => <span>{children}{href && <>（{href}）</>}</span>,
  }}>{text}</Markdown>;
}
