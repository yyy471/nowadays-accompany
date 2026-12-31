import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ModelRequest } from "../../src/domain/model.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { pairedChat } from "../fixtures/paired-chat.js";

function atHome(t: TestContext, date: string, limit = 8) {
  let at = Date.parse(date + "T09:30:00Z");
  let reply = "", calls: [string, Record<string, unknown>][] = [];
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({
    async *stream(request) {
      const step = calls.shift();
      if (step) {
        assert.ok(request.tools.some(tool => tool.name === step[0]));
        yield { type: "tool_call", name: step[0], callId: randomUUID(), arguments: step[1] };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      requests.push(request);
      yield { type: "text_delta", text: reply };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now: () => new Date(at), autoRecallLimit: limit, timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const read = () => app.roleAccess.withStore(roleId, ({ business: { db } }) => ({
    lines: db.prepare("SELECT content FROM messages WHERE window_id=? AND deleted_at IS NULL ORDER BY sequence").pluck().all(windowId),
    recalls: db.prepare("SELECT r.record_id FROM memory_recalls r JOIN executions x USING(execution_id) WHERE x.window_id=? AND r.record_type='diary'")
      .pluck().all(windowId),
    published: db.prepare("SELECT content FROM proactive_share_candidates WHERE status='delivered'").pluck().all(),
  }));
  const ask = async (content: string, response: string, channel: "scene" | "phone" = "scene") => {
    at += 60_000;
    const start = requests.length;
    reply = response;
    const { message } = app.conversation.submitMessage(roleId, windowId, { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(requests.length, start + 1);
    assert.deepEqual(read().lines.slice(-2), [message.content, response]);
    return requests[start]!;
  };
  const write = async (content: string, digest: string, share?: string) => {
    calls = [["memory_write", { action: "diary", mode: "create", content }]];
    if (share) calls.push(["autonomy_share", { content: share }]);
    calls.push(["autonomy_finish", { outcome: "noted", digest }]);
    app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(at + 3_600_000).toISOString(), intent: "有一点自己的时间。" });
    at += 3_600_000;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(calls.length, 0);
    const item = app.roleAccess.withStore(roleId, ({ business: { db }, paths }) => {
      const row = db.prepare("SELECT diary_id id,relative_path file FROM diaries WHERE content=?").get(content) as { id: string; file: string };
      return { id: row.id, file: path.join(paths.workspaceDir, row.file) };
    });
    return item;
  };
  const settle = async (outcome: "lived" | "quiet" | "noted", digest?: string, mood?: string) => {
    calls = [];
    if (mood) calls.push(["state_update", { patch: { mood } }]);
    calls.push(["autonomy_finish", { outcome, ...(digest && { digest }) }]);
    app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(at + 60_000).toISOString(), intent: "收摊歇一会儿。" });
    at += 60_000;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(calls.length, 0);
  };
  const settleQuietly = (mood: string) => settle("quiet", undefined, mood);
  return { ...f, ask, write, read, settleQuietly, settle, requests, advance: (hours: number) => { at += hours * 3_600_000; } };
}

test("本人当场演绎只留在自己的时间线，次日可接续；普通摘记、剧情窗与配对设备不能替代原件", async t => {
  const f = atHome(t, "2038-02-10");
  const { app, roleId, windowId } = f;
  await f.ask("我得回去值班了。", "快去吧。");
  const passage = "我试着单脚站了一小会，脚底发麻，索性坐下了。";
  const thought = "想去植物园拍张雾凇。";
  await f.settle("lived", passage);
  await f.settle("noted", thought);
  assert.equal(f.read().lines.length, 2);
  assert.deepEqual(f.read().published, []);
  const db = <T>(run: (db: import("better-sqlite3").Database) => T) =>
    app.roleAccess.withStore(roleId, ({ business }) => run(business.db));
  assert.equal(db(d => d.prepare("SELECT digest FROM autonomy_records WHERE record_kind='personal_scene'").pluck().get()), passage);
  assert.equal(db(d => d.prepare("SELECT count(*) FROM life_project_steps WHERE execution_id IN (SELECT execution_id FROM autonomy_records WHERE record_kind='personal_scene')").pluck().get()), 0);
  const mobile = await pairedChat(t, f);
  assert.equal((await mobile.send("广场东面有风吗？")).status, 200);
  await app.conversation.waitForQuiescent(roleId);
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes(passage));
  f.advance(14);
  const next = await f.ask("晚点去不去散步？", "我想再坐坐。", "phone");
  assert.equal(next.turnContext?.split(passage).length, 2);
  assert.ok(!JSON.stringify(next).includes(thought));
  // 移机依成功工具回执复核旧分类。普通笔记不能冒充亲历，丢失原件时也不能从摘要恢复。
  const { AutonomyRecordStore, selectAutonomyContext } = await import("../../src/storage/conversation/autonomy-record-store.js");
  const until = "2038-02-11T01:00:00Z";
  db(d => {
    d.prepare("UPDATE autonomy_records SET record_kind='legacy_unclassified',reason_code='LEGACY_ACTIVITY'").run();
    const records = new AutonomyRecordStore(d, roleId);
    assert.deepEqual(records.recentScenes(until).map(r => r.digest), [passage]);
    assert.ok(selectAutonomyContext(d, roleId, until).includes(thought));
    assert.equal(records.recentScenes("2038-02-10T09:30:00Z").length, 0);
  });
  const change = (mode: "chat" | "story") => app.roleAccess.withStore(roleId, ({ business }) =>
    business.updateWindowSettings({ roleId, windowId, dialogueMode: mode, sceneLedgerEnabled: true }));
  change("story");
  const other = await f.ask("那天是谁当值？", "我没看到。");
  assert.ok(!JSON.stringify(other).includes(passage));
  change("chat");
  db(d => {
    d.prepare("UPDATE autonomy_records SET digest=? WHERE digest=?").run(thought, passage);
    assert.equal(new AutonomyRecordStore(d, roleId).recentScenes(until).length, 0);
  });
  const after = await f.ask("你自己呢？", "我不去了。", "phone");
  assert.ok(!JSON.stringify(after).includes(passage) && !JSON.stringify(after).includes(thought));
});

test("另一端的来信不消耗桌面问候，也不把本机心事送到手机", async t => {
  const f = atHome(t, "2039-03-09");
  await f.ask("瓷窑点火了。", "好，我记下了。", "phone");
  const entry = "同组的人让我去考试，我怕落榜以后还得和他们轮班。";
  const diary = await f.write(entry, "我想自己试一次。");
  const mobile = await pairedChat(t, f);
  const incoming = "那只孔雀杯能不能给我留着？";
  assert.equal((await mobile.send(incoming)).status, 200);
  await f.app.conversation.waitForQuiescent(f.roleId);
  const device = JSON.stringify(f.requests.at(-1));
  assert.ok(device.includes(incoming) && !device.includes(entry));
  f.advance(15);
  const local = await f.ask("我刚回来啦！", "回来就好。", "phone");
  assert.ok(local.turnContext?.includes(entry) && !JSON.stringify(local).includes(incoming));
  assert.deepEqual(f.read().recalls, [diary.id]);
});

test("有现场说明的同题来句和明确询问的同义表达仍能找到本人的日记", async t => {
  const f = atHome(t, "2031-11-23");
  const entry = "我没舍得给仙人掌换盆，想把它带上火车。";
  f.app.services.memory.createDiary(f.roleId, { content: entry });
  const hit = await f.ask("【场景：露台】“那盆仙人掌你还留着吗？”", "留着呢。");
  assert.ok(hit.turnContext?.includes(entry));
  const semantic = createFixtureWithModel({ async *stream() { throw new Error("UNEXPECTED_REPLY"); } }, {
    embeddingPort: { modelKey: "harbor", async embed(texts) { return texts.map(() => new Float32Array([0, 1])); } },
  });
  t.after(() => semantic.close());
  const { app, roleId, windowId } = semantic;
  const diary = app.services.memory.createDiary(roleId, { content: "轮船进港，我靠着栏杆干呕了半天。" });
  const audience = directAudience(roleId, windowId, "scene");
  const recall = (directText: string) => app.services.memory.searchHybrid(roleId, { query: directText },
    { mode: "auto", directText, audience });
  assert.deepEqual((await recall("中午好，最近还好么？")).items, []);
  assert.deepEqual((await recall("你以前晕船吗？")).items.map(r => r.id), [diary.diaryId]);
});

test("场记旁未加引号的本人台词可点题，排练中的同类问话不代作邀请", async t => {
  const f = atHome(t, "2033-10-16");
  const entry = "门房退回了我的挂号信，挂号信上的地址是我自己写的。";
  const diary = f.app.services.memory.createDiary(f.roleId, { content: entry });
  const rehearsal = await f.ask("【场景：排练】挂号信带了吗？", "重来一遍吧。");
  assert.ok(!JSON.stringify(rehearsal).includes(entry));
  const real = await f.ask("【场景：庭院】那封挂号信后来怎么了？", "叫门房退了回来。");
  assert.ok(real.turnContext?.includes(entry));
  assert.deepEqual(f.read().recalls, [diary.diaryId]);
});

test("安静收尾仍保留自己已确认的近况，不生成倾诉、笔记或额外的主窗正文", async t => {
  const f = atHome(t, "2042-10-25");
  const mood = "心里一直在打退堂鼓";
  await f.settleQuietly(mood);
  assert.equal(f.app.services.roles.getState(f.roleId).state.mood, mood);
  assert.deepEqual(f.read(), { lines: [], recalls: [], published: [] });
  const digest = f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.db.prepare("SELECT digest FROM autonomy_records WHERE reason_code='QUIET'").pluck().get());
  assert.equal(digest, "");
  const prompt = await f.ask("能先拿号么？", "门口取。", "phone");
  assert.ok(prompt.turnContext?.includes(mood));
  assert.deepEqual(f.read().published, []);
});

test("完整的时段问候、代念与问别人都不打开私事，角色仍可在被问到时想起它", async t => {
  const f = atHome(t, "2045-05-04");
  const other = "每次开门都要练一遍下午好。自从师傅走了，我都快忘了那句话怎么说。";
  f.app.services.memory.createDiary(f.roleId, { content: other });
  f.advance(47);
  assert.ok(!JSON.stringify(await f.ask("下午好呀。", "进屋吧。", "phone")).includes(other));
  const note = "账上还差七十块，想自己补进去，又怕越补越乱。";
  const entry = await f.write(note, "得再理理。");
  for (const [input, output] of [
    ["*我捧着台本试读。*“你最近还好吗？”", "哪儿来的本子？"],
    ["（我回头朝弟弟问）“你这几天怎么样？”", "我先去看店。"],
    ["刚放学啦？", "我都毕业了。"],
  ] as const) assert.ok(!JSON.stringify(await f.ask(input, output)).includes(note));
  assert.deepEqual(f.read().recalls, []);
  const q = await f.ask("“你自己这两天过得怎么样？”", "账上出了点岔子。");
  assert.ok(q.turnContext?.includes(note));
  assert.deepEqual(f.read().recalls, [entry.id]);
});

test("独处时另发了短信，重逢可想起当时的私事，沉默不产生分享或公开原文", async t => {
  const f = atHome(t, "2040-04-08");
  await f.ask("今天还剩几盒？", "都卖完了。");
  const entry = "旧摊位续租的事，我还是拿不定主意。看见妈妈那双手就说不出口。";
  const receipt = "抽屉里的零钱先放着。";
  const sms = "那件围裙是你的吧。";
  const diary = await f.write(entry, receipt, sms);
  f.advance(14);
  const question = await f.ask("你昨晚过得如何？", "回头吧。", "phone");
  const visible = JSON.stringify(question.messages);
  assert.ok(visible.includes(sms));
  assert.ok(!visible.includes(entry) && !JSON.stringify(question).includes(receipt));
  assert.equal(question.turnContext?.split(entry).length, 2);
  assert.ok(!question.system.includes(entry));
  assert.deepEqual(f.read().recalls, [diary.id]);
  const onward = await f.ask("那说说你的新发型。", "剪坏了。", "phone");
  assert.ok(!JSON.stringify(onward).includes(entry));
  assert.deepEqual(f.read().published, [sms]);
  assert.ok(f.read().lines.every(line => !String(line).includes(entry)));
});

test("具体请求、心声、转述和告别不借自己的一页日记插话", async t => {
  const f = atHome(t, "2035-11-24");
  const entry = "卖掉油坊容易，要跟徒弟开口就难了。";
  const diary = await f.write(entry, "再留些时日。");
  for (const [line, answer] of [
    ["*我心想，你自己呢？*“借我一把扫帚。”", "靠门那把。"],
    ["他说：“你现在过得如何？”", "你回话了没？"],
    ["你觉得这副眼镜怎么样？", "架子偏大了。"],
    ["晚安啦。", "早点睡。"],
  ] as const) {
    assert.ok(!JSON.stringify(await f.ask(line, answer)).includes(entry));
  }
  assert.deepEqual(f.read().recalls, []);
  f.advance(11);
  const direct = await f.ask("*我卷起了袖口。*“你最近过得怎样？”", "老样子。");
  assert.ok(direct.turnContext?.includes(entry));
  assert.deepEqual(f.read().recalls, [diary.id]);
});

test("外部改过最近的私人日记时不引用旧索引，也不往前再翻一篇", async t => {
  const f = atHome(t, "2044-09-18");
  const first = "合唱班不缺低音了，空落落的。";
  const last = "我不想再守那台老钢琴了。";
  await f.write(first, "想再等等。");
  const diary = await f.write(last, "等毕业典礼结束。");
  fs.writeFileSync(diary.file, "涂掉这一页。");
  const q = await f.ask("你最近还好不好？", "先吃饭。");
  for (const text of [first, last, "涂掉这一页。"]) assert.ok(!JSON.stringify(q).includes(text));
  assert.deepEqual(f.read().recalls, []);
});

test("归来时只带上离开后新写的一页，保持沉默后不因下一声问候重放", async t => {
  const f = atHome(t, "2046-01-10");
  const thought = "给老范的推荐信，写到第二段我心虚了。上回见他还是五年前。";
  const entry = await f.write(thought, "留到明天再斟酌。");
  f.advance(13);
  const returnHome = await f.ask("我刚到家了。", "钥匙这次没落下吧？", "phone");
  assert.ok(returnHome.turnContext?.includes(thought));
  assert.deepEqual(f.read().recalls, [entry.id]);
  const next = await f.ask("那你自己呢？", "我有备用的。", "phone");
  assert.ok(!JSON.stringify(next).includes(thought));
  assert.deepEqual(f.read().recalls, [entry.id]);
  assert.deepEqual(f.read().published, []);
});

test("剧情时钟和隔了多日的问候不自动取出独处时的一页", async t => {
  const f = atHome(t, "2034-08-27");
  const entry = "她把整座泥塑砸了，我心里反倒松快。";
  await f.write(entry, "暂时不补。");
  const change = (mode: "chat" | "story") => f.app.roleAccess.withStore(f.roleId, ({ business }) =>
    business.updateWindowSettings({ roleId: f.roleId, windowId: f.windowId, dialogueMode: mode, sceneLedgerEnabled: true }));
  change("story");
  assert.ok(!JSON.stringify(await f.ask("你自己呢？", "我在这儿。")).includes(entry));
  change("chat");
  f.advance(49);
  assert.ok(!JSON.stringify(await f.ask("你最近怎么样？", "还算过得去。")).includes(entry));
  assert.deepEqual(f.read().recalls, []);
});
