import test from "node:test";
import assert from "node:assert/strict";
import type { PublishedOutputView } from "../../src/domain/execution-output.js";
import { PublishedSpeechStreamer, speechPhrases, type PublishedSpeechPorts, type SpeechFrame } from "../../src/tts/streaming-speech.js";
import { wholeSpeechCapabilities } from "../../src/tts/speech-capabilities.js";
import { UnifiedTtsClient } from "../../src/tts/unified-tts-client.js";
import { IndexTtsClient } from "../../src/tts/indextts-client.js";
import { cloudSpeechCapabilities } from "../../src/tts/cloud-speech.js";
import { deferred } from "../fixtures/conversation-fixture.js";

const target = { executionId: "e", outputEpoch: 4, segmentId: "s", generationId: 1 };
const frame = { data: Buffer.from("音频"), mediaType: "audio/wav", durationMs: 300 };
const text = "先听我说，雨还没停。等船靠岸，我们就走。";
function published(body = text): PublishedOutputView {
  return { executionId: "e", outputEpoch: 4, messageId: "m", windowId: "w", state: "open", channel: "scene",
    publishedText: body, publishedEnd: body.length, publishedOrdinal: 1, parserVersion: 1,
    units: [{ ...target, ordinal: 1, kind: "speech", startOffset: 0, endOffset: body.length, publicationEventId: 12,
      performance: { voiceEmotion: "担心", spriteAssetId: null, outfitId: null, homeAssetId: null } }] };
}
const streaming = { ...wholeSpeechCapabilities(true), streamingInput: true, streamingAudio: true };

function setup(overrides: Partial<PublishedSpeechPorts> = {}) {
  const phrases: string[] = [], events: string[] = [];
  const callbacks: ((audio: SpeechFrame) => void)[] = [];
  const streamer = new PublishedSpeechStreamer({
    capabilities: streaming, readPublished: () => published(),
    async synthesizeSegment(segmentId) { events.push("whole/" + segmentId); return frame; },
    openSession({ target, emotion, onAudio }) {
      const id = target.generationId;
      callbacks.push(onAudio);
      events.push("open/" + id + "/" + emotion);
      return {
        async appendPublishedText(text) { phrases.push(text); },
        async finish() { events.push("finish/" + id); onAudio(frame); },
        async cancel() { events.push("cancel/" + id); onAudio(frame); },
      };
    },
    enqueue(id) { events.push("audio/" + id); },
    clearBuffered(id) { events.push("clear/" + id); },
    onSkip(id, reason) { events.push(reason + "/" + id); },
    ...overrides,
  });
  return { streamer, events, phrases, callbacks };
}

test("能力以实际请求为准，整段 WAV 的网络传输不声明流式和时标", () => {
  const whole = { streamingInput: false, streamingAudio: false, cancellation: true, emotionControl: false, timingMarks: false };
  assert.deepEqual(new IndexTtsClient("offline").speechCapabilities, whole);
  assert.deepEqual(cloudSpeechCapabilities("tts-1"), whole);
  assert.deepEqual(cloudSpeechCapabilities("gpt-4o-mini-tts"), { ...whole, emotionControl: true });
  assert.deepEqual(new UnifiedTtsClient("offline").speechCapabilities, { ...whole, emotionControl: true });
});

test("首句自然短停顿，后续整句，保留小数、标点及含短叹词的原意", async () => {
  const { streamer, phrases, events, callbacks } = setup();
  await streamer.play(target);
  assert.deepEqual(phrases, ["先听我说，", "雨还没停。", "等船靠岸，我们就走。"]);
  assert.equal(phrases.join(""), text);
  assert.deepEqual(speechPhrases("嗯。3.14 吗？！接着说，一起听。"), ["嗯。3.14 吗？！", "接着说，一起听。"]);
  callbacks[0]!(frame);
  await streamer.play(target);
  assert.deepEqual(events, ["open/1/担心", "finish/1", "audio/1"]);
});

test("草稿、错代、无发布事件、失效事实或冒充正文的字段不能送入语音", async () => {
  const view = published();
  for (const source of [null, { ...view, outputEpoch: 3 }, { ...view, publishedEnd: 0 }, { ...view, publishedOrdinal: 0 },
    { ...view, units: [{ ...view.units[0]!, ordinal: NaN }] }, { cleanText: "草稿" } as unknown as PublishedOutputView,
    { ...view, units: [{ ...view.units[0]!, publicationEventId: 0 }] }, { ...view, units: [] }]) {
    const f = setup({ readPublished: () => source });
    await assert.rejects(f.streamer.play(target), /SPEECH_NOT_PUBLISHED/);
    assert.deepEqual(f.events, []);
  }
  const f = setup({ readPublished: () => ({ ...view, cleanText: "草稿" }) });
  const forged = { ...target, text: "草稿" };
  await f.streamer.play(forged);
  assert.equal(f.phrases.join(""), text);
});

test("播放动作及配角不抢原语音，显式跳句作废在途帧，换代不等取消回执", async () => {
  const pending = deferred<void>();
  const events: string[] = [];
  let source = published();
  let late!: (audio: SpeechFrame) => void;
  const f = setup({ readPublished: () => source, openSession({ signal, onAudio, target }) {
    const id = target.generationId;
    if (id === 1) late = onAudio;
    return {
      async appendPublishedText() { if (id === 1) { onAudio(frame); await pending.promise; } },
      async finish() { events.push("finish/" + id); onAudio(frame); },
      async cancel() { assert.ok(signal.aborted); events.push("cancel/" + id); onAudio(frame); await pending.promise; },
    };
  } });
  const first = f.streamer.play(target);
  assert.equal(f.streamer.audioStarted(1), true);
  source.units[0]!.kind = "narration";
  await f.streamer.play({ ...target, generationId: 2 });
  source = published();
  source.units[0]!.performance!.otherSpeaker = "晓枫";
  await f.streamer.play({ ...target, generationId: 3 });
  assert.deepEqual(f.events, ["audio/1"]);
  source = published();
  await f.streamer.play({ ...target, generationId: 4 });
  assert.deepEqual(events, ["cancel/1", "finish/4"]);
  assert.equal(f.streamer.audioStarted(1), false);
  late(frame);
  pending.resolve();
  await first;
  await f.streamer.cancel(1);
  assert.deepEqual(f.events, ["audio/1", "clear/1", "audio/4"]);
  await f.streamer.cancel();
  await f.streamer.cancel();
  assert.deepEqual(f.events, ["audio/1", "clear/1", "audio/4", "clear/4"]);
});

test("动作到来前只入队、尚未实际开始的语音作废，不能在动作期间迟到开声", async () => {
  const source = published();
  const f = setup({ readPublished: () => source });
  await f.streamer.play(target);
  source.units[0]!.kind = "narration";
  await f.streamer.play({ ...target, generationId: 2 });
  assert.equal(f.streamer.audioStarted(1), false);
  assert.equal(f.events.at(-1), "clear/1");
});

test("缺少输入流、输出流或取消能力时只合成原整段一次，迟到 Blob 不得入队", async () => {
  for (const field of ["streamingInput", "streamingAudio", "cancellation"]) {
    const f = setup({ capabilities: { ...streaming, [field]: false } });
    await f.streamer.play(target);
    assert.deepEqual(f.events, ["whole/s", "audio/1"]);
  }
  const pending = deferred<SpeechFrame>();
  let signal!: AbortSignal;
  const f = setup({ capabilities: wholeSpeechCapabilities(false), synthesizeSegment(_, s) { signal = s; return pending.promise; } });
  const started = f.streamer.play(target);
  await f.streamer.cancel();
  assert.ok(signal.aborted);
  pending.resolve(frame);
  await started;
  assert.deepEqual(f.events, ["clear/1"]);
});

test("短叹词、无帧、空帧、累计超长、幻觉与流失败均可观测，不整段重播", async () => {
  const short = setup({ readPublished: () => published("嗯……") });
  await short.streamer.play(target);
  assert.deepEqual(short.events, ["clear/1", "short_interjection/1"]);
  for (const [reason, frames] of [
    ["empty_audio", []], ["empty_audio", [{ ...frame, data: Buffer.alloc(0) }]],
    ["excessive_audio", [{ ...frame, durationMs: 25_000 }, { ...frame, durationMs: 25_000 }]],
    ["hallucination", [{ ...frame, hallucination: true }]], ["hallucination", [{ ...frame, spokenPrefix: "感谢观看！" }]],
    ["synthesis_failed", null],
  ] as const) {
    const f = setup({ openSession({ onAudio }) {
      return { async appendPublishedText() {}, async finish() {
        if (!frames) throw Error("OFFLINE_STREAM_ERROR");
        for (const item of frames) onAudio(item);
      }, async cancel() { onAudio(frame); } };
    } });
    await f.streamer.play(target);
    assert.deepEqual(f.events.slice(-2), ["clear/1", reason + "/1"]);
    assert.ok(!f.events.some(s => s.startsWith("whole/")));
  }
});
