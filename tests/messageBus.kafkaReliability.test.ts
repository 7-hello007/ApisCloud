import { Kafka } from 'kafkajs';
import { loadConfig } from '@apiscloud/libs';
import { createEnvelope, serializeEnvelope, TOPICS } from '@apiscloud/message-bus';

import { KafkaAdapter } from '../shared/message-bus/adapters/kafka';

jest.mock('kafkajs', () => ({ Kafka: jest.fn() }));

function setup() {
  const run = jest.fn().mockResolvedValue(undefined);
  const send = jest.fn().mockResolvedValue(undefined);
  const connect = jest.fn().mockResolvedValue(undefined);
  jest.mocked(Kafka).mockImplementation(
    () =>
      ({
        consumer: () => ({ connect, subscribe: connect, run }),
        producer: () => ({ connect, send }),
      }) as unknown as Kafka,
  );
  return { run, send, bus: new KafkaAdapter(loadConfig({ NODE_ENV: 'test' })) };
}

it('retries writes, preserves the original event in the DLQ, and rejects if the DLQ is down', async () => {
  const { run, send, bus } = setup();
  const handler = jest.fn().mockRejectedValue(new Error('storage unavailable'));
  await bus.connect();
  await bus.subscribe(TOPICS.TELEMETRY_RAW, handler, {
    deadLetterTopic: TOPICS.DATA_WRITER_DLQ,
  });
  const envelope = createEnvelope({ topic: TOPICS.TELEMETRY_RAW, source: 'test', payload: {} });
  const record = {
    partition: 2,
    message: { offset: '123', value: serializeEnvelope(envelope), key: Buffer.from('v-1') },
    heartbeat: jest.fn().mockResolvedValue(undefined),
  };
  await run.mock.calls[0][0].eachMessage(record);
  expect(handler).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenCalledTimes(1);
  const [batch] = send.mock.calls[0];
  expect(batch.topic).toBe(TOPICS.DATA_WRITER_DLQ);
  expect(JSON.parse(batch.messages[0].value.toString()).payload).toMatchObject({
    offset: '123',
    partition: 2,
    key: 'v-1',
    envelope,
  });
  send.mockRejectedValueOnce(new Error('DLQ unavailable'));
  await expect(run.mock.calls[0][0].eachMessage(record)).rejects.toThrow('DLQ unavailable');
});

it('finishes a transiently failed write without a dead-letter message', async () => {
  const { run, send, bus } = setup();
  const handler = jest.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue(null);
  await bus.connect();
  await bus.subscribe(TOPICS.TELEMETRY_RAW, handler, { deadLetterTopic: TOPICS.DATA_WRITER_DLQ });
  const envelope = createEnvelope({ topic: TOPICS.TELEMETRY_RAW, source: 'test', payload: {} });
  await run.mock.calls[0][0].eachMessage({
    partition: 0,
    message: { offset: '1', value: serializeEnvelope(envelope) },
    heartbeat: jest.fn().mockResolvedValue(undefined),
  });
  expect(handler).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it('falls back to ordered single writes and resolves offsets only for handled records', async () => {
  const { run, bus } = setup();
  await bus.connect();
  const handler = jest.fn().mockResolvedValue(undefined);
  const batchHandler = jest.fn().mockRejectedValue(new Error('bulk write unavailable'));
  await bus.subscribe(TOPICS.TELEMETRY_RAW, handler, { batchHandler });
  const events = [1, 2].map((index) =>
    createEnvelope({ topic: TOPICS.TELEMETRY_RAW, source: 'test', payload: { index } }),
  );
  const resolveOffset = jest.fn();
  await run.mock.calls[0][0].eachBatch({
    batch: {
      topic: TOPICS.TELEMETRY_RAW,
      partition: 0,
      messages: events.map((event, index) => ({
        offset: String(index),
        value: serializeEnvelope(event),
      })),
    },
    resolveOffset,
    heartbeat: jest.fn().mockResolvedValue(undefined),
    isRunning: () => true,
    isStale: () => false,
  });
  expect(batchHandler).toHaveBeenCalledWith(events);
  expect(handler.mock.calls).toEqual(events.map((event) => [event]));
  expect(resolveOffset.mock.calls).toEqual([['0'], ['1']]);
});
