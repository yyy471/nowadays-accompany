import type { StageActor, StageProof, StageQuote } from "../../src/application/conversation/roleplay/stages/verification-contract.js";

interface FixtureMessage {
  sequence: number;
  content: string;
  kind: "user" | "role";
}

export function evidenceQuote(sequence: number, quote: string, actor: StageActor): StageQuote {
  return { sequence, quote, actor, criterionIndexes: [0], purpose: actor === "role" ? "response" : "direct_action" };
}

/** 只给离线模型封装证词格式，条件是否成立及引用哪些消息由每个测试决定。 */
export function proofOf(trigger: string, events: StageQuote[][], ruleId = "rule-1"): StageProof {
  const requiredActors = [...new Set(events.flat().filter(q => q.purpose !== "background").map(q => q.actor))];
  return {
    approved: true, ruleId, unresolvedContradiction: false, excluded: false,
    criteriaChecks: [{ criterion: trigger, requiredActors, satisfied: true }],
    events: events.map((evidence, index) => ({
      distinctBasis: "独立记录 " + (index + 1), relationToPrior: "new_event", contradictingSequences: [], evidence,
    })),
  };
}

export function scriptedProof(content: string, sequences: number[], ruleId = "rule-1"): StageProof {
  const room = content.startsWith("{") ? JSON.parse(content) as {
    rules: { ruleId: string; trigger: string }[]; evidence: FixtureMessage[];
  } : null;
  const rules = room?.rules ?? content.split("【候选规则】\n")[1]!.split("\n")
    .filter(line => line.startsWith("{") && line.includes('"ruleId"')).map(line => JSON.parse(line));
  const trigger = rules.find(rule => rule.ruleId === ruleId)?.trigger ?? "无此出边";
  const messages: FixtureMessage[] = room?.evidence ?? [...content.matchAll(/^#(\d+) (用户|角色)(?:\[.+?\])?：(.+)$/gmu)]
    .map(match => ({ sequence: +match[1]!, content: JSON.parse(match[3]!), kind: match[2] === "用户" ? "user" : "role" }));
  const events: StageQuote[][] = [];
  for (const sequence of sequences) {
    const msg = messages.find(m => m.sequence === sequence);
    const text = msg?.content ?? "没有对应原文";
    const value = text.includes("[原文中段省略]") ? text.split("\n[原文中段省略]\n")[0]! : text;
    const quote = evidenceQuote(sequence, value, msg?.kind ?? "user");
    const current = events.at(-1);
    if (current?.length === 1 && current[0]!.actor === "user" && quote.actor === "role") current.push(quote);
    else events.push([quote]);
  }
  return proofOf(trigger, events, ruleId);
}
