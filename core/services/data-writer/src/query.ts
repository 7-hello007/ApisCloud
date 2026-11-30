import type { PgClient, RedisWrapper } from '@apiscloud/libs';

import type { AlertQueryRow, CommandQueryRow, VehicleQueryRow } from './types';

export interface QueryContext {
  redis: RedisWrapper;
  pg: PgClient;
  limit: number;
}

const ACTIVE_VEHICLES_KEY = 'vehicles:active';
const RECENT_ALERTS_KEY = 'alerts:recent';

/**
 * 把 NUMERIC 字段显式转 float8，避免 pg 返回字符串。
 */
const VEHICLE_SELECT_FIELDS = `
  vehicle_id,
  status,
  battery::float8   AS battery,
  lat,
  lng,
  heading::float8   AS heading,
  speed::float8     AS speed,
  updated_at
`;

/**
 * 查活跃车辆列表。
 */
export async function queryActiveVehicles(ctx: QueryContext): Promise<VehicleQueryRow[]> {
  const client = ctx.redis.raw();

  const ids = (await client.smembers(ACTIVE_VEHICLES_KEY)) as string[];
  const limitedIds = ids.slice(0, ctx.limit);

  if (limitedIds.length === 0) return [];

  const placeholders = limitedIds.map((_, i) => `$${i + 1}`).join(',');
  const sql = `
    SELECT ${VEHICLE_SELECT_FIELDS}
    FROM vehicle_latest
    WHERE vehicle_id IN (${placeholders})
    ORDER BY updated_at DESC
  `;
  const result = await ctx.pg.query<VehicleQueryRow>(sql, limitedIds);
  return result.rows;
}

/**
 * 按 ID 查单车最新状态。
 */
export async function queryVehicleById(
  ctx: QueryContext,
  vehicleId: string,
): Promise<VehicleQueryRow | null> {
  const sql = `
    SELECT ${VEHICLE_SELECT_FIELDS}
    FROM vehicle_latest
    WHERE vehicle_id = $1
  `;
  const result = await ctx.pg.query<VehicleQueryRow>(sql, [vehicleId]);
  return result.rows[0] ?? null;
}

/**
 * 查最近告警。
 */
export async function queryRecentAlerts(ctx: QueryContext): Promise<AlertQueryRow[]> {
  const client = ctx.redis.raw();
  const raws = (await client.lrange(RECENT_ALERTS_KEY, 0, ctx.limit - 1)) as string[];

  return raws.map((raw) => {
    const parsed = JSON.parse(raw) as {
      vehicle_id: string;
      alert_type: string;
      level: string;
      message: string;
      ts?: number;
    };
    return {
      vehicle_id: parsed.vehicle_id,
      alert_type: parsed.alert_type,
      level: parsed.level,
      message: parsed.message,
      created_at: new Date(parsed.ts ?? Date.now()).toISOString(),
    };
  });
}

const COMMAND_SELECT = `
  SELECT dispatch_commands.command_id, dispatch_commands.vehicle_id,
         dispatch_commands.task_id, dispatch_commands.command_type,
         CASE
           WHEN ack.status IS NOT NULL AND ack.status <> 'accepted' THEN ack.status
           WHEN outbox.envelope->'payload'->>'command_id' = dispatch_commands.command_id
                AND outbox.cancel_envelope IS NOT NULL AND outbox.cancel_expires_at > now()
                AND cancel_ack.status IS NULL THEN 'cancel_pending'
           WHEN ack.status IS NOT NULL THEN ack.status
           WHEN dispatch_commands.status = 'pending' AND (
             CASE WHEN dispatch_commands.command_type = 'cancel' THEN outbox.cancel_expires_at
                  ELSE outbox.expires_at END
           ) <= now() THEN 'timed_out'
           ELSE dispatch_commands.status
         END AS status, dispatch_commands.issued_at
  FROM dispatch_commands
  LEFT JOIN dispatch_command_acks ack ON ack.command_id = dispatch_commands.command_id
    AND ack.vehicle_id = dispatch_commands.vehicle_id
  LEFT JOIN dispatch_task_outbox outbox ON outbox.task_id = dispatch_commands.task_id
    AND dispatch_commands.command_id IN (
      outbox.envelope->'payload'->>'command_id', outbox.cancel_envelope->'payload'->>'command_id'
    )
  LEFT JOIN dispatch_command_acks cancel_ack
    ON cancel_ack.command_id = outbox.cancel_envelope->'payload'->>'command_id'
    AND cancel_ack.vehicle_id = dispatch_commands.vehicle_id
`;

export async function queryCommandById(
  ctx: QueryContext,
  id: string,
): Promise<CommandQueryRow | null> {
  const result = await ctx.pg.query<CommandQueryRow>(
    `${COMMAND_SELECT} WHERE dispatch_commands.command_id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

/**
 * 查最近的调度命令。
 */
export async function queryRecentCommands(ctx: QueryContext): Promise<CommandQueryRow[]> {
  const sql = `
    ${COMMAND_SELECT}
    ORDER BY issued_at DESC
    LIMIT $1
  `;
  const result = await ctx.pg.query<CommandQueryRow>(sql, [ctx.limit]);
  return result.rows;
}
