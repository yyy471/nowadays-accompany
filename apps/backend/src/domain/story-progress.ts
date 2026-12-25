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

const stanceCue = /不同意|不答应|不愿意|不行|拒绝|取消|撤回|作废|(?<![特告区分送离辞个派级类])别(?![人处样致扭墅名号称说有用心])|不要|未答应|未同意|没有答应|没有同意|没答应|没同意|算了|反悔|改主意/u;

/** 统一带立场保护的节选算法：超限时扫描全部句子定位最新否定/表态句（或分句/硬切片段）再拼尾句，绝不丢掉拒绝立场。 */
export function excerptWithStance(content: string, limit: number): { text: string; truncated: boolean } {
  if (content.length <= limit) return { text: content, truncated: false };
  const sentences = content.split(/(?<=[。！？!?\n])/u).filter(Boolean);
  let stanceSentIdx = -1;
  for (let i = sentences.length - 1; i >= 0; i--) {
    if (stanceCue.test(sentences[i]!)) {
      stanceSentIdx = i;
      break;
    }
  }
  let stanceHead = "";
  if (stanceSentIdx >= 0) {
    const stanceSent = sentences[stanceSentIdx]!;
    if (stanceSent.length + 2 <= limit) {
      stanceHead = stanceSent;
    } else {
      // 该表态句本身超长（如“我不同意，”后接 300 字，或无逗号超长宾语）时，先保住带立场的分句，否则以立场词为锚点硬切。
      const clauses = stanceSent.split(/(?<=[，,；;])/u).filter(Boolean);
      let stanceClause = "";
      for (let i = clauses.length - 1; i >= 0; i--) {
        if (stanceCue.test(clauses[i]!)) {
          stanceClause = clauses[i]!;
          break;
        }
      }
      if (stanceClause && stanceClause.length + 2 <= limit) {
        stanceHead = stanceClause;
      } else {
        const match = stanceCue.exec(stanceSent);
        const start = match ? Math.max(0, match.index - 16) : 0;
        const maxLen = Math.max(16, limit - 2);
        stanceHead = stanceSent.slice(start, start + maxLen).replace(/[\uD800-\uDBFF]$/u, "");
      }
    }
  }
  if (stanceHead) {
    const restSentences = sentences.slice(stanceSentIdx + 1);
    const tail: string[] = [];
    let rem = limit - stanceHead.length - 1;
    for (let i = restSentences.length - 1; i >= 0; i--) {
      const s = restSentences[i]!;
      if (s.length <= rem) {
        tail.unshift(s);
        rem -= s.length;
      } else break;
    }
    return { text: tail.length ? `${stanceHead}…${tail.join("")}` : `${stanceHead}…`, truncated: true };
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

export function hasStanceCue(text: string): boolean {
  return stanceCue.test(text);
}

/** 中断分镜统一节选：扫描全部分镜寻找最新否定/表态线索，避免四镜及以上中断丢失首镜拒绝。 */
export function excerptInterruptedFrames(frames: readonly { text: string }[], limit = 280): string {
  const all = frames.map(f => f.text.trim()).filter(Boolean);
  if (!all.length) return "本段中断见原文";
  const tail = all.slice(-3);
  const tailStart = all.length - tail.length;
  let stanceIdx = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (hasStanceCue(all[i]!)) {
      stanceIdx = i;
      break;
    }
  }
  const joinStanceWithLast = (idx: number) => {
    const lastText = all.at(-1)!;
    const headBudget = Math.max(48, limit - Math.min(lastText.length, 100) - 2);
    const headPart = excerptWithStance(all[idx]!, headBudget).text;
    const tailPart = excerptWithStance(lastText, Math.max(24, limit - headPart.length - 1)).text;
    return `${headPart} ${tailPart}`;
  };
  if (stanceIdx >= 0 && stanceIdx < tailStart) {
    return joinStanceWithLast(stanceIdx);
  }
  const joined = tail.join(" ");
  if (joined.length <= limit) return joined;
  if (stanceIdx >= tailStart && stanceIdx < all.length - 1) {
    return joinStanceWithLast(stanceIdx);
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const text = tail[i]!;
    const sep = kept.length ? 1 : 0;
    if (used + text.length + sep <= limit) {
      kept.unshift(text);
      used += text.length + sep;
      continue;
    }
    if (!kept.length) {
      kept.unshift(excerptWithStance(text, limit).text);
    }
    break;
  }
  return kept.join(" ") || "本段中断见原文";
}

const safeProgressExcerpt = excerptWithStance;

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
