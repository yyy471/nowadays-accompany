// 显式指定已安装调试包和测试包的离线 AVD。所有手机请求只经 adb reverse 到本地隔离实例。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createFixture, ScriptedChatModel } from "../../tests/fixtures/conversation-fixture.ts";
import { answer } from "../../tests/fixtures/paired-chat.ts";
import { createRoomFixture } from "../../tests/fixtures/room-fixture.ts";
import { loopbackHost } from "../../tests/fixtures/mobile-host.ts";
import { OfflineLive, offlineVoiceSettings } from "../../tests/fixtures/mobile-live.ts";

const [serial, name, ...selected] = process.argv.slice(2);
const cases = ["chat", "sync", "events", "group", "media", "voice", "rotation"];
const modes = selected.length ? selected : cases;
if (!/^emulator-\d+$/.test(serial) || !name || !modes.every(mode => cases.includes(mode))) {
  throw new Error("用法 node --import tsx scripts/verify/mobile-android.mjs emulator-端口 AVD名称 [chat sync events group media voice rotation]");
}
async function adb(...args) {
  const { stdout } = await promisify(execFile)(process.env.COMPANION_ADB || "adb", ["-s", serial, ...args],
    { timeout: 95_000, windowsHide: true });
  return stdout.trim();
}

async function runTest(mode, uri) {
  const flags = mode === "sync" ? ["sync", "chat"] : [mode];
  const options = flags.map(flag => "-e run" + flag[0].toUpperCase() + flag.slice(1) + " true").join(" ");
  // 一次性测试串通过标准输入交给指定模拟器。测试输出和外层错误均不回显它。
  if (!/^nowadays:\/\/pair\?[A-Za-z0-9_&=.-]+$/.test(uri)) throw new Error("INVALID_TEST_INVITE");
  const command = "am instrument -w -r -e class app.nowadays.companion.PhoneLoopbackTest " +
    options + " -e pairUri '" + uri + "' app.nowadays.companion.test/androidx.test.runner.AndroidJUnitRunner\n";
  await new Promise((resolve, reject) => {
    const child = execFile(process.env.COMPANION_ADB || "adb", ["-s", serial, "shell", "sh"],
      { timeout: 95_000, windowsHide: true }, (error, stdout) => {
        if (error || !stdout.includes("OK (1 test)") || stdout.includes("FAILURES")) {
          const frames = stdout.match(/at app\.nowadays\.companion\.[\w.$]+\([\w.]+\.kt:\d+\)/g)?.slice(0, 4);
          reject(new Error("ANDROID_CHECK_FAILED " + mode + " " + (frames ?? []).join(" ")));
        } else resolve();
      });
    child.stdin.on("error", () => reject(new Error("ANDROID_TEST_INPUT_FAILED")));
    child.stdin.end(command);
  });
}

async function exercise(mode) {
  const voice = mode === "voice" ? new OfflineLive() : undefined;
  const media = mode === "media", group = mode === "group";
  const fixture = group ? createRoomFixture(new ScriptedChatModel([answer("听见了。")])) :
    createFixture(media ? [answer("看到了。"), answer("确实很美。")] : [answer("已收到你的消息。")]);
  let attempts = 0, applied = 0, cancelled = 0, sessions = 0, invitation;
  const rotation = "/mobile/v1/devices/self/rotation";
  async function interrupt(packet, dispatch) {
    if (packet.path === rotation) {
      invitation = undefined;
      attempts++;
      if (attempts === 3) throw new Error("TEST_BEFORE_WRITE");
      const result = await dispatch();
      applied++;
      if (attempts === 2) throw new Error("TEST_REPLY_LOST");
      return result;
    }
    const result = await dispatch();
    if (packet.path === "/mobile/v1/session") sessions++;
    if (packet.path === rotation + "/resolve") cancelled++;
    if (packet.path === "/mobile/v1/session" && attempts < 3) {
      invitation ??= host.mobile.issueRotation(result.deviceId).uri;
      return { ...result, testRotation: invitation };
    }
    return result;
  }
  const host = await loopbackHost(fixture, Date.now, voice, mode === "rotation" ? interrupt : undefined);
  let timer, active = false;
  const tcp = "tcp:" + host.port;
  try {
    if (voice) host.mobile.calls.settings.configure(offlineVoiceSettings);
    const roomId = group && fixture.app.services.rooms.create("城市夜跑群", [fixture.roleId, fixture.secondId],
      null, "isolated", { channel: "phone" }).roomId;
    assert.ok((await host.open()).running);
    const { uri } = group ? host.mobile.issue([], false, false,
      [{ roomId, canSend: true, canContinue: true, canNominate: true }]) :
      host.mobile.issue([fixture.roleId], false, true, [], { allowImages: media, allowCalls: !!voice });
    await adb("reverse", "--no-rebind", tcp, tcp);
    active = true;
    timer = setInterval(() => {
      const pending = host.mobile.status().pending;
      if (pending) host.mobile.decide(pending.requestId, true);
    }, 200);
    await runTest(mode, uri);
    assert.ok(!host.mobile.status().device);
    const count = fixture.model.requests.length;
    const rows = group ? fixture.app.services.rooms.mobileStore(roomId).db.prepare(
      "SELECT COUNT(*) AS total FROM group_turns WHERE json_extract(data,'$.channel')='phone' GROUP BY json_extract(data,'$.kind')"
    ).all() : fixture.app.roleAccess.withStore(fixture.roleId, ({ business }) => business.db.prepare(
      "SELECT COUNT(*) AS total FROM messages WHERE channel='phone' AND window_id=? GROUP BY sender,status"
    ).all(fixture.windowId));
    const expected = voice || mode === "rotation" ? 0 : media ? 2 : 1;
    assert.equal(count, expected);
    assert.equal(rows.length, expected ? 2 : 0);
    assert.ok(rows.every(row => row.total === expected));
    if (media) {
      const stats = fixture.app.roleAccess.withStore(fixture.roleId, ({ business }) => business.db.prepare(
        "SELECT COUNT(attachment_id) AS images, COUNT(reply_message_id) AS quotes FROM mobile_submissions"
      ).get());
      assert.equal(stats.images, 1);
      assert.equal(stats.quotes, 1);
    }
    if (voice) {
      assert.deepEqual([voice.created, voice.attached, voice.closes, voice.disposed], [1, 1, 1, 1]);
      assert.deepEqual(host.mobile.calls.notes().notes.map(note => note.segments.length), [2]);
    }
    // 首次登录与重建各一次。每轮取码、恢复各一次，已经验证成功的会话不能被重复获取。
    if (mode === "rotation") assert.deepEqual([attempts, applied, cancelled, sessions], [3, 2, 1, 8]);
    console.log("[android]", mode, "PASS", { textModelCalls: count, phoneRows: rows.length });
  } finally {
    clearInterval(timer);
    try { if (active) await adb("reverse", "--remove", tcp); }
    finally { await host.close(); }
  }
}

for (const mode of modes) {
  if ((await adb("emu", "avd", "name")).split(/\r?\n/)[0]?.trim() !== name ||
      await adb("shell", "settings", "get", "global", "airplane_mode_on") !== "1" ||
      await adb("shell", "settings", "get", "global", "wifi_on") !== "0" ||
      !/^\s*Active default network:\s*none\s*$/im.test(await adb("shell", "dumpsys", "connectivity"))) {
    throw new Error("REQUIRE_NAMED_OFFLINE_EMULATOR");
  }
  await exercise(mode);
}
