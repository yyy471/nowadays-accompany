import test from "node:test";
import assert from "node:assert/strict";
import * as dossierModule from "../src/relations/dossier.ts";
import * as foldMarksModule from "../src/relations/fold-marks.ts";

const load = async () => dossierModule;
const loadFold = async () => foldMarksModule;

test("介绍页换角色时丢掉上一份设定，晚到的旧请求不能写回", async () => {
  const { createRoleRequestGate, initialRelationUi, profileModel, reduceRelation } = await load();
  const gate = createRoleRequestGate();
  let state = reduceRelation(initialRelationUi("role-a"), { type: "view", view: "profile" });
  state = reduceRelation(state, {
    type: "loaded",
    roleId: "role-a",
    packet: { roleId: "role-a", displayName: "甲", definitionText: "甲的介绍", definitionRevision: 1, createdAt: "", stateLines: [], sentence: "甲的近况", portraitUrl: null, events: [], diaries: [], summaries: [], memoryError: "", pending: { events: false, summaries: false, diaries: false } }
  });
  assert.equal(profileModel(state, "甲").definition, "甲的介绍");
  const first = gate.begin("role-a");
  const second = gate.begin("role-b");
  state = reduceRelation(state, { type: "switch", roleId: "role-b" });
  assert.equal(state.view, "profile");
  assert.equal(profileModel(state, "乙").definition, "");
  assert.equal(profileModel(state, "乙").name, "乙");
  assert.equal(profileModel(state, "乙").loading, true);
  assert.equal(gate.accept(first), false);
  state = reduceRelation(state, {
    type: "loaded",
    roleId: "role-a",
    packet: { roleId: "role-a", displayName: "甲", definitionText: "过期的介绍", definitionRevision: 1, createdAt: "", stateLines: [], sentence: "", portraitUrl: null, events: [], diaries: [], summaries: [], memoryError: "", pending: { events: false, summaries: false, diaries: false } }
  });
  assert.equal(profileModel(state, "乙").definition, "", "过期响应不能回到介绍页");
  assert.equal(gate.accept(second), true);
  state = reduceRelation(state, {
    type: "loaded",
    roleId: "role-b",
    packet: { roleId: "role-b", displayName: "乙", definitionText: "乙的介绍", definitionRevision: 2, createdAt: "", stateLines: [{ key: "目标", label: "目标", value: "把话说完" }], sentence: "把话说完", portraitUrl: null, events: [], diaries: [], summaries: [], memoryError: "", pending: { events: false, summaries: false, diaries: false } }
  });
  assert.equal(profileModel(state, "乙").definition, "乙的介绍");
  assert.equal(profileModel(state, "乙").lines[0].value, "把话说完");
});

test("日记分批补入靠前条目时，保持当前选中的日记", async () => {
  const { initialRelationUi, reduceRelation } = await load();
  const packet = diaries => ({ roleId: "role-a", displayName: "甲", definitionText: "", definitionRevision: 1, createdAt: "", stateLines: [], sentence: "", portraitUrl: null, events: [], summaries: [], memoryError: "", diaries, pending: { events: false, summaries: false, diaries: true } });
  const entry = (id, date) => ({ id, date, title: id, paragraphs: [] });
  let state = reduceRelation(initialRelationUi("role-a"), {
    type: "loaded", roleId: "role-a",
    packet: packet([entry("d2", "2026-11-08"), entry("d3", "2026-11-07")])
  });
  state = reduceRelation(state, { type: "diary", index: 1 });
  assert.equal(state.diaryIndex, 1);
  state = reduceRelation(state, {
    type: "loaded", roleId: "role-a",
    packet: packet([entry("d1", "2026-11-09"), entry("d2", "2026-11-08"), entry("d3", "2026-11-07")])
  });
  assert.equal(state.packet.diaries[state.diaryIndex].id, "d3", "补入靠前日记后应停在原来那篇");
  assert.equal(state.diaryIndex, 2);
  state = reduceRelation(state, {
    type: "loaded", roleId: "role-a",
    packet: packet([entry("d1", "2026-11-09")])
  });
  assert.equal(state.diaryIndex, 0, "选中的日记消失时下标应夹回有效范围");
});

test("近况只取已保存的字符串，不补心情", async () => {
  const { stateSentence, stateLines, splitDefinition, diaryTitle } = await load();
  assert.equal(stateSentence({ outfitId: "cloth", 目标: " 散步 " }), "散步");
  assert.equal(stateSentence({}), "");
  assert.equal(stateSentence({ outfitReviewedOn: "2026-11-25" }), "");
  assert.equal(stateSentence({ outfitReviewedOn: "2026-11-25", 计划: "去图书馆" }), "去图书馆");
  assert.equal(stateLines({ outfitReviewedOn: "2026-11-25" })[0].label, "服饰确认日期");
  assert.equal(stateLines({ outfitId: "x", note: "刚合上书", extra: { hidden: true } }).map(line => line.value).join("|"), "刚合上书");
  assert.equal(splitDefinition("第一段\n\n第二段").quote, "第一段");
  assert.equal(diaryTitle("# 雨停之前\n\n正文", "2026-11-08"), "雨停之前");
});

test('首页目录按内页顺序取最近记录、所选日记和角色介绍，空白或读取失败不补写内容', () => {
  const packet: dossierModule.RelationPacket = {
    roleId: 'a', displayName: '甲', definitionText: '# 小镇的书店\r\n第二段', definitionRevision: 1,
    bioText: '店主', isBuiltin: true, createdAt: '', stateLines: [], sentence: '', portraitUrl: null,
    events: [{ id: 'e', date: '2026-11-25', title: '选书', summary: '', subjective: '', evidenceIds: [] }],
    summaries: [{ id: 's', date: '2026-11-26', title: '读书会', summary: '' }],
    diaries: [{ id: 'd1', date: '2026-11-26', title: '夜记', paragraphs: [] },
      { id: 'd2', date: '2026-11-25', title: '新书', paragraphs: [] }],
    memoryError: '', diaryError: '', pending: { events: false, summaries: false, diaries: true }
  };
  const preview = dossierModule.relationPreviews;
  assert.deepEqual(preview(packet, 1), { experiences: '读书会', diary: '新书', profile: '店主' });
  assert.deepEqual(preview({ ...packet, summaries: [], isBuiltin: false }, 0),
    { experiences: '选书', diary: '夜记', profile: '小镇的书店' });
  const empty = { ...packet, events: [], summaries: [], diaries: [], definitionText: '', bioText: '' };
  assert.deepEqual(preview(empty, 0), { experiences: '还没有经历', diary: '正在读取日记…', profile: '还没有介绍' });
  assert.equal(preview({ ...empty, memoryError: '读取失败' }, 0).experiences, '经历暂时无法读取');
  assert.equal(preview({ ...empty, diaryError: '读取失败', pending: { ...empty.pending, diaries: false } }, 0).diary, '日记暂时无法读取');
});

test("纸线与刻度成对，装饰层不替代导航", async () => {
  const { buildFoldMarks } = await loadFold();
  const marks = buildFoldMarks({ left: 100, top: 200, width: 400, height: 500 }, { left: 300, top: 40, width: 600, height: 70 }, 41);
  assert.equal(marks.length, 41);
  assert.ok(marks[0].lineW > 0);
  assert.notEqual(marks[0].tickX, marks[40].tickX);
});

test('按经历日期倒序合并概况、经历和感受，日记不填补空白日，未知日期不互相串联', () => {
  const event = { id: 'walk', title: '散步', summary: '雨后出门', subjective: '很开心', evidenceIds: [], date: '2026-12-03' };
  const diary = { id: 'd', title: '夜记', date: event.date, paragraphs: [] };
  const days = dossierModule.experienceDays({
    events: [event, { ...event, id: 'undated', date: '' }],
    summaries: [{...event, id: 'next', date:'2026-12-05'}, { ...event, id: 'same-day' }],
    diaries: [diary, { ...diary, id: 'other', date: '2026-12-04' }, { ...diary, id: 'none', date: '' },
      { ...diary, id: 'linked', eventIds: ['walk'] }]
  });
  assert.deepEqual(days.map(day => day.date), ['2026-12-05', '2026-12-03', '']);
  assert.deepEqual(days[1].events, [event]);
  assert.equal(days[1].summaries[0].id, 'same-day');
  assert.deepEqual(days[1].diaries.map(d => d.id), ['d','linked']);
  assert.deepEqual(days[2].diaries, []);
});
