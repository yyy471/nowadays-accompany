export interface StoryProgressProjection {
  windowId: string;
  sourceSequence: number;
  sceneGeneration: number;
  recentChanges: readonly string[];
  activeThreadIds: readonly string[];
  pendingPlayerChoices: readonly string[];
  recentNarrativePatterns: readonly string[];
  lastMeaningfulChangeAt?: string;
}

export interface StoryLine {
  sender: "user" | "assistant";
  sequence: number;
  content: string;
  createdAt: string;
  status: string;
}

const stanceCue = /不同意|不答应|不愿意|不行|拒绝|取消|撤回|作废|别|不要|没答应|没同意/u;

/** 按完整句截取原话；超限时保住开头否定/表态与末尾新进展，避免 `.slice(-limit)` 把“我不同意……”截成“同意……”。 */
function safeProgressExcerpt(content: string, limit: number): { text: string; truncated: boolean } {
  if (content.length <= limit) return { text: content, truncated: false };
  const sentences = content.split(/(?<=[。！？!?\n])/u).filter(Boolean);
  const first = sentences[0] ?? "";
  if (sentences.length > 1 && stanceCue.test(first) && first.length + 2 <= limit) {
    const tail: string[] = [];
    let rem = limit - first.length - 1;
    for (let i = sentences.length - 1; i >= 1; i--) {
      const s = sentences[i]!;
      if (s.length <= rem) {
        tail.unshift(s);
        rem -= s.length;
      } else break;
    }
    return { text: tail.length ? `${first}…${tail.join("")}` : `${first}…`, truncated: true };
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = sentences.length - 1; i >= 0; i--) {
    const s = sentences[i]!;
    if (used + s.length <= limit) {
      kept.unshift(s);
      used += s.length;
    } else break;
  }
  if (kept.length) return { text: kept.join(""), truncated: true };
  // 单句本身超过上限时保留句首（包含主语和否定词）而非截尾，绝不颠倒原意。
  return { text: content.slice(0, Math.max(1, limit - 1)).replace(/[\uD800-\uDBFF]$/u, "") + "…", truncated: true };
}

// 只引用原话。问句和叙述开头是续写提示，不推断行动结果、承诺或卡片阶段。
export function projectStoryProgress(windowId: string, lines: StoryLine[], sceneGeneration: number,
  changes: readonly { text: string; at: string }[], activeThreadIds: readonly string[]): StoryProgressProjection {
  const recent: string[] = [], patterns: string[] = [], choices: string[] = [];
  let last = changes.map(c => c.at).sort().at(-1);
  for (const line of lines) {
    const content = (line.status === "interrupted"
      ? line.content.match(/^[\s\S]*[。！？!?…][”」』’"]*/u)?.[0] : line.content)?.trim();
    if (!content) continue;
    if (line.sender === "user") choices.length = 0;
    else {
      patterns.push(content.slice(0, 30));
      for (const question of content.match(/[^。！？!?\n]{1,100}[？?]/gu) ?? [])
        if (/你|您|愿意|选|要不要|是否|可以吗|好吗/u.test(question)) choices.push(question);
    }
    const excerpt = safeProgressExcerpt(content, 150);
    const label = line.sender === "user"
      ? (excerpt.truncated ? "玩家节选 " : "玩家原话 ")
      : (excerpt.truncated ? "已发表节选 " : "已发表 ");
    recent.push(label + excerpt.text);
    if (!last || last < line.createdAt) last = line.createdAt;
  }
  return {
    windowId, sourceSequence: lines.at(-1)?.sequence ?? 0, sceneGeneration,
    recentChanges: [...recent.slice(-4), ...changes.slice(0, 4).map(c => c.text)],
    activeThreadIds, pendingPlayerChoices: [...new Set(choices)].slice(-2),
    recentNarrativePatterns: patterns.slice(-3), ...(last && {lastMeaningfulChangeAt: last}),
  };
}
