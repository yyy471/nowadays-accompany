import test from "node:test";
import assert from "node:assert/strict";
import { projectTransition } from "../../src/domain/life-project.js";
import { atOrBeforeStory, experienceClock } from "../../src/domain/experience-clock.js";
import { classifyDialogueFact } from "../../src/domain/dialogue-fact-classifier.js";
import { confirmsPromiseChange } from "../../src/domain/character-thread.js";
import { concernTopics } from "../../src/domain/concern-signal.js";
import { preferenceValue, expressesPreference, PreferenceAuthorityProjection } from "../../src/domain/learned-preference.js";
import { parsePortableWorldbook } from "../../src/domain/portable-worldbook.js";
import { parseImportedWorldbook, matchWorldbooks, boundedWorldbookRegex, prepareWorldbooks, worldbookEntryKey } from "../../src/domain/worldbook.js";
import { AutonomyQuietPolicy } from "../../src/domain/autonomy-quiet-policy.js";
import { salienceAdjustment } from "../../src/application/memory/memory-salience-reranker.js";
import { extractDateRange } from "../../src/application/conversation/conversation-prompt-builder.js";

test("项目不靠时间或意向跳级，暂停和放弃有明确的出口", () => {
  assert.ok(projectTransition("seed", "exploring", "planned", "thought"));
  assert.ok(projectTransition("exploring", "working", "attempted", "attempt"));
  assert.ok(projectTransition("working", "completed", "produced", "draft"));
  assert.ok(projectTransition("paused", "resumed", "planned", "decision"));
  assert.ok(!projectTransition("working", "completed", "planned", "thought"));
  assert.ok(!projectTransition("abandoned", "working", "observed", "read"));
  assert.ok(!projectTransition("exploring", "working", "produced", "thought"));
});

test("口味改口分清对象，卡片例句与作者世界书不参与否决", () => {
  const line = "以后咖啡里那两块糖可以省了";
  assert.equal(preferenceValue(line), "sugar_free");
  assert.equal(expressesPreference(line, "咖啡"), true);
  const authority = new PreferenceAuthorityProjection("旅人从不喝咖啡。\n示例：绝不喝茶。", { character_book: { content: "绝不喝茶" } });
  const p = { roleId: "A", subjectId: "player", canonicalKey: "饮品:咖啡", description: "喜欢喝咖啡" };
  assert.ok(!authority.veto(p));
  assert.ok(authority.veto({ ...p, subjectId: "A" }));
  assert.ok(!authority.veto({ ...p, subjectId: "A", canonicalKey: "茶", description: "喜欢喝茶" }));
});

test("承接相邻提议才认领，问句、条件和反问都不证明行动", () => {
  const fact = (quote: string, reply = false) => classifyDialogueFact({ quote, speaker: "user", channel: "scene", form: "input" }, reply);
  assert.equal(fact("那周五就交给我吧", true).commitment, "accepted");
  assert.notEqual(fact("那周五就交给我吧").commitment, "accepted");
  for (const quote of ["如果我明天面试的话…", "我不是说我已经交了吗？"]) {
    assert.equal(fact(quote).action, "unknown");
    assert.equal(fact(quote).result, "unknown");
    assert.deepEqual(concernTopics(quote), []);
    assert.equal(confirmsPromiseChange("面试材料", quote, "resolved"), false);
  }
  assert.equal(salienceAdjustment("不相干的花瓶"), 0);
  assert.ok(salienceAdjustment("约好提醒") > 0 && salienceAdjustment("更正边界") <= 0.2);
});

test("剧情时刻未定时不给未来事实放行，现实跨日不替剧情解析昨天", () => {
  const now = "2026-12-01T16:05:00Z";
  assert.equal(experienceClock(now).timeDomain, "real_utc");
  assert.equal(experienceClock(now, "", "w").timeDomain, "story");
  assert.notEqual(experienceClock(now, "", "w").fingerprint, experienceClock(now, undefined, "w").fingerprint);
  assert.equal(atOrBeforeStory("明年春天", ""), false);
  assert.equal(atOrBeforeStory("2027-01-01", "2026-12-01"), false);
  assert.deepEqual(extractDateRange("昨天说了什么", new Date(now), "Asia/Shanghai", true), {});
  assert.equal(extractDateRange("昨天说了什么", new Date(now), "Asia/Shanghai").dateFrom, "2026-12-01");
  assert.deepEqual(extractDateRange("明天见", new Date(now), "Asia/Shanghai", true), {});
  assert.equal(extractDateRange("明天的约定", new Date(now), "Asia/Shanghai").dateFrom, "2026-12-03");
});

test("常驻、渠道、作者保密、正则、辅助任一/全部/否决和禁用在同一视图生效", () => {
  const parsed = parseImportedWorldbook({
    data: {
      entries: [
        { constant: true, content: "常驻", channels: ["scene"], activation: { excludeAny: ["关闭"] } },
        { constant: true, content: "作者", visibility: "author_only" }, { constant: true, content: "停用", disable: true },
        { key: ["^北[门城]$"], use_regex: true, content: "正则" }, { key: ["(a+)+$"], use_regex: true, content: "危险" },
        ...[0, 1, 2, 3].map(selectiveLogic => ({ key: ["灯"], selective: true, keysecondary: ["海", "夜"], selectiveLogic, content: "规则" + selectiveLogic })),
      ]
    }
  });
  assert.equal(parsed.disabledByRuleCount, 1);
  const snapshot = { revision: 1, books: [parsed.book!] };
  const lookup = (text: string, channel: "scene" | "phone" = "scene") => matchWorldbooks(snapshot, [{ text }], { channel, turn: 1, states: new Map() }).map(x => x.content).sort();
  assert.deepEqual(lookup(""), ["常驻"]);
  assert.deepEqual(lookup("北门"), ["常驻", "正则"]);
  assert.deepEqual(lookup("灯海"), ["常驻", "规则0", "规则1"]);
  assert.deepEqual(lookup("灯夜海", "phone"), ["规则0", "规则3"]);
  assert.deepEqual(lookup("灯关闭"), ["规则1", "规则2"]);
  for (const raw of ["(a+)+", "(a|aa)*", "a*a*", "a{500}", "(?=foo)", "a".repeat(65)]) assert.equal(boundedWorldbookRegex(raw), undefined);
  const plan = prepareWorldbooks(snapshot, []);
  assert.equal(plan.changes(new Set()).size, 0);
  assert.equal(plan.changes(new Set([worldbookEntryKey(plan.matches[0]!)])).size, 1);
});

test("静默按业务时区跨日，仅明确委托的夜间时刻例外", () => {
  const policy = new AutonomyQuietPolicy("Asia/Shanghai");
  const night = "2026-11-03T16:00:00.000Z";
  assert.equal(policy.permits(night), false);
  assert.equal(policy.permits("2026-11-03T23:00:00.000Z"), true);
  assert.equal(policy.permits(night, { origin: "independent", dueAt: night }), false);
  assert.equal(policy.permits(night, { origin: "direct_user", dueAt: night }, "记得提醒我"), false);
  assert.equal(policy.permits(night, { origin: "direct_user", dueAt: night }, "零点提醒我取书"), true);
  const dueAt = "2026-11-03T17:00:00.000Z", reminder = { origin: "direct_user", dueAt };
  for (const text of ["明早九点提醒我取书。", "一点也不着急，记得提醒我取书。", "凌晨一点半提醒我", "凌晨三点提醒我",
    "下午一点提醒我", "明天凌晨一点提醒我", "01:30提醒我", "半小时后提醒我", "周五凌晨一点提醒我取书。", "11月8日凌晨一点提醒我取书。"]) {
    assert.equal(policy.permits(dueAt, reminder, text, night), false, text);
  }
  const tueNight = "2026-11-03T14:30:00.000Z"; // 周二 22:30 Asia/Shanghai; dueAt 为周三 01:00
  for (const text of ["周五凌晨一点提醒我取书。", "11月8日凌晨一点提醒我取书。"]) {
    assert.equal(policy.permits(dueAt, reminder, text, tueNight), false, text);
  }
  assert.equal(policy.permits(dueAt, reminder, "周三凌晨一点提醒我取书。", tueNight), true);
  assert.equal(policy.permits(dueAt, reminder, "11月4日凌晨一点提醒我取书。", tueNight), true);
  for (const text of ["凌晨一点提醒我", "01:00提醒我", "一小时后提醒我"]) {
    assert.equal(policy.permits(dueAt, reminder, text, night), true, text);
  }
});

test("独立材料中的常驻和受限正则按同一规则归一化，作者停用状态不变", () => {
  const book = parsePortableWorldbook({
    format: "nowadays-worldbook-v1", book: {
      name: "店铺", enabled: true, entries: [
        { title: "常驻", constant: true, enabled: true, visibility: "known", content: "窗前是茶架" },
        {
          title: "店名", keywords: ["^茶[铺室]{1,2}$"], enabled: true, visibility: "known", content: "山下的茶室",
          use_regex: true, selective: true, secondary_keys: ["东门"], selectiveLogic: 0
        },
        { title: "关店", keywords: ["茶"], enabled: false, visibility: "known", content: "不要打开", use_regex: true },
      ]
    }
  }, "book", "book.json").book;
  assert.deepEqual(book.entries[0]?.keywords, []);
  assert.equal(book.entries[1]?.activation?.useRegex, true);
  assert.deepEqual(book.entries[1]?.activation?.requireAny, ["东门"]);
  assert.equal(book.entries[2]?.enabled, false);
});

test("逗号并列分句不污染主题偏好，角色卡过敏硬约束按分句隔离主体与方向", () => {
  assert.equal(preferenceValue("我喜欢红茶，但我不喜欢咖啡。"), "avoid");
  assert.equal(expressesPreference("我喜欢红茶，但我不喜欢咖啡。", "红茶"), true);
  const auth1 = new PreferenceAuthorityProjection("我对花生过敏，朋友喜欢红茶。", {});
  assert.equal(auth1.veto({ roleId: "A", subjectId: "A", canonicalKey: "食物:花生", description: "我喜欢花生" }), true);
  assert.equal(auth1.veto({ roleId: "A", subjectId: "A", canonicalKey: "食物:花生", description: "我不吃花生" }), false);
  const auth2 = new PreferenceAuthorityProjection("我喜欢红茶，但对花生过敏。", {});
  assert.equal(auth2.veto({ roleId: "A", subjectId: "A", canonicalKey: "饮品:红茶", description: "我喜欢红茶" }), false);
  assert.equal(auth2.veto({ roleId: "A", subjectId: "A", canonicalKey: "食物:花生", description: "我喜欢花生" }), true);
});
