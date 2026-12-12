import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { buildStageCardSummaryText, type NowadaysStageCardSet } from "../../domain/stage-card.js";
import { worldbooksSchema, WORLDBOOK_BOOKS_MAX, WORLDBOOK_TITLE_MAX, type Worldbook } from "../../domain/worldbook.js";
import type { BookChoice, BookImport, BookIndexItem, RoleModuleImportOptions } from "./import-handlers.js";
import { uniqueImportName } from "./role-module-import-media.js";

type BookAction = { id: string; name: string; action: BookChoice | "append" };

const createDefinitionSchema = z.object({
  displayName: z.string().trim().max(200),
  bio: z.string().max(800_000).optional(),
  profile: z.string().max(800_000).optional(),
}).strict();

export function draftDefinition(card?: NowadaysStageCardSet, input?: RoleModuleImportOptions["createDefinition"]) {
  const parsed = createDefinitionSchema.safeParse(input ?? { displayName: card?.name ?? "" });
  if (!parsed.success) throw new AppError(400, "ROLE_MODULE_IMPORT_DEFINITION_INVALID", "角色定义的格式无效");
  return {
    displayName: parsed.data.displayName || card?.name || "",
    bio: parsed.data.bio ?? card?.bio,
    profile: parsed.data.profile ?? (card ? buildStageCardSummaryText(card) : ""),
  };
}

export function planBooks<T extends BookIndexItem>(
  existing: readonly T[], incoming: BookImport[], decisions: RoleModuleImportOptions["bookConflicts"],
  mode: "interactive" | "draft" | "direct-create" | "direct-replace" = "interactive",
) {
  const books: Array<T | Worldbook> = [...existing];
  const bookConflicts: Array<{ id: string; name: string }> = [];
  const bookActions: BookAction[] = [];
  const conflictsFound = new Set<string>();
  const edits = new Map<string, BookImport>();
  for (const item of incoming) {
    const { id, book } = item;
    const matches = mode === "direct-create" ? [] : books.filter(value => value.name.trim() === book.name);
    if (matches.length === 0) {
      books.push(book);
      edits.set(book.id, item);
      bookActions.push({ id, name: book.name, action: "append" });
      continue;
    }
    conflictsFound.add(id);
    const decision = mode === "direct-replace" ? "replace" : decisions && Object.hasOwn(decisions, id) ? decisions[id] : undefined;
    if (decision === "skip") {
      bookActions.push({ id, name: book.name, action: decision });
    } else if (decision === "rename") {
      const name = uniqueImportName(book.name, value => books.some(item => item.name.trim() === value), WORLDBOOK_TITLE_MAX);
      const renamed = { ...book, name };
      books.push(renamed);
      edits.set(renamed.id, { ...item, book: renamed });
      bookActions.push({ id, name, action: decision });
    } else if (decision === "replace" && (matches.length === 1 || mode === "direct-replace")) {
      // 旧入口默认替换同名末本，和显式替换一样保留本机标识。
      const prior = matches.at(-1)!;
      const replacement = { ...book, id: prior.id };
      books[books.indexOf(prior)] = replacement;
      edits.set(replacement.id, { ...item, book: replacement });
      bookActions.push({ id, name: book.name, action: decision });
    } else {
      bookConflicts.push({ id, name: book.name });
    }
  }
  if (Object.keys(decisions ?? {}).some(id => !conflictsFound.has(id))) {
    throw new AppError(409, "ROLE_MODULE_IMPORT_BOOK_CHOICE_STALE", "重名世界书已变化，请重新选择导入方式");
  }
  const changed = [...edits.values()];
  const draftBookEdits = changed.map(({ book }) => book);
  // 草稿索引不含正文或配图。保存时再按完整草稿校验全部内容和总配图量。
  if (!bookConflicts.length) {
    if (books.length > WORLDBOOK_BOOKS_MAX) {
      throw new AppError(400, "ROLE_MODULE_IMPORT_BOOK_LIMIT", `每个角色最多保存 ${WORLDBOOK_BOOKS_MAX} 本世界书`);
    }
    if (new Set(books.map(book => book.id)).size !== books.length) {
      throw new AppError(409, "ROLE_MODULE_IMPORT_BOOK_ID_CONFLICT", "导入后世界书标识重复");
    }
    if (!worldbooksSchema.safeParse(mode === "draft" ? draftBookEdits : books).success) {
      throw new AppError(400, "WORLDBOOK_IMAGE_LIMIT", "角色世界书配图总量超过上限");
    }
  }
  return {
    books, bookConflicts, bookActions, draftBookEdits,
    draftBookDisabledRules: changed.flatMap(({ book, disabledRules }) =>
      disabledRules.map(rule => ({ bookName: book.name, ...rule }))),
  };
}
