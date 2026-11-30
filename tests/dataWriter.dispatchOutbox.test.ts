import type { PgClient } from '@apiscloud/libs';
import { createEnvelope, TOPICS, type MessageBus } from '@apiscloud/message-bus';

import { publishDispatchOutbox } from '../core/services/data-writer/src/dispatch-outbox';

it('keeps a task queued after a publish error and retries its original command ID', async () => {
  const envelope = createEnvelope({
    topic: TOPICS.EVENTS_COMMANDS,
    source: 'dispatch-core',
    payload: { vehicle_id: 'vehicle-1', command_id: 'command-1' },
  });
  const query = jest.fn().mockResolvedValue({
    rows: [{ task_id: 'task-1', envelope, expired: false }],
  });
  const pg = {
    query: jest.fn().mockResolvedValue({ rows: [{ task_id: 'task-1' }] }),
    transaction: (fn: (client: { query: typeof query }) => Promise<boolean>) => fn({ query }),
  } as unknown as PgClient;
  const publish = jest.fn().mockRejectedValueOnce(new Error('Kafka unavailable'));
  const bus = { publish } as unknown as MessageBus;

  await expect(publishDispatchOutbox(pg, bus)).rejects.toThrow('Kafka unavailable');
  expect(query).toHaveBeenCalledTimes(1);

  await expect(publishDispatchOutbox(pg, bus)).resolves.toBe(true);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
  expect(query.mock.calls.at(-1)?.[1]).toEqual(['task-1']);
});

it('does not send an expired command', async () => {
  const query = jest.fn().mockResolvedValue({ rows: [{ task_id: 'expired', expired: true }] });
  const pg = {
    query: jest.fn().mockResolvedValue({ rows: [{ task_id: 'task-1' }] }),
    transaction: (fn: (client: { query: typeof query }) => Promise<boolean>) => fn({ query }),
  } as unknown as PgClient;
  const publish = jest.fn();
  await expect(publishDispatchOutbox(pg, { publish } as unknown as MessageBus)).resolves.toBe(true);
  expect(publish).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledTimes(2);
});
