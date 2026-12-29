import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";

export const roomV9 = `
  CREATE TABLE room_mobile_cognition(
    turn_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, room_generation TEXT NOT NULL,
    chat_id TEXT NOT NULL, grant_id TEXT NOT NULL, audience_version TEXT NOT NULL, seq INTEGER NOT NULL,
    original_witness_set TEXT NOT NULL, source_hash TEXT NOT NULL
  );
  CREATE INDEX room_mobile_scope ON room_mobile_cognition(chat_id,audience_version,seq);
  CREATE TABLE room_mobile_witnesses(
    turn_id TEXT NOT NULL REFERENCES room_mobile_cognition(turn_id) ON DELETE CASCADE,
    role_id TEXT NOT NULL, PRIMARY KEY(turn_id,role_id)
  );
  CREATE TABLE room_mobile_interactions(
    turn_id TEXT NOT NULL REFERENCES room_mobile_cognition(turn_id) ON DELETE CASCADE,
    interaction_id TEXT PRIMARY KEY NOT NULL, data_json TEXT NOT NULL
  );
  CREATE TABLE room_mobile_activity(
    turn_id TEXT PRIMARY KEY NOT NULL REFERENCES room_mobile_cognition(turn_id) ON DELETE CASCADE,
    role_id TEXT NOT NULL, seq INTEGER NOT NULL
  );
  CREATE TABLE room_mobile_topics(topic_id TEXT PRIMARY KEY NOT NULL, chat_id TEXT NOT NULL, state TEXT NOT NULL);
  CREATE TABLE room_mobile_exports(
    export_id TEXT PRIMARY KEY NOT NULL, turn_id TEXT NOT NULL REFERENCES room_mobile_cognition(turn_id) ON DELETE CASCADE,
    role_id TEXT NOT NULL, grant_id TEXT NOT NULL, revision INTEGER NOT NULL
  );
  CREATE TABLE room_mobile_runs(run_id TEXT PRIMARY KEY NOT NULL, chat_id TEXT NOT NULL, state TEXT NOT NULL);
  CREATE TABLE room_mobile_run_steps(
    run_id TEXT NOT NULL REFERENCES room_mobile_runs(run_id) ON DELETE CASCADE, step INTEGER NOT NULL,
    PRIMARY KEY(run_id,step)
  );
`;

export function verifyRoomV9(db: Database.Database) {
  for (const sql of roomV9.split(";").filter(x => x.trim())) {
    const name = /CREATE (?:TABLE|INDEX) (\w+)/u.exec(sql)![1]!;
    const actual = db.prepare("SELECT sql FROM sqlite_master WHERE name=?").pluck().get(name);
    if (typeof actual !== "string" || actual.replace(/\s/g, "") !== sql.replace(/\s/g, ""))
      throw new AppError(503, "ROOM_STORAGE_DAMAGED", "手机群聊结构不完整");
  }
}
