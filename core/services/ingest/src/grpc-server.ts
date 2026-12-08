import { join } from 'node:path';

import * as grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';

import { authorized, type ReceiveUplink, type UplinkKind } from './uplink';

export const INGEST_PROTO = join(__dirname, '..', 'proto', 'ingest-v2.proto');

const methods = {
  reportTelemetry: 'telemetry',
  reportCommandAck: 'ack',
  reportHeartbeat: 'heartbeat',
  reportEnvironment: 'environment',
  submitTask: 'task',
} as const satisfies Record<string, UplinkKind>;

export function loadIngestGrpc() {
  return grpc.loadPackageDefinition(
    loadSync(INGEST_PROTO, { keepCase: true, longs: Number }),
  ) as unknown as {
    apiscloud: { ingest: { v2: { Ingest: grpc.ServiceClientConstructor } } };
  };
}

export function createIngestGrpcServer(address: string, receive: ReceiveUplink, token?: string) {
  const server = new grpc.Server({ 'grpc.max_receive_message_length': 64 * 1024 });
  const { Ingest } = loadIngestGrpc().apiscloud.ingest.v2;
  function handler(kind: UplinkKind): grpc.handleUnaryCall<unknown, Record<string, unknown>> {
    return (call, callback) => {
      const header = call.metadata.get('authorization')[0];
      if (!authorized(typeof header === 'string' ? header : undefined, token)) {
        callback({ code: grpc.status.UNAUTHENTICATED, message: 'Unauthorized' });
        return;
      }
      void receive(kind, call.request, call.metadata.get('traceparent')[0]).then(
        ({ code, body }) => {
          if (code >= 200 && code < 300) {
            callback(null, body);
          } else {
            const mapped =
              code === 400
                ? grpc.status.INVALID_ARGUMENT
                : code === 409
                  ? grpc.status.FAILED_PRECONDITION
                  : grpc.status.UNAVAILABLE;
            callback({
              code: mapped,
              message: String(body.error ?? body.status ?? 'Uplink unavailable'),
            });
          }
        },
        () => callback({ code: grpc.status.UNAVAILABLE, message: 'Uplink unavailable' }),
      );
    };
  }
  server.addService(
    Ingest.service,
    Object.fromEntries(Object.entries(methods).map(([method, kind]) => [method, handler(kind)])),
  );
  return {
    start: () =>
      new Promise<number>((resolve, reject) =>
        server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (error, port) => {
          if (error) reject(error);
          else resolve(port);
        }),
      ),
    stop: () => server.forceShutdown(),
  };
}
