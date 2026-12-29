import type { AgentSystemPrompt, SessionReduction } from "../../agent-system-prompt.js";
import { CONTEXT_LAYERS, ruleScope, type ContextBlock, type ContextTraceEntry } from "./context-block.js";

/** 只编排候选顺序。预算、示例压缩及实际送达均在 selectAgentContext 中决定。 */
export class ContextAssembler {
  assemble(blocks: readonly ContextBlock[]): AgentSystemPrompt {
    const active = blocks.filter(block => block.content.trim());
    for (const block of active) {
      if (block.required !== (block.layer !== "optional") || (block.required && (block.recall || block.recallPart))) {
        throw new Error("INVALID_CONTEXT_BLOCK_LAYER");
      }
    }
    // 只有提供方明确标注同一职责的规则才能合并。作者原文、同名预设和不同权限的块不按文本猜测。
    const rules = new Map<string, ContextBlock>();
    const keyOf = (block: ContextBlock) => {
      const scope = ruleScope(block);
      return scope && JSON.stringify([scope, block.required]);
    };
    for (const block of active) {
      const key = keyOf(block);
      if (!key) continue;
      const previous = rules.get(key);
      if (!previous || block.content.length < previous.content.length) rules.set(key, block);
    }
    const duplicates: ContextBlock[] = [];
    const kept = active.filter(block => {
      const key = keyOf(block);
      if (!key || rules.get(key) === block) return true;
      duplicates.push(block);
      return false;
    });
    const ordered = CONTEXT_LAYERS.flatMap(layer => kept
      .filter(block => block.layer === layer)
      .sort((a, b) => b.priority - a.priority));
    const text = (layer: ContextBlock["layer"]) =>
      ordered.filter(block => block.layer === layer).map(block => block.content).join("\n");
    const stablePrefix = text("stablePrefix");
    const sessionStable = text("sessionStable");
    const cycleStable = text("cycleStable");
    const requiredFooter = text("requiredFooter");
    return {
      required: stablePrefix,
      stablePrefix,
      ...(sessionStable && { sessionStable }),
      ...(cycleStable && { cycleStable }),
      turnRequired: text("turnRequired"),
      ...(requiredFooter && { requiredFooter }),
      optional: ordered.filter(block => block.layer === "optional")
        .map(block => block.recall ? { text: block.content, recall: block.recall } : block.content),
      contextBlocks: ordered,
      ...(duplicates.length && { mergedRules: duplicates.map(b => ({ id: b.id, sourceKey: b.sourceKey! })) }),
    };
  }
}

/** 运行器确认本轮后台回执、穿搭或换场信息后再追加。沿用原来的层序，不重建其他预算输入。 */
export function appendTurnBlock(prompt: AgentSystemPrompt, id: string, reason: string, content: string): void {
  if (!content.trim()) return;
  prompt.turnRequired = prompt.turnRequired ? prompt.turnRequired + "\n" + content : content;
  if (!prompt.contextBlocks) return;
  const blocks = [...prompt.contextBlocks];
  const next = blocks.findIndex(block => block.layer === "optional" || block.layer === "requiredFooter");
  blocks.splice(next < 0 ? blocks.length : next, 0, {
    id, source: id.split(".")[0]!, layer: "turnRequired", reason, content, priority: 0, required: true,
  });
  prompt.contextBlocks = blocks;
}

interface DynamicSelection {
  projectedOptional: ReadonlyMap<number, string>;
  date: number;
  channel: number;
  worldbooks: readonly { chars: number; included: boolean }[];
  reminder: { chars: number; selectedChars: number };
}

/** 预算与追踪共用同一组替换位置。同层相同文字可能分别来自受保护卡片和通用例文。 */
function reducedParts(parts: readonly ContextBlock[], layer: ContextBlock["layer"], reductions: readonly SessionReduction[]) {
  const texts = parts.map(block => block.content);
  for (const { full, compact, blockId, layer: target = "sessionStable" } of reductions) {
    if (layer !== target) continue;
    const index = texts.findIndex((text, i) => (!blockId || parts[i]?.id === blockId) && text.includes(full));
    if (index >= 0) texts[index] = texts[index]!.replace(full, () => compact);
  }
  return texts;
}

export function reductionOffset(prompt: AgentSystemPrompt, item: SessionReduction, applied: readonly SessionReduction[]) {
  const layer = item.layer ?? "sessionStable";
  const actual = prompt[layer] ?? "";
  const parts = prompt.contextBlocks?.filter(block => block.layer === layer);
  if (!parts?.length) return actual.indexOf(item.full);
  const texts = reducedParts(parts, layer, applied);
  if (!actual.startsWith(texts.join("\n"))) return -1;
  const index = texts.findIndex((text, i) => (!item.blockId || parts[i]?.id === item.blockId) && text.includes(item.full));
  const block = parts[index];
  if (!block || block.protectedExamples || block.reductionPolicy === "never") return -1;
  return texts.slice(0, index).reduce((sum, text) => sum + text.length + 1, 0) + texts[index]!.indexOf(item.full);
}

/** 只读最终分支的准入结果。相同原文可来自不同提供方，不能靠查找出站文本猜测是否送达。 */
export function traceContextSelection(
  prompt: AgentSystemPrompt,
  includedOptional: ReadonlySet<number>,
  reductions: NonNullable<AgentSystemPrompt["sessionReductions"]>,
  dynamic: DynamicSelection,
): ContextTraceEntry[] {
  const blocks = prompt.contextBlocks ?? [];
  const result: ContextTraceEntry[] = [];
  const record = (id: string, reason: string, layer: "turnRequired" | "optional", chars: number, selectedChars = chars) => {
    if (!chars) return;
    result.push({
      id, source: id.split(".")[0]!, layer, priority: 0, required: layer === "turnRequired", reason,
      chars, selectedChars, status: !selectedChars ? "omitted" : selectedChars === chars ? "included" : "compacted",
      ...(selectedChars < chars && { cause: "budget" }),
    });
  };
  for (const layer of CONTEXT_LAYERS) {
    if (layer === "optional") {
      record("history.date", "跨日历史的相对日期", "turnRequired", dynamic.date);
      record("history.channel", "现场与短信来源", "turnRequired", dynamic.channel);
      dynamic.worldbooks.forEach(({ chars, included }, i) =>
        record("worldbook.auto." + i, "自动匹配的可见设定", layer, chars, included ? chars : 0));
    }
    if (layer === "requiredFooter") {
      record("worldbook.reminder", "按实际送达的世界设定提醒", "optional", dynamic.reminder.chars, dynamic.reminder.selectedChars);
    }
    const parts = blocks.filter(block => block.layer === layer);
    const texts = reducedParts(parts, layer, reductions);
    const assembled = texts.join("\n");
    const actual = layer === "optional" ? assembled : prompt[layer] ?? "";
    // 群聊可能整段替换滚动摘要或在层末追加指令，替换过的旧块不得记作送达。
    const replaced = !actual.startsWith(assembled);
    const hasRecall = layer === "optional" && parts.some((block, i) => block.recall && includedOptional.has(i));
    parts.forEach(({ id, source, reason, priority, required, content, recallPart }, i) => {
      const omitted = replaced || (layer === "optional" && !includedOptional.has(i));
      const projection = layer === "optional" ? dynamic.projectedOptional.get(i) : undefined;
      const selected = omitted ? "" : projection ?? texts[i]!;
      const status = !selected ? "omitted" : selected === content ? "included" : "compacted";
      result.push({
        id, source, reason, layer, priority, required, status,
        chars: content.length, selectedChars: selected.length,
        ...(status !== "included" && { cause: replaced ? "replaced" : projection !== undefined && (!omitted || !projection)
          ? "duplicate" : recallPart && !hasRecall ? "recall_empty" : "budget" }),
      });
    });
    const extra = (replaced ? actual : actual.slice(assembled.length)).trim();
    if (extra) result.push({
      id: `host.${layer}`, source: "host", reason: "宿主补充的渠道上下文", layer, priority: 0, required: true,
      status: "included", chars: extra.length, selectedChars: extra.length,
    });
  }
  return result;
}
