import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { addressedToPartner, disputesRepair, episodeKinds, patterns, repairSpeech, repairStatement,
  withdrawsPreviousSpeech, type EpisodeKind, type RelationshipEpisode } from "../../domain/relationship-episode.js";
import { directAudience, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { experienceClock } from "../../domain/experience-clock.js";
import { RelationshipEpisodeStore } from "../../storage/memory/relationship-episode-store.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { sha256 } from "../../storage/memory/evidence.js";

export function episodeScope(a: Pick<ExperienceAudience, "scope" | "storyTime">) {
  const scope = a.scope;
  const id = scope.kind === "room" ? scope.roomId : scope.kind === "direct" ? scope.windowId : "";
  return { scope: scope.kind === "room" ? "room:" + id : "direct", timeline: experienceClock("", a.storyTime, id).timelineKey };
}

// 将长消息拆为句级片段（保留句末标点），防止无关寒暄问句误杀真实陈述句，同时仍拦截整句条件/假设/转述与否定。
const HYPOTHETICAL_OR_QUESTION_RE = /如果|假如|假设|要是|的话|除非|倘若|万一|若是|假使|倘使|(?:^|[，,、\s])若|听说|据说|示例|[?？]/u;
const THIRD_PARTY_REPORT_RE = /(?:^|[，,、\s])(?:他|她|别人|人家|朋友|同事|有人).{0,6}(?:跟我|对我|向我|跟你说|对你说|说了|说|讲|提|聊)/u;
const NON_BOUNDARY_NEGATION_RE = /不愿意|不愿|不想|不信|不相信|不再|从未|从没|没说过|没说|别说|不要说|不用说|别再说|不打算/u;
export function factualSentences(content: string, kind?: EpisodeKind, channel?: "scene" | "phone"): string[] {
  if (kind === "repair") content = repairSpeech(content, channel);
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
export function episodeBasis(db: Database.Database, roleId: string, a: ExperienceAudience, kind: EpisodeKind, ids: string[],
    { now, related }: { now?: string; related?: (line: string) => boolean } = {}) {
  if (!ids.length || a.actorId !== roleId || !a.presentIds.includes("player") || a.scope.kind !== "room" && a.scope.kind !== "direct") return;
  const { scope, timeline } = episodeScope(a);
  const references = new ExperienceReferenceStore(db);
  const store = new RelationshipEpisodeStore(db, roleId);
  const refs = references.many(roleId, ids);
  const sources = interactionSources(db, roleId, ids, a);
  if (sources.length !== ids.length || now && sources.some(s => s.occurredAt > now)) return;
  const events = new Map<string, Set<string>>();
  const days = new Set<string>();
  const statements = [];
  let ritual: string | undefined;
  for (const s of sources.sort((x, y) => x.occurredAt.localeCompare(y.occurredAt))) {
    const r = refs.get(s.evidenceId)!;
    if (s.scopeKey !== scope || !r.witnessIds.includes("player") || !r.witnessIds.includes(roleId) ||
      ![roleId, "player"].includes(s.actorId)) return;
    if ((kind === "repair" || kind === "misunderstanding" || kind === "trust_change") && !addressedToPartner(r, roleId)) return;
    const speech = store.ownSpeech(r, s.content);
    const content = kind === "repair" ? speech : s.content;
    const valid = factualSentences(content, kind, s.channel);
    if (!valid.length) return;
    // 现实直聊共享双方关系，剧情按原件所属窗口隔离。每条原件仍须逐一核验见证与披露权。
    if (episodeScope(r).timeline !== timeline) return;
    const error = valid.some(line => patterns.misunderstanding.match.test(line));
    // 仍在原句上检查否定和前提。心声、动作和同场配角的话不能变成双方的相处习惯。
    const matchedLines = valid.filter(line => {
      const cue = line.match(patterns[kind].match)?.[0];
      return cue && speech.includes(cue);
    });
    if (!matchedLines.length && !(kind === "repair" && error)) return;
    if (kind === "shared_ritual") {
      const token = matchedLines[0]?.match(patterns.shared_ritual.match)?.[0];
      if (!token || ritual && token !== ritual) return;
      ritual = token;
    }
    if (kind === "repair") statements.push(repairStatement(content, valid));
    const key = s.eventId ?? (scope.startsWith("room:") ? scope + ":" + s.localDate : "");
    if (!key) return;
    const actors = events.get(key) ?? new Set<string>();
    actors.add(s.actorId); events.set(key, actors);
    days.add(s.localDate);
  }
  if ([...events.values()].some(set => set.size !== 2)) return;
  if (related && !sources.some(s => related(s.content))) return;
  const basis = { scope, timeline, ritual, dates: ritual ? sources.map(s => s.occurredAt) : [], disputed: false, observation: "" };
  if (kind !== "repair") return { ...basis, active: events.size >= 2 && days.size >= 2, observation: "双方多次这样相处" };
  // 修复是一件具体的事。不能把一方对旧事的表态与另一次谈话里的回应拼成双方共识。
  const confirmed = events.size === 1 && statements.every(Boolean) &&
    statements.some(s => s?.misunderstanding) && statements.some(s => s?.resolution);
  if (!confirmed) return { ...basis, active: false };
  if (a.scope.kind === "room" && (ids.length !== 2 || !store.adjacentTurns(a.scope.roomId, ids) ||
    Date.parse(sources[1]!.occurredAt) - Date.parse(sources[0]!.occurredAt) > 30 * 60_000)) return;
  const objections = store.objections(a.scope, a.storyTime !== undefined, ids, now);
  const disputed = interactionSources(db, roleId, objections, a).some(source => {
    const ref = references.get(roleId, source.evidenceId);
    if (!ref || !addressedToPartner(ref, roleId)) return false;
    const speech = store.ownSpeech(ref, source.content);
    return disputesRepair(speech, source.channel) || withdrawsPreviousSpeech(speech, source.channel);
  });
  // 只陈述各自说过的立场。有人说开了，不等于另一方也已经原谅，或今天仍然如此。
  const positions = statements.map((s, i) => (sources[i]!.actorId === "player" ? "玩家" : "你") + s!.position);
  return { ...basis, active: !disputed, disputed, observation: "当时" + [...new Set(positions)].join("，") };
}

export class RelationshipEvolutionService {
  private readonly store: RelationshipEpisodeStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.store = new RelationshipEpisodeStore(db, roleId);
  }
  propose(a: ExperienceAudience, kind: EpisodeKind, theme: string, sourceIds: string[], now: string) {
    return this.db.transaction(() => {
      const { scope, timeline } = episodeScope(a);
      if (!theme.trim() || theme.length > 80) return;
      // 新听众可以从加入当天起积累自己的证据，不并入他们没见过的旧版本。
      if (a.scope.kind === "room" && a.presentIds.length > 2) {
        theme = sha256(JSON.stringify([theme, [...a.presentIds].sort()]));
      }
      const current = this.store.list(scope, timeline).find(e => e.theme === theme);
      const prior = current ? this.store.sources(current.id) : [];
      if (sourceIds.every(id => prior.includes(id))) return;
      const ids = [...new Set(kind === "repair" ? sourceIds : [...prior, ...sourceIds])];
      const basis = episodeBasis(this.db, this.roleId, a, kind, ids, { now });
      if (!basis || current?.status === "active" && !basis.active) return;
      const e: RelationshipEpisode = {
        id: randomUUID(), episodeId: current?.episodeId ?? randomUUID(),
        revision: (current?.revision ?? 0) + 1, theme, kind, scope, timeline, validFrom: now,
        status: basis.active ? "active" : "candidate",
        before: current?.kind === "repair" ? "双方曾这样交流" : current?.change ?? "尚未形成稳定习惯",
        change: basis.active && kind !== "repair" ? basis.observation : "双方曾这样交流",
        guidance: patterns[kind].guidance
      };
      this.store.save(e, current?.id ?? null, ids, now);
      return e;
    }).immediate();
  }

  capture(windowId: string, executionId: string, now: string, storyTime?: string) {
    const rows = this.db.prepare(`SELECT r.evidence_id id,m.content,r.channel FROM experience_references r
      JOIN messages m ON r.source_id=m.message_id WHERE r.role_id=? AND r.scope_kind='direct'
      AND r.scope_id=? AND r.status='completed' AND (m.processed_by_execution_id=? OR m.execution_id=?)
      AND m.is_opening=0 ORDER BY m.sequence`).all(this.roleId, windowId, executionId, executionId) as {
        id: string; content: string; channel: "scene" | "phone"
      }[];
    if (!rows.length) return;
    const a = { ...directAudience(this.roleId, windowId, rows.at(-1)!.channel), ...(storyTime !== undefined && { storyTime }) };
    this.capturePair(a, rows, now);
  }

  /** 同一房间仅考虑相邻两棒，且必须能向双方和本棒所有见证者重新披露。 */
  captureRoom(roomId: string, turnId: string, now: string) {
    const rows = this.db.prepare(`SELECT r.evidence_id id,g.content,g.turnId,g.seq,r.source_revision revision,r.story_time storyTime,
      coalesce(r.room_channel,'scene') channel,
      r.actor_id actor,r.occurred_at occurredAt FROM group_turn_mirrors g JOIN experience_references r
      ON r.source_id=g.turnId AND r.source_revision=g.revision AND r.scope_id=g.roomId
      WHERE r.role_id=? AND g.roomId=? AND r.scope_kind='room' AND r.status='completed'
        AND g.seq<=(SELECT seq FROM group_turn_mirrors WHERE turnId=?) ORDER BY g.seq DESC LIMIT 2`)
      .all(this.roleId, roomId, turnId) as {
        id: string; content: string; turnId: string; seq: number; revision: number;
        storyTime: string | null; actor: string; occurredAt: string; channel: "scene" | "phone"
      }[];
    const [last, previous] = rows;
    if (!last || !previous || last.turnId !== turnId || last.actor === previous.actor || last.seq !== previous.seq + 1 ||
      Date.parse(last.occurredAt) - Date.parse(previous.occurredAt) > 30 * 60_000) return;
    const ref = new ExperienceReferenceStore(this.db).get(this.roleId, last.id);
    if (!ref || !ref.witnessIds.includes("player")) return;
    this.capturePair({
      actorId: this.roleId, scope: { kind: "room", roomId, revision: last.revision, channel: last.channel },
      presentIds: ref.witnessIds, recipientIds: ref.recipientIds,
      ...(last.storyTime !== null && { storyTime: last.storyTime })
    }, rows.reverse(), now);
  }

  private capturePair(a: ExperienceAudience, rows: { id: string; content: string; channel: "scene" | "phone" }[], now: string) {
    const objection = rows.some(r => disputesRepair(r.content, r.channel) || withdrawsPreviousSpeech(r.content, r.channel));
    if (objection) {
      const { scope, timeline } = episodeScope(a);
      for (const e of this.store.list(scope, timeline)) {
        if (e.kind !== "repair" || e.status !== "active") continue;
        const basis = episodeBasis(this.db, this.roleId, a, e.kind, this.store.sources(e.id), { now });
        if (basis?.disputed) this.store.close(e.id, "disputed", now);
      }
    }
    for (const kind of episodeKinds) {
      if (kind === "repair" && objection) continue;
      const matches = rows.flatMap(r => {
        if (kind === "repair" && !patterns.repair.match.test(r.content) && !patterns.misunderstanding.match.test(r.content)) return [];
        const content = factualSentences(r.content, kind, r.channel).find(line =>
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
