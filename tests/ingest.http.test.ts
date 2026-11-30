import { loadConfig } from '@apiscloud/libs';
import { createIngestService } from '@apiscloud/ingest';
import { MemoryAdapter, TOPICS } from '@apiscloud/message-bus';

it('validates HTTP telemetry and publishes it using the vehicle partition key', async () => {
  const mqtt = {
    connect: async () => {},
    subscribe: async () => {},
    publish: async () => {},
    health: async () => ({ status: 'ok' as const }),
    close: async () => {},
  };
  const bus = new MemoryAdapter();
  const publish = jest.spyOn(bus, 'publish');
  const service = createIngestService({
    config: loadConfig({ NODE_ENV: 'test' }),
    port: 0,
    bus,
    uplinkToken: 'local-uplink-test',
    mqttSubscriber: mqtt,
    mqttPublisher: mqtt,
  });
  await service.start();
  try {
    const url = `http://127.0.0.1:${service.observability.port}/api/v2/telemetry`;
    const send = (body: unknown, authenticated = true) =>
      fetch(url, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: authenticated
          ? { authorization: 'Bearer gateway-token', 'x-ingest-token': 'local-uplink-test' }
          : {},
      });
    expect((await send({}, false)).status).toBe(401);
    expect((await send({ data: 'x'.repeat(64 * 1024) })).status).toBe(413);
    expect((await send({ vehicle_id: 'v-http' })).status).toBe(400);
    expect(
      (
        await send({
          vehicle_id: 'v-http',
          ts: Date.now(),
          lat: 31,
          lng: 121,
          heading: 0,
          speed: 0,
          battery: 80,
          status: 'idle',
        })
      ).status,
    ).toBe(202);
    expect(publish).toHaveBeenCalledWith(
      TOPICS.TELEMETRY_RAW,
      expect.objectContaining({ payload: expect.objectContaining({ vehicle_id: 'v-http' }) }),
      { partitionKey: 'v-http' },
    );
  } finally {
    await service.stop();
  }
});
