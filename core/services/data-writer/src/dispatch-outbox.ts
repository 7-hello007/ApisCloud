import { randomUUID } from 'node:crypto';

import { createCommandSignature, type PgClient } from '@apiscloud/libs';
import type { Envelope, MessageBus } from '@apiscloud/message-bus';
import { createEnvelope, TOPICS } from '@apiscloud/message-bus';
import { currentTrace, type ServiceTracing, type TraceCarrier } from '@apiscloud/observability';

import { commandToPgParams } from './mapper';
import type { DispatchCommandPayload } from './types';

interface OutboxRecord {
  request: unknown;
  envelope: Envelope<DispatchCommandPayload>;
  expired: boolean;
}

export async function findDispatchTask(pg: PgClient, taskId: string): Promise<OutboxRecord | null> {
  const result = await pg.query<OutboxRecord>(
    'SELECT request, envelope, expires_at <= now() AS expired FROM dispatch_task_outbox WHERE task_id = $1',
    [taskId],
  );
  return result.rows[0] ?? null;
}

export async function findDispatchTrace(
  pg: PgClient,
  commandId: string,
  vehicleId: string,
): Promise<TraceCarrier | undefined> {
  const result = await pg.query<{ carrier: TraceCarrier }>(
    `SELECT CASE WHEN o.cancel_envelope->'payload'->>'command_id' = c.command_id
                  THEN o.cancel_envelope ELSE o.envelope END AS carrier
     FROM dispatch_commands c
     JOIN dispatch_task_outbox o ON o.task_id = c.task_id
     WHERE c.command_id = $1 AND c.vehicle_id = $2
       AND c.command_id IN (o.envelope->'payload'->>'command_id',
                           o.cancel_envelope->'payload'->>'command_id')`,
    [commandId, vehicleId],
  );
  const carrier = result.rows[0]?.carrier;
  return carrier?.trace_flags === 1 ? carrier : undefined;
}

export async function enqueueDispatchTask(
  pg: PgClient,
  taskId: string,
  request: unknown,
  envelope: Envelope<DispatchCommandPayload>,
  expiresAt: Date,
): Promise<OutboxRecord> {
  return pg.transaction(async (client) => {
    const result = await client.query<OutboxRecord>(
      `INSERT INTO dispatch_task_outbox (task_id, request, envelope, expires_at)
       VALUES ($1, $2::jsonb, $3::jsonb, $4)
       ON CONFLICT (task_id) DO NOTHING
       RETURNING request, envelope, false AS expired`,
      [taskId, JSON.stringify(request), JSON.stringify(envelope), expiresAt],
    );
    if (result.rows[0]) {
      await client.query(
        `INSERT INTO dispatch_commands
         (command_id, vehicle_id, task_id, command_type, payload, status)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')`,
        commandToPgParams(envelope.payload),
      );
      return result.rows[0];
    }
    const existing = await client.query<OutboxRecord>(
      'SELECT request, envelope, expires_at <= now() AS expired FROM dispatch_task_outbox WHERE task_id = $1',
      [taskId],
    );
    return existing.rows[0];
  });
}

export async function cancelDispatchTask(
  pg: PgClient,
  taskId: string,
): Promise<'cancelled' | 'not_found' | 'cancellation_queued' | 'already_finished'> {
  return pg.transaction(async (client) => {
    const result = await client.query<{
      envelope: Envelope<DispatchCommandPayload>;
      cancelled: boolean;
      sent: boolean;
      cancel_queued: boolean;
      ack_status: string | null;
    }>(
      `SELECT outbox.envelope, cancelled_at IS NOT NULL AS cancelled,
              (published_at IS NOT NULL OR dispatch_started_at IS NOT NULL) AS sent, cancel_envelope IS NOT NULL AS cancel_queued,
              ack.status AS ack_status
       FROM dispatch_task_outbox outbox
       LEFT JOIN dispatch_command_acks ack
         ON ack.command_id = outbox.envelope->'payload'->>'command_id'
         AND ack.vehicle_id = outbox.envelope->'payload'->>'vehicle_id'
       WHERE task_id = $1 FOR UPDATE OF outbox`,
      [taskId],
    );
    const record = result.rows[0];
    if (!record) return 'not_found';
    if (record.cancelled) return 'cancelled';
    const target = record.envelope.payload;
    if (record.ack_status === 'cancelled') return 'cancelled';
    if (record.ack_status && record.ack_status !== 'accepted') return 'already_finished';
    if (record.cancel_queued) return 'cancellation_queued';

    if (record.sent) {
      const ttl = Number(process.env.DISPATCH_SIGN_TTL_SEC ?? 60);
      const signature = createCommandSignature({
        secret: process.env.DISPATCH_SIGN_SECRET ?? 'change-me-command-sign-secret',
        ttlSec: ttl,
      });
      const commandId = randomUUID();
      const issuedAt = Math.floor(Date.now() / 1000);
      const payload = { target_command_id: target.command_id };
      const signed = signature.sign({
        command_id: commandId,
        command_type: 'cancel',
        task_id: taskId,
        vehicle_id: target.vehicle_id,
        issued_at: issuedAt,
        payload,
      });
      const command: DispatchCommandPayload = {
        command_id: commandId,
        command_type: 'cancel',
        vehicle_id: target.vehicle_id,
        payload: { ...payload, task_id: taskId, issued_at: issuedAt, signed },
      };
      const envelope = createEnvelope({
        topic: TOPICS.EVENTS_COMMANDS,
        source: 'data-writer',
        payload: command,
        ...currentTrace(),
      });
      await client.query(
        `UPDATE dispatch_task_outbox
         SET cancel_envelope = $2::jsonb, cancel_expires_at = $3
         WHERE task_id = $1`,
        [taskId, JSON.stringify(envelope), new Date((issuedAt + ttl) * 1000)],
      );
      await client.query(
        `INSERT INTO dispatch_commands
         (command_id, vehicle_id, task_id, command_type, payload, status)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')`,
        commandToPgParams(command),
      );
      return 'cancellation_queued';
    }

    await client.query('UPDATE dispatch_task_outbox SET cancelled_at = now() WHERE task_id = $1', [
      taskId,
    ]);
    await client.query("UPDATE dispatch_commands SET status = 'cancelled' WHERE command_id = $1", [
      target.command_id,
    ]);
    return 'cancelled';
  });
}

export async function publishDispatchOutbox(
  pg: PgClient,
  bus: MessageBus,
  tracing?: ServiceTracing,
): Promise<boolean> {
  // Persist the attempt before Kafka I/O. Cancellation can then send a tombstone
  // even if a successful publish was followed by a crash before marking it sent.
  const next = await pg.query<{ task_id: string }>(`
    WITH candidate AS (
      SELECT task_id FROM dispatch_task_outbox
      WHERE (published_at IS NULL AND cancelled_at IS NULL AND cancel_envelope IS NULL)
         OR (cancel_envelope IS NOT NULL AND cancel_published_at IS NULL)
      ORDER BY queued_at, task_id
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE dispatch_task_outbox outbox
    SET dispatch_started_at = COALESCE(dispatch_started_at, now())
    FROM candidate WHERE outbox.task_id = candidate.task_id
    RETURNING outbox.task_id
  `);
  const candidate = next.rows[0];
  if (!candidate) return false;

  return pg.transaction(async (client) => {
    const result = await client.query<OutboxRecord & { task_id: string; is_cancel: boolean }>(
      `SELECT task_id, request, COALESCE(cancel_envelope, envelope) AS envelope,
              COALESCE(cancel_expires_at, expires_at) <= now() AS expired,
              cancel_envelope IS NOT NULL AS is_cancel
       FROM dispatch_task_outbox
       WHERE task_id = $1 AND (
         (published_at IS NULL AND cancelled_at IS NULL AND cancel_envelope IS NULL)
         OR (cancel_envelope IS NOT NULL AND cancel_published_at IS NULL)
       )
       FOR UPDATE SKIP LOCKED`,
      [candidate.task_id],
    );
    const task = result.rows[0];
    if (!task) return false;

    if (!task.expired) {
      const publish = () =>
        bus.publish(
          TOPICS.EVENTS_COMMANDS,
          { ...task.envelope, ...currentTrace() },
          { partitionKey: task.envelope.payload.vehicle_id },
        );
      await (tracing
        ? tracing.resume('dispatch.outbox.publish', task.envelope, publish)
        : publish());
    }
    await client.query(
      task.is_cancel
        ? 'UPDATE dispatch_task_outbox SET cancel_published_at = now() WHERE task_id = $1'
        : 'UPDATE dispatch_task_outbox SET published_at = now() WHERE task_id = $1',
      [task.task_id],
    );
    return true;
  });
}
