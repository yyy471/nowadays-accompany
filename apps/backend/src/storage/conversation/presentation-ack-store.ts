import type Database from "better-sqlite3";
import type { PresentationAck } from "../../domain/execution-output.js";

type AckKey = Pick<PresentationAck, "windowId" | "clientId" | "executionId" | "outputEpoch">;
const selectAck = `SELECT a.window_id AS windowId, a.client_id AS clientId, a.execution_id AS executionId,
  a.output_epoch AS outputEpoch, a.through_ordinal AS throughOrdinal, a.last_audio_ordinal AS lastAudioOrdinal,
  a.updated_at AS updatedAt FROM presentation_acks a JOIN execution_outputs o USING(window_id, execution_id, output_epoch)
  WHERE o.role_id=@roleId AND a.window_id=@windowId AND a.execution_id=@executionId AND a.output_epoch=@outputEpoch`;

function mapAck({ lastAudioOrdinal, ...rest }: Omit<PresentationAck, "lastAudioOrdinal"> & { lastAudioOrdinal: number | null }): PresentationAck {
  return lastAudioOrdinal === null ? rest : { ...rest, lastAudioOrdinal };
}

/** 确认只标记本机演出进度，永远不推进宿主发布位置。 */
export class PresentationAckStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  recordAck(input: PresentationAck): PresentationAck {
    const audio = input.lastAudioOrdinal;
    if (!input.clientId.trim() || !Number.isSafeInteger(input.throughOrdinal) || input.throughOrdinal < 0 ||
        (audio !== undefined && (!Number.isSafeInteger(audio) || audio < 0 || audio > input.throughOrdinal))) {
      throw new Error("PRESENTATION_ACK_INVALID");
    }
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO presentation_acks
          (window_id, client_id, execution_id, output_epoch, through_ordinal, last_audio_ordinal, updated_at)
        SELECT window_id, @clientId, execution_id, output_epoch, @throughOrdinal, @audio, @updatedAt
          FROM execution_outputs WHERE role_id=@roleId AND window_id=@windowId AND execution_id=@executionId
           AND output_epoch=@outputEpoch AND published_ordinal>=@throughOrdinal AND published_ordinal>0
        ON CONFLICT(window_id, client_id, execution_id, output_epoch) DO UPDATE SET
          through_ordinal=max(through_ordinal, excluded.through_ordinal),
          last_audio_ordinal=CASE WHEN coalesce(excluded.last_audio_ordinal,-1)>coalesce(last_audio_ordinal,-1)
            THEN excluded.last_audio_ordinal ELSE last_audio_ordinal END,
          updated_at=max(updated_at, excluded.updated_at)
        WHERE excluded.through_ordinal>through_ordinal OR coalesce(excluded.last_audio_ordinal,-1)>coalesce(last_audio_ordinal,-1)`)
        .run({ ...input, roleId: this.roleId, audio: audio ?? null });
      const ack = this.getAck(input);
      if (!ack || ack.throughOrdinal < input.throughOrdinal) throw new Error("PRESENTATION_ACK_OUT_OF_RANGE");
      return ack;
    })();
  }

  getAck(key: AckKey): PresentationAck | null {
    const row = this.db.prepare(selectAck + " AND a.client_id=@clientId").get({ ...key, roleId: this.roleId }) as
      Parameters<typeof mapAck>[0] | undefined;
    return row ? mapAck(row) : null;
  }

  listAcks(key: Omit<AckKey, "clientId">): PresentationAck[] {
    const rows = this.db.prepare(selectAck + " ORDER BY a.client_id").all({ ...key, roleId: this.roleId }) as
      Parameters<typeof mapAck>[0][];
    return rows.map(mapAck);
  }
}
