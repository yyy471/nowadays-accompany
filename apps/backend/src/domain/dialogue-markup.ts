/** 对话标记扫描供句段切分与标题格式判定共用。 */
export const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+/m;
const ACTION_BRACKETS: Readonly<Record<string, string>> = { "（": "）", "(": ")", "【": "】" };
const INLINE_LITERAL = /(?:\*\*[^*\n]+\*\*|__[^_\n]+__|\x60[^\x60\n]+\x60|\[[^\]\n]+\]\([^\s)]+\))/y;
export const QUOTE_PAIRS: Readonly<Record<string, string>> = {
  "“": "”",
  "「": "」",
  "『": "』",
};

const PHONE_SEMANTIC_PARENTHETICAL = /仅限|只限|限于|除外|除了|除非|但是|但|不过|不是|别|不要|不能|不可|不行|不来|不肯|不愿|不同意|不答应|没|未|如果|要是|若|的话|才|之前|之后|以前|以后|为止|期间|时候|就能|就行|可以|生效|算数|答应|同意|暂|暂时|今天|明天|昨天|今晚|明早|周[一二三四五六日天末]|星期|[零一二两三四五六七八九十\d]+[点时分号月年]|几点|几时|下班|上班|开玩笑|玩笑|认真的|顺便|比如|例如|大概|可能|或者|还是|车站|地铁站|东门|西门|南门|北门|入口|楼下|地址|电话|密码|\b(?:not|no|only|except|unless|if|but|just|maybe|jk|kidding)\b/iu;
const PHONE_STAGE_PARENTHETICAL = /^(?:(?:[她他我](?:(?:从|在|向|朝|往|把|将)[^，,。！？!?]{1,6})?)?(?:低头|抬头|轻笑|微笑|笑|叹气|叹了口气|轻叹|小声|轻轻|慢慢|默默|无奈|哭|眨眼|眨了眨眼|皱眉|顿了顿|沉默|停顿|打字|发呆|点头|点了点头|摇头|摇了摇头|挥手|挠头|托腮|起身|站起身|站起|坐下|转身|退开|走近|走开|靠在|倚着|放下|拿起|伸手|抬手|摆手|垂眼|闭眼|看了一眼|望向|瞥了一眼|哼了一声|轻哼|轻咳|咳了一声|抿唇|抿了抿唇|撇嘴|挑眉|耸肩|捂脸|擦汗|揉了揉|打哈欠|打了个哈欠|伸懒腰|松了口气|深吸一口气|深呼吸)[^，,。！？!?]{0,12}|(?:laughs?|sighs?|smiles?|typing|whispers?|shrugs?|nods?|shakes?\s+head|pauses?|blushes?|grins?|chuckles?|yawns?)\.?)$/iu;

/** 仅将高置信度舞台/神态动作括号识别为手机可剥离旁白，避免误删条件、否定、时间或补充说明。 */
export function isPhoneStageParenthetical(inner: string): boolean {
  const text = inner.trim();
  if (!text || text.length > 24) return false;
  if (PHONE_SEMANTIC_PARENTHETICAL.test(text)) return false;
  return PHONE_STAGE_PARENTHETICAL.test(text);
}

export function actionEndAt(content: string, index: number, end: number, allowBracket: boolean): number {
  const char = content[index] ?? "";
  const closing = ACTION_BRACKETS[char];
  if (closing && allowBracket) return closingBracketAt(content, index, end, closing);
  if (char === "*" && content[index - 1] !== "*" &&
      (content[index + 1] !== "*" || inlineLiteralEnd(content, index + 1, end) !== null)) {
    return closingStarAt(content, index, end);
  }
  return -1;
}

export function inlineLiteralEnd(content: string, index: number, end: number): number | null {
  INLINE_LITERAL.lastIndex = index;
  const match = INLINE_LITERAL.exec(content);
  return match !== null && INLINE_LITERAL.lastIndex <= end ? INLINE_LITERAL.lastIndex : null;
}

/** 独立心声已识别左界，前后可以紧贴其他动作。内部的成对强调和行内字面量仍须整段跳过。 */
export function thoughtEndAt(content: string, index: number) {
  return content[index] === "*" ? closingStarAt(content, index, content.length, true)
    : actionEndAt(content, index, content.length, true);
}

function closingStarAt(content: string, index: number, end: number, allowAdjacent = false): number {
  let emphasisEnd = -1;
  for (let next = index + 1; next < end; next += 1) {
    const literalEnd = inlineLiteralEnd(content, next, end);
    if (literalEnd !== null) {
      emphasisEnd = literalEnd;
      next = literalEnd - 1;
    } else if (content[next] === "*" && (next === emphasisEnd || content[next - 1] !== "*") &&
        (content[next + 1] !== "*" || (allowAdjacent && closingStarAt(content, next + 1, end) >= 0))) {
      return next;
    }
  }
  return -1;
}

function closingBracketAt(content: string, index: number, end: number, closing: string): number {
  const expected = [closing];
  for (let next = index + 1; next < end; next += 1) {
    const char = content[next] ?? "";
    if (ACTION_BRACKETS[char]) {
      expected.push(ACTION_BRACKETS[char]);
    } else if (char === expected.at(-1)) {
      expected.pop();
      if (expected.length === 0) return next;
    }
  }
  return -1;
}

export function quoteSpanAt(
  content: string,
  index: number,
  end: number,
): { start: number; end: number } | null {
  const open = content[index] ?? "";
  const close = QUOTE_PAIRS[open];
  if (close === undefined) {
    return null;
  }
  for (let next = index + 1; next < end; next += 1) {
    if (content[next] === close) {
      return { start: index, end: next + 1 };
    }
  }
  return null;
}
