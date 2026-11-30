import { loadConfig } from '@apiscloud/libs';
import { createDispatchCoreService } from '@apiscloud/dispatch-core';

it('reports invalid tasks and tasks with no candidates over HTTP', async () => {
  const service = createDispatchCoreService({
    config: loadConfig({ NODE_ENV: 'test', MESSAGE_BUS: 'memory' }),
    port: 0,
  });
  await service.start();
  try {
    const url = `http://127.0.0.1:${service.observability.port}/api/tasks`;
    const submit = (body: unknown) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await submit({})).status).toBe(400);
    const response = await submit({
      task_id: 'task-http',
      task_type: 'passenger',
      priority: 1,
      origin: { lat: 0, lng: 0 },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ status: 'no_candidates' });
  } finally {
    await service.stop();
  }
});
