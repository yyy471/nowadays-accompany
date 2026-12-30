import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { episodeKinds, patterns, type EpisodeKind, type RelationshipEpisode } from "../../domain/relationship-episode.js";
import { directAudience, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { experienceClock } from "../../domain/experience-clock.js";
import { RelationshipEpisodeStore } from "../../storage/memory/relationship-episode-store.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";

export function episodeScope(a: Pick<ExperienceAudience, "scope" | "storyTime">) {
  const scope = a.scope;
  const id = scope.kind === "room" ? scope.roomId : scope.kind === "direct" ? scope.windowId : "";
  return { scope: scope.kind === "room" ? "room:" + id : "direct", timeline: experienceClock("", a.storyTime, id).timelineKey };
}

// 将长消息拆为句级片段（保留句末标点），防止无关寒暄问句误杀真实陈述句，同时仍拦截整句条件/假设/转述与否定。
const HYPOTHETICAL_OR_QUESTION_RE = /如果|假如|假设|要是|的话|除非|倘若|万一|若是|假使|倘使|(?:^|[，,、\s])若|听说|据说|示例|[?？]/u;
const THIRD_PARTY_REPORT_RE = /(?:^|[，,、\s])(?:他|她|别人|人家|朋友|同事|有人).{0,6}(?:跟我|对我|向我|跟你说|对你说|说了|说|讲|提|聊)/u;
const NON_BOUNDARY_NEGATION_RE = /不愿意|不愿|不想|不信|不相信|不再|从未|从没|没说过|没说|别说|不要说|不用说|别再说|不打算/u;
export function factualSentences(content: string, kind?: EpisodeKind): string[] {
  const ritual = kind === "shared_ritual";
  const allowNegation = kind === "boundary_adjustment";
  const sentences = content.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/gu) ?? [content];
  return sentences.map(s => s.trim()).filter((s, i, all) => {
    if (!s || HYPOTHETICAL_OR_QUESTION_RE.test(s) || THIRD_PARTY_REPORT_RE.test(s)) return false;
    if (!allowNegation && NON_BOUNDARY_NEGATION_RE.test(s)) return false;
    if (!ritual) return true;
    // 只让本句或紧邻的独立否定修饰语约束问候。
    return !/别说|不想|不要|不再|别再|不用说|没说|从未|从没/u.test(s) &&
      !/(?:别说|不想说|不要(?:再)?说|不再说|别再说|不用说)[。！!；;]*$/u.test(all[i - 1] ?? "");
  });
}

/** 同一批次中的多条消息只算一个共同事件，每个事件都要求双方说过相应的话。 */
export function episodeBasis(db: Database.Database, roleId: string, a: ExperienceAudience, kind: EpisodeKind, ids: string[]) {
  if (!ids.length || a.actorId !== roleId || !a.presentIds.includes("player") || !["room", "direct"].includes(a.scope.kind)) return;
  const { scope, timeline } = episodeScope(a);
  const refs = new ExperienceReferenceStore(db).many(roleId, ids);
  const sources = interactionSources(db, roleId, ids, a);
  if (sources.length !== ids.length) return;
  const events = new Map<string, Set<string>>();
  const days = new Set<string>();
  let misunderstanding = false, repair = false;
  let ritual: string | undefined;
  for (const s of sources.sort((x, y) => x.occurredAt.localeCompare(y.occurredAt))) {
    const r = refs.get(s.evidenceId)!;
    if (s.scopeKey !== scope || !r.witnessIds.includes("player") || !r.witnessIds.includes(roleId) ||
      ![roleId, "player"].includes(s.actorId)) return;
    const valid = factualSentences(s.content, kind);
    if (!valid.length) return;
    // 现实直聊共享双方关系，剧情按原件所属窗口隔离。每条原件仍须逐一核验见证与披露权。
    if (episodeScope(r).timeline !== timeline) return;
    const error = valid.some(line => patterns.misunderstanding.match.test(line));
    const matchedLines = valid.filter(line => patterns[kind].match.test(line));
    if (!matchedLines.length && !(kind === "repair" && error)) return;
    if (kind === "shared_ritual") {
      const token = matchedLines[0]?.match(patterns.shared_ritual.match)?.[0];
      if (!token || ritual && token !== ritual) return;
      ritual = token;
    }
    if (kind === "repair" && misunderstanding && valid.some(line => /说开了|误会解开|和好了|我原谅|没关系|已经澄清/u.test(line))) repair = true;
    if (error) misunderstanding = true;
    const key = s.eventId ?? (scope.startsWith("room:") ? scope + ":" + s.localDate : "");
    if (!key) return;
    const actors = events.get(key) ?? new Set<string>();
    actors.add(s.actorId); events.set(key, actors);
    days.add(s.localDate);
  }
  if ([...events.values()].some(set => set.size !== 2)) return;
  return { active: kind === "repair" ? repair : events.size >= 2 && days.size >= 2, scope, timeline };
}

export class RelationshipEvolutionService {
  private readonly store: RelationshipEpisodeStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.store = new RelationshipEpisodeStore(db, roleId);
  }
  propose(a: ExperienceAudience, kind: EpisodeKind, theme: string, sourceIds: string[], now: string) {
    return this.db.transaction(() => {
      const { scope, timeline } = episodeScope(a);
      const current = this.store.list(scope, timeline).find(e => e.theme === theme);
      const prior = current ? this.store.sources(current.id) : [];
      const ids = [...new Set([...prior, ...sourceIds])];
      if (prior.length === ids.length || !theme.trim() || theme.length > 80) return;
      const basis = episodeBasis(this.db, this.roleId, a, kind, ids);
      if (!basis || current?.status === "active" && !basis.active) return;
      const e: RelationshipEpisode = {
        id: randomUUID(), episodeId: current?.episodeId ?? randomUUID(),
        revision: (current?.revision ?? 0) + 1, theme, kind, scope, timeline, validFrom: now,
        status: basis.active ? "active" : "candidate", before: current?.change ?? "尚未形成稳定习惯",
        change: basis.active ? kind === "repair" ? "双方曾澄清误会" : "双方多次这样相处" : "双方曾这样交流",
        guidance: patterns[kind].guidance
      };
      this.store.save(e, current?.id ?? null, ids, now);
      return e;
    }).immediate();
  }

  capture(windowId: string, executionId: string, now: string, storyTime?: string) {
    const rows = this.db.prepare(`SELECT r.evidence_id id,m.content FROM experience_references r
      JOIN messages m ON r.source_id=m.message_id WHERE r.role_id=? AND r.scope_kind='direct'
      AND r.scope_id=? AND r.status='completed' AND (m.processed_by_execution_id=? OR m.execution_id=?)
      AND m.is_opening=0 ORDER BY m.sequence`).all(this.roleId, windowId, executionId, executionId) as { id: string; content: string }[];
    if (rows.length < 2) return;
    const a = { ...directAudience(this.roleId, windowId, "scene"), ...(storyTime !== undefined && { storyTime }) };
    this.capturePair(a, rows, now);
  }

  /** 同一房间仅考虑相邻两棒，且必须能向双方和本棒所有见证者重新披露。 */
  captureRoom(roomId: string, turnId: string, now: string) {
    const rows = this.db.prepare(`SELECT r.evidence_id id,g.content,g.turnId,r.source_revision revision,r.story_time storyTime,
      r.actor_id actor,r.occurred_at occurredAt FROM group_turn_mirrors g JOIN experience_references r
      ON r.source_id=g.turnId AND r.source_revision=g.revision AND r.scope_id=g.roomId
      WHERE r.role_id=? AND g.roomId=? AND r.scope_kind='room' AND r.status='completed'
        AND g.seq<=(SELECT seq FROM group_turn_mirrors WHERE turnId=?) ORDER BY g.seq DESC LIMIT 2`)
      .all(this.roleId, roomId, turnId) as {
        id: string; content: string; turnId: string; revision: number;
        storyTime: string | null; actor: string; occurredAt: string
      }[];
    const [last, previous] = rows;
    if (!last || !previous || last.turnId !== turnId || last.actor === previous.actor ||
      Date.parse(last.occurredAt) - Date.parse(previous.occurredAt) > 30 * 60_000) return;
    const ref = new ExperienceReferenceStore(this.db).get(this.roleId, last.id);
    if (!ref || !ref.witnessIds.includes("player")) return;
    this.capturePair({
      actorId: this.roleId, scope: { kind: "room", roomId, revision: last.revision },
      presentIds: ref.witnessIds, recipientIds: ref.recipientIds,
      ...(last.storyTime !== null && { storyTime: last.storyTime })
    }, rows.reverse(), now);
  }

  private capturePair(a: ExperienceAudience, rows: { id: string; content: string }[], now: string) {
    for (const kind of episodeKinds) {
      const matches = rows.flatMap(r => {
        const content = factualSentences(r.content, kind).find(line =>
          patterns[kind].match.test(line) || kind === "repair" && patterns.misunderstanding.match.test(line));
        return content ? [{ id: r.id, content }] : [];
      });
      if (matches.length < 2) continue;
      const theme = kind === "shared_ritual" ? matches[0]!.content.match(patterns[kind].match)![0] : kind;
      if (kind === "shared_ritual" && !matches.every(r => r.content.includes(theme))) continue;
      this.propose(a, kind, theme, matches.map(r => r.id), now);
    }
  }
}
