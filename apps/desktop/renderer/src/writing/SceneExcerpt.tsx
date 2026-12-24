import { StorySpeech } from '../conversation/ReplyContent';

/** 试读时区分台词和动作，编辑与导出时保留原始分段和星号。 */
export function SceneExcerpt({ text }: { text: string }) {
  const paragraphs = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  return <div className="writing-scene-text">
    {paragraphs.map((line, i) => <p key={i}>
      <StorySpeech text={line.replace(/^\*([^*]+)\*$/u, '$1')} />
    </p>)}
  </div>;
}
