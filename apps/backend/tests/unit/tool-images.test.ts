import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import sharp from "sharp";
import { isRoleRuntimePath, rolePaths } from "../../src/infra/backend-paths.js";
import { collectToolImages, MAX_TOOL_IMAGE_BYTES, readToolImage, TOOL_IMAGE_TTL_MS } from "../../src/infra/tool-image-files.js";
import { captureToolImages, MAX_TOOL_IMAGES, prepareToolOutcome } from "../../src/application/conversation/tool-image-receipt.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-tool-img-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const paths = rolePaths(root, randomUUID());
  fs.mkdirSync(paths.roleDir, { recursive: true });
  return paths;
}
const picture = () => sharp({ create: { width: 4, height: 3, channels: 3, background: "blue" } });
const image = (data: Buffer, mimeType = "image/png") => ({ type: "image", data: data.toString("base64"), mimeType });

test("受管工具只保留校验过的 PNG、JPEG、WebP 和脱敏摘要，不复写原始回执或错误镜像", async t => {
  const paths = fixture(t);
  const png = image(await picture().png().toBuffer());
  const content = [png, image(await picture().jpeg().toBuffer(), "image/jpeg"),
    image(await picture().webp().toBuffer(), "image/webp"),
    { type: "text", text: "样例 " + png.data + "\nAuthorization: Bearer sensitive-value" }];
  const rawResponse = { content, structuredContent: { data: png.data } };
  const outcome = await prepareToolOutcome(paths, { status: "success", rawResponse, adaptedResult: png.data, error: rawResponse });
  assert.equal(outcome.rawResponse, undefined);
  assert.doesNotMatch(JSON.stringify(outcome), /iVBORw0KGgo|sensitive-value/);
  const receipt = await captureToolImages(paths, content);
  assert.ok(receipt);
  assert.deepEqual(receipt.images.map(r => r.mediaType), ["image/png", "image/jpeg", "image/webp"]);
  assert.equal(readToolImage(paths, receipt.images[0]!).toString("base64"), png.data);
  const failure = await prepareToolOutcome(paths, { status: "failed", diagnosticCode: "MCP_TOOL_ERROR", adaptedResult: rawResponse });
  assert.equal(failure.status, "failed");
  assert.equal(failure.diagnosticCode, "MCP_TOOL_ERROR");
  assert.doesNotMatch(JSON.stringify(failure), /iVBORw0KGgo|sensitive-value/);
  assert.match(JSON.stringify(failure), /未提供/);
  const text = { status: "success" as const, rawResponse: { content: [{ type: "text", text: "hello" }] } };
  assert.equal(await prepareToolOutcome(paths, text), text);
});

test("伪造 MIME、非规范 Base64、损坏像素和超限图片都不能落盘，数量和累计体积分别受限", async t => {
  const paths = fixture(t);
  const png = await picture().png().toBuffer();
  const corrupt = Buffer.from(png);
  corrupt[corrupt.indexOf("IDAT") + 5] = 0;
  const invalid = [image(png, "image/jpeg"), { ...image(png), data: image(png).data + "!!!!" },
    image(corrupt), image(Buffer.concat([png, Buffer.alloc(MAX_TOOL_IMAGE_BYTES)]))];
  const refused = await captureToolImages(paths, invalid);
  assert.equal(refused?.images.length, 0);
  assert.equal(fs.existsSync(paths.toolImagesDir), false);
  const tooMany = await captureToolImages(paths, Array(MAX_TOOL_IMAGES + 2).fill(image(png)));
  assert.equal(tooMany?.images.length, MAX_TOOL_IMAGES);
  assert.match(tooMany!.summary, /2 张/);
  const large = image(Buffer.concat([png, Buffer.alloc(MAX_TOOL_IMAGE_BYTES - png.length)]));
  const limited = await captureToolImages(paths, [large, large, image(png)]);
  assert.equal(limited?.images.length, 2);
  assert.match(limited!.summary, /1 张/);
});

test("拒绝越界、硬链接、目录联接和跨角色读取，回收不跟随链接也不删除无关文件", async t => {
  const paths = fixture(t), other = fixture(t);
  const block = image(await picture().png().toBuffer());
  const receipt = await captureToolImages(paths, [block]);
  const ref = receipt!.images[0]!;
  const file = path.join(paths.toolImagesDir, ref.id + ".img");
  assert.throws(() => readToolImage(paths, { ...ref, id: "../" + ref.id }), /UNSAFE/);
  assert.throws(() => readToolImage(other, ref));
  fs.mkdirSync(other.toolImagesDir);
  const linked = path.join(other.toolImagesDir, ref.id + ".img");
  fs.linkSync(file, linked);
  assert.throws(() => readToolImage(paths, ref), /UNSAFE/);
  const future = Date.now() + TOOL_IMAGE_TTL_MS + 1000;
  assert.equal(collectToolImages(paths, future), 0);
  fs.unlinkSync(linked);
  fs.rmdirSync(other.toolImagesDir);
  fs.symlinkSync(paths.toolImagesDir, other.toolImagesDir, "junction");
  assert.throws(() => readToolImage(other, ref), /UNSAFE/);
  assert.equal((await captureToolImages(other, [block]))?.images.length, 0);
  assert.equal(collectToolImages(other, future), 0);
  assert.equal(fs.readdirSync(paths.toolImagesDir).length, 1);
  fs.writeFileSync(path.join(paths.toolImagesDir, "unrelated.txt"), "keep");
  fs.writeFileSync(file, Buffer.alloc(ref.byteSize));
  assert.throws(() => readToolImage(paths, ref), /CHANGED/);
  fs.utimesSync(file, 1, 1);
  assert.throws(() => readToolImage(paths, ref), /UNAVAILABLE/);
  assert.equal(collectToolImages(paths), 1);
  assert.deepEqual(fs.readdirSync(paths.toolImagesDir), ["unrelated.txt"]);
  assert.ok(isRoleRuntimePath("Browser/session"));
  assert.ok(isRoleRuntimePath("TOOL-IMAGES\\data"));
  assert.ok(!isRoleRuntimePath("workspace/browser/notes.md"));
});
