import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  confirmsPromiseChange, nextThreadReview, playerThreadReply, threadChangeSchema, threadIdentity, threadLifetime, threadMatches, threadProposalSchema, threadWeight,
  type CharacterThread, type ThreadChange, type ThreadProposal,
} from "../../domain/character-thread.js";
import type { ConversationMessageView } from "../../domain/conversation.js";
import { concernTopics, mentionedConcernKeys } from "../../domain/concern-signal.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { supportsPlayerFact } from "../../domain/memory-fact.js";
import { scanPlayerInput } from "../../domain/player-input.js";
import type { NextSegment } from "../../storage/memory/memory-store.js";
import { CharacterThreadStore } from "../../storage/memory/character-thread-store.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { interactionRanges, interactionSources, threadTimeline } from "../../storage/memory/interaction-evidence.js";
import { supportsPlayerPromise } from "./memory-claim-evidence.js";

type Source = ReturnType<typeof interactionSources>[number];

function namesPlayer(thread: ThreadProposal | CharacterThread) {
  return thread.kind === "promise" && /^(?:用户|玩家)(?!们)/u.test(thread.description);
}

/** 同一件有时效的近况只能由近况窗口主动递出。保留互动记录和玩家重提的入口。 */
function hasConcernBasis(thread: ThreadProposal | CharacterThread, refs: readonly Source[],
  segments?: readonly NextSegment[], automatic = false) {
  if (thread.kind !== "concern" || !thread.subjectIds.includes("player") ||
      refs[0]?.scopeKey !== "direct" || refs[0].timelineKey !== "real") return true;
  const keys = mentionedConcernKeys(thread.description);
  if (!keys.length) return true;
  const confirmed = new Set<string>();
  for (const ref of refs) {
    if (ref.actorId !== "player") continue;
    const topics = concernTopics(ref.content, true);
    const ranges = interactionRanges(ref, segments);
    const chars = segments && Array.from(ref.content);
    const visible = chars && ranges.flatMap(r => concernTopics(chars.slice(r.fromChar, r.toChar).join(""), true));
    for (const topic of topics) {
      if (topic.closed || !keys.includes(topic.topicKey)) continue;
      if (visible && !visible.some(t => !t.closed && t.topicKey === topic.topicKey)) continue;
      if (automatic && !topic.undated) return false;
      confirmed.add(topic.topicKey);
    }
  }
  return keys.every(key => confirmed.has(key));
}

function hasPromiseBasis(thread: ThreadProposal | CharacterThread, refs: readonly Source[],
  segments?: readonly NextSegment[]) {
  const player = namesPlayer(thread);
  if (thread.kind !== "promise" || (!player && refs[0]?.scopeKey !== "direct")) return true;
  return refs.some(ref => {
    const ranges = interactionRanges(ref, segments);
    if (player) return ref.actorId === "player" && supportsPlayerPromise(ref.content, thread.description, ranges, ref.channel);
    // 涉及玩家的提醒也可能是角色自己许下的约定。未指名承诺者时仍要求同一话题有陈述依据。
    return supportsPlayerFact(ref.content, thread.description, ranges, ref.channel);
  });
}

/** 受话人可以免除约定，但不能替承诺人宣布做完。整句都要在本次可见范围内，保留条件、问号和否定。 */
function confirmsPlayerChange(thread: CharacterThread, source: Source, status: ThreadChange["status"],
  segments?: readonly NextSegment[]) {
  if (status === "resolved" && source.actorId !== "player") return false;
  const ranges = interactionRanges(source, segments);
  const chars = Array.from(source.content);
  const parts = source.channel === "phone" ? [{ kind: "speech", text: source.content }] : scanPlayerInput(source.content);
  return parts.some(part => (part.kind === "speech" || part.kind === "action") &&
    part.text.split(/(?<=[。！？!?；;\n])/u).some(line =>
      confirmsPromiseChange(thread.description, line, status) &&
      ranges.some(r => chars.slice(r.fromChar, r.toChar).join("").includes(line)) &&
      (status !== "resolved" || supportsPlayerFact(source.content, line, ranges, source.channel))));
}

export class CharacterThreadService {
  private readonly store: CharacterThreadStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.store = new CharacterThreadStore(db, roleId);
  }

  private person(id: string) {
    return id === "player" ? "用户" : id === this.roleId ? "本人" : "其他参与者";
  }

  /** 涉及对象来自记忆候选，不代表这些人都发过言、作过承诺或已经履行。 */
  describe(thread: CharacterThread) {
    return JSON.stringify({ 类别: thread.kind, 涉及: [...new Set(thread.subjectIds.map(id => this.person(id)))],
      内容: thread.description, 剧情期限: thread.storyDeadline });
  }

  propose(input: ThreadProposal, now: string, segments?: readonly NextSegment[]) {
    const p = threadProposalSchema.parse(input);
    return this.db.transaction(() => {
      const ids = [...new Set(p.sourceEvidenceIds)];
      const refs = interactionSources(this.db, this.roleId, ids);
      if (refs.length !== ids.length || refs.some(ref => ref.scopeKey !== refs[0]!.scopeKey)) return;
      if (!refs.some(ref => threadMatches(p.description, ref.content) || threadMatches(ref.content, p.description))) return;
      if (!hasPromiseBasis(p, refs, segments) || !hasConcernBasis(p, refs, segments)) return;
      const timelineKey = refs[0]!.timelineKey;
      if (refs.some(ref => ref.timelineKey !== timelineKey)) return;
      // 一条原件可能同时提到多件承诺或不同的关怀。同一件事的重放仍须找到已结束的记录。
      const identity = threadIdentity(p);
      const related = this.store.related(p.kind, ids);
      const existing = namesPlayer(p) || p.kind === "concern" ? related.find(t => threadIdentity(t) === identity) : related[0];
      if (existing && existing.timelineKey !== timelineKey) return;
      if (existing && ids.every(id => existing.sourceEvidenceIds.includes(id))) return existing;
      const same = this.store.list(refs[0]!.scopeKey, now, false, true).find(t => t.timelineKey===timelineKey && threadIdentity(t) === identity);
      if (same) return this.store.addSources(same, ids, now);
      if (existing) return existing;
      const occurredAt = refs.map(ref => ref.occurredAt).sort().at(-1)!;
      const thread: CharacterThread = {
        threadId: randomUUID(), roleId: this.roleId, kind: p.kind, scopeKey: refs[0]!.scopeKey,
        description: p.description, subjectIds: [...new Set(p.subjectIds)], sourceEvidenceIds: ids,
        topicKey:p.description, timelineKey,timeDomain:timelineKey==="real" ? "real_utc" : "story",
        eventAt:refs.at(-1)?.storyTime ?? occurredAt,lastConfirmedAt:occurredAt,
        salience: p.salience, status: "candidate", occurredAt, ignoredCount: 0, revision: 1,
        ...(p.storyDeadline && { storyDeadline: p.storyDeadline }), ...threadLifetime(p, occurredAt, refs.map(ref => ref.content)),
      };
      this.store.insert(thread, now);
      return this.store.get(thread.threadId);
    }).immediate();
  }

  change(input: ThreadChange, now: string, segments?: readonly NextSegment[]) {
    const change = threadChangeSchema.parse(input);
    return this.db.transaction(() => {
      const t = this.store.get(change.threadId);
      if (!t || change.expectedRevision !== t.revision || !["active", "cooled_off"].includes(t.status)) return;
      const [basis] = interactionSources(this.db, this.roleId, [change.evidenceId]);
      if (!basis || basis.timelineKey !== t.timelineKey || basis.scopeKey !== t.scopeKey || basis.occurredAt < t.occurredAt ||
        t.sourceEvidenceIds.includes(change.evidenceId)) return;
      const originals = interactionSources(this.db, this.roleId, t.sourceEvidenceIds);
      if (!originals.length || originals.length !== t.sourceEvidenceIds.length ||
        originals.some(s => s.scopeKey !== t.scopeKey || s.timelineKey !== t.timelineKey)) return;
      if (basis.scopeKey.startsWith("room:")) {
        // 默认只有共同见证权。变更要能回到同一组实际发言人和受话人，不能由同场旁人代为销账。
        const refs = new ExperienceReferenceStore(this.db).many(this.roleId, [...t.sourceEvidenceIds, change.evidenceId]);
        const next = refs.get(change.evidenceId);
        const parties = new Set<string>();
        for (const id of t.sourceEvidenceIds) {
          const ref = refs.get(id);
          if (!ref?.actorId || ref.status !== "completed") return;
          parties.add(ref.actorId);
          for (const to of ref.recipientIds) parties.add(to);
        }
        if (!next || !parties.has(basis.actorId) || next.recipientIds.length && !next.recipientIds.some(to => parties.has(to))) return;
      }
      // 对他人的承诺不能用“淡忘”静默销账，须有新的、明确改变承诺的原话。
      if (namesPlayer(t)) {
        if (!hasPromiseBasis(t, originals) || !confirmsPlayerChange(t, basis, change.status, segments)) return;
        return this.store.transition(t, change.status, change.status === "resolved" ? "已履约" : "已撤销", now, change.evidenceId);
      }
      if (t.kind === "promise" && !confirmsPromiseChange(t.description, basis.content, change.status)) return;
      return this.store.transition(t, change.status, change.reason, now, change.evidenceId);
    }).immediate();
  }

  invalidate(id: string, now: string) {
    const t = this.store.get(id);
    if (t && t.status !== "revoked" && !interactionSources(this.db, this.roleId, t.sourceEvidenceIds).length)
      this.store.transition(t, "revoked", "source_revoked", now);
  }

  history(id: string, audience: ExperienceAudience) {
    const t = this.store.get(id);
    const scope = audience.scope.kind === "room" ? "room:" + audience.scope.roomId : "direct";
    if (!t || t.status === "revoked" || t.scopeKey !== scope || t.timelineKey !== threadTimeline(audience)) return;
    const sources = interactionSources(this.db, this.roleId, t.sourceEvidenceIds, audience);
    if (!sources.length || sources.length !== t.sourceEvidenceIds.length ||
      sources.some(s => s.scopeKey !== t.scopeKey || s.timelineKey !== t.timelineKey) || !hasConcernBasis(t, sources)) return;
    return { thread: t, sources, transitions: this.store.history(id) };
  }

  /** 兼容已入库的旧候选。保留原始记录，后续对话和再次整理都要重新核对承诺的依据。 */
  private verified(list: readonly CharacterThread[], audience?: ExperienceAudience, automatic = false) {
    if (!list.length) return [];
    const refs = interactionSources(this.db, this.roleId, list.flatMap(t => t.sourceEvidenceIds), audience);
    const byId = new Map(refs.map(ref => [ref.evidenceId, ref]));
    return list.filter(t => {
      const sources = t.sourceEvidenceIds.flatMap(id => byId.get(id) ?? []);
      return sources.length && sources.length === t.sourceEvidenceIds.length &&
        sources.every(s => s.scopeKey === t.scopeKey && s.timelineKey === t.timelineKey) &&
        hasPromiseBasis(t, sources) && hasConcernBasis(t, sources, undefined, automatic);
    });
  }

  review(query: string, now: string, roomId?: string | null, evidenceIds?: readonly string[]) {
    const scope = roomId ? "room:" + roomId : "direct";
    // 复核批次只能使用同一时间线。缺少原件或混合剧情和现实的批次不提供可核销对象。
    const timelines = evidenceIds ? new Set(interactionSources(this.db, this.roleId, evidenceIds)
      .filter(s => s.scopeKey === scope).map(s => s.timelineKey)) : new Set([roomId ? "story:" + roomId : "real"]);
    if (timelines.size !== 1) return [];
    const matches = this.store.list(scope, now, false, true)
      .filter(t => t.timelineKey !== undefined && timelines.has(t.timelineKey) && threadMatches(t.description, query));
    return this.verified(matches)
      .slice(0, 6).map(({ threadId, revision, description, kind }) => ({ threadId, revision, description, kind }));
  }

  /** 先算相关性与寿命，再批量核验实际听众。主动分享与直聊轻浮现均按用户在场裁选。 */
  project(
    audience: ExperienceAudience,
    now: string,
    query: string,
    autonomous: boolean,
    openEnded = autonomous,
    directGentle = false,
    recent: readonly ConversationMessageView[] = [],
  ) {
    const scope = audience.scope.kind === "room" ? "room:" + audience.scope.roomId : "direct";
    const sixHoursAgo = new Date(Date.parse(now) - 6 * 3_600_000).toISOString();
    // 一次独处只轮换随后几小时的自主材料。用户亲自提到时仍可立即查回。
    const consideredSince = autonomous ? sixHoursAgo : undefined;
    const timeline = threadTimeline(audience);
    const reply = query && !autonomous && audience.scope.kind === "direct" ? playerThreadReply(query) : undefined;
    const candidates = this.store.list(scope, now, false, false, consideredSince)
      .filter(t => t.timelineKey === timeline && (!autonomous || t.status !== "cooled_off"))
      .map(t => ({ t, score: threadWeight(t, now),
        match: reply ? reply(t.description) === "engaged" : threadMatches(t.description, query) }))
      .filter(row => row.score > 0 && (row.match || openEnded && row.t.status === "active" && row.score >= 0.12))
      .sort((a, b) => Number(b.match) - Number(a.match) || b.score - a.score);
    const primary = this.verified(candidates.map(row => row.t), audience, autonomous || !query).slice(0, autonomous ? 1 : 2);
    if (primary.length || !directGentle || autonomous || audience.scope.kind !== "direct") return primary;

    // 阶段三 #10：直聊开放问候/归来时，按 6 小时冷却轻浮现最多 1 条高显著或临期未忽略牵挂，严格遵守受众与可见性。
    const nowMs = Date.parse(now);
    const gentleCandidates = this.store.list(scope, now, false, false, sixHoursAgo)
      .map(t => ({ t, score: threadWeight(t, now) }))
      .filter(({ t, score }) =>
        t.timelineKey === timeline && t.status === "active" &&
        t.ignoredCount === 0 &&
        (!t.lastRaisedAt || nowMs - Date.parse(t.lastRaisedAt) >= 6 * 3_600_000) &&
        (score >= 0.55 || (!!t.storyDeadline && score >= 0.35)),
      )
      .sort((a, b) => Number(Boolean(b.t.storyDeadline)) - Number(Boolean(a.t.storyDeadline)) || b.score - a.score);
    const gentle = this.verified(gentleCandidates.map(row => row.t), audience, true);
    if (!gentle.length || !recent.length) return gentle.slice(0, 1);
    // 寒暄时只看同窗可见的玩家原话。拒聊不核销约定，也不改写角色自己的计划。
    const { windowId } = audience.scope;
    const replies = recent.filter(m => m.windowId === windowId && m.sender === "user" && m.status === "received")
      .reverse().map(m => playerThreadReply(m.content));
    for (const t of gentle) {
      if (t.kind === "promise") return [t];
      const latest = replies.find(answer => answer(t.description) !== undefined);
      if (latest?.(t.description) !== "declined") return [t];
    }
    return [];
  }

  /** 模型看见、私下思考、真的告知用户分别记账。旧版次的重复回调不延长轮换。 */
  considered(thread: CharacterThread, now: string) {
    return this.db.transaction(() => {
      const current = this.store.get(thread.threadId);
      if (current?.revision === thread.revision && threadWeight(current, now))
        return this.store.transition(current, current.status, "considered", now);
    }).immediate();
  }

  /** 由主动分享的交付事务调用。发出不能证明用户忽略了它，更不能算已履约。 */
  shared(thread: CharacterThread, now: string) {
    return this.store.transition(thread, thread.status, "shared", now, undefined,
      { next: nextThreadReview(now, thread.ignoredCount), ignored: thread.ignoredCount });
  }

  /** 用户实际参与的互动才使用回应计数。 */
  delivered(thread: CharacterThread, now: string) {
    this.db.transaction(() => {
      const current = this.store.get(thread.threadId);
      if (!current || current.revision !== thread.revision || !threadWeight(current, now)) return;
      this.store.transition(current, "active", "engaged", now,
        undefined, { next: nextThreadReview(now, 0), ignored: 0 });
    }).immediate();
  }

  /** 明确查问旧约定时只回顾可复核的原话与变更，不把已结束的历史投作当前催促。 */
  recallPromise(query: string, audience: ExperienceAudience, now: string) {
    if (!/承诺|答应|说好|约定|约好|兑现/u.test(query) || audience.scope.kind !== "direct") return;
    const promises = this.store.list("direct", now, true).filter(t => t.timelineKey === threadTimeline(audience));
    const matches = promises.filter(t => threadMatches(t.description, query));
    const general = /什么|哪[些个]|以前.*(?:承诺|约定)(?:呢|了吗)?[?？]?$/u.test(query);
    for (const t of matches.length || !general ? matches : promises) {
      const record = this.history(t.threadId, audience);
      if (!record) continue;
      const player = namesPlayer(t);
      const first = player ? record.sources.find(s => hasPromiseBasis(t, [s]))?.evidenceId : record.transitions[0]?.evidenceId;
      if (!first) continue;
      const latest = record.transitions.filter(step => {
        if (!step.evidenceId || (step.toStatus !== "abandoned" && step.toStatus !== "resolved")) return false;
        if (!player) return true;
        const source = record.sources.find(s => s.evidenceId === step.evidenceId);
        return source && confirmsPlayerChange(t, source, step.toStatus);
      }).at(-1);
      const quote = (id?: string | null) => {
        const ref = record.sources.find(item => item.evidenceId === id);
        if (!ref) return;
        const time = ref.storyTime ? "剧情时间 " + ref.storyTime : ref.occurredAt;
        return time + " " + this.person(ref.actorId) + "原话 " + JSON.stringify(boundedDialogueExcerpt(ref.content, 160));
      };
      // 旧版本可能保存了未经核验的整理理由。玩家承诺只带后续原件，不重放模型写下的结论。
      return [quote(first), latest?.evidenceId !== first && latest && (player ? quote(latest.evidenceId) :
        latest.createdAt + " " + latest.reason + " " + quote(latest.evidenceId))]
        .filter(Boolean).join(" → ");
    }
  }
}
