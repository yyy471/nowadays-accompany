import { z } from "zod";
import type { MessageChannel } from "./conversation-records.js";
import type { WindowSceneState } from "./scene-ledger.js";
import { contactStopped, type ContactSource } from "./share-contact.js";
import { directPlayerClauses } from "./direct-player-clauses.js";

export const shareArguments = z.object({
  content:z.string().trim().min(1).max(2000),
  sourceEvidenceIds:z.array(z.uuid()).max(12).optional(),
  threadId:z.uuid().optional(),
  topicKey:z.string().trim().min(1).max(100).optional(),
  expiresAt:z.iso.datetime({offset:true}).optional(),
}).strict();

export type ProactiveShareInput = z.infer<typeof shareArguments> & {
  executionId:string;
  concern?:import("./concern-signal.js").ConcernSignal;
  candidateId?:string;
  conversationRevision?:number;
};

export interface ProactiveShareCandidate {
  scheduleId?:string;
  scheduleRevision?:number;
  delegatedAt?:string;
  clockFingerprint?:string;
  candidateId:string;
  roleId:string;
  executionId:string;
  sourceEvidenceIds:readonly string[];
  threadId?:string;
  preferredChannel:MessageChannel;
  content:string;
  topicKey:string;
  createdAt:string;
  expiresAt?:string;
  conversationRevision:number;
  status:"pending" | "delivered" | "superseded" | "expired" | "cancelled";
  deliveredMessageId?:string;
  resolvedReason?:string;
}

export type ShareReceipt = {candidateId:string;windowId:string} & (
  | {status:"delivered";messageId:string}
  | {status:"scheduled" | "cancelled" | "superseded" | "expired";messageId:null;reason:string}
);

export type ShareContext = {
  now:string;
  timeZone?:string;
  contacts?:readonly ContactSource[];
  revision:number;
  pendingUser:boolean;
  edited:boolean;
  typing:boolean;
  recent:readonly {sender:"assistant" | "user";content:string;inputChannel?:MessageChannel | null;createdAt?:string}[];
};

/** 仅限当前设备仍获准读取的主窗。时间来自电脑，连接状态不写入剧情或角色记忆。 */
export interface ShareContactState {
  online: boolean;
  foreground: boolean;
  lastForegroundAt?: number;
  desktopAway?: boolean;
}

const RECENT_CONTACT_MS = 5 * 60_000;
const SCENE_IDLE_MS = 15 * 60_000;

/** 只为自主分享选渠道。明确的相处状态优先，设备信号不能将已指定现场的候选改发短信。 */
export function shareChannel(presence: WindowSceneState["contactPresence"], preferred: MessageChannel,
    ctx: ShareContext, device: ShareContactState | undefined): MessageChannel {
  if (presence === "face_to_face") return "scene";
  if (presence === "apart") return "phone";
  if (preferred === "scene" || !device?.online) return preferred;
  if (device.desktopAway) return "phone";

  const latest = ctx.recent.find(line => line.inputChannel);
  if (latest?.inputChannel !== "scene" || !latest.createdAt) return "phone";
  const now = Date.parse(ctx.now);
  const elapsed = now - Date.parse(latest.createdAt);
  if (!(elapsed >= 0 && elapsed < SCENE_IDLE_MS)) return "phone";
  // 刚在现场说过话时，手机仅打开或保活不抢走对话。稍后才参考手机最近一次前台活动。
  if (elapsed < RECENT_CONTACT_MS) return "scene";
  const last = device.lastForegroundAt;
  return device.foreground || (last !== undefined && last <= now && now - last < RECENT_CONTACT_MS)
    ? "phone" : "scene";
}

const normalize = (s:string) => s.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\s]/gu,"");
const settled = /已(?:解决|完成|处理|收到|交|买|吃|喝|看|回|确认|取|选|订)|(?:办|做|处理|解决|完成|搞定|收到|知道|交|买|吃|喝|看|回|取|选|订|交代)(?:完|好|过|到)?了|不用了|就这么定|已经.{0,16}(?:完|好|过|到|了|搞定|确认)/u;
const shortAnswer = /^(?:(?:我|嗯|是|早就|刚刚?|已经?|都|也)*(?:办|做|处理|解决|完成|搞定|收到|知道|交|买|吃|喝|看|回|取|选|订|交代)(?:完|好|过|到)?了[啊啦呀吧]?|不用了|就这么定)$/u;

function resolved(text: string) {
  // “已经取了吗”和“我还没取”都不是办妥。只接受明确答复，避免误吞仍需跟进的提醒。
  if (/[？?]|(?:吗|嘛|没有|还没|没能|未能|没来得及|尚未|还未|并未|没办|没做|没取|没买|不是已经)/u.test(text)) return false;
  if (/(?:还|仍|等|记得|请|要|继续).*(?:提醒|通知|催)|(?:提醒|通知|催)我/u.test(text)) return false;
  return settled.test(text);
}

// 有明确话题时优先核对该话题。省略主语的答复只承接紧邻的上一句。
function sameTopic(topic:string, text:string) {
  const a = normalize(topic), b = normalize(text);
  if (!a || !b) return false;
  if (b.includes(a) || a.includes(b) && b.length>=2) return true;
  const terms = a.match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [];
  return terms.some(term => {
    if (/^[a-z0-9]/u.test(term)) return term.length>=3 && b.includes(term);
    for (let i=0;i<term.length-1;i++) {
      const pair = term.slice(i,i+2);
      if (!/提醒|已经|知道|今天|明天|记得|不要|一下|到了|可以|了吗|现在|时候|完成|别忘/u.test(pair) &&
        b.includes(pair)) return true;
    }
    return false;
  });
}

export function reviewShare(c:ProactiveShareCandidate, ctx:ShareContext, content=c.content):
  {status:"expired"|"superseded"|"cancelled"|"scheduled";reason:string} | undefined {
  if (c.expiresAt && c.expiresAt<=ctx.now) return {status:"expired",reason:"EXPIRED"};
  const contacts = ctx.contacts ?? ctx.recent.flatMap(line =>
    line.sender==="user" && (!c.scheduleId || line.createdAt && c.delegatedAt && line.createdAt>c.delegatedAt)
      ? [{content:line.content,createdAt:line.createdAt ?? ctx.now}] : []);
  if (contactStopped(contacts,content,ctx.now,ctx.timeZone,c.scheduleId ? c.topicKey : undefined))
    return {status:"cancelled",reason:"USER_STOPPED"};
  for (const [i,line] of ctx.recent.entries()) {
    if (line.sender!=="user") continue;
    if (c.scheduleId && (!line.createdAt || !c.delegatedAt || line.createdAt<=c.delegatedAt)) continue;
    // 只在同一条本人分句中找事项和结果。另一件事办完了，不能顺便核销还在等的提醒。
    const { clauses } = directPlayerClauses(line.content);
    const previous = ctx.recent[i+1];
    const implicit = !c.scheduleId && clauses.length===1 && previous?.sender==="assistant" &&
      sameTopic(c.topicKey,previous.content) && shortAnswer.test(clauses[0]!);
    if (clauses.some(clause => resolved(clause) && (implicit || sameTopic(c.topicKey,clause))))
      return {status:"superseded",reason:"TOPIC_RESOLVED"};
  }
  // 真实委托只由同版本、委托之后的相关原话解除。无关来信先让路，下一次重读当前上下文。
  if (c.scheduleId) {
    if (ctx.pendingUser || ctx.typing) return {status:"scheduled",reason:ctx.pendingUser?"USER_MESSAGE":"USER_TYPING"};
    return;
  }
  if (ctx.pendingUser || ctx.revision!==c.conversationRevision || ctx.edited)
    return {status:"superseded",reason:ctx.pendingUser?"USER_MESSAGE":"CONTEXT_CHANGED"};
  if (ctx.typing) return {status:"scheduled",reason:"USER_TYPING"};
}
