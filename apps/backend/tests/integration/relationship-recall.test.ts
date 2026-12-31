import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { captureRoleTransfer } from "../../src/application/transfer/role-transfer-package.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RelationshipEpisodeStore } from "../../src/storage/memory/relationship-episode-store.js";
import { createFixtureWithModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

const day = 86_400_000;
function dialogue(t: TestContext, replies: string[]) {
  let clock = Date.parse("2026-05-10T04:00:00.000Z");
  const model = new ScriptedChatModel(replies.map((text): ModelEvent[] =>
    [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }]));
  const f = createFixtureWithModel(model, { now: () => new Date(clock), autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  async function send(content: string, elapsed = 60_000, channel: "scene" | "phone" = "scene") {
    clock += elapsed;
    const index = model.requests.length;
    app.conversation.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID(), channel });
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(model.requests.length, index + 1);
    return model.requests[index]!.turnContext ?? "";
  }
  // 用已实际提交的发言建事件。一个整理批次可以包含多轮，也可以只摘录玩家一方。
  function remember(title: string, playerOnly = false) {
    return withStorage(f, ({ business: { db } }) => {
      const rows = db.prepare("SELECT evidence_id id, occurred_at atTime FROM experience_references WHERE scope_id=? " +
        "AND status='completed' AND (? OR actor_id='player') ORDER BY rowid")
        .all(windowId, Number(!playerOnly)) as { id: string; atTime: string }[];
      const at = rows[0]!.atTime;
      return new MemoryStore(db).createEvent({ roleId, title, summary: title, subjectiveExperience: "", tags: {},
        evidenceIds: rows.map(s => s.id), experienceDate: at.slice(0, 10), occurredAtStart: at, occurredAtEnd: null,
        currentRound: 1, now: new Date(clock).toISOString() });
    });
  }
  const receipts = () => withStorage(f, ({ business }) => business.db.prepare(
    "SELECT status FROM memory_surface_receipts ORDER BY rowid").pluck().all());
  const repairs = () => withStorage(f, ({ business }) => business.db.prepare(
    "SELECT status FROM relationship_episode_versions WHERE episode_kind='repair' ORDER BY rowid").pluck().all());
  return { f, send, remember, receipts, repairs };
}

test("校样争执中短信括注撤回当句，旧版本误记的谅解也不能跨频道召回", async t => {
  const { f, send, remember, receipts, repairs } = dialogue(t, ["我理解错了。", "“校样还在柜子里。”"]);
  await send("我们因为画册的校样和套色有过误会。我谅解你了（我说笑的，刚刚说的那句话不算）。", 60_000, "phone");
  assert.ok(!repairs().includes("active"));
  remember("画册的校样和套色", true);
  // 保留完整原件及版本依赖，模拟过去把括注当作动作剥掉所留下的失实记录。
  withStorage(f, ({ business: { db } }) => {
    const rows = db.prepare("SELECT evidence_id id, occurred_at atTime FROM experience_references WHERE scope_id=? " +
      "AND status='completed' ORDER BY rowid").all(f.windowId) as { id: string; atTime: string }[];
    assert.equal(rows.length, 2);
    const now = rows[1]!.atTime;
    new RelationshipEpisodeStore(db, f.roleId).save({
      id: randomUUID(), episodeId: randomUUID(), revision: 1, theme: "校样", kind: "repair", status: "active",
      before: "误会", change: "说开", guidance: "旧记录", scope: "direct", timeline: "real", validFrom: now,
    }, null, rows.map(r => r.id), now);
  });
  assert.ok(repairs().includes("active"));
  const next = await send("还记得我们之间那次画册的校样和套色吗？", 10 * day);
  assert.doesNotMatch(next, /旧日片段】|承认自己理解有误|表示谅解/u);
  assert.deepEqual(receipts(), []);
});

test("车间里他人无引号转述不替玩家答复，普通动作后的本人表态可由短信撤回", async t => {
  const { send, repairs } = dialogue(t, ["“我误会你了。”", "“是我理解错了。”", "好。", "“先换钻头吧。”"]);
  await send("*师傅回答*我接受你的道歉。");
  assert.ok(!repairs().includes("active"));
  await send("（把扳手递给你）我接受你的道歉。");
  assert.ok(repairs().includes("active"));
  const now = await send("（我收回我刚刚说的那句话）我们之间的事，晚点聊。", 60_000, "phone");
  assert.doesNotMatch(now, /玩家表示接受道歉/u);
  assert.ok(repairs().includes("disputed"));
  assert.doesNotMatch(await send("我们之间还有什么要说的？"), /玩家表示接受道歉/u);
});

test("录音棚重逢保留接受道歉时的顾虑，玩家当轮否认时两处旧提示同时退出", async t => {
  const { f, send, remember, receipts } = dialogue(t, [
    "（关掉开关）“我接受你的道歉。可我还在意那份录音。”", "“线还在抽屉里。”", "“好，先录这一段。”", "“嗯。”",
  ]);
  await send("我们因为录音棚的耳机和调音台有过误会。是我误会你了，抱歉。");
  const legacy = "已说开的部分不必反复道歉，仍有疑问就先听对方的说法。";
  withStorage(f, ({ business }) => business.db.prepare(
    "UPDATE relationship_episode_versions SET current_guidance=? WHERE episode_kind='repair'").run(legacy));
  const pkg = captureRoleTransfer(f.app.config, f.roleId);
  assert.ok(pkg.tables.relationship_episode_versions.some(row => row.status === "active" && row.current_guidance === legacy));
  remember("录音棚的耳机和调音台", true);
  const next = await send("今天又在录音棚，耳机和调音台都在。", 12 * day);
  assert.match(next, /旧日片段】.*我接受你的道歉.*可我还在意那份录音.*录音棚/u);
  assert.doesNotMatch(next, /不必反复道歉|双方曾澄清误会/u);
  assert.deepEqual(receipts(), ["retained"]);
  const denied = await send("今天又在录音棚调耳机和调音台。我们还是没有和好。");
  assert.doesNotMatch(denied, /旧日片段】|承认自己理解有误/u);
  assert.doesNotMatch(await send("我们之间，你怎么看？"), /承认自己理解有误/u);
  assert.deepEqual(receipts(), ["retained"]);
});

test("混在同一事件里的单方提议和别处的谅解不能互证，独立表态仍能按原事回查", async t => {
  const { send, remember, receipts } = dialogue(t, ["“桨放在船头。”", "“我原谅你了。”", "“我来系绳。”", "“还好。”"]);
  await send("我们在芦苇荡划完木船就和好吧。");
  await send("邮局退回的明信片和挂号信，是我理解错了。");
  remember("芦苇荡的木船，邮局的挂号信");
  const next = await send("今天又到芦苇荡去划木船了。", 9 * day);
  assert.doesNotMatch(next, /旧日片段】|你表示谅解/u);
  assert.deepEqual(receipts(), []);
  assert.match(await send("邮局把明信片和挂号信退回来了。"), /你表示谅解/u);
});

test("同一条发言里收回再换话题，当轮和之后都不沿用旧立场，删除新答复也不回退", async t => {
  const { f, send } = dialogue(t, ["“是我理解错了。”", "“那就先吃饭。”", "“我谅解你了。”", "“还没想好。”"]);
  await send("「我接受你的道歉。」");
  const correction = await send("（把菜单折起）「我收回刚才的话。我们之间的事等散场再聊。」");
  assert.doesNotMatch(correction, /玩家表示接受道歉/u);
  assert.doesNotMatch(await send("我们之间有件事。我确实误会你了。"), /玩家表示接受道歉/u);
  const answer = withStorage(f, ({ business }) => business.db.prepare(
    "SELECT message_id FROM messages WHERE sender='assistant' ORDER BY sequence DESC LIMIT 1").pluck().get() as string);
  f.app.conversation.softDeleteLatestMessage(f.roleId, f.windowId, answer);
  assert.doesNotMatch(await send("你觉得我们之间怎么样了？"), /你表示谅解|玩家表示接受道歉/u);
});

test("夜巡搭档听见彼此的招呼，没说出口的信任仍然只在玩家心里", async t => {
  const { send } = dialogue(t, ["“晚安。我愿意相信你。”", "“晚安，我信任你。”", "“门闩扣上了。”"]);
  await send("（心想我愿意相信你）「晚安，换岗了。」");
  await send("（心想我信任你）「今晚风小。晚安。」", day);
  const next = await send("晚安。我们之间有什么默契吗？", day);
  assert.match(next, /几次对话中都提过“晚安”/u);
  assert.doesNotMatch(next, /珍惜对方主动说出|沿用熟悉的问候/u);
});
