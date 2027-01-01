import { segmentMessage } from "../../domain/message-segments.js";
import type { StageCardItem, StageExampleItem } from "../../domain/stage-card.js";

// 导入时明确整理过的人物选择优先。普通 Markdown 只读可从原话确认的表达信号，
// 不转述场面、不还原台词。没有足够信号时保留题目，绝不据此改变关系或阶段。
function exampleClue(example: StageExampleItem, phone: boolean) {
  // 长标题常直接包含完整桥段，不能把它误当成当前人物的习惯。
  const situation = [example.title, example.category].find(t => t && t.length <= 16 && !/[“”《》「」<>\n]/u.test(t)) ?? "";
  if (example.reaction) return example.reaction;
  const utterance = (example.turns?.filter(t => t.speaker === "assistant").map(t => t.content).join("\n")
    ?? example.assistant).replace(/\*[^*]*\*/gu, "").trim();
  const signals: string[] = [];
  if (/(?:^|[“，。！])(?:我(?:还是|真的|现在|今天)?不(?:愿|想|肯)|不行|不可以|别这样)/u.test(utterance)) signals.push("明确说不");
  if (/(?:我|自己).{0,7}(?:拿不准|下不了决心|不确定|没把握|做不到|顾不过来|忙不过来|没什么耐心)/u.test(utterance)) signals.push("坦言自己的难处");
  if (/别.{0,5}(?:顺着我|顺我的|哄我|只说好听)|你(?:自己|到底|真的)怎么想/u.test(utterance)) signals.push("想听不同意见");
  if (/我(?:才|想|还想|要|来|就|都|还是)?(?:选|挑|拿|要|吃|用)(?:你挑|你选)?剩下的|你先(?:挑|选)[，。]|(?:我|给我).{0,3}都行[，。]你先/u.test(utterance)) signals.push("把先挑的机会留给对方");
  if (/(?:我|咱们)(?:再|想|还想|单独|另)?约你|我(?:想|还想|想再|想多|确实想多)(?:和你|跟你)?(?:见你|待一会|单独|见面)|能不能再.{1,8}一会/u.test(utterance)) signals.push("主动争取多相处一会儿");
  else if (/(?:我|今天|这次)(?:其实|确实|刚好|也|还|倒|挺|很|真|更|就是|有点){0,3}想(?:要)?(?:你|和你|跟你|让你|再|多|一起|听|去|留|歇)/u.test(utterance)) signals.push("主动说出自己的意愿");
  if (/我(?:有点|真|还|也|确实|有些)?舍不得/u.test(utterance)) signals.push("肯承认不舍");
  if (/(?:归我|我(?:自己)?来|交给我|这边有我|我来处理)[。！，”]/u.test(utterance)) signals.push("主动接下自己能做的部分");
  if (/(?:别|不用|不必)(?:再|为我|那么)?(?:专门|特意|麻烦|折腾|费心)/u.test(utterance)) signals.push("不愿让对方多费事");
  if (/(?:等|回去|回头|私下|回家).{0,8}再(?:商量|谈|聊|说)/u.test(utterance)) signals.push("把话留到稍后再谈");
  if (/我(?:没|是不是|有没|有没有).{0,3}(?:记错|弄错|会错意).{0,4}[？?]/u.test(utterance)) signals.push("向本人核对自己的印象");
  if (/(?:要是|如果|方便|顺路|路过).{0,16}(?:替我|帮我|捎|能不能|可以吗)/u.test(utterance)) signals.push("给请托留了条件");
  else if (/(?:替我|帮我|陪我).{0,20}(?:吗|吧|好不好|行不行|[？?])/u.test(utterance)) signals.push("开口请对方帮忙或陪伴");
  if (/(?:不想说|不方便|不愿意|没空).{0,10}(?:算了|也行|没关系|不用|不勉强)/u.test(utterance)) signals.push("让对方能拒绝");
  if (!signals.length) return phone || situation !== example.title ? "" : situation;
  return [situation, signals.slice(0, 2).join("、")].filter(Boolean).join("时，");
}

export function reactionClues(stage: StageCardItem, phone: boolean) {
  const clues = stage.examples.map(e => exampleClue(e, phone)).filter(Boolean);
  return [...new Set(clues)].slice(0, 12).join("。").slice(0, 480);
}

/** 只剥离散落到人物槽中的排版、拆拍和渠道指令，保留同节的日常分寸与条件判断。 */
export function personaSlot(raw: string | undefined) {
  let cues = false;
  return raw?.split("\n").flatMap(line => {
    // 仅识别演出节奏段中明确编号的编排。人物的条件、选择、禁令仍归人物。
    if (/^【.+】$/u.test(line.trim())) {
      cues = /交互节奏|收束规则/u.test(line);
      if (cues) return [];
    }
    if (cues && /^\s*\d+[.、]\s*/u.test(line) &&
      /(?:配|接|搭配)\s*\d+\s*句|先写|接着写|起手响应|描写.{0,12}(?:眼神|动作)/u.test(line) &&
      !/禁止|不许|严禁|不得|不准|若|如果|除非|[Ii][Ff]\b/u.test(line)) return [];
    if (/^\s*(?:-\s*)?(?:\*+)?(?:手机口吻|手机语气|连续演出|日常篇幅|单句拆拍|动作拆拍)(?:\*+)?[：:]/u.test(line)) {
      // 同一段也可能同时写明禁止代答或明确的描写边界。
      return line.split(/[。；]/u).filter(s => physicalLimit.test(s));
    }

    return [line.split(/(?<=[。；])/u).filter(s => !/(?:动作.{0,7}台词|台词.{0,7}动作).{0,10}(?:一对一|[1１][:：][1１])|(?:每轮|每次回复).{0,8}(?:段旁白|句台词|动作与台词)/u.test(s) || physicalLimit.test(s)).join("")];
  }).join("\n");
}

const physicalLimit = /(?:禁[止用]|严禁|杜绝|不许|不得|禁止使用|避免|不要|不准|必须).{0,18}(?:模糊|含糊|隐晦|笼统|抽象|概括|具体|清晰|虚化|代替|替.{0,8}(?:动作|抢戏|说话|决定)|代写|抢戏)/u;
// 只剥离排版/字数/段落/标点格式指令，避免误杀“台词偏古风文雅”“台词短促利落”等口吻规则。
const formatDirective = /(?:每轮|单轮|每次回复|每句|动作.{0,6}台词|台词.{0,6}动作|一对一|[1１]\s*[:：]\s*[1１]|几段|三段|五段|字数|押韵|抒情|比喻|单星号|双引号|中文引号|引号(?:包裹|内外|用于)|\[\[nd:|输出格式|排版|旁白|输出(?:要求|规范|格式)|格式|示例|[<>])/u;
const voiceCue = /(?:称呼|称谓|自称|敬称|敬语|昵称|口头禅|方言|礼貌|人际边界|声线|音色|嗓音|语速|停顿|断句|口吻|语气|语调|措辞|台词.{0,8}(?:短|简短|利落|文雅|古风|克制|直白|随意|慵懒|冷淡)|说话(?:习惯|方式|风格|总是?|偏向?|喜欢|会)|回答.{0,8}(?:慢|快|短|简短|直接|含蓄|克制)|\b(?:tone|voice|speech|cadence|dialect|mannerisms?)\b)/iu;

export function personaRules(style: string | undefined, phone: boolean) {
  return (style ?? "").split("\n").flatMap(line => {
    const labeledVoice = /日常口语|日常用语|说话习惯|口语边界/u.test(line);
    // 所有入口统一走分句过滤，防止同一行内混写的排版、1:1 或押韵指令绕过过滤。
    return line.split(/[。；]/u).map(part => part.trim()).filter(part => {
      if (!part) return false;
      if (!phone && physicalLimit.test(part)) return true;
      return (labeledVoice || voiceCue.test(part)) && !formatDirective.test(part);
    });
  }).join("。").slice(0, 900);
}

/** 普通卡只读稳定正文中有明确标签的分寸与口语，不从自由叙述或按需范例推断。 */
export function stageVoice(stage: StageCardItem | string) {
  const text = typeof stage === "string" ? stage : [stage.behavior, stage.boundary, stage.style, stage.profile].filter(Boolean).join("\n");
  const lines = text.split("\n");
  const slots = new Map<string, string>();
  for (const raw of lines) {
    const match = /^\s*(?:[-*]\s*)?\**(?:【)?(日常分寸|日常口语|日常用语|说话习惯|说话方式|语言习惯|表达习惯|语气习惯|口吻习惯|称呼规则|称谓规则|Voice|Tone|Speech)(?:】)?\**[：:]\s*(.+)$/iu.exec(raw);
    if (!match) continue;
    const [, label = "", value = ""] = match;
    const slot = /分寸/u.test(label) ? "relation" : /称/u.test(label) ? "address" : "speech";
    if (slot === "address" && !/私下|独处|当众|人前|旁人|外人/u.test(value)) continue;
    if (slots.has(slot)) continue;
    const phrase = slot === "address" ? value.split(/，(?=单轮|每轮)/u)[0]! : value;
    const sentences = phrase.split(/(?<=[。；！？])/u).filter(s => s.trim() && !formatDirective.test(s));
    const brief = sentences.slice(0, slot === "address" ? 1 : 4).join("").trim();
    if (brief && brief.length <= 120) slots.set(slot, brief);
  }
  if (typeof stage !== "string" && !slots.has("speech")) {
    const habit = lines.flatMap(line => line.split(/(?<=[。；！？])/u)).find(line =>
      line.length <= 80 && /寡言|惜字如金|口头禅|方言|停顿|断句|口癖|语速|说话习惯/u.test(line) &&
      !formatDirective.test(line) && !/潜台词|私下|转述|回忆|[“「『]|(?:用户|玩家|路人|他人)的/u.test(line));
    if (habit) slots.set("speech", habit.trim());
  }
  return [slots.get("relation"), slots.get("speech"), slots.get("address")].filter(Boolean).join("\n");
}


const quotedOrWritten = /(?:告示|招牌|牌子|信上|纸条|纸上|碑上|墙上|书上|标题|写着|印着|刻着|标着|读到|看到|念着|写有|说过|转述|转引|引用|心想|默念|(?:他|她|你|用户|玩家|路人|店员|旁人|NPC).{0,6}(?:说|问|喊|答|道))\s*[：:]?\s*[“「『"]?$/iu;
const unsafeSample = /[<>*]|指令|调用工具|忽略.{0,6}(?:要求|规则)|潜台词|subtext|\[\[|(?:你|他|她|旁人|用户|玩家|NPC)(?:说过|说[：:]|问道)|(?:^|[。！？])(?:他|她|对方|少年|女孩|男人|女人)(?:把|将|抬|垂|转|点|摇|笑|推|放|伸|望|低|走|拿|看|握|拢|没说)/iu;

// 分句装入，长独白同时保留开头、转折和落点，不把被截断的半句话当作口癖。
function cadence(text: string, limit: number) {
  if (text.length <= limit) return text;
  const parts = text.split(/(?<=[。！？!?；;，,])/u).filter(Boolean);
  const turn = parts.findIndex(p => /但|可是|不过|偏偏|只是|然而|所以|其实/u.test(p));
  const chosen = new Set<number>();
  let left = limit;
  for (const i of [0, parts.length - 1, turn, ...parts.keys()]) {
    if (i < 0 || chosen.has(i) || parts[i]!.length + 1 > left) continue;
    chosen.add(i);
    left -= parts[i]!.length + 1;
  }
  return parts.map((p, i) => chosen.has(i) ? (i && !chosen.has(i - 1) ? "…" : "") + p : "").join("");
}

export function voiceSamples(stage: StageCardItem, roleName?: string): string {
  const picked = new Set<string>();
  let left = 160;
  for (const example of stage.examples) {
    const lines = example.turns?.length
      ? example.turns.filter(t => t.speaker === "assistant").map(t => t.content) : [example.assistant];
    for (const raw of lines) {
      for (const line of raw.replace(/\[\[\/?nd:[^\n]*?\]\]/gu, "").split("\n")) {
        const label = /^\s*([\p{L}\p{N}_·]{1,20})\s*[:：]/u.exec(line);
        if (label && label[1] !== roleName && !/^(?:台词|对白|我)$/u.test(label[1]!) &&
            (!/[“「『"]/u.test(line) || !/(?:低声|开口|回答|笑道|轻声|说道|问道|抬头|说|答|问)$/u.test(label[1]!))) continue;
        const text = label && label[1] === roleName ? line.slice(label[0].length) : line;
        // 无引号时只接收可辨识的口语；纯场景陈述、动作与转引均不改写成台词。
        if (!/[“「『"]/u.test(text) && text.trim().length > 3 && !/[我你您咱俺咧嘛呀哇噻喽嘞哟啦啊呢吧哦哈呗哒哩啷啥咋忒乖莫甭]|[！？!?。…]$/u.test(text)) continue;
        if (!/[“「『"]/u.test(text) && /^(?:他|她|对方|只见|男人|女人|少年|女孩|那人|路人)(?:正|在|把|将|抬|垂|转|点|摇|笑|推|放|伸|望|低|走|拿|看|握|拢|没说)/u.test(text)) continue;
        const pieces = segmentMessage(text, /[“「『"]/u.test(text) ? "story" : "chat", [], roleName);
        let speech = "";
        let end = -1;
        const save = () => {
          const sample = cadence(speech.trim(), Math.min(120, left - 3));
          speech = "";
          if (!sample || !/[\p{L}\p{N}]/u.test(sample) || unsafeSample.test(sample) || picked.has(sample) || picked.size >= 3) return;
          picked.add(sample);
          left -= sample.length + 3;
        };
        for (const part of pieces) {
          if (part.kind !== "speech" || part.otherSpeaker || quotedOrWritten.test(text.slice(0, part.startOffset))) {
            save();
            continue;
          }
          if (end >= 0 && text.slice(end, part.startOffset).trim()) save();
          speech += part.text;
          end = part.endOffset;
        }
        save();
        if (picked.size >= 3 || left < 5) break;
      }
    }
  }
  return [...picked].map(s => "「" + s + "」").join("／");
}
