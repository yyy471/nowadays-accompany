import { inflateRawSync } from "node:zlib";
import { posix } from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { AppError } from "../domain/errors.js";

const maxBytes = 48 * 1024 * 1024;
const invalid = () => new AppError(400, "NOVEL_FILE_INVALID", "文档无法读取。请使用完整的 TXT、Markdown 或未加密 EPUB。");

function decode(bytes: Buffer) {
  const unicode = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" :
    bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
  try { return { encoding: unicode, text: new TextDecoder(unicode, { fatal: true }).decode(bytes) }; }
  catch {
    return { encoding: "gb18030", text: new TextDecoder("gb18030", { fatal: true }).decode(bytes) };
  }
}

/** 仅按 EPUB 书脊在内存读取正文，绝不解包到目录、不加载图片与外链。不支持分卷或加密。 */
function epub(bytes: Buffer) {
  let tail = bytes.length - 22;
  const floor = Math.max(0, tail - 65535);
  while (tail >= floor && bytes.readUInt32LE(tail) !== 0x06054b50) tail--;
  if (tail < floor || bytes.readUInt32LE(tail + 4)) throw invalid();
  const count = bytes.readUInt16LE(tail + 10);
  let offset = bytes.readUInt32LE(tail + 16);
  const files = new Map<string, { start: number; length: number; size: number; kind: number }>();
  for (let n = 0; n < count; n++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50 || bytes.readUInt16LE(offset + 8) & 1) throw invalid();
    const len = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString("utf8", offset + 46, offset + 46 + len);
    const local = bytes.readUInt32LE(offset + 42);
    if (bytes.readUInt32LE(local) !== 0x04034b50 || files.has(name)) throw invalid();
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    files.set(name, { start, length: bytes.readUInt32LE(offset + 20), size: bytes.readUInt32LE(offset + 24),
      kind: bytes.readUInt16LE(offset + 10) });
    offset += 46 + len + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  let remaining = maxBytes;
  function read(name: string) {
    const row = files.get(name);
    if (!row || !row.size || row.size > Math.min(remaining, 8 * 1024 * 1024) ||
        row.start + row.length > tail || ![0, 8].includes(row.kind)) throw invalid();
    remaining -= row.size;
    const packed = bytes.subarray(row.start, row.start + row.length);
    const result = row.kind === 8 ? inflateRawSync(packed, { maxOutputLength: row.size }) : packed;
    if (result.length !== row.size) throw invalid();
    return new TextDecoder("utf-8", { fatal: true }).decode(result);
  }
  const attr = (tag: string, key: string) => new RegExp("\\s" + key + "\\s*=\\s*['\"]([^'\"]+)['\"]", "i").exec(tag)?.[1];
  const entry = attr(read("META-INF/container.xml").match(/<rootfile\b[^>]*>/iu)?.[0] ?? "", "full-path");
  if (!entry) throw invalid();
  const manifest = read(entry);
  const paths = new Map<string, string>();
  for (const [tag] of manifest.matchAll(/<item\b[^>]*>/giu)) {
    const id = attr(tag, "id"), ref = attr(tag, "href");
    if (id && ref && /html/i.test(attr(tag, "media-type") ?? "")) {
      paths.set(id, posix.join(posix.dirname(entry), decodeURIComponent(ref.split("#")[0]!)));
    }
  }
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const [tag] of manifest.matchAll(/<itemref\b[^>]*>/giu)) {
    const name = paths.get(attr(tag, "idref") ?? "");
    if (!name || seen.has(name) || attr(tag, "linear") === "no") continue;
    seen.add(name);
    const stack: (DefaultTreeAdapterTypes.Node | null)[] = [parse(read(name))];
    while (stack.length) {
      const node = stack.pop();
      if (!node) { parts.push("\n"); continue; }
      if ("value" in node && node.nodeName === "#text") { parts.push(node.value); continue; }
      if (!("childNodes" in node) || /^(head|script|style|nav|svg|template|iframe|noscript)$/i.test(node.nodeName)) continue;
      if (/^(p|section|div|article|li|br|h[1-6])$/i.test(node.nodeName)) { parts.push("\n"); stack.push(null); }
      for (let i = node.childNodes.length - 1; i >= 0; --i) stack.push(node.childNodes[i]!);
    }
    parts.push("\n\n");
  }
  return parts.join("");
}

export function readNovelFile(file: { fileName: string; data: Buffer }) {
  if (!file.data.length || file.data.length > maxBytes || !/\.(txt|md|epub)$/iu.test(file.fileName)) throw invalid();
  try {
    const result = /\.epub$/iu.test(file.fileName) ? { text: epub(file.data), encoding: "epub" } : decode(file.data);
    if (!result.text.trim() || result.text.includes("\0") || result.text.length > 24_000_000) throw invalid();
    const title = file.fileName.split(/[\\/]/u).at(-1)!.replace(/\.[^.]+$/u, "").trim().slice(0, 100);
    return { ...result, title: title || "未命名作品" };
  } catch { throw invalid(); }
}
