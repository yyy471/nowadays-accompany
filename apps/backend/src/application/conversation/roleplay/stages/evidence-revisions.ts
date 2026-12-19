/** 只解析直接更正的指代，不猜测两个不同名词是否为同一事。 */
export type Revision = "last" | "all" | "lastPromise" | "lastApproval" | "lastObjection" | { object: string; relative: boolean; stance: number; plan?: boolean; correction?: boolean };

// 中英文统一按发布正文的坐标切句。英文句点须位于词尾，不切断编号和小数。
export const sentenceBoundary = /(?<=[。！？!?；;\n])|(?<=\.)(?=\s|$)/u;

// 仅对明说的单一立场检查正反方向。复合条件、转述以及语义近似仍由复核器辨认。
export function directStance(text: string) {
  const statement = text.trim().replace(/^(?:我(?:们)?|角色|\{\{char\}\}|(?:the )?character\b|i\b|we\b)\s*(?:再次|正式|分别|表示|都|也|(?:强烈|坚决|明确)地?|(?:explicitly|firmly|strongly) )*/iu, "");
  if (/^(?:反对|拒绝|不同意|不接受|不答应|不赞成|不愿意|(?:disagree|oppose|decline|refuse)s?\b)/iu.test(statement)) return -1;
  if (/^(?:批准|承诺|保证|许诺|赞成|同意|接受|答应|愿意|(?:agree|accept|approve|endorse|consent|promise)s?\b)/iu.test(statement)) return 1;
  return 0;
}

const direct = /^(?:我(?:们)?)?(?:刚才|刚刚|上一?句话?|前面|之前)?(?:[这那]句话?|[这那]件事|的话|的事)?(?:是我|我(?:们)?)?(?:都|全[部都]?|是|只是|只是在)?(撤回了?|收回|作废|不算数|不实|说错了|当我没说|开(?:个)?玩笑|假的|误会|演示|排练|演习)$/u;
const reverse = /^(?:我(?:们)?)?(?:撤回|收回)(?:我(?:们)?)?(?:上一?句话?|(?:刚才|刚刚|上句|上一句|之前)?(?:[这那]句话?|[这那]件事|的(?:话|发言|说法|声明)))$/u;
const pronoun = /^I (?:take that back|(?:withdraw|retract|take back) (?:that|what I (?:just )?said|my (?:last|previous) (?:statement|sentence|claim)))$/iu;

function pointer(text: string, role: boolean): "last" | "all" | null {
  if (reverse.test(text) || pronoun.test(text)) return "last";
  const predicate = direct.exec(text)?.[1];
  if (!predicate) return null;
  if (predicate === "收回" && !/话|句|事/u.test(text)) return null;
  if (role && /^(?:假的|误会|演示|排练|演习)$/u.test(predicate)) return null;
  return /(?:都|全[部都]?)(?:撤回|作废)/u.test(text) ? "all" : "last";
}

// “如果……，我就撤回”受整句前提限制。并列的两次改口则各自判定否定范围。
export function conditionalRevision(text: string): boolean {
  return /如果|假如|假设|要是|只要|除非|\b(?:if|unless|provided that)\b/iu.test(text);
}

export function indirectRevision(text: string): boolean {
  const mark = /撤回|收回|作废|不算数|不实|取消|\b(?:cancel(?:l?ed)?|withdraw|withdrew|withdrawn|retract(?:ed)?|take (?:that )?back)\b/iu.exec(text);
  if (!mark) return false;
  return conditionalRevision(text) || /[?？]|[吗呢][。！!]?$/u.test(text)
    || /听说|据说|说过|提过|考虑|打算|想要|可能|也许|\b(?:never|might|would|could|will|not|said|heard|plan to)\b/iu.test(text.slice(0, mark.index))
    || /(?:没(?:有)?|未|不|不会|不能|别|想|会|将|要)$/u.test(text.slice(0, mark.index));
}

// 只去掉表达“发言内容”的外壳，保留具体对象、限定词与编号。不得替换近义词。
const verbal = /的(?:话|发言|答复|回复|声明|表态|决定|说法|叙述|同意|承诺|意见|提议|赞成|批准|反对|拒绝)$/u;
const about = /^(?:(?:my|our|the) )?(?:statement|claim|consent|promise|approval|endorsement|acceptance|offer|agreement|refusal|objection|permission|decision) (?:about|to|for|that|of) /iu;

function revisionStance(text: string) {
  if (/(?:同意|承诺|赞成|批准)[。！!]?$|\b(?:consent|approval|promise|agreement|endorsement|acceptance) (?:to|for|about|of)\b/iu.test(text)) return 1;
  if (/(?:拒绝|反对)[。！!]?$|\b(?:refusal|objection) to\b/iu.test(text)) return -1;
  return 0;
}

/** 前置对象与后面省略对象的撤回必须一起理解，不能只拿句末的态度词去撤销另一件事。 */
export function topicalRevision(sentence: string): Revision | null {
  const match = /^(?:关于|对于|至于)([^，,。！？\n]{2,80})[，,]\s*(?:我(?:们)?)?(?:撤回|收回)(?:同意|承诺|意见|决定|声明|提议|表态)?[。！!]?$/u.exec(sentence.trim());
  return match ? { object: match[1]!.trim(), relative: false, stance: revisionStance(sentence.trim()) } : null;
}

export function stageRevision(text: string, role: boolean): Revision | null {
  if (indirectRevision(text)) return null;
  const correction = /^(?:my|our) (?:statement|claim) about (.{2,96}) (?:was|is) (?:wrong|false|incorrect)$/iu.exec(text);
  if (correction) {
    const object = correction[1]!.replace(/^(?:the|my|our) /iu, "").trim();
    if (object && !conditionalRevision(text)) return { object, relative: false, stance: 0, correction: true };
  }
  if (/^(?:我(?:撤回|收回)(?:刚才|之前)?的?[这那]个?承诺|I (?:take back|withdraw|retract) (?:that|this|my last) promise)$/iu.test(text)) {
    return "lastPromise";
  }
  // 只有明确指回的表态才按立场找最近一次。具名对象仍走完整名称匹配。
  if (/^(?:我(?:们)?)?撤回[这那](?:次|个)(?:赞成|同意|批准)$|^I (?:withdraw|retract|take back) (?:this|that) (?:approval|consent|agreement|endorsement)$/iu.test(text)) {
    return "lastApproval";
  }
  if (/^(?:我(?:们)?)?撤回[这那](?:次|个)(?:反对|拒绝)$|^I (?:withdraw|retract|take back) (?:this|that) (?:objection|refusal)$/iu.test(text)) {
    return "lastObjection";
  }
  const reference = pointer(text, role);
  if (reference) return reference;
  // 取消计划只撤销说话人的具体打算，不能抹掉同对象早已完成的事。
  const plan = /^(?:我(?:们)?(?:现在|正式)?)?(?:取消|撤回|放弃)了?(?:我(?:们)?的)?(.{2,80}?)的(?:计划|打算)$/u.exec(text)?.[1]
    ?? /^(?:I|we)(?:['’]ve| have)? (?:cancel(?:l?ed)?|withdraw|withdrawn|drop(?:ped)?|scrap(?:ped)?) (?:my|our) plan to (.{2,100})$/iu.exec(text)?.[1];
  if (plan) return { object: plan, relative: false, stance: 0, plan: true };
  // 单说“收回”也可能是眼前动作，缺少回指时留给复核，避免把收回手等当作撤销事件。
  if (text.includes("收回") && !/刚才|刚刚|之前|先前|上句|上一句/u.test(text) && !verbal.test(text)) return null;
  const target = /^(?:我(?:们)?(?:现在|正式)?|现在)?(?:撤回|收回)了?([\p{L}\p{N}·_\/. -]{1,60})$/u.exec(text)?.[1]
    ?? /^(?:我(?:们)?)?(?:把|将)([\p{L}\p{N}·_\/. -]{1,60}?)(?:撤回|收回)了?$/u.exec(text)?.[1]
    ?? /^([\p{L}\p{N}·_\/. -]{1,60}?)(?:已|都|全部)?(?:作废|不算数|撤回了|不实|是假的)$/u.exec(text)?.[1]
    ?? /^(?:I|we) (?:withdraw|retract|take back) ([\p{L}\p{N}'_\/. -]{1,100})$/iu.exec(text)?.[1];
  if (!target) return null;
  const bare = target.replace(/^(?:刚才|刚刚|之前|先前)的?|^(?:(?:my|our|the) )?(?:last|earlier|previous) /iu, "");
  // 具名的“刚才同意某事的答复”以完整对象及原立场回指，仍不得跨说话人。
  const reply = /^(?:刚才|刚刚|此前|先前)(同意|赞成|接受|批准|拒绝|反对)(.{2,48})的(?:答复|回复|表态|声明)$/u.exec(target);
  if (reply) return { object: reply[2]!, relative: true, stance: directStance(reply[1]!) };
  const object = bare.replace(/^(?:[这那]句|关于)/u, "").replace(verbal, "").replace(about, "")
    .replace(/^(?:这份|这个|这条|那份|那个|那条|对)|^(?:my|our|the) /iu, "").trim();
  if (!/[\p{L}\p{N}]/u.test(object) || /^\p{Script=Han}$|[吗呢吧]$/u.test(object)) return null;
  return { object, relative: bare !== target, stance: revisionStance(text) };
}

/** 必须能在原句中定位整个对象，不能仅因“甲合同”“乙合同”都有“合同”就认作同一个。 */
export function namesObject(value: string, target: string): boolean {
  const text = value.normalize("NFKC").toLowerCase();
  const name = target.normalize("NFKC").toLowerCase();
  const unit = /[\p{Script=Latin}\p{N}]/u;
  // 编号中的连接符仍属同一个编号，末尾的句号和普通标点则是边界。
  const joined = (at: number, direction: 1 | -1) => {
    const ch = text[at] ?? "";
    return unit.test(ch) || /[-._/]/u.test(ch) && unit.test(text[at + direction] ?? "");
  };
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    if (unit.test(name[0]!) && joined(at - 1, -1)) continue;
    if (unit.test(name.at(-1)!) && joined(at + name.length, 1)) continue;
    return true;
  }
  return false;
}
