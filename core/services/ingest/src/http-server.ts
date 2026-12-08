import type { ObservabilityOptions } from '@apiscloud/observability';

import { authorized, type ReceiveUplink, type UplinkKind } from './uplink';

const routes = {
  telemetry: 'telemetry',
  'command-acks': 'ack',
  heartbeats: 'heartbeat',
  environment: 'environment',
  tasks: 'task',
} as const satisfies Record<string, UplinkKind>;

export function createIngestHttpRoutes(
  receive: ReceiveUplink,
  token?: string,
): NonNullable<ObservabilityOptions['routes']> {
  return Object.fromEntries(
    Object.entries(routes).map(([path, kind]) => [
      `POST /api/v2/${path}`,
      async (req, res) => {
        const send = (code: number, body: unknown) => {
          res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        };
        const ingressToken = req.headers['x-ingest-token'];
        const credentials =
          typeof ingressToken === 'string' ? `Bearer ${ingressToken}` : req.headers.authorization;
        if (!authorized(credentials, token)) {
          req.resume();
          return send(401, { error: 'unauthorized' });
        }
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += Buffer.byteLength(chunk);
          if (size > 64 * 1024) {
            req.resume();
            return send(413, { error: 'body_too_large' });
          }
          chunks.push(Buffer.from(chunk));
        }
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return send(400, { error: 'invalid_json' });
        }
        try {
          const result = await receive(kind, body, req.headers.traceparent);
          send(result.code, result.body);
        } catch {
          send(503, { error: 'uplink_unavailable' });
        }
      },
    ]),
  );
}
