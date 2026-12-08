import { timingSafeEqual } from 'node:crypto';

import { CommandAckSchema, VehicleId } from '@apiscloud/libs';
import { createEnvelope, TOPICS } from '@apiscloud/message-bus';
import { currentTrace, currentTraceHeader, type ServiceTracing } from '@apiscloud/observability';
import { z } from 'zod';

import type { BusPublisher } from './bus-publisher';
import { UplinkTelemetrySchema } from './validation';

const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const heartbeat = z.object({
  vehicle_id: VehicleId,
  ts: timestamp,
  status: z.enum(['online', 'offline', 'degraded']),
});
const environment = z.object({
  source_id: z.string().min(1).max(128),
  region_id: z.string().min(1).max(128),
  ts: timestamp,
  condition: z.string().min(1).max(128),
  visibility_m: z.number().finite().nonnegative().optional(),
});
const topics = {
  telemetry: TOPICS.TELEMETRY_RAW,
  ack: TOPICS.COMMAND_ACKS,
  heartbeat: TOPICS.VEHICLE_HEARTBEATS,
  environment: TOPICS.ENVIRONMENT_REPORTS,
};
export type UplinkKind = keyof typeof topics | 'task';
export interface UplinkResponse {
  code: number;
  body: Record<string, unknown>;
}
export type ReceiveUplink = (
  kind: UplinkKind,
  input: unknown,
  traceparent?: unknown,
) => Promise<UplinkResponse>;

export function authorized(header: string | undefined, token: string | undefined): boolean {
  if (!token) return true;
  if (!header) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const provided = Buffer.from(header);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function createUplink(
  bus: BusPublisher,
  dispatchUrl: string,
  onPublished: (topic: string) => void,
  tracing: ServiceTracing,
): ReceiveUplink {
  return (kind, input, traceparent) =>
    tracing.request(`ingest.${kind}`, traceparent, async () => {
      if (kind === 'task') {
        const task = z
          .object({ constraints_json: z.string().optional() })
          .passthrough()
          .safeParse(input);
        if (!task.success) return { code: 400, body: { error: 'invalid_task' } };
        const { constraints_json: constraintsJson, ...payload } = task.data;
        if (constraintsJson !== undefined) {
          try {
            payload.constraints = JSON.parse(constraintsJson);
          } catch {
            return { code: 400, body: { error: 'invalid_constraints_json' } };
          }
        }
        const traceparent = currentTraceHeader();
        const response = await fetch(dispatchUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(traceparent && { traceparent }) },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        });
        return { code: response.status, body: (await response.json()) as Record<string, unknown> };
      }

      const schemas = {
        telemetry: UplinkTelemetrySchema,
        ack: CommandAckSchema,
        heartbeat,
        environment,
      };
      const parsed = schemas[kind].safeParse(
        kind === 'ack' && input && typeof input === 'object'
          ? { ...input, type: 'command_ack' }
          : input,
      );
      if (!parsed.success)
        return { code: 400, body: { error: 'invalid_uplink', issues: parsed.error.issues } };

      const topic = topics[kind];
      const payload = parsed.data;
      return tracing.publish(topic, async () => {
        const event = createEnvelope({ topic, payload, source: 'ingest', ...currentTrace() });
        await bus.publish(
          topic,
          event,
          'vehicle_id' in payload ? payload.vehicle_id : payload.region_id,
        );
        onPublished(topic);
        return { code: 202, body: { status: 'accepted', event_id: event.id } };
      });
    });
}
