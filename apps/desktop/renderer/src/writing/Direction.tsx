import type { WritingMode, WritingStyle } from '../../../../backend/src/domain/writing-style';
import { writingDirection } from '../../../../backend/src/domain/writing-style';
import { ControlButton } from '../ui';
import { SceneExcerpt } from './SceneExcerpt';
import { scopeNames } from './text';

const names = { short: '短对白', scene: '情景', story: '故事' };
interface Props {
  mode: WritingMode;
  choose: (mode: WritingMode) => void;
}

export function Directions({ mode, choose }: Props) {
  return <div className="writing-directions" role="group" aria-label="文风方向">
    {(['short', 'scene', 'story'] as const).map(key =>
      <ControlButton key={key} aria-pressed={key === mode} onClick={() => choose(key)}>{names[key]}</ControlButton>)}
  </div>;
}

export function Overview({ card, mode, choose }: Props & { card: WritingStyle }) {
  const { guide, example } = writingDirection(card, mode);
  const techniques = card.techniques.filter(t => t.scope === mode || mode !== 'short' &&
    (t.scope === 'dialogue' || t.scope === 'narrative' || t.scope === 'both'));
  return <>
    <p className="writing-intro">{card.core}</p>
    <Directions mode={mode} choose={choose} />
    <div className="writing-direction" key={mode}>
      {guide && <p>{guide}</p>}
      {example && <section className="writing-example" aria-label={names[mode] + '示例'}>
        <small>{names[mode]}示例</small>
        <SceneExcerpt text={example} />
      </section>}
      {mode === 'short' && <small>短对白只使用措辞和节奏，例句仅供预览。手机不加旁白，纯台词保留设定的引号。</small>}
      {(mode !== 'short' && card.dialogue || card.avoid || techniques.length > 0) && <details>
        <summary>写作原则与技巧{techniques.length > 0 && ' · ' + techniques.length}</summary>
        {mode !== 'short' && card.dialogue && <div className="writing-excerpt"><strong>人物对白</strong><p>{card.dialogue}</p></div>}
        {techniques.map((t, i) => <div className="writing-excerpt" key={i}>
          <strong>{t.when} · {scopeNames[t.scope]}</strong>
          <small>{t.cues.join('、')}</small>
          <p>{t.how}</p>{t.sample && <blockquote><SceneExcerpt text={t.sample} /></blockquote>}
        </div>)}
        {card.avoid && <div className="writing-excerpt"><strong>避免</strong><p>{card.avoid}</p></div>}
      </details>}
    </div>
  </>;
}
