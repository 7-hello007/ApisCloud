const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const { createJwt, createMqtt, loadConfig } = require('../core/libs/dist');
const { loadIngestGrpc } = require('../core/services/ingest/dist/grpc-server');
const {
  ChannelCredentials,
  Metadata,
} = require('../core/services/ingest/node_modules/@grpc/grpc-js');

async function poll(label, check) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(250);
  }
  throw new Error(`Timed out: ${label}`);
}

async function run() {
  const { JWT_SECRET, INGEST_UPLINK_TOKEN } = process.env;
  assert.ok(JWT_SECRET && INGEST_UPLINK_TOKEN, 'Run this smoke check inside the Gateway container');
  const testId = `compose-smoke-${randomUUID()}`;
  const vehicle = `${testId}-vehicle`;
  const jwt = createJwt({ secret: JWT_SECRET }).sign({ sub: testId, role: 'admin' }, '2m');
  const headers = {
    authorization: `Bearer ${jwt}`,
    'x-ingest-token': INGEST_UPLINK_TOKEN,
    'content-type': 'application/json',
  };
  const base = 'http://127.0.0.1:9101';
  const request = (path, method = 'GET', body) =>
    fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });

  for (const port of [9101, 9103, 9104, 9105, 9108]) {
    await poll(`service on port ${port}`, () =>
      fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }).then(
        (response) => response.ok,
        () => false,
      ),
    );
  }
  assert.equal((await fetch(base + '/api/proxy/data-writer/health')).status, 401);

  const mqtt = createMqtt(loadConfig({ SERVICE_NAME: 'compose-smoke' }));
  const { Ingest } = loadIngestGrpc().apiscloud.ingest.v2;
  const grpc = new Ingest('127.0.0.1:50051', ChannelCredentials.createInsecure());
  try {
    const commands = new Map();
    await mqtt.connect();
    await mqtt.subscribe(
      'commands/+',
      (_topic, value) => {
        try {
          const command = JSON.parse(value);
          if (command.payload?.task_id === testId) commands.set(command.command_id, command);
        } catch {
          // This subscription shares the smoke environment with all command producers.
        }
      },
      1,
    );

    const origin = { lat: 31.23, lng: 121.47 };
    const ingest = '/api/proxy/ingest/api/v2';
    const writer = '/api/proxy/data-writer/api/query';
    const telemetry = await request(ingest + '/telemetry', 'POST', {
      vehicle_id: vehicle,
      ts: Date.now(),
      ...origin,
      speed: 0,
      heading: 0,
      battery: 90,
      status: 'idle',
    });
    assert.equal(telemetry.status, 202);
    await poll(
      'telemetry persisted',
      async () => (await request(`${writer}/vehicles/${vehicle}`)).status === 200,
    );

    let task;
    await poll('task queued', async () => {
      const response = await request(ingest + '/tasks', 'POST', {
        task_id: testId,
        task_type: 'passenger',
        priority: 5,
        origin,
      });
      const result = await response.json();
      if (response.status === 409 && result.status === 'no_candidates') return false;
      assert.equal(response.status, 202);
      task = result;
      return true;
    });
    await poll('signed MQTT command', () => commands.has(task.command_id));
    const command = commands.get(task.command_id);
    assert.equal(command.command_type, 'dispatch');
    assert.equal(command.vehicle_id, task.vehicle_id);
    assert.ok(command.payload.signed.signature);

    const ack = Ingest.service.ReportCommandAck;
    const metadata = new Metadata();
    metadata.set('authorization', `Bearer ${INGEST_UPLINK_TOKEN}`);
    const receipt = await new Promise((resolve, reject) =>
      grpc.makeUnaryRequest(
        ack.path,
        ack.requestSerialize,
        ack.responseDeserialize,
        { command_id: command.command_id, vehicle_id: command.vehicle_id, status: 'completed' },
        metadata,
        { deadline: Date.now() + 8000 },
        (err, response) => (err ? reject(err) : resolve(response)),
      ),
    );
    assert.equal(receipt.status, 'accepted');
    await poll('command completed', async () => {
      const response = await request(`${writer}/commands/${command.command_id}`);
      return response.ok && (await response.json()).status === 'completed';
    });
    process.stdout.write(
      'Compose smoke passed: 5 services, JWT, HTTP persistence, signed MQTT, gRPC ACK\n',
    );
  } finally {
    grpc.close();
    await mqtt.close();
  }
}

run().catch((err) => {
  process.stderr.write(`${err.stack ?? err}\n`);
  process.exitCode = 1;
});
