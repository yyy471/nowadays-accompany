import { qualifiesEarlierFact } from "../../../../domain/dialogue-fact-classifier.js";
import type { SceneChange, SceneExtractionInput } from "./contract.js";

/** 明示抓持、接入或仍在手中。既能支持实际持有，也能使先前交出的末态存疑。 */
export const possession = /握|持|拿|捧|提着|抱|拎|攥|[捏夹]着|抓住|托着|手上|手中|手里|接[过住回]/u;

// 只有整个持物字段都是这一件东西时，才可把字段置空。不能按后缀猜物名或删掉并列的另一件。
const quantity = /^(?:[这那]?一|[这那])\p{Script=Han}/u;
function sameItem(held: string, item: string): boolean {
  if (/[、，,和及与并或兼跟+＋&＆/／；;\s]/u.test(item)) return false;
  // 数量修饰只能省略一侧。双方都带数量时，更改计数或单位即不能视为同一件。
  return !held || held === item || (Math.min(held.length, item.length) >= 2 &&
    (held.replace(quantity, "") === item || item.replace(quantity, "") === held));
}

// 释放会抹去已有事实，使用比普通动作更窄的主语条件。姓名、代词后只能接副词，不能接亲属、使役或旁观。
function ownAction(head: string, role: string | undefined, speakerName?: string): boolean {
  const pieces = head.split(/[，,；;]/u).map(piece => piece.trim());
  const prefix = pieces.at(-1)!;
  if (speakerName && prefix === speakerName) return true;
  const actor = role && prefix.startsWith(role) ? role :
    /^(?:我|她|他)/u.exec(prefix)?.[0];
  if (!/^(?:随即|顺手|随后|接着|然后|轻轻|慢慢|缓缓|终于|又|再|直接|小心地?|\s)*$/u.test(
    prefix.slice(actor?.length ?? 0))) return false;
  if (actor === "我" || (role && actor === role)) return true;
  if (actor) return !!role && pieces.length === 1;
  if (pieces.length === 1) return !!role;
  // 只在紧邻的同主语位移动作后延续省略主语，不能接续他人的动作。
  const prior = pieces.at(-2)!;
  const subject = role && prior.startsWith(role) ? role : prior[0];
  return !!subject && (subject === "我" || (!!role && (subject === role || /^[她他]$/u.test(subject)))) &&
    /^(?:走近|上前|坐下|站起|起身|走到|站到|在[^，,；;]{1,12}坐下)[了\s一两步]*$/u.test(prior.slice(subject.length));
}

const giveOrPlace = /[把将]([^，,。！？!?；;\n*]{1,48}?)([交递](?:给你|到你手[中里上])|[放搁][回到在下])/gu;

/** 只认可原持有人本轮本人原文中唯一、已落定的交出或放下。返回的原文仍须通过通用分段与事实校验。 */
export function releaseInSource(input: SceneExtractionInput, source: string, text: string): SceneChange | undefined {
  const role = source === "R1";
  if (!role && source !== "U" + input.userLines.length) return;
  const people = input.scene.present.filter(p => p.kind === (role ? "role" : "protagonist"));
  if (people.length !== 1) return;
  const owner = people[0]!;
  if (input.scene.present.some(p => p !== owner && p.name === owner.name)) return;
  const matches = [...text.matchAll(giveOrPlace)];
  const transfer = matches[0];
  if (matches.length !== 1 || !transfer) return;
  const value = transfer[1]!;
  if (!sameItem(owner.holding, value)) return;
  const sentences = text.slice(0, transfer.index).split(/[。！？!?\n]/u).map(line =>
    line.replace(/^[”」』’*\s]+/u, ""));
  const head = sentences.pop() ?? "";
  // 用户也能用自己在本窗口的明确姓名叙述。称呼必须完整且不能与角色或配角冲突。
  const namedUser = !role && owner.name !== input.roleName && !input.scene.characterProfiles.some(p => p.name === owner.name);
  if (!ownAction(head, role ? input.roleName : undefined, namedUser ? owner.name : undefined)) return;
  // 旁白中的代词和省略主语可能承接紧邻的配角。使用现场已有姓名消歧，不按角色性别猜归属。
  if (role && !head.startsWith(input.roleName) && !head.startsWith("我")) {
    const previous = sentences.reverse().find(line => line.trim() && line.trim() !== "*");
    if (previous && [...input.scene.present.filter(p => p.kind !== "role"), ...input.scene.characterProfiles]
      .some(p => p.name && previous.includes(p.name))) return;
  }
  const tail = text.slice(transfer.index + transfer[0].length);
  const [destination = ""] = tail.split(/[，,。！？!?；;\n*]/u, 1);
  if (/^[放搁]/u.test(transfer[2]!)) {
    if ((!transfer[2]!.endsWith("下") && !destination) || /[掌指肩臂怀嘴唇]|手[中里心上掌]|身[上前后]|口中|眼前|原处|心上|[前后]再|之前|以后|的话|的事/u.test(destination)) return;
  } else if (!/^了?$/u.test(destination)) return;
  // 不凭前半句或缩短的引文忽略没松手、再次拿取和收回。接收方是否持有由另一份证据单独判断。
  const later = tail.slice(destination.length);
  if (possession.test(tail) || tail.includes(value) || /回[来去]|[收抽取要抢递]了?回|[拾捡提]起|还给我|另一[头端]/u.test(later) ||
      qualifiesEarlierFact(later, { sameTopic: true, withdrawn: /[句事话]是?假的/u.test(later) })) return;
  return { field: "release", source, value, quote: transfer[0] };
}
