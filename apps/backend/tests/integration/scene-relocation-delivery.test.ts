import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { SceneLedgerPatch } from "../../src/domain/scene-ledger.js";
import { windowSceneStateSchema } from "../../src/domain/scene-ledger.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixture } from "../fixtures/conversation-fixture.js";

const oldState = (location: string) => windowSceneStateSchema.parse({
  timeAndScene: { location, subLocation: "南侧", fixedAppearance: "铜制门把手", lightingAndEnv: "暖灯" },
  present: [
    { name: "阿澄", kind: "role", position: "窗边", holding: "地图" },
    { name: "访客", kind: "protagonist", position: "门边" },
    { name: "同伴", kind: "npc", position: "台阶上" },
  ],
  spatialRelations: "两人隔窗相望",
  userLocked: { windowRules: ["先敲门"], protagonistAppearance: "戴眼镜" },
});

const change = (field: string, value: string, quote: string, source = "R1") => ({ field, source, value, quote });
const bookRoom = change("location", "书房", "走进书房");
const windowSeat = change("position", "窗边", "她站在窗边");
const door = change("position", "门边", "我站在门边", "U1");
const updated = (position: string): SceneLedgerPatch => ({ upsertPresent: [{ name: "阿澄", kind: "role", position }] });
const locationPatch = { timeAndScene: { location: "书房" } };

// 两个模式共用相同正文和证据。走实际发送、净正文提取、提交、重开和历史快照回读。
for (const mode of ["inline", "deferred"] as const) {
  test(`直聊 ${mode} 按移动主体清理站位，同地点、静态交叠、配角、视线与全场换景落库可重放`,
    { timeout: 30_000 }, async t => {
      const fixture = createFixture([]);
      const { roleId, windowId } = fixture;
      const resourceId = fixture.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
      fixture.app.roleAccess.withStore(roleId, ({ business }) => {
        new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null);
      });
      await fixture.app.close();
      let response = "", extraction = "", prompt = "", calls = 0;
      const open = () => createBackendApp(fixture.app.config, {
        disableMemoryRuntime: true, disablePresetAssistant: true,
        ...(mode === "deferred" && { sceneExtraction: { mode, roleIds: [roleId], resourceId, modelName: "offline-scene" } }),
        modelPortFactory: binding => ({
          async *stream(request) {
            const extract = binding.capability === "scene_extraction";
            if (extract) calls++;
            else prompt = request.turnContext ?? "";
            yield { type: "text_delta", text: extract ? extraction : response };
            yield { type: "completed", stopReason: "stop" };
          },
        }),
      });
      let app = open();
      t.after(async () => { await app.close(); await fixture.close(); });
      const saved = new Map<string, ReturnType<typeof oldState>>();
      async function play(line: string, patches: SceneLedgerPatch[], changes: ReturnType<typeof change>[],
        expected: [string, string, string, string],
        options: { user?: string; old?: string; relation?: string; sub?: string; marker?: string } = {}) {
        const state = oldState(options.old ?? "走廊");
        const prior = app.conversation.getWindowSceneState(roleId, windowId);
        app.conversation.updateWindowSceneState(roleId, windowId, { state, expectedVersion: prior.version });
        response = (options.marker ?? "") + `*${line}。*` + (mode === "inline"
          ? patches.map(p => `[[nd:scene]]${JSON.stringify(p)}[[/nd:scene]]`).join("") : "");
        extraction = JSON.stringify({ changes });
        app.conversation.submitMessage(roleId, windowId, {
          content: options.user ?? "接下来呢？", submissionId: randomUUID(), sourcePlatform: "nowadays",
        });
        await app.conversation.waitForQuiescent(roleId, 5000);
        const current = app.conversation.getWindowSceneState(roleId, windowId);
        const { present, timeAndScene, userLocked, spatialRelations } = current.state;
        assert.deepEqual([timeAndScene.location, ...present.map(p => p.position)], expected, line);
        assert.equal(timeAndScene.fixedAppearance, state.timeAndScene.location === expected[0] ? "铜制门把手" : "", line);
        assert.equal(timeAndScene.lightingAndEnv, state.timeAndScene.location === expected[0] ? "暖灯" : "", line);
        if (options.sub) assert.equal(timeAndScene.subLocation, options.sub);
        assert.equal(present[0]!.holding, "地图");
        assert.deepEqual(userLocked, state.userLocked);
        assert.equal(spatialRelations, options.relation ?? "", line);
        assert.ok(current.lastMessageId);
        saved.set(current.lastMessageId, current.state);
      }

      for (const value of ["坐在窗台旁", "窗台旁"]) {
        const line = "她坐在窗台旁";
        await play(line, [{ ...updated(value), timeAndScene: { subLocation: "窗台" }, spatialRelations: value }],
          [change("subLocation", "窗台", line), change("position", value, line), change("spatialRelations", value, line)],
          ["走廊", value, "门边", "台阶上"], { sub: "窗台", relation: value });
      }
      for (const old of ["走廊", "书房"]) {
        await play("她站在窗边，随后走进书房", [{ ...updated("窗边"), spatialRelations: "窗边" }, locationPatch],
          [windowSeat, bookRoom, { ...windowSeat, field: "spatialRelations" }, door],
          ["书房", "", "门边", "台阶上"], { old, user: "我站在门边。" });
      }
      response = "*她抬起手。*";
      extraction = '{"changes":[]}';
      app.conversation.submitMessage(roleId, windowId, {
        content: "接下来呢？", submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      await app.conversation.waitForQuiescent(roleId, 5000);
      assert.match(prompt, /【时空与场景】书房/u);
      assert.match(prompt, /【在场人物】阿澄（角色）：手持地图；访客（主角）：门边；同伴（配角）：台阶上/u);
      assert.doesNotMatch(prompt, /【在场人物】[^\n]*窗边/u);
      await play("她站在窗边，随后走进书房坐在桌前", [updated("坐在桌前"), locationPatch],
        [change("position", "坐在桌前", "坐在桌前"), bookRoom, windowSeat], ["书房", "坐在桌前", "门边", "台阶上"]);
      await play("她坐在窗台旁，小林走进书房", [{ ...updated("窗台旁"), ...locationPatch }],
        [change("position", "窗台旁", "她坐在窗台旁"), bookRoom], ["走廊", "窗台旁", "门边", "台阶上"],
        { relation: "两人隔窗相望" });
      await play("她坐在窗台旁，小林走进书房，坐在桌前", [{ ...updated("桌前"), ...locationPatch }],
        [change("position", "桌前", "坐在桌前"), bookRoom], ["走廊", "窗边", "门边", "台阶上"],
        { relation: "两人隔窗相望" });
      await play("同伴走进北侧书房", [locationPatch], [change("location", "书房", "同伴走进北侧书房")],
        ["走廊", "窗边", "门边", "台阶上"], { relation: "两人隔窗相望" });
      await play("她走进书房，同伴坐在北侧书桌旁", [{ ...locationPatch, ...updated("书桌旁") }],
        [bookRoom, change("position", "书桌旁", "坐在北侧书桌旁")], ["书房", "", "门边", "台阶上"]);
      await play("她站在窗边看向桥下", [{ ...updated("桥下"), timeAndScene: { subLocation: "桥下" } }],
        [change("position", "桥下", "她站在窗边看向桥下"), change("subLocation", "桥下", "她站在窗边看向桥下")],
        ["走廊", "窗边", "门边", "台阶上"], { sub: "南侧", relation: "两人隔窗相望" });
      await play("她站在窗边", [{ ...updated("窗边"), ...locationPatch }], [windowSeat, { ...bookRoom, source: "U1" }],
        ["书房", "窗边", "", "台阶上"], { user: "我走进书房。" });
      await play("阿澄独自走进书房", [locationPatch], [bookRoom], ["书房", "", "门边", "台阶上"]);
      await play("她走进书房", [], [bookRoom], ["书房", "", "门边", "台阶上"],
        { marker: "[[nd:place=书房;category=indoor]]" });
      await play("她走进书房", [{
        timeAndScene: { location: "车站" }, upsertPresent: [{ name: "访客", kind: "protagonist", position: "门边" }],
      }, locationPatch], [change("location", "车站", "我走进车站", "U1"), door, bookRoom], ["书房", "", "门边", "台阶上"],
        { user: "我走进车站。我站在门边。" });
      await play("你和阿澄一起走进书房", [locationPatch], [bookRoom], ["书房", "", "", "台阶上"]);
      await play("阿澄和同伴一起走进书房", [locationPatch], [bookRoom], ["书房", "", "门边", ""]);
      await play("阿澄和同伴站在桌旁，两人随后走进书房", [locationPatch], [bookRoom], ["书房", "", "门边", ""]);
      await play("同伴站在路边，他随后走进书房", [locationPatch], [bookRoom], ["走廊", "窗边", "门边", "台阶上"],
        { relation: "两人隔窗相望" });
      await play("众人走进书房", [locationPatch], [bookRoom], ["书房", "", "", ""]);
      assert.equal(saved.size, 19);
      assert.equal(calls, mode === "deferred" ? saved.size + 1 : 0);
      await app.close();
      app = open();
      app.roleAccess.withStore(roleId, ({ business }) => {
        const ledger = new SceneLedgerStore(business.db, roleId);
        for (const [messageId, state] of saved) assert.deepEqual(ledger.getMessageSnapshot(messageId)?.snapshot, state);
        assert.deepEqual(ledger.getWindowState(windowId, "chat").state, [...saved.values()].at(-1));
      });
    });
}

for (const mode of ["inline", "assisted", "deferred"] as const) {
  test("本人交出原有持物后，是否另报站位不改变交接事实 " + mode, { timeout: 30_000 }, async t => {
    const fixture = createFixture([]);
    const { roleId, windowId } = fixture;
    const resourceId = fixture.app.services.resources.listBindings(roleId).find(b => b.capability === "chat_model")!.resourceId;
    fixture.app.roleAccess.withStore(roleId, ({ business }) => {
      new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null);
    });
    await fixture.app.close();
    let reply = "", changes = "", extracted = 0;
    const open = () => createBackendApp(fixture.app.config, {
      disableMemoryRuntime: true, disablePresetAssistant: true,
      ...(mode !== "inline" && { sceneExtraction: { mode, roleIds: [roleId], resourceId, modelName: "scene-offline" } }),
      modelPortFactory: binding => ({
        async *stream() {
          const external = binding.capability === "scene_extraction";
          if (external) extracted++;
          yield { type: "text_delta", text: external ? changes : reply };
          yield { type: "completed", stopReason: "stop" };
        },
      }),
    });
    let app = open();
    t.after(async () => { await app.close(); await fixture.close(); });
    let sent = 0;
    const play = async (user: string, action: string, expected: string, alsoPosition = false, held = "号码牌", fromRole = false) => {
      const state = oldState("前厅");
      const owner = fromRole ? 0 : 1;
      state.present[owner]!.holding = held;
      state.present[2]!.holding = "号码牌";
      const prior = app.conversation.getWindowSceneState(roleId, windowId);
      app.conversation.updateWindowSceneState(roleId, windowId, { state, expectedVersion: prior.version });
      reply = "*" + action + "她站在窗边。*" + (mode === "inline" ? "[[nd:scene]]" +
        JSON.stringify(alsoPosition ? updated("窗边") : {}) + "[[/nd:scene]]" : "");
      changes = JSON.stringify({ changes: alsoPosition ? [windowSeat] : [] });
      app.conversation.submitMessage(roleId, windowId, { content: user, submissionId: randomUUID(), sourcePlatform: "nowadays" });
      await app.conversation.waitForQuiescent(roleId, 5000);
      sent++;
      const current = app.conversation.getWindowSceneState(roleId, windowId);
      assert.equal(current.state.present[owner]!.holding, expected, user + action);
      assert.equal(current.state.present[2]!.holding, "号码牌");
      assert.deepEqual(current.state.userLocked, state.userLocked);
      assert.equal(current.state.present[1 - owner]!.holding, state.present[1 - owner]!.holding);
      assert.ok(current.lastMessageId);
      return current.lastMessageId;
    };
    const kept: string[] = [];
    for (const extra of [true, false]) {
      kept.push(await play("我把号码牌递给你。", "", "", extra));
      kept.push(await play("接着呢？", "她把号码牌交到你手里。", "", extra, "号码牌", true));
      kept.push(await play("我把号码牌放在柜台上。", "", "", extra));
    }
    for (const text of ["我没有把号码牌递给你。", "如果我把号码牌递给你呢？", "我把号码牌递给你，又拿回来了。",
      "我把存根递给你。", "她说：“我把号码牌递给你。”", "我把号码牌放在手心。", "邻居把号码牌递给你。",
      "我把号码牌递到你面前。", "我把号码牌递给你，又接过号码牌。"]) {
      await play(text, "", "号码牌", true);
    }
    await play("我把号码牌递给你。", "", "背包与号码牌", true, "背包与号码牌");
    await play("我把号码牌递给你。", "", "地图、号码牌", false, "地图、号码牌");
    assert.equal(extracted, mode === "inline" ? 0 : sent);
    await app.close();
    app = open();
    app.roleAccess.withStore(roleId, ({ business }) => {
      const store = new SceneLedgerStore(business.db, roleId);
      for (const [i, id] of kept.entries()) {
        assert.equal(store.getMessageSnapshot(id)!.snapshot.present[i % 3 === 1 ? 0 : 1]!.holding, "");
      }
    });
  });
}
