import { AppError } from "../../domain/errors.js";
import { parsePortableWorldbook } from "../../domain/portable-worldbook.js";
import { parseNowadaysStageCardSet } from "../../domain/stage-card.js";
import { worldbooksSchema } from "../../domain/worldbook.js";
import { roleModuleManifestSchema } from "./role-module-import-format.js";

const MIB = 1024 * 1024;
interface JsonReader { json(file: string, maxBytes: number): unknown }

function invalid(file: string, message: string): never {
  throw new AppError(400, "ROLE_MODULE_IMPORT_INVALID_SOURCE", message, { file });
}

/** 正式导入目录和发行前内存回读共用文件上限、格式、内容和条目校验。 */
export function readPortableCard(reader: JsonReader, file: string) {
  const data = reader.json(file, 24 * MIB);
  if (typeof data === "object" && data !== null && "worldbooks" in data)
    invalid(file, "请把角色卡中的世界书声明为独立模块");
  return parseNowadaysStageCardSet(data);
}

export function readPortableBooks(reader: JsonReader, ids: readonly string[]) {
  const entries = ids.map(id => {
    const file = `worldbooks/${id}.json`;
    return { id, ...parsePortableWorldbook(reader.json(file, 10 * MIB), id, file) };
  });
  const books = entries.map(entry => entry.book);
  if (!worldbooksSchema.safeParse(books).success) invalid("worldbooks", "角色世界书数量或配图总量超限");
  return { entries, books };
}

export function readAuthoredMaterials(files: ReadonlyMap<string, string>) {
  const names = new Set([...files.keys()].filter(file => file.startsWith("nowadays-files/")));
  const reader: JsonReader = {
    json(relative, maxBytes) {
      const file = "nowadays-files/" + relative;
      const text = files.get(file);
      if (text === undefined || !names.delete(file)) invalid(file, "材料缺失或重复引用");
      if (Buffer.byteLength(text) > maxBytes) throw new AppError(413, "ROLE_MODULE_IMPORT_TOO_LARGE", "材料文件体积超限", { file });
      try { return JSON.parse(text); } catch { return invalid(file, "材料文件不是有效的 JSON"); }
    },
  };
  const { modules } = roleModuleManifestSchema.parse(reader.json("manifest.json", MIB));
  const card = modules.card ? readPortableCard(reader, modules.card) : undefined;
  const { books } = readPortableBooks(reader, modules.worldbooks ?? []);
  if (names.size) invalid([...names][0]!, "目录含未声明的文件");
  return { card, books };
}
