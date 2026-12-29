export const hypothetical = /假[如设装]|如果|要是|倘若|比如|想象|的话/u;
export const metatext = /台词|旁白|这句|这个说法|转场|改成|引用/u;

/** 相邻来句可能属于同一段引述或假设。只看上一条尚未结束的引导语。 */
export function introducesExample(text: string): boolean {
  const tail = text.trimEnd().split(/[。？！!?\n]/u).at(-1) ?? "";
  return /[：:“「『"‘]$/u.test(tail) || hypothetical.test(tail) || metatext.test(tail);
}
