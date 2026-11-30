import { createServer } from 'node:http';

import { loadConfig } from '@apiscloud/libs';
import { createIngestService } from '@apiscloud/ingest';
import { MemoryAdapter, TOPICS } from '@apiscloud/message-bus';

import {
  ChannelCredentials,
  Metadata,
  status,
} from '../core/services/ingest/node_modules/@grpc/grpc-js';
import { loadIngestGrpc } from '../core/services/ingest/src/grpc-server';

it('uses the same uplink rules for gRPC events and forwards tasks to dispatch-core', async () => {
  const dispatch = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const task = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(202).end(JSON.stringify({ status: 'queued', task_id: task.task_id }));
  });
  await new Promise<void>((resolve) => dispatch.listen(0, '127.0.0.1', resolve));
  const address = dispatch.address();
  if (!address || typeof address === 'string') throw new Error('No dispatch port');
  const mqtt = {
    connect: async () => {},
    subscribe: async () => {},
    publish: async () => {},
    health: async () => ({ status: 'ok' as const }),
    close: async () => {},
  };
  const bus = new MemoryAdapter();
  const publish = jest.spyOn(bus, 'publish');
  const { Ingest } = loadIngestGrpc().apiscloud.ingest.v2;
  const service = createIngestService({
    config: loadConfig({ NODE_ENV: 'test' }),
    port: 0,
    grpcAddress: '127.0.0.1:0',
    dispatchUrl: `http://127.0.0.1:${address.port}/api/tasks`,
    uplinkToken: 'test-key',
    bus,
    mqttSubscriber: mqtt,
    mqttPublisher: mqtt,
  });
  await service.start();
  const client = new Ingest(`127.0.0.1:${service.grpcPort}`, ChannelCredentials.createInsecure());
  const call = (method: string, request: object, authenticated = true) => {
    const rpc = Ingest.service[method];
    const metadata = new Metadata();
    if (authenticated) metadata.set('authorization', 'Bearer test-key');
    return new Promise<unknown>((resolve, reject) => {
      client.makeUnaryRequest(
        rpc.path,
        rpc.requestSerialize,
        rpc.responseDeserialize,
        request,
        metadata,
        (err, reply) => (err ? reject(err) : resolve(reply)),
      );
    });
  };
  try {
    await expect(call('ReportHeartbeat', { vehicle_id: 'v-grpc' }, false)).rejects.toMatchObject({
      code: status.UNAUTHENTICATED,
    });
    await expect(
      call('ReportTelemetry', { vehicle_id: 'v-grpc', ts: Date.now() }),
    ).rejects.toMatchObject({ code: status.INVALID_ARGUMENT });
    await expect(
      call('ReportHeartbeat', { vehicle_id: 'v-grpc', ts: Date.now(), status: 'online' }),
    ).resolves.toMatchObject({ status: 'accepted' });
    expect(publish).toHaveBeenCalledWith(TOPICS.VEHICLE_HEARTBEATS, expect.anything(), {
      partitionKey: 'v-grpc',
    });
    await expect(
      call('ReportEnvironment', {
        source_id: 'weather',
        region_id: 'region-1',
        ts: Date.now(),
        condition: 'clear',
      }),
    ).resolves.toMatchObject({ status: 'accepted' });
    await expect(
      call('ReportCommandAck', {
        vehicle_id: 'v-grpc',
        command_id: 'command-1',
        status: 'completed',
      }),
    ).resolves.toMatchObject({ status: 'accepted' });
    await expect(call('SubmitTask', { task_id: 'grpc-task' })).resolves.toMatchObject({
      status: 'queued',
      task_id: 'grpc-task',
    });
  } finally {
    client.close();
    await service.stop();
    await new Promise<void>((resolve) => dispatch.close(() => resolve()));
  }
});
