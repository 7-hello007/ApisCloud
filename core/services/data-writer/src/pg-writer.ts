import type { CommandAck, PgClient } from '@apiscloud/libs';

import {
  alertToPgParams,
  commandToPgParams,
  telemetryToLatestParams,
  telemetryToPgParams,
} from './mapper';
import type { AlertPayload, DispatchCommandPayload, TelemetryRawPayload } from './types';

export interface PgWriter {
  writeTelemetry(t: TelemetryRawPayload, eventId: string): Promise<boolean>;
  /** UPSERT 车辆最新状态 */
  upsertVehicleLatest(t: TelemetryRawPayload): Promise<void>;
  /** INSERT 遥测记录 */
  insertTelemetry(t: TelemetryRawPayload, eventId?: string): Promise<void>;
  /** INSERT 告警 */
  insertAlert(a: AlertPayload, eventId?: string): Promise<void>;
  /** INSERT 调度命令审计 */
  insertDispatchCommand(c: DispatchCommandPayload): Promise<void>;
}

const UPSERT_LATEST_SQL = `
  INSERT INTO vehicle_latest
    (vehicle_id, status, battery, lat, lng, heading, speed, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, now())
  ON CONFLICT (vehicle_id) DO UPDATE SET
    status = EXCLUDED.status,
    battery = EXCLUDED.battery,
    lat = EXCLUDED.lat,
    lng = EXCLUDED.lng,
    heading = EXCLUDED.heading,
    speed = EXCLUDED.speed,
    updated_at = now()
`;

const INSERT_TELEMETRY_SQL = `
  INSERT INTO vehicle_telemetry
    (vehicle_id, ts, lat, lng, speed, battery, heading, payload, event_id)
  VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8::jsonb, $9)
  ON CONFLICT (event_id) DO NOTHING
`;

const WRITE_TELEMETRY_SQL = `
  WITH history AS (
    INSERT INTO vehicle_telemetry
      (vehicle_id, ts, lat, lng, speed, battery, heading, payload, event_id)
    VALUES ($1, $8::timestamptz, $4, $5, $7, $3, $6, $9::jsonb, $10)
    ON CONFLICT (event_id) DO NOTHING
    RETURNING vehicle_id
  ), latest AS (
    INSERT INTO vehicle_latest
      (vehicle_id, status, battery, lat, lng, heading, speed, updated_at)
    SELECT vehicle_id, $2::text, $3::numeric, $4::double precision, $5::double precision,
           $6::numeric, $7::numeric, $8::timestamptz FROM history
    ON CONFLICT (vehicle_id) DO UPDATE SET
      status = EXCLUDED.status, battery = EXCLUDED.battery,
      lat = EXCLUDED.lat, lng = EXCLUDED.lng, heading = EXCLUDED.heading,
      speed = EXCLUDED.speed, updated_at = EXCLUDED.updated_at
    WHERE vehicle_latest.updated_at IS NULL OR vehicle_latest.updated_at <= EXCLUDED.updated_at
    RETURNING vehicle_id
  )
  SELECT EXISTS (SELECT 1 FROM latest) OR NOT EXISTS (
    SELECT 1 FROM vehicle_latest WHERE vehicle_id = $1 AND updated_at > $8::timestamptz
  ) AS cache_is_current
`;

const INSERT_ALERT_SQL = `
  INSERT INTO alerts
    (vehicle_id, alert_type, level, message, payload, event_id)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6)
  ON CONFLICT (event_id) DO NOTHING
`;

const INSERT_DISPATCH_COMMAND_SQL = `
  INSERT INTO dispatch_commands
    (command_id, vehicle_id, task_id, command_type, payload, status)
  VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')
  ON CONFLICT (command_id) DO NOTHING
`;

export async function saveCommandAck(pg: PgClient, ack: CommandAck): Promise<void> {
  await pg.query(
    `INSERT INTO dispatch_command_acks (command_id, vehicle_id, status)
     VALUES ($1, $2, $3)
     ON CONFLICT (command_id, vehicle_id) DO UPDATE SET status = EXCLUDED.status
     WHERE dispatch_command_acks.status = 'accepted'`,
    [ack.command_id, ack.vehicle_id, ack.status],
  );
}

/**
 * PG 写入器。
 * 只负责 SQL 执行，不含业务逻辑。
 */
export function createPgWriter(pg: PgClient): PgWriter {
  return {
    async writeTelemetry(t, eventId) {
      const result = await pg.query<{ cache_is_current: boolean }>(WRITE_TELEMETRY_SQL, [
        ...telemetryToLatestParams(t),
        new Date(t.ts).toISOString(),
        JSON.stringify(t),
        eventId,
      ]);
      return result.rows[0]?.cache_is_current !== false;
    },

    async upsertVehicleLatest(t) {
      await pg.query(UPSERT_LATEST_SQL, telemetryToLatestParams(t));
    },

    async insertTelemetry(t, eventId) {
      await pg.query(INSERT_TELEMETRY_SQL, [...telemetryToPgParams(t), eventId ?? null]);
    },

    async insertAlert(a, eventId) {
      await pg.query(INSERT_ALERT_SQL, [...alertToPgParams(a), eventId ?? null]);
    },

    async insertDispatchCommand(c) {
      await pg.query(INSERT_DISPATCH_COMMAND_SQL, commandToPgParams(c));
    },
  };
}
