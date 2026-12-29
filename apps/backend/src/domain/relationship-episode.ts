export const episodeKinds = ["shared_ritual", "communication_pattern", "boundary_adjustment", "trust_change",
  "misunderstanding", "repair", "shared_meaning"] as const;
export type EpisodeKind = typeof episodeKinds[number];
export type EpisodeStatus = "candidate" | "active" | "superseded" | "disputed" | "revoked";
export interface RelationshipEpisode {
  id: string; episodeId: string; revision: number; theme: string; kind: EpisodeKind; status: EpisodeStatus;
  before: string; change: string; guidance: string; scope: string; timeline: string; validFrom: string;
}

// 只用双方共同参与的模式作软提示，不推断亲密程度，也不替玩家表态。
export const patterns: Record<EpisodeKind, { match: RegExp; guidance: string }> = {
  shared_ritual: { match: /晚安|早安|睡前故事|照老规矩/u, guidance: "若对方也有兴致，可以沿用熟悉的问候或小习惯。" },
  communication_pattern: { match: /慢慢说|先听我说|先听你说|听你说完|先听再说|先安静|缓一缓|别急着问|慢慢聊/u, guidance: "给对方把话说完的时间，再看是否需要回应。" },
  boundary_adjustment: { match: /别再问|不想谈|不再追问|不追问|不想说|先不提/u, guidance: "尊重对方选择不展开的部分，等对方愿意再听。" },
  trust_change: { match: /愿意相信|谢谢你信任|愿意告诉你|信任你/u, guidance: "珍惜对方主动说出的部分，不推断额外授权。" },
  misunderstanding: { match: /误会|理解错|会错意/u, guidance: "先确认彼此理解，别替对方断定心意。" },
  repair: { match: /说开了|误会解开|和好了|原谅|没关系|道歉|对不起/u, guidance: "已说开的部分不必反复道歉，仍有疑问就先听对方的说法。" },
  shared_meaning: { match: /我们的暗号|我们俩的暗号|共同的记号|对我们来说/u, guidance: "只有在双方说过的语境里才沿用这个特殊含义。" },
};
