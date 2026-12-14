import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { resolveCredential } from "../../src/model/credentials.js";
import { extractPdfPages, readAttachmentSlice } from "../../src/application/conversation/attachment-reader.js";

test("文件引用只接受根内单链接的普通凭据，拦截目录联接及内部文件", t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "credential-boundary-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "app");
  for (const dir of ["runtime", "secrets", "keys"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, "keys", "ok"), "ok\n");
  fs.writeFileSync(path.join(root, "runtime", "session.token"), "private");
  fs.writeFileSync(path.join(root, "secrets", "master.key"), "private");
  fs.writeFileSync(path.join(temp, "other"), "private");
  fs.symlinkSync(temp, path.join(root, "outside"), "junction");
  fs.symlinkSync(path.join(root, "secrets"), path.join(root, "alias"), "junction");
  fs.linkSync(path.join(temp, "other"), path.join(root, "link"));
  assert.equal(resolveCredential(root, "file:keys/ok"), "ok");
  for (const file of ["../other", "outside/other", "runtime/session.token", "secrets/master.key", "alias/master.key", "link"]) {
    assert.throws(() => resolveCredential(root, "file:" + file), { code: "MODEL_CREDENTIAL_UNAVAILABLE" });
  }
});

test("PDF 单流与累计限额在解析页和字体前生效，裸 deflate 同样受限", () => {
  const stream = (id: number, data: Buffer) => Buffer.concat([
    Buffer.from("\n" + id + " 0 obj\n<</Filter /FlateDecode>>\nstream\n"), data, Buffer.from("\nendstream\nendobj")]);
  const header = Buffer.from("%PDF-1.7");
  const big = Buffer.alloc(8 * 1024 * 1024 + 1);
  for (const zip of [zlib.deflateSync, zlib.deflateRawSync]) {
    assert.throws(() => extractPdfPages(Buffer.concat([header, stream(1, zip(big))])),
      { code: "PDF_DECOMPRESSION_LIMIT", message: /单流/ });
  }
  const medium = zlib.deflateSync(big.subarray(0, 7 * 1024 * 1024));
  assert.throws(() => extractPdfPages(Buffer.concat([header, ...[1,2,3,4,5].map(id => stream(id, medium))])),
    { code: "PDF_DECOMPRESSION_LIMIT", message: /累计/ });
});

test("超长表头既不占满后续页也不吞掉首行", () => {
  const record = { attachmentId: "c", fileName: "a.csv", mediaType: "text/csv", kind: "document" as const };
  for (const body of ["", "\n第一行\n第二行"]) {
    const data = Buffer.from("列".repeat(8100) + body);
    const first = readAttachmentSlice(data, record);
    assert.ok(first.nextOffset);
    assert.ok(first.content.length <= 8000);
    const second = readAttachmentSlice(data, record, { offset: first.nextOffset });
    assert.equal(second.truncated, false);
    assert.ok((first.content + second.content).includes("列".repeat(8100)));
    if (body) assert.match(second.content, /第一行\n2: 第二行/);
  }
});

for (const csv of [false, true]) test((csv ? "CSV" : "文本") + "按完整行定位，超长行可无损续读", () => {
  const record = { attachmentId: "a", fileName: csv ? "a.csv" : "a.txt", mediaType: "text/plain", kind: "document" as const };
  const long = "😀".repeat(5010);
  const data = Buffer.from((csv ? "表头\n" : "") + "第一\n" + long + "\n末行");
  const first = readAttachmentSlice(data, record);
  assert.equal(first.endLine ?? first.endRow, 1);
  assert.equal(first.truncated, true);
  const second = readAttachmentSlice(data, record, { startLine: 2 });
  assert.match(second.note!, /截断/);
  assert.ok(second.nextOffset);
  const third = readAttachmentSlice(data, record, { startLine: 2, offset: second.nextOffset });
  assert.equal(third.endLine ?? third.endRow, 3);
  assert.equal(second.content.split("2: ")[1]! + third.content.split("2: ")[1]!.split("\n")[0], long);
  assert.match(third.content, /末行/);
});
