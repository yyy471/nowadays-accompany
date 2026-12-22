import { startBook, type Frame, type Motif, type Plan, type Shelf } from './story';
import light from './tide.svg';
import railway from './sky.svg';
import eclipse from './eclipse.svg';
import tide from '../../../../../docs/design/digital-life/story-cinema/tide.jpg';
import sky from '../../../../../docs/design/digital-life/story-cinema/sky.jpg';

/** 已有故事样片的三组公开片段，仅随独立试阅入口加载。 */
export const covers: Record<Motif, { label: string; graphic: string; photo?: string }> = {
  tide: { label: '灯塔', graphic: light, photo: tide },
  sky: { label: '列车', graphic: railway, photo: sky },
  eclipse: { label: '日食', graphic: eclipse },
};
export function imageOf(motif: Motif, artOnly: boolean) {
  const art = covers[motif];
  return artOnly ? art.graphic : art.photo ?? art.graphic;
}

type Sample = Plan & { start: [string, string][]; follow: string[] };
export const samples: Sample[] = [
  {title: '潮声以北', genre: '海上奇幻', volume: '第一卷', scene: '灯塔来信', motif: 'tide', place: '北岬灯塔 · 黄昏', person: '岑遥',
    premise: '七年前沉没的城，今晚又亮起了灯。', goal: '找出是谁点亮了沉城的灯', fact: '北岬灯塔的备用钥匙由岑遥保管。', bond: '同行',
    opening: '风暴退到海平线以外。顺着廊桥望过去，教堂的尖顶刚刚露出水面，塔下的街道还沉在海里。',
    start: [['', '风暴退到海平线以外。顺着廊桥望过去，教堂的尖顶刚刚露出水面，塔下的街道还沉在海里。'],
      ['', '岑遥把一封滴着水的信塞进我手里。信封上没有邮戳，只画了一盏灯。'],
      ['我', '“你从哪儿捡到的？”'],
      ['', '她没回答，伸手挡住了我的眼睛。远处，没入水下的长街一盏接一盏亮了起来。'],
      ['岑遥', '“别数。上一次有人数到第十三盏，海里就多了一扇窗。”']],
    follow: ['她松开手，掌心里留着一小片碎玻璃。', '“你听，钟声是从水底下传上来的。”', '廊桥尽头，沉寂了七年的渡船缓缓靠岸。']},
  {title: '云上慢车', genre: '异境旅行', volume: '第二卷', scene: '失物招领', motif: 'sky', place: '浮岛环线 · 正午', person: '列车长',
    premise: '这趟列车，专程送人回到错过的夏天。', goal: '找回遗落在夏天的行李', fact: '列车只在有风的午后停靠浮岛。', bond: '初识',
    opening: '火车从云里钻了出来。车厢里空得很，只有行李架上放着一只我小时候用过的皮箱。',
    start: [['', '火车从云里钻了出来。车厢里空得很，只有行李架上放着一只我小时候用过的皮箱。'],
      ['我', '“这趟车到哪儿去？”'],
      ['列车长', '“你先看看那张车票。背面写的哪一年，我们就在哪一年停。”']],
    follow: ['车票背面，一行浅蓝色的字慢慢浮了上来。', '“那是你第一次来这儿的日子。”', '列车滑入云层，窗外传来一声蝉鸣。']},
  {title: '日食观测社', genre: '校园群像', volume: '第一卷', scene: '天台之约', motif: 'eclipse', place: '旧教学楼 · 午后', person: '林初',
    premise: '毕业前的最后一天，太阳消失了两次。', goal: '核对天台上两台相机的时间', fact: '天文社在旧楼顶层有一间暗房。', bond: '同窗',
    opening: '操场上的欢呼声渐渐小了。太阳恢复了原来的样子，只有天台上那架相机还在不停地响。',
    start: [['', '操场上的欢呼声渐渐小了。太阳恢复了原来的样子，只有天台上那架相机还在不停地响。'],
      ['我', '“不是结束了吗？”'],
      ['林初', '“等一下，先别收三脚架。刚才那张照片里，有两个月亮。”']],
    follow: ['快门又响了一声。', '“底片还在，你要一起去看看吗？”', '楼道的照明灯一层一层亮了起来。']},
];
export const emptyPlan: Plan = { title: '', genre: '', motif: 'tide', volume: '第一卷', scene: '',
  place: '', person: '', bond: '', fact: '', goal: '', premise: '', opening: '' };

export function sampleShelf(): Shelf {
  return { draft: null, night: true, sound: true, motion: true, books: samples.map(({ start, follow, ...plan }) => {
    const lines: Frame[] = start.map(([speaker, text]) => ({ speaker, text }));
    const later = follow.map(text => ({ text, speaker: text.startsWith('“') ? plan.person : '' }));
    return { ...startBook(plan, plan.motif, [...lines, ...later]), index: lines.length - 2,
      end: lines.length - 1, artOnly: !covers[plan.motif].photo };
  }) };
}
