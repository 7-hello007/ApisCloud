import http from 'node:http';

import type { HealthCheckResult, Logger, PgClient, RedisWrapper } from '@apiscloud/libs';
import { validateEnvelope } from '@apiscloud/message-bus';
import {
  currentTrace,
  type ObservabilityMetrics,
  type ServiceTracing,
} from '@apiscloud/observability';

import { cancelDispatchTask, enqueueDispatchTask, findDispatchTask } from './dispatch-outbox';
import type { DataWriterConfig, DispatchCommandPayload } from './types';
import {
  queryActiveVehicles,
  queryCommandById,
  queryRecentAlerts,
  queryRecentCommands,
  queryVehicleById,
  type QueryContext,
} from './query';

export interface DataWriterServerOptions {
  port: number;
  service: string;
  logger: Logger;
  metrics: ObservabilityMetrics;
  redis: RedisWrapper;
  pg: PgClient;
  config: DataWriterConfig;
  tracing?: ServiceTracing;
}

export interface DataWriterServer {
  start(): Promise<void>;
  stop(): Promise<void>;
  port(): number;
}

export function createDataWriterServer(options: DataWriterServerOptions): DataWriterServer {
  const { port, service, logger, metrics, redis, pg, config, tracing } = options;

  let server: http.Server | null = null;
  let actualPort = port;

  const queryCtx: QueryContext = { redis, pg, limit: config.queryLimit };

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const start = Date.now();
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';
    const pathname = url.split('?')[0];

    res.setHeader('Access-Control-Allow-Origin', '*');

    try {
      if (pathname === '/internal/dispatch/tasks') {
        const peer = req.socket.remoteAddress;
        if (peer !== '127.0.0.1' && peer !== '::1' && peer !== '::ffff:127.0.0.1') {
          res.writeHead(404).end();
          return;
        }

        const send = (status: number, data: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        };
        if (method === 'GET') {
          const id = new URL(url, 'http://localhost').searchParams.get('task_id');
          if (!id) return send(400, { error: 'missing_task_id' });
          const task = await findDispatchTask(pg, id);
          return send(task ? 200 : 404, task);
        }
        if (method === 'DELETE') {
          const id = new URL(url, 'http://localhost').searchParams.get('task_id');
          if (!id) return send(400, { error: 'missing_task_id' });
          const cancel = () => cancelDispatchTask(pg, id);
          const status = await (tracing
            ? tracing.request('dispatch.store.cancel', req.headers.traceparent, cancel)
            : cancel());
          return send(
            { cancelled: 200, cancellation_queued: 202, not_found: 404, already_finished: 409 }[
              status
            ],
            { status },
          );
        }
        if (method !== 'POST') return send(405, { error: 'method_not_allowed' });

        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += Buffer.byteLength(chunk);
          if (size <= 128 * 1024) chunks.push(Buffer.from(chunk));
        }
        if (size > 128 * 1024) return send(413, { error: 'body_too_large' });

        let body;
        let envelope;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          envelope = validateEnvelope(body.envelope);
        } catch {
          return send(400, { error: 'invalid_dispatch_task' });
        }
        const command = envelope.payload as DispatchCommandPayload;
        const taskId = body.task?.task_id;
        if (
          typeof taskId !== 'string' ||
          !taskId ||
          taskId.length > 128 ||
          command?.payload?.task_id !== taskId ||
          typeof command?.command_id !== 'string' ||
          typeof command?.vehicle_id !== 'string' ||
          envelope.topic !== 'events.commands' ||
          command.command_type !== 'dispatch' ||
          !Number.isSafeInteger(body.expiresAt) ||
          !Number.isFinite(new Date(body.expiresAt).getTime())
        ) {
          return send(400, { error: 'invalid_dispatch_task' });
        }
        const enqueue = () =>
          enqueueDispatchTask(
            pg,
            taskId,
            body.task,
            { ...envelope, payload: command, ...currentTrace() },
            new Date(body.expiresAt),
          );
        const record = await (tracing
          ? tracing.request('dispatch.store.enqueue', req.headers.traceparent, enqueue)
          : enqueue());
        return send(200, record);
      }

      // /health
      if (pathname === '/health' && method === 'GET') {
        const checks: Record<string, HealthCheckResult> = {};
        let overall: 'ok' | 'degraded' | 'down' = 'ok';

        checks.self = { status: 'ok', message: 'data-writer running' };

        try {
          checks.redis = await redis.health();
          if (checks.redis.status === 'down') overall = 'down';
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          checks.redis = { status: 'down', message };
          overall = 'down';
        }

        try {
          checks.pg = await pg.health();
          if (checks.pg.status === 'down') overall = 'down';
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          checks.pg = { status: 'down', message };
          overall = 'down';
        }

        const status = overall === 'down' ? 503 : 200;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: overall,
            service,
            timestamp: new Date().toISOString(),
            checks,
          }),
        );
        return;
      }

      // /metrics
      if (pathname === '/metrics' && method === 'GET') {
        const body = await metrics.registry.metrics();
        res.writeHead(200, { 'Content-Type': metrics.registry.contentType() });
        res.end(body);
        return;
      }

      // /api/query/vehicles/active
      if (pathname === '/api/query/vehicles/active' && method === 'GET') {
        const rows = await queryActiveVehicles(queryCtx);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ count: rows.length, vehicles: rows }));
        return;
      }

      // /api/query/vehicles/:id
      const vehicleMatch = pathname.match(/^\/api\/query\/vehicles\/([^/]+)$/);
      if (vehicleMatch && method === 'GET') {
        const vehicleId = decodeURIComponent(vehicleMatch[1]);
        const row = await queryVehicleById(queryCtx, vehicleId);
        if (!row) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not_found', vehicle_id: vehicleId }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(row));
        return;
      }

      // /api/query/alerts/recent
      if (pathname === '/api/query/alerts/recent' && method === 'GET') {
        const rows = await queryRecentAlerts(queryCtx);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ count: rows.length, alerts: rows }));
        return;
      }

      // /api/query/commands/recent
      if (pathname === '/api/query/commands/recent' && method === 'GET') {
        const rows = await queryRecentCommands(queryCtx);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ count: rows.length, commands: rows }));
        return;
      }

      const commandMatch = pathname.match(/^\/api\/query\/commands\/([^/]+)$/);
      if (commandMatch && method === 'GET') {
        const command = await queryCommandById(queryCtx, decodeURIComponent(commandMatch[1]));
        res.writeHead(command ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(command ?? { error: 'not_found' }));
        return;
      }

      // 404
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found', path: pathname }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ path: pathname, err: message }, '查询失败');
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: message }));
      }
    } finally {
      const durationSec = (Date.now() - start) / 1000;
      metrics.httpRequests.inc({ method, path: pathname, status: '200' });
      metrics.httpDuration.observe({ method, path: pathname }, durationSec);
    }
  };

  return {
    async start() {
      await new Promise<void>((resolve, reject) => {
        server = http.createServer((req, res) => {
          void handler(req, res);
        });
        server.on('error', (err) => {
          logger.error({ err: err.message }, 'data-writer 服务器错误');
          reject(err);
        });
        server.listen(port, () => {
          const addr = server!.address();
          if (addr && typeof addr === 'object') actualPort = addr.port;
          logger.info({ port: actualPort, service }, 'data-writer HTTP 服务器已启动');
          resolve();
        });
      });
    },

    async stop() {
      if (!server) return;
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
      server = null;
    },

    port() {
      return actualPort;
    },
  };
}
