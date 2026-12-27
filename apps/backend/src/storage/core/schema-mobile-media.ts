// 旧配对不自动扩大图片权限。每次只记录已绑定的附件和引用版本，不持久化原图或被引文字副本。
export const MOBILE_MEDIA_COLUMNS = {
  attachment_id: "TEXT", image_hash: "TEXT", reply_message_id: "TEXT", reply_revision: "INTEGER",
  image_scope: "INTEGER NOT NULL DEFAULT 0",
};
export const MOBILE_MEDIA_SCHEMA = Object.entries(MOBILE_MEDIA_COLUMNS)
  .map(([name, type]) => `ALTER TABLE mobile_submissions ADD COLUMN ${name} ${type};`).join("\n");
export const MOBILE_MEDIA_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS mobile_image_change
AFTER UPDATE OF status,message_id,role_id,window_id,sha256,media_type,width,height,ordinal,sender,kind,byte_size,relative_path ON message_attachments
WHEN (OLD.kind='image' AND OLD.status='committed' OR NEW.kind='image' AND NEW.status='committed')
BEGIN
  UPDATE mobile_message_versions SET revision=revision + 1
    WHERE message_id IN (OLD.message_id, NEW.message_id);
END;
CREATE TRIGGER IF NOT EXISTS mobile_image_insert AFTER INSERT ON message_attachments
WHEN NEW.status='committed' AND NEW.kind='image' BEGIN
  UPDATE mobile_message_versions SET revision=revision + 1 WHERE message_id=NEW.message_id;
END;
CREATE TRIGGER IF NOT EXISTS mobile_image_delete AFTER DELETE ON message_attachments
WHEN OLD.status='committed' AND OLD.kind='image' BEGIN
  UPDATE mobile_message_versions SET revision=revision + 1 WHERE message_id=OLD.message_id;
END;
`;
