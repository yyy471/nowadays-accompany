import { relationshipConclusion } from "./dialogue-excerpt.js";
import { PLAYER_ID, type ExperienceReference } from "./experience-reference.js";
import type { PeerUpdate } from "./memory.js";
import { disputesRepair, repairSpeech, withdrawsPreviousSpeech } from "./relationship-episode.js";

// 先核对整段发言的归属和限定。不能在逗号处删掉条件，也不从问句或转述里摘一句肯定。
const qualified = /[?？]|如果|要是|假[如设]|只要|只有|除非|一旦|前提|否则|的话|才(?:会|能|算)|假装|排练|转述|复述|原话|开玩笑|当我没说/u;
const objection = /^(?:我|我们|咱们)?(?:还[是有]?|仍[然旧]?|依然|并|其实|可|也|就|有点|很|真|挺)*(?:(?:介意|在意|生气|难过|委屈|过不去)|(?:不|没|没有|未|无法|不能)(?:想|能|愿意|真的|完全|有)?(?:放下|释怀|原谅|谅解|和解|和好|接受|说开)|心里.{0,5}(?:疙瘩|过不去|不舒服))/u;
const clear = /^(?:是)?我?(?:当时|也|已经|现在|终于|确实)?(?:听明白|弄明白|听懂|弄清楚?|搞清楚?|明白|误会你?|理解错|多想|会错意)了(?:你|原委|原因|经过|缘由|怎么回事)?$/u;
const madePeace = /^(?:我们俩?|咱俩|咱们|你我|我[和跟]你)(?:都|已经|终于|又)?(?:和解|和好)了$/u;
const letGo = /^我(?:也|早[已就]?|已经|现在|真的|终于|确实|都)*(?:(?:放下(?:这件事|那件事)?|释怀)了|(?:原谅|谅解)了?你了?|不(?:再)?(?:(?:介意|在意)(?:这件事|那件事)?|生(?:你的)?气)了)$/u;

/** 只判断这次发言中本人的立场。听懂、接受道歉、释怀和双方和好是不同的事。 */
export function peerPerspective(text: string, channel: "scene" | "phone" = "scene") {
  const clauses = repairSpeech(text, channel).split("。").map(line => line.trim()
    .replace(/^(?:但[是]?|不过|可是?|只是|然而|其实|至于)?(?:这件事|那件事|这事[儿]?|那事[儿]?|原因|原委|经过|缘由)?/u,""));
  const qualifiedSpeech = qualified.test(text);
  const reserved = !qualifiedSpeech && (clauses.some(line => objection.test(line)) ||
    disputesRepair(text, channel) || withdrawsPreviousSpeech(text, channel));
  const clarified = !qualifiedSpeech && clauses.some(line => clear.test(line) || /^(?:这场)?误会(?:解开|澄清)了$/u.test(line)) &&
    !clauses.some(line => /(?:没|不|未)(?:有|太|完全)?(?:明白|听懂|弄清|理解)/u.test(line));
  const settled = !qualifiedSpeech && !reserved && !/不算|收回|改口|作废|说错了/u.test(text);
  const reconciled = settled && clauses.some(line => madePeace.test(line));
  const released = reconciled || settled && clauses.some(line => letGo.test(line));
  return {clarified, released, reconciled, reserved};
}

type Turn = ExperienceReference & { actorId:string; text:string; sequence:number };
type Stance = NonNullable<PeerUpdate["stance"]> | null;
type Impression = { description:string; stance:Stance; understanding:NonNullable<PeerUpdate["understanding"]> | null };

/** 两名角色共同见证的经历可作为印象。若要放开私聊，在场玩家也可能是受话人，须有明确指向。 */
function addressed(s: Turn, partner: string, forContact = false) {
  return s.recipientIds.length ? s.recipientIds.length === 1 && s.recipientIds[0] === partner :
    s.witnessIds.includes(partner) && s.witnessIds.every(id => id === s.actorId || id === partner || !forContact && id === PLAYER_ID);
}

const willing = /^我(?:现在|也)?愿意(?:[和跟]你)?(?:和解|和好)了?$/u;
const reconnect = /^(?:你(?:现在|以后)?可以(?:再|重新)?(?:私下)?(?:联系我|找我|给我发消息|私聊我)|我(?:现在|以后)?(?:也|就)?愿意(?:再|重新)?(?:跟你|和你)?(?:私聊|联系|私下聊)|(?:我们|咱们)(?:可以|愿意)(?:再|继续|重新)?(?:私聊|联系|私下聊))(?:了|啦|吧)?$/u;

/** 重新联系须由本人对这位同伴明示。对方后来发了新话，也不能把先前的邀请算成改口。 */
export function reopensContact(owner: string, peer: string, incoming: Turn[], after?: Turn) {
  const mine = incoming.filter(s => s.actorId === owner).at(-1);
  if (!mine || !addressed(mine,peer,true) || qualified.test(mine.text) ||
      /收回|不算|作废|说错了|仅|只|限|禁止|拒绝|(?:别|不|没|勿|免).{0,8}(?:聊|联系|找我|见面|发消息)/u.test(mine.text)) return false;
  if (after && mine.occurredAt <= after.occurredAt) {
    if (mine.occurredAt < after.occurredAt || mine.sequence <= after.sequence) return false;
    if (mine.scope.kind === "room" ? after.scope.kind !== "room" || mine.scope.roomId !== after.scope.roomId :
        mine.scope.kind !== "exchange" || after.scope.kind !== "exchange" || mine.scope.sessionId !== after.scope.sessionId) return false;
  }
  // 群里能聊不代表可以单独打扰。许可后若有其他分寸，不能只截取其中的肯定句。
  const lines = repairSpeech(mine.text,mine.scope.kind === "room" ? mine.scope.channel : "phone").split("。");
  return reconnect.test(lines.at(-1)!.trim());
}

/** 只核对这一版新增的原件。单方描述和对方表态均不能改变本人的立场。 */
export function groundImpression(owner: string, peer: string, input: Impression, incoming: Turn[], prior: Stance): Impression | undefined {
  const mine = incoming.filter(s => s.actorId === owner).at(-1);
  const other = incoming.filter(s => s.actorId === peer).at(-1);
  const resolution = input.understanding === "clarified" || input.understanding === "reconciled";
  const inferred = relationshipConclusion(input.description) || input.description.includes("不再介意");
  if (!resolution && !inferred && !input.stance) return input;
  const channel = mine?.scope.kind === "room" ? mine.scope.channel : "phone";
  const own = mine && addressed(mine,peer) ? repairSpeech(mine.text,channel).split("。") : [];
  const view = peerPerspective(mine?.text ?? "",channel);
  const wantsContact = reopensContact(owner,peer,incoming);
  let stance = input.stance;
  if (stance && stance !== "希望保持距离" && !wantsContact && (prior === "希望保持距离" ||
      (stance === "愿意靠近" || stance === "相处自在") && (view.reserved || resolution || inferred))) stance = prior;
  if (!resolution && !inferred) return {...input,stance};
  // 本人的联系界限独立生效。即使简记擅自断定了关系好坏，也不能因此吞掉界限。
  if (inferred && !resolution && stance === "希望保持距离") {
    return { description:"当时的交谈", stance, understanding:null };
  }
  if (!mine || !other || !addressed(mine,peer) || !addressed(other,owner) ||
      mine.sequence <= other.sequence || mine.occurredAt < other.occurredAt ||
      (mine.scope.kind === "room" && (other.scope.kind !== "room" || mine.scope.roomId !== other.scope.roomId ||
        mine.scope.channel !== other.scope.channel)) ||
      (mine.scope.kind === "exchange" && (other.scope.kind !== "exchange" || mine.scope.sessionId !== other.scope.sessionId))) return;
  const peace = !view.reserved && !qualified.test(mine.text) && (view.reconciled || own.some(s => willing.test(s)));
  const understanding = input.understanding === "reconciled" && peace ? "reconciled" :
    resolution && view.clarified ? "clarified" : null;
  if (!understanding && !view.released && !view.reserved) return;
  // 整理器可能连简记也写成了双方共识。原话只在投影时按听众取，不另抄一份进库。
  const description = !inferred && understanding === input.understanding ? input.description :
    view.reserved ? "我当时仍有顾虑。" : view.reconciled ? "我当时认为已经和好。" :
    view.released ? "我当时已释怀。" : peace ? "我当时表示愿意和解。" : "我当时弄清了经过。";
  return {description,understanding,stance};
}
