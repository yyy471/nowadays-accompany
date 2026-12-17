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
    recent.push((line.sender === "user" ? "玩家原话 " : "已发表 " ) + content.slice(-150));
    if (!last || last < line.createdAt) last = line.createdAt;
  }
  return {
    windowId, sourceSequence: lines.at(-1)?.sequence ?? 0, sceneGeneration,
    recentChanges: [...recent.slice(-4), ...changes.slice(0, 4).map(c => c.text)],
    activeThreadIds, pendingPlayerChoices: [...new Set(choices)].slice(-2),
    recentNarrativePatterns: patterns.slice(-3), ...(last && {lastMeaningfulChangeAt: last}),
  };
}
