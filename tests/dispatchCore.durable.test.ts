import { loadConfig } from '@apiscloud/libs';
import { createDispatchCoreService } from '@apiscloud/dispatch-core';

import type {
  DispatchStore,
  StoredDispatchTask,
} from '../core/services/dispatch-core/src/dispatch-store';

it('returns the same durable command after dispatch-core restarts', async () => {
  let record: StoredDispatchTask | null = null;
  const store: DispatchStore = {
    async find() {
      return record;
    },
    async enqueue(request, envelope) {
      record = { request, envelope };
      return record;
    },
    async cancel() {
      return record ? 'cancelled' : 'not_found';
    },
  };
  const config = loadConfig({ NODE_ENV: 'test', MESSAGE_BUS: 'memory' });
  const first = createDispatchCoreService({ config, port: 0, dispatchStore: store });
  const next = createDispatchCoreService({ config, port: 0, dispatchStore: store });
  const task = {
    task_id: 'restart-task',
    task_type: 'passenger',
    priority: 1,
    origin: {
      lat: first.dispatchConfig.regionCenterLat,
      lng: first.dispatchConfig.regionCenterLng,
    },
  };
  const submit = (port: number, input: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/tasks`, {
      method: 'POST',
      body: JSON.stringify(input),
    });

  await first.start();
  let initial: unknown;
  try {
    first.vehicles.set('v-restart', {
      vehicle_id: 'v-restart',
      position: task.origin,
      status: 'idle',
      battery: 100,
    });
    const result = await submit(first.observability.port, task);
    expect(result.status).toBe(202);
    initial = await result.json();
    expect(initial).toMatchObject({ status: 'queued', vehicle_id: 'v-restart' });
  } finally {
    await first.stop();
  }

  await next.start();
  try {
    const result = await submit(next.observability.port, task);
    expect(result.status).toBe(202);
    expect(await result.json()).toEqual(initial);
    expect((await submit(next.observability.port, { ...task, priority: 2 })).status).toBe(409);

    const cancelled = await fetch(
      `http://127.0.0.1:${next.observability.port}/api/tasks?task_id=restart-task`,
      { method: 'DELETE' },
    );
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ status: 'cancelled' });
  } finally {
    await next.stop();
  }
});
