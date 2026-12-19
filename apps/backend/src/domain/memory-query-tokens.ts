const wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
// 口语问句里的时间、指代与寒暄独立命中时，通常不能定位到某件经历。
const queryFillers = new Set(
  "今天 明天 昨天 那天 当时 最近 后来 之前 以前 上次 这次 时候 我们 你们 他们 那个 这个 那些 这些 一下 一起 已经 是不是 有没有 还有 没有 怎么 怎样 什么 哪里 为什么 知道 记得 记不记得 我想 你有 你好 您好 哈喽 早安 晚安 谢谢 哈哈 你好呀 提过 说过".split(" "),
);

export function memoryQueryTokens(query: string, mode: "auto" | "agent" | "manual"): string[] {
  const tokens = new Set<string>();
  for (const clause of query.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
    if (mode === "auto" && queryFillers.has(clause)) continue;
    if (!/\p{Script=Han}/u.test(clause) || clause.length <= 3) {
      tokens.add(clause);
      continue;
    }
    const words = Array.from(wordSegmenter.segment(clause))
      .filter((word) => word.isWordLike && word.segment.length >= 2 && !queryFillers.has(word.segment))
      .map((word) => word.segment);
    // 保留整段作精确匹配；长问句还可用其中的专名和事物找到不同措辞的原文。
    tokens.add(clause);
    for (const word of words) tokens.add(word);
  }
  return [...tokens];
}

// 跨日补句没有常规检索的排序与相似度门槛，单独去掉常见的计划、询问和指代词。
// 不改变记忆搜索的召回范围，英文按词匹配，避免在另一个词内部命中。
const weakAnchors = new Set(
  "准备 打算 事情 安排 现在 这里 那里 还是 需要 觉得 后面 之后 然后 最后 开始 结束 一直 那样 这样 about after before could have just that then they this what when where with would your will today yesterday tomorrow".split(" "),
);
const functionHan = /[你我他她它的了着过已未不是能会要再且又并与或和在也由将把为于之这那哪有吗吧呢呀啊么让去来还都一二两三四五六七八九十]/u;

export function adjacentTopicAnchors(value: string): Set<string> {
  const text = value.normalize("NFKC").toLowerCase();
  const anchors = new Set(memoryQueryTokens(text, "auto").filter(token =>
    !weakAnchors.has(token) && (/\p{Script=Han}/u.test(token) ? token.length >= 2 : token.length >= 4 && /\p{L}/u.test(token))));
  // 两个相邻单字有时共同构成一个低频词。只拼分词器落单的字，不跨标点或指代词。
  let previous = "";
  for (const { segment } of wordSegmenter.segment(text)) {
    const unit = /^\p{Script=Han}$/u.test(segment) && !functionHan.test(segment) ? segment : "";
    const pair = previous + unit;
    if (previous && unit && !queryFillers.has(pair) && !weakAnchors.has(pair)) anchors.add(pair);
    previous = unit;
  }
  return anchors;
}
