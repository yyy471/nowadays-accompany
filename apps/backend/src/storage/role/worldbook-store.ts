import { worldbookImageId } from "../../domain/worldbook-image-id.js";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { boundedWorldbookRegex, embeddedWorldbook, worldbookEntryKey, worldbooksSchema, type Worldbook, type WorldbookImage,
  type WorldbookRuntimeSnapshot, type WorldbookSelection, type WorldbookSnapshot } from "../../domain/worldbook.js";

export function readWorldbookImage(db: Database.Database, roleId: string, imageId: string): WorldbookImage | undefined {
  return db.prepare(`SELECT media_type AS mediaType, data_base64 AS data FROM worldbook_images
    WHERE role_id = ? AND image_id = ?`).get(roleId, imageId) as WorldbookImage | undefined;
}

export function readWorldbooks(db: Database.Database, roleId: string): WorldbookSnapshot {
  const snapshot = readWorldbookRuntime(db, roleId);
  return { revision: snapshot.revision, books: snapshot.books.map(book => ({ ...book, entries: book.entries.map(({ place, visuals, ...base }) => {
    const entry = { ...base, ...(visuals && { visuals: visuals.map(({ image, ...v }) => {
      const data = readWorldbookImage(db, roleId, image.imageId);
      if (!data) throw new AppError(409, "WORLDBOOK_VISUAL_MISSING", "世界书关联图片已缺失。");
      return { ...v, image: data };
    }) }) };
    if (!place) return entry;
    const { image, ...location } = place;
    const portableImage = image && readWorldbookImage(db, roleId, image.imageId);
    return { ...entry, place: { ...location, ...(portableImage && { image: portableImage }) } };
  }) })) };
}

export function readWorldbookRuntime(db: Database.Database, roleId: string): WorldbookRuntimeSnapshot {
  const row = db.prepare("SELECT revision, books_json FROM role_worldbooks WHERE role_id = ?").get(roleId) as
    { revision: number; books_json: string } | undefined;
  if (row) {
    const books=JSON.parse(row.books_json) as WorldbookRuntimeSnapshot["books"];
    // 旧库、整包导入和手工编辑也走同一正则门禁，不能通过按标题回查重新启用危险规则。
    for (const book of books) for (const entry of book.entries) {
      if (entry.activation?.useRegex && (!entry.keywords.length || entry.keywords.some(k=>!boundedWorldbookRegex(k)))) {
        entry.enabled=false;
      }
    }
    return { revision: row.revision, books };
  }
  const card = db.prepare(`SELECT definition_revision AS revision,
    COALESCE(json_extract(definition_payload_json, '$.data.character_book'),
      json_extract(definition_payload_json, '$.character_book')) AS embedded
    FROM roles WHERE role_id = ?`).get(roleId) as { revision: number; embedded: unknown } | undefined;
  // 兼容只含角色卡的旧库和迁移包，用户保存或清空后优先使用独立世界书。
  if (typeof card?.embedded === "string" && card.embedded.startsWith("{")) {
    let raw: unknown;
    try { raw = JSON.parse(card.embedded); } catch { /* 非结构化扩展字段不作为设定 */ }
    const book = embeddedWorldbook(raw);
    if (book) return { revision: card.revision, books: [stripInlineImages(book)] };
  }
  return { revision: 0, books: [] };
}

function stripInlineImages(book: Worldbook): WorldbookRuntimeSnapshot["books"][number] {
  return { ...book, entries: book.entries.map(({ place, visuals: _visuals, ...entry }) => ({ ...entry, ...(place && {
    place: { ...(place.aliases !== undefined && { aliases: place.aliases }), ...(place.category && { category: place.category }) },
  }) })) };
}

/** 用于一轮内核对授权修订，不必重复解析正文。 */
export function isWorldbookRevisionCurrent(db: Database.Database, roleId: string, revision: number): boolean {
  const row = db.prepare(`SELECT role_worldbooks.revision AS revision, roles.definition_revision AS definitionRevision
    FROM roles LEFT JOIN role_worldbooks USING (role_id) WHERE roles.role_id = ?`).get(roleId) as
    { revision: number | null; definitionRevision: number } | undefined;
  return row !== undefined && (row.revision ?? row.definitionRevision) === revision;
}

export function replaceWorldbooks(db: Database.Database, roleId: string, expectedRevision: number, books: Worldbook[],
  options: { preservePlaces?: boolean } = {}): WorldbookSnapshot {
  return db.transaction(() => {
    const current = readWorldbookRuntime(db, roleId);
    if (current.revision !== expectedRevision) {
      throw new AppError(409, "WORLDBOOK_REVISION_CONFLICT", "世界书已被修改，请重新读取后合并更改", { revision: current.revision });
    }
    const revision = current.revision + 1;
    const findPriorBook = new Map(current.books.map(book => [book.id, book]));
    const insertImage = db.prepare(`INSERT OR IGNORE INTO worldbook_images (role_id, image_id, media_type, data_base64)
      VALUES (?, ?, ?, ?)`);
    const storedBooks = books.map(book => {
      const priorEntries = options.preservePlaces ? new Map(findPriorBook.get(book.id)?.entries.map(entry => [entry.id, entry])) : undefined;
      return { ...book, entries: book.entries.map(({ place, visuals, ...base }) => {
        const previous = priorEntries?.get(base.id);
        const refs = visuals?.map(({ image, ...v }) => {
          const imageId = worldbookImageId(image);
          insertImage.run(roleId, imageId, image.mediaType, image.data);
          return { ...v, image: { imageId, mediaType: image.mediaType } };
        }) ?? previous?.visuals;
        const entry = { ...base, ...(refs?.length && { visuals: refs }) };
        const prior = previous?.place;
        if (!place && !prior) return entry;
        const aliases = place?.aliases ?? prior?.aliases;
        const category = place?.category ?? prior?.category;
        const metadata = { ...(aliases !== undefined && { aliases }), ...(category !== undefined && { category }) };
        if (place?.image !== undefined) {
          const { mediaType } = place.image;
          const imageId = worldbookImageId(place.image);
          insertImage.run(roleId, imageId, mediaType, place.image.data);
          return { ...entry, place: { ...metadata, image: { mediaType, imageId } } };
        }
        const reference = prior?.image;
        return { ...entry, place: { ...metadata, ...(reference && { image: reference }) } };
      }) };
    });
    db.prepare(`INSERT INTO role_worldbooks (role_id, revision, books_json) VALUES (?, ?, ?)
      ON CONFLICT(role_id) DO UPDATE SET revision = excluded.revision, books_json = excluded.books_json`)
      .run(roleId, revision, JSON.stringify(storedBooks));
    // 自主活动的逻辑轮次与条目修订分开，换书只清理过期条目状态。
    db.prepare("DELETE FROM worldbook_activation_states WHERE role_id=? AND entry_version<>?").run(roleId,revision);
    // 正在执行的回复可能已取旧图但尚未落句段，待角色空闲再按引用清理。
    collectUnusedWorldbookImages(db, roleId);
    const saved = readWorldbooks(db, roleId);
    if (!worldbooksSchema.safeParse(saved.books).success) {
      throw new AppError(400, "WORLDBOOK_IMAGE_LIMIT", "世界书配图或条目不符合格式约束");
    }
    return saved;
  }).immediate();
}

function collectUnusedWorldbookImages(db: Database.Database, roleId: string): void {
  db.prepare(`DELETE FROM worldbook_images AS i WHERE i.role_id = ?
    AND NOT EXISTS (SELECT 1 FROM executions WHERE role_id = i.role_id AND status IN ('queued', 'running'))
    AND NOT EXISTS (SELECT 1 FROM role_worldbooks w, json_each(w.books_json) b, json_each(b.value, '$.entries') e
      WHERE w.role_id = i.role_id AND json_extract(e.value, '$.place.image.imageId') = i.image_id)
    AND NOT EXISTS (SELECT 1 FROM role_worldbooks w, json_each(w.books_json) b,
      json_each(b.value, '$.entries') e, json_each(e.value, '$.visuals') v
      WHERE w.role_id = i.role_id AND json_extract(v.value, '$.image.imageId') = i.image_id)
    AND NOT EXISTS (SELECT 1 FROM message_segments s JOIN windows w USING (window_id)
      WHERE w.role_id = i.role_id AND json_extract(s.background_json, '$.assetId') = i.image_id)`).run(roleId);
}

export function recordWorldbookUsage(db: Database.Database, input: {
  roleId: string; executionId: string; modelCallId: string; worldbookSelection: WorldbookSelection[];
}): void {
  if (!input.worldbookSelection.length) return;
  db.transaction(() => {
    const insert = db.prepare(`INSERT INTO worldbook_usage
      (role_id, execution_id, model_call_id, revision, book_id, entry_id, status, matched_message_ids_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const item of input.worldbookSelection) {
      insert.run(input.roleId, input.executionId, input.modelCallId, item.revision, item.bookId, item.entryId,
        item.status, JSON.stringify(item.messageIds));
    }
  })();
}

export function readWorldbookUsage(db: Database.Database, roleId: string, executionId: string, modelCallId?: string) {
  const rows = db.prepare(`SELECT model_call_id AS modelCallId, execution_id AS executionId, revision,
    book_id AS bookId, entry_id AS entryId, status, matched_message_ids_json AS messageIdsJson
    FROM worldbook_usage WHERE role_id = @roleId AND execution_id = @executionId
      AND (@modelCallId IS NULL OR model_call_id = @modelCallId) ORDER BY rowid`).all({
    roleId, executionId, modelCallId: modelCallId ?? null,
  }) as (Omit<WorldbookSelection, "messageIds" | "entryChars"> & { executionId: string; modelCallId: string; messageIdsJson: string })[];
  const seen = new Set<string>();
  return rows.flatMap(({ messageIdsJson, ...row }) => {
    const key = `${worldbookEntryKey(row)}:${row.status}`;
    if (modelCallId === undefined && seen.has(key)) return [];
    seen.add(key);
    return [{ ...row, messageIds: JSON.parse(messageIdsJson) as string[] }];
  });
}

export interface EventWorldbookReference { bookId: string; entryId: string; revision: number; evidenceId: string }

/** 消息来源与已送达条目的交叉引用，只说明当时的上下文，不代表角色亲历了设定。 */
export function eventWorldbookReferences(db: Database.Database, roleId: string, eventId: string): EventWorldbookReference[] {
  return db.prepare(`SELECT DISTINCT u.book_id AS bookId, u.entry_id AS entryId, u.revision, e.evidence_id AS evidenceId
    FROM memory_event_sources s JOIN evidence_records e ON e.evidence_id = s.evidence_id
    JOIN messages m ON m.message_id = e.source_id AND e.source_kind = 'message'
    JOIN executions x ON x.role_id = e.role_id AND x.window_id = m.window_id
    JOIN worldbook_usage u ON u.role_id = x.role_id AND u.execution_id = x.execution_id AND u.status = 'included'
    WHERE s.event_id = ? AND e.role_id = ? AND (
      (m.sender = 'assistant' AND m.execution_id = u.execution_id) OR
      (m.sender = 'user' AND u.execution_id IN (m.execution_id, m.processed_by_execution_id, m.claimed_by_execution_id)
        AND m.message_id IN (SELECT value FROM json_each(u.matched_message_ids_json))))
    ORDER BY e.evidence_id, u.revision, u.book_id, u.entry_id`).all(eventId, roleId) as EventWorldbookReference[];
}
