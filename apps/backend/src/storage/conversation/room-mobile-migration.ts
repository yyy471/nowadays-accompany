import type Database from "better-sqlite3";
import { verifyRoomV8 } from "./room-schema.js";
import { roomV9, verifyRoomV9 } from "./room-mobile-schema.js";

export function installMobileRoomSchema(db: Database.Database) {
  db.transaction(() => {
    const version = db.pragma("user_version", { simple: true });
    if (version !== 8 && version !== 9) throw new Error("ROOM_VERSION_UNSUPPORTED");
    verifyRoomV8(db);
    if (version === 8 && !db.prepare("SELECT 1 FROM sqlite_master WHERE name='room_mobile_cognition'").get()) db.exec(roomV9);
    verifyRoomV9(db);
    db.pragma("user_version=9");
  })();
}
