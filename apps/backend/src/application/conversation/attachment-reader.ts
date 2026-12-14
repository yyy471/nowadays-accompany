import zlib from "node:zlib";
import { AppError } from "../../domain/errors.js";
import type { MessageAttachmentRecord } from "../../domain/message-attachment.js";
import type { MessageReferenceLocator } from "../../domain/message-reference.js";

const DEFAULT_TEXT_LINES = 80;
const MAX_TEXT_LINES = 120;
const DEFAULT_CSV_ROWS = 40;
const MAX_CSV_ROWS = 80;
const MAX_RETURNED_CHARS = 8000;
const MAX_SEARCH_HITS = 12;

export type DocumentReadFormat = "text" | "csv" | "pdf";

export interface DocumentSearchHit {
  locator: MessageReferenceLocator;
  label: string;
  excerpt: string;
}

export interface DocumentSearchResult {
  fileName: string;
  format: DocumentReadFormat;
  query: string;
  totalHits: number;
  hits: DocumentSearchHit[];
  scannedPages?: number[];
  note?: string;
}

export interface DocumentSliceResult {
  attachmentId: string;
  fileName: string;
  format: DocumentReadFormat;
  locator: MessageReferenceLocator;
  label: string;
  content: string;
  truncated: boolean;
  nextOffset?: number;
  totalPages?: number;
  page?: number;
  pageStatus?: "text" | "scanned_or_empty";
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  headers?: string[];
  totalRows?: number;
  startRow?: number;
  endRow?: number;
  note?: string;
}

function isPdfAttachment(record: Pick<MessageAttachmentRecord, "fileName" | "mediaType">): boolean {
  return (
    record.mediaType === "application/pdf" ||
    record.fileName.toLowerCase().endsWith(".pdf")
  );
}

function isCsvAttachment(record: Pick<MessageAttachmentRecord, "fileName" | "mediaType">): boolean {
  return (
    record.mediaType === "text/csv" ||
    record.fileName.toLowerCase().endsWith(".csv")
  );
}

function isTextAttachment(record: Pick<MessageAttachmentRecord, "fileName" | "mediaType">): boolean {
  if (record.mediaType.startsWith("text/")) return true;
  if (record.mediaType === "application/json") return true;
  return /\.(?:txt|md|markdown|csv|log|json|yaml|yml|xml)$/iu.test(record.fileName);
}

function decodeUtf8Text(data: Buffer, fileName: string): string {
  const sample = data.subarray(0, Math.min(data.length, 8192));
  if (sample.includes(0)) {
    throw new AppError(400, "ATTACHMENT_NOT_READABLE", "该附件不是可读的纯文本文档", {
      fileName,
    });
  }
  const text = data.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function clipReturnedText(text: string): { content: string; truncated: boolean } {
  if (text.length <= MAX_RETURNED_CHARS) {
    return { content: text, truncated: false };
  }
  return { content: text.slice(0, MAX_RETURNED_CHARS), truncated: true };
}

/** RFC 4180 CSV 解析：保留带引号字段内的逗号与换行，兼容 CRLF 与 UTF-8 BOM。 */
export function parseCsvTable(raw: string): { headers: string[]; rows: string[][] } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const parsed: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          cell += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(cell);
      parsed.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      parsed.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    parsed.push(row);
  }
  while (parsed.length > 0 && parsed.at(-1)!.every((item) => item === "")) {
    parsed.pop();
  }
  if (parsed.length === 0) {
    return { headers: [], rows: [] };
  }
  return { headers: parsed[0]!, rows: parsed.slice(1) };
}

export interface PdfExtractedPage {
  page: number;
  status: "text" | "scanned_or_empty";
  text: string;
}

/**
 * 纯 Node PDF 文本提取：支持未压缩与 FlateDecode 内容流、`BT..ET` 文本算子及
 * `/ToUnicode` CMap（含 UTF-16BE 中文），并识别仅含图像 XObject 的扫描页。
 */
export function extractPdfPages(data: Buffer): PdfExtractedPage[] {
  const header = data.subarray(0, 16).toString("latin1");
  if (!header.startsWith("%PDF-")) {
    throw new AppError(400, "ATTACHMENT_NOT_READABLE", "PDF 文件头无效，无法解析");
  }
  const source = data.toString("latin1");
  const objects = parsePdfObjects(data, source);
  // 字体映射和正文会访问同一对象。每份文档只解压、计费一次。
  let remaining = 32 * 1024 * 1024;
  for (const obj of objects.values()) {
    if (!obj.rawStream) continue;
    obj.rawStream = decompressPdfStream(obj.dict, obj.rawStream, remaining);
    if (obj.rawStream && /\/FlateDecode\b/u.test(obj.dict)) remaining -= obj.rawStream.length;
  }
  const toUnicodeMaps = parseAllToUnicodeMaps(objects);
  const orderedPageIds = resolveOrderedPageIds(objects);

  const pageIds =
    orderedPageIds.length > 0
      ? orderedPageIds
      : [...objects.entries()]
          .filter(([, obj]) => /\/Type\s*\/Page\b(?!s)/u.test(obj.dict))
          .sort((a, b) => a[0] - b[0])
          .map(([id]) => id);

  if (pageIds.length === 0) {
    throw new AppError(400, "ATTACHMENT_NOT_READABLE", "PDF 中未找到有效页面结构");
  }

  return pageIds.map((pageId, index) => {
    const obj = objects.get(pageId);
    if (!obj) {
      return { page: index + 1, status: "scanned_or_empty", text: "" };
    }
    const contentIds = extractContentStreamRefs(obj.dict);
    const pieces: string[] = [];
    let hasInlineOrStreamImage = false;
    for (const cid of contentIds) {
      const streamObj = objects.get(cid);
      if (!streamObj || streamObj.rawStream === null) continue;
      const decodedText = streamObj.rawStream.toString("latin1");
      if (/\/(?:Image|Im\d+)\b/u.test(decodedText) || /\bDo\b/u.test(decodedText)) {
        hasInlineOrStreamImage = true;
      }
      const extracted = extractTextFromContentStream(decodedText, toUnicodeMaps);
      if (extracted.trim().length > 0) {
        pieces.push(extracted.trim());
      }
    }
    if (!hasInlineOrStreamImage && hasImageXObjectReference(obj.dict, objects)) {
      hasInlineOrStreamImage = true;
    }
    const text = pieces.join("\n").trim();
    if (text.length === 0 || (hasInlineOrStreamImage && text.length < 3)) {
      return {
        page: index + 1,
        status: "scanned_or_empty",
        text: "",
      };
    }
    return { page: index + 1, status: "text", text };
  });
}

interface ParsedPdfObject {
  dict: string;
  rawStream: Buffer | null;
}

function parsePdfObjects(data: Buffer, source: string): Map<number, ParsedPdfObject> {
  const objects = new Map<number, ParsedPdfObject>();
  const objHeaderRe = /(?:^|[\r\n])\s*(\d+)\s+\d+\s+obj\b/gu;
  let match: RegExpExecArray | null;
  while ((match = objHeaderRe.exec(source)) !== null) {
    const objId = Number(match[1]);
    const bodyStart = match.index + match[0].length;
    const endObjIndex = source.indexOf("endobj", bodyStart);
    if (endObjIndex === -1) continue;
    const streamTokenIndex = source.indexOf("stream", bodyStart);
    if (streamTokenIndex !== -1 && streamTokenIndex < endObjIndex) {
      const dict = source.slice(bodyStart, streamTokenIndex);
      let streamStart = streamTokenIndex + "stream".length;
      if (source[streamStart] === "\r" && source[streamStart + 1] === "\n") {
        streamStart += 2;
      } else if (source[streamStart] === "\n" || source[streamStart] === "\r") {
        streamStart += 1;
      }
      const endStreamIndex = source.indexOf("endstream", streamStart);
      if (endStreamIndex !== -1 && endStreamIndex <= endObjIndex) {
        let streamEnd = endStreamIndex;
        if (source[streamEnd - 2] === "\r" && source[streamEnd - 1] === "\n") {
          streamEnd -= 2;
        } else if (source[streamEnd - 1] === "\n" || source[streamEnd - 1] === "\r") {
          streamEnd -= 1;
        }
        const rawStream =
          streamEnd >= streamStart ? data.subarray(streamStart, streamEnd) : Buffer.alloc(0);
        objects.set(objId, { dict, rawStream });
        objHeaderRe.lastIndex = endObjIndex + "endobj".length;
        continue;
      }
    }
    objects.set(objId, { dict: source.slice(bodyStart, endObjIndex), rawStream: null });
    objHeaderRe.lastIndex = endObjIndex + "endobj".length;
  }
  return objects;
}

function decompressPdfStream(dict: string, raw: Buffer, remaining: number): Buffer | null {
  if (/\/FlateDecode\b/u.test(dict)) {
    const perStream = 8 * 1024 * 1024;
    const maxOutputLength = Math.max(1, Math.min(remaining, perStream));
    const overflow = () => new AppError(413, "PDF_DECOMPRESSION_LIMIT",
      remaining < perStream ? "PDF 累计解压体积超过 32 MiB" : "PDF 单流解压体积超过 8 MiB");
    for (const inflate of [zlib.inflateSync, zlib.inflateRawSync]) {
      try {
        const decoded = inflate(raw, { maxOutputLength });
        if (decoded.length > remaining) throw overflow();
        return decoded;
      } catch (error) {
        // 超限必须立刻中止，不能再尝试裸 deflate 或误报为扫描页。
        if (error instanceof AppError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw overflow();
      }
    }
    return null;
  }
  if (/\/Filter\b/u.test(dict)) {
    return null;
  }
  return raw;
}

function resolveOrderedPageIds(objects: Map<number, ParsedPdfObject>): number[] {
  let rootPagesId: number | null = null;
  for (const [, obj] of objects) {
    const pagesMatch = obj.dict.match(/\/Type\s*\/Catalog[\s\S]*?\/Pages\s+(\d+)\s+\d+\s+R/u);
    if (pagesMatch) {
      rootPagesId = Number(pagesMatch[1]);
      break;
    }
  }
  if (rootPagesId === null) {
    for (const [id, obj] of objects) {
      if (/\/Type\s*\/Pages\b/u.test(obj.dict) && !/\/Parent\b/u.test(obj.dict)) {
        rootPagesId = id;
        break;
      }
    }
  }
  if (rootPagesId === null) return [];

  const visited = new Set<number>();
  const result: number[] = [];
  const visit = (id: number): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const obj = objects.get(id);
    if (!obj) return;
    if (/\/Type\s*\/Pages\b/u.test(obj.dict)) {
      const kidsMatch = obj.dict.match(/\/Kids\s*\[([\s\S]*?)\]/u);
      if (!kidsMatch) return;
      for (const ref of kidsMatch[1]!.matchAll(/(\d+)\s+\d+\s+R/gu)) {
        visit(Number(ref[1]));
      }
      return;
    }
    if (/\/Type\s*\/Page\b(?!s)/u.test(obj.dict)) {
      result.push(id);
    }
  };
  visit(rootPagesId);
  return result;
}

function extractContentStreamRefs(dict: string): number[] {
  const arrayMatch = dict.match(/\/Contents\s*\[([\s\S]*?)\]/u);
  if (arrayMatch) {
    return [...arrayMatch[1]!.matchAll(/(\d+)\s+\d+\s+R/gu)].map((m) => Number(m[1]));
  }
  const singleMatch = dict.match(/\/Contents\s+(\d+)\s+\d+\s+R/u);
  return singleMatch ? [Number(singleMatch[1])] : [];
}

function hasImageXObjectReference(dict: string, objects: Map<number, ParsedPdfObject>): boolean {
  const resourcesRef = dict.match(/\/Resources\s+(\d+)\s+\d+\s+R/u);
  const resourceText = resourcesRef ? (objects.get(Number(resourcesRef[1]))?.dict ?? "") : dict;
  if (/\/Subtype\s*\/Image\b/u.test(resourceText)) return true;
  for (const ref of resourceText.matchAll(/(\d+)\s+\d+\s+R/gu)) {
    const target = objects.get(Number(ref[1]));
    if (target && /\/Subtype\s*\/Image\b/u.test(target.dict)) return true;
  }
  return false;
}

function parseAllToUnicodeMaps(objects: Map<number, ParsedPdfObject>): Map<string, string> {
  const combined = new Map<string, string>();
  for (const [, obj] of objects) {
    if (obj.rawStream === null) continue;
    const text = obj.rawStream.toString("latin1");
    if (!text.includes("begincmap") && !text.includes("beginbfchar") && !text.includes("beginbfrange")) {
      continue;
    }
    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/gu)) {
      for (const entry of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/gu)) {
        combined.set(entry[1]!.toUpperCase(), decodeHexUtf16(entry[2]!));
      }
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/gu)) {
      for (const entry of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/gu)) {
        const start = Number.parseInt(entry[1]!, 16);
        const end = Number.parseInt(entry[2]!, 16);
        let dst = Number.parseInt(entry[3]!, 16);
        const width = entry[1]!.length;
        for (let code = start; code <= end && code - start <= 512; code += 1) {
          combined.set(code.toString(16).toUpperCase().padStart(width, "0"), String.fromCodePoint(dst));
          dst += 1;
        }
      }
    }
  }
  return combined;
}

function decodeHexUtf16(hex: string): string {
  const clean = hex.length % 2 === 0 ? hex : `0${hex}`;
  const bytes = Buffer.from(clean, "hex");
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  return bytes.toString("latin1");
}

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    i += 1;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (/[0-7]/u.test(next)) {
      const oct = raw.slice(i, i + 3).match(/^[0-7]{1,3}/u)?.[0] ?? next;
      out += String.fromCharCode(Number.parseInt(oct, 8));
      i += oct.length - 1;
    } else if (next !== "\r" && next !== "\n") {
      out += next;
    }
  }
  if (out.startsWith("\u00fe\u00ff")) {
    const buf = Buffer.from(out.slice(2), "latin1");
    let utf16 = "";
    for (let j = 0; j + 1 < buf.length; j += 2) {
      utf16 += String.fromCharCode((buf[j]! << 8) | buf[j + 1]!);
    }
    return utf16;
  }
  return out;
}

function decodePdfHexString(hex: string, toUnicode: Map<string, string>): string {
  const clean = hex.replace(/\s+/gu, "").toUpperCase();
  if (clean.startsWith("FEFF") && clean.length >= 4 && clean.length % 4 === 0) {
    return decodeHexUtf16(clean.slice(4));
  }
  if (toUnicode.size > 0) {
    if (clean.length % 4 === 0) {
      let mapped = "";
      let matchedAny = false;
      for (let i = 0; i < clean.length; i += 4) {
        const key = clean.slice(i, i + 4);
        const char = toUnicode.get(key);
        if (char !== undefined) {
          mapped += char;
          matchedAny = true;
        }
      }
      if (matchedAny) return mapped;
    }
    if (clean.length % 2 === 0) {
      let mapped = "";
      let matchedAny = false;
      for (let i = 0; i < clean.length; i += 2) {
        const key = clean.slice(i, i + 2);
        const char = toUnicode.get(key);
        if (char !== undefined) {
          mapped += char;
          matchedAny = true;
        }
      }
      if (matchedAny) return mapped;
    }
  }
  if (clean.length % 2 === 0) {
    return Buffer.from(clean, "hex").toString("utf8").replace(/\uFFFD/gu, "");
  }
  return "";
}

function extractTextFromContentStream(stream: string, toUnicode: Map<string, string>): string {
  const lines: string[] = [];
  for (const btBlock of stream.matchAll(/BT\b([\s\S]*?)\bET/gu)) {
    const body = btBlock[1]!;
    const tokens = body.matchAll(
      /\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")|<[0-9a-fA-F\s]+>\s*(?:Tj|'|")|\[((?:\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>|[^\]])*)\]\s*TJ|\bT\*|\b(?:Td|TD|Tm)\b/gu,
    );
    let currentLine = "";
    for (const token of tokens) {
      const raw = token[0]!;
      if (raw === "T*" || raw === "Td" || raw === "TD" || raw === "Tm") {
        if (currentLine.trim().length > 0) {
          lines.push(currentLine.trim());
          currentLine = "";
        }
        continue;
      }
      if (raw.startsWith("[")) {
        const inner = token[1] ?? "";
        for (const part of inner.matchAll(/\(((?:\\.|[^\\()])*)\)|<([0-9a-fA-F\s]+)>/gu)) {
          if (part[1] !== undefined) currentLine += decodePdfLiteralString(part[1]);
          else if (part[2] !== undefined) currentLine += decodePdfHexString(part[2], toUnicode);
        }
        continue;
      }
      if (raw.startsWith("<")) {
        const hex = raw.slice(1, raw.indexOf(">"));
        currentLine += decodePdfHexString(hex, toUnicode);
        continue;
      }
      if (raw.startsWith("(")) {
        const endParen = raw.lastIndexOf(")");
        currentLine += decodePdfLiteralString(raw.slice(1, endParen));
      }
    }
    if (currentLine.trim().length > 0) {
      lines.push(currentLine.trim());
    }
  }
  return lines.join("\n");
}

export interface DocumentReadQuery {
  offset?: number;
  page?: number;
  startLine?: number;
  endLine?: number;
  startRow?: number;
  endRow?: number;
}

export function searchAttachmentDocument(
  data: Buffer,
  record: Pick<MessageAttachmentRecord, "attachmentId" | "fileName" | "mediaType" | "kind">,
  rawQuery: string,
): DocumentSearchResult {
  const query = rawQuery.trim();
  if (query.length === 0) {
    throw new AppError(400, "INVALID_QUERY", "检索关键词不能为空");
  }
  const terms = query
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean);

  if (isPdfAttachment(record)) {
    const pages = extractPdfPages(data);
    const scannedPages = pages.filter((p) => p.status === "scanned_or_empty").map((p) => p.page);
    const hits: DocumentSearchHit[] = [];
    for (const p of pages) {
      if (p.status !== "text") continue;
      const lower = p.text.toLowerCase();
      if (!terms.every((t) => lower.includes(t))) continue;
      const firstIdx = lower.indexOf(terms[0]!);
      const from = Math.max(0, firstIdx - 40);
      const excerpt = p.text.slice(from, from + 180).replace(/\s+/gu, " ").trim();
      hits.push({
        locator: { type: "page", page: p.page, label: `第 ${p.page} 页` },
        label: `第 ${p.page} 页`,
        excerpt,
      });
    }
    return {
      fileName: record.fileName,
      format: "pdf",
      query,
      totalHits: hits.length,
      hits: hits.slice(0, MAX_SEARCH_HITS),
      ...(scannedPages.length > 0 ? { scannedPages } : {}),
      ...(scannedPages.length > 0
        ? { note: `第 ${scannedPages.join("、")} 页疑似扫描图片或无文本层，无法文本检索。` }
        : {}),
    };
  }

  if (!isTextAttachment(record)) {
    throw new AppError(400, "ATTACHMENT_NOT_READABLE", "该文件类型不支持文档检索", {
      fileName: record.fileName,
      mediaType: record.mediaType,
    });
  }

  if (isCsvAttachment(record)) {
    const { headers, rows } = parseCsvTable(decodeUtf8Text(data, record.fileName));
    const hits: DocumentSearchHit[] = [];
    for (const [index, cells] of rows.entries()) {
      const rowNumber = index + 1;
      const joined = `${headers.join(" ")} ${cells.join(" ")}`.toLowerCase();
      if (!terms.every((t) => joined.includes(t))) continue;
      hits.push({
        locator: { type: "csv_rows", startRow: rowNumber, endRow: rowNumber, label: `第 ${rowNumber} 行` },
        label: `第 ${rowNumber} 行`,
        excerpt: cells.join(" | ").slice(0, 180),
      });
    }
    return {
      fileName: record.fileName,
      format: "csv",
      query,
      totalHits: hits.length,
      hits: hits.slice(0, MAX_SEARCH_HITS),
    };
  }

  const lines = decodeUtf8Text(data, record.fileName).replace(/\r\n?/gu, "\n").split("\n");
  const hits: DocumentSearchHit[] = [];
  for (const [index, line] of lines.entries()) {
    const lineNo = index + 1;
    const lower = line.toLowerCase();
    if (!terms.every((t) => lower.includes(t))) continue;
    hits.push({
      locator: { type: "lines", startLine: lineNo, endLine: lineNo, label: `第 ${lineNo} 行` },
      label: `第 ${lineNo} 行`,
      excerpt: line.trim().slice(0, 180),
    });
  }
  return {
    fileName: record.fileName,
    format: "text",
    query,
    totalHits: hits.length,
    hits: hits.slice(0, MAX_SEARCH_HITS),
  };
}

function rowChunk(text: string, from: number, available: number, label: string) {
  if (!Number.isSafeInteger(from) || from < 0 || from > text.length ||
      (from > 0 && /[\uDC00-\uDFFF]/u.test(text[from] ?? ""))) {
    throw new AppError(400, "INVALID_QUERY", "行内偏移超出范围");
  }
  if (text.length - from <= available) return { content: text.slice(from) };
  let nextOffset = from + available;
  if (/[\uD800-\uDBFF]/u.test(text[nextOffset - 1]!)) nextOffset--;
  return { content: text.slice(from, nextOffset), nextOffset,
    note: `${label}过长，已截断。下一段从本行 offset=${nextOffset} 继续。` };
}

// 仅第一行自身放不下时才分段，续读偏移不含重复显示的行号及表头。
function renderRows(start: number, limit: number, offset: number, row: (n: number) => string, header = ""):
  Pick<DocumentSliceResult, "content" | "nextOffset" | "note"> & { end: number } {
  // 超长表头只在首行展示一次，和首行共用续读游标，避免每一页重复占满预算。
  const inlineHeader = header.length > MAX_RETURNED_CHARS / 2;
  let content = inlineHeader ? "" : header;
  let end = start;
  for (let n = start; n <= limit; n++) {
    const withHeader = inlineHeader && n === 1;
    const text = withHeader ? header + "\n1: " + row(n) : row(n);
    const from = n === start ? offset : 0;
    const prefix = (content ? "\n" : "") + (withHeader ? "" : n + ": ");
    const available = MAX_RETURNED_CHARS - content.length - prefix.length;
    if (n > start && text.length > available) break;
    const chunk = rowChunk(text, from, available, `第 ${n} 行`);
    content += prefix + chunk.content;
    if (chunk.nextOffset !== undefined) return { end, ...chunk, content };
    end = n;
  }
  return { end, content };
}

export function readAttachmentSlice(
  data: Buffer,
  record: Pick<MessageAttachmentRecord, "attachmentId" | "fileName" | "mediaType" | "kind">,
  query: DocumentReadQuery = {},
): DocumentSliceResult {
  if (isPdfAttachment(record)) {
    const pages = extractPdfPages(data);
    const pageNum = Math.max(1, Math.min(pages.length, query.page ?? 1));
    const target = pages[pageNum - 1]!;
    const { content, truncated } =
      target.status === "scanned_or_empty"
        ? { content: "", truncated: false }
        : clipReturnedText(target.text);
    const label = `第 ${pageNum} 页`;
    return {
      attachmentId: record.attachmentId,
      fileName: record.fileName,
      format: "pdf",
      locator: { type: "page", page: pageNum, label },
      label,
      content,
      truncated,
      totalPages: pages.length,
      page: pageNum,
      pageStatus: target.status,
      ...(target.status === "scanned_or_empty"
        ? { note: "该页为扫描图片或无文本层，文本读取无法提取其中文字。" }
        : {}),
    };
  }

  if (!isTextAttachment(record)) {
    throw new AppError(400, "ATTACHMENT_NOT_READABLE", "该附件不是可读的纯文本文档", {
      fileName: record.fileName,
      mediaType: record.mediaType,
    });
  }

  if (isCsvAttachment(record)) {
    const { headers, rows } = parseCsvTable(decodeUtf8Text(data, record.fileName));
    if (rows.length === 0) {
      const label = headers.length > 0 ? "表头" : "空表格";
      const text = headers.join(" | ");
      const slice = rowChunk(text, query.offset ?? 0, MAX_RETURNED_CHARS, "表头");
      return {
        attachmentId: record.attachmentId,
        fileName: record.fileName,
        format: "csv",
        locator: { type: "csv_rows", startRow: 1, endRow: 1, label },
        label,
        ...slice,
        truncated: slice.nextOffset !== undefined,
        ...(text.length <= MAX_RETURNED_CHARS ? { headers } : {}),
        totalRows: 0,
        startRow: 1,
        endRow: 1,
      };
    }
    const startRow = Math.max(1, Math.min(rows.length, query.startRow ?? query.startLine ?? 1));
    const requestedEnd = query.endRow ?? query.endLine ?? startRow + DEFAULT_CSV_ROWS - 1;
    const limit = Math.min(rows.length, startRow + MAX_CSV_ROWS - 1, Math.max(startRow, requestedEnd));
    const header = "表头: " + headers.join(" | ");
    const { end: endRow, ...slice } = renderRows(startRow, limit, query.offset ?? 0,
      n => rows[n - 1]!.join(" | "), header);
    const label = startRow === endRow ? `第 ${startRow} 行` : `第 ${startRow}-${endRow} 行`;
    return {
      attachmentId: record.attachmentId,
      fileName: record.fileName,
      format: "csv",
      locator: { type: "csv_rows", startRow, endRow, label },
      label,
      ...slice,
      truncated: slice.nextOffset !== undefined || endRow < rows.length,
      ...(header.length <= MAX_RETURNED_CHARS ? { headers } : {}),
      totalRows: rows.length,
      startRow,
      endRow,
    };
  }

  const lines = decodeUtf8Text(data, record.fileName).replace(/\r\n?/gu, "\n").split("\n");
  const totalLines = lines.length;
  const startLine = Math.max(1, Math.min(totalLines, query.startLine ?? 1));
  const requestedEnd = query.endLine ?? startLine + DEFAULT_TEXT_LINES - 1;
  const limit = Math.min(totalLines, startLine + MAX_TEXT_LINES - 1, Math.max(startLine, requestedEnd));
  const { end: endLine, ...slice } = renderRows(startLine, limit, query.offset ?? 0, n => lines[n - 1]!);
  const label = startLine === endLine ? `第 ${startLine} 行` : `第 ${startLine}-${endLine} 行`;
  return {
    attachmentId: record.attachmentId,
    fileName: record.fileName,
    format: "text",
    locator: { type: "lines", startLine, endLine, label },
    label,
    ...slice,
    truncated: slice.nextOffset !== undefined || endLine < totalLines,
    totalLines,
    startLine,
    endLine,
  };
}
