type Sprite = { assetId: string; displayName: string };
type Outfit = { outfitId: string; name: string; sprites: readonly Sprite[] };

/** 两个对象的显示名相同则不能按别名选中，仍可按真实编号选中。 */
function aliases(pairs: readonly (readonly [string, string])[]) {
  const result = new Map<string, string | null>();
  for (const [name,id] of pairs) result.set(name,result.has(name) ? null : id);
  return result;
}

export function performanceCatalog(sprites: readonly Sprite[], outfits: readonly Outfit[]) {
  const spriteNames = (items: readonly Sprite[]) => aliases(items.map(s => [s.displayName,s.assetId]));
  return {
    spriteWhitelist: new Set(sprites.map(s => s.assetId)),
    spriteAliases: spriteNames(sprites),
    outfitAliases: aliases(outfits.map(o => [o.name,o.outfitId])),
    wardrobeOutfits: new Map(outfits.map(o => [o.outfitId, {
      sprites: new Set(o.sprites.map(s => s.assetId)), spriteAliases: spriteNames(o.sprites),
    }])),
  };
}

/** 按净文本偏移归入第一个覆盖该位置的句段。空白间隙中的指令跟下一段。 */
export function segmentDirectives<T extends { offset: number }>(items: readonly T[]) {
  const sorted = [...items].sort((a,b) => a.offset - b.offset);
  let cursor = 0;
  return (endOffset: number) => {
    const start = cursor;
    while (cursor < sorted.length && sorted[cursor]!.offset < endOffset) cursor++;
    return sorted.slice(start,cursor);
  };
}
