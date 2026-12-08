import type { Envelope } from '@apiscloud/message-bus';
import { currentTraceHeader } from '@apiscloud/observability';

import type { BuiltCommand } from './command-builder';
import type { DispatchTask } from './types';

export interface StoredDispatchTask {
  request: unknown;
  envelope: Envelope<BuiltCommand>;
}

export interface DispatchStore {
  cancel(
    taskId: string,
  ): Promise<'cancelled' | 'cancellation_queued' | 'not_found' | 'already_finished'>;
  find(taskId: string): Promise<StoredDispatchTask | null>;
  enqueue(
    task: DispatchTask,
    envelope: Envelope<BuiltCommand>,
    expiresAt: number,
  ): Promise<StoredDispatchTask>;
}

export function createDispatchStore(port: number): DispatchStore {
  const url = `http://127.0.0.1:${port}/internal/dispatch/tasks`;
  return {
    async cancel(taskId) {
      const traceparent = currentTraceHeader();
      const response = await fetch(`${url}?task_id=${encodeURIComponent(taskId)}`, {
        method: 'DELETE',
        headers: traceparent ? { traceparent } : undefined,
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 200) return 'cancelled';
      if (response.status === 404) return 'not_found';
      if (response.status === 202) return 'cancellation_queued';
      if (response.status === 409) return 'already_finished';
      throw new Error(`Task cancellation failed: HTTP ${response.status}`);
    },

    async find(taskId) {
      const response = await fetch(`${url}?task_id=${encodeURIComponent(taskId)}`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Task lookup failed: HTTP ${response.status}`);
      return (await response.json()) as StoredDispatchTask;
    },

    async enqueue(task, envelope, expiresAt) {
      const traceparent = currentTraceHeader();
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(traceparent && { traceparent }) },
        body: JSON.stringify({ task, envelope, expiresAt }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`Task persistence failed: HTTP ${response.status}`);
      return (await response.json()) as StoredDispatchTask;
    },
  };
}
