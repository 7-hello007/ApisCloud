import { TOPICS, type Envelope, type MessageBus } from '@apiscloud/message-bus';

export interface BusPublisher {
  publish(topic: string, env: Envelope, partitionKey?: string): Promise<void>;
  flush(): Promise<void>;
}

/**
 * 总线发布器。
 * 封装 MessageBus.publish，默认 partitionKey 用 source。
 */
export function createBusPublisher(bus: MessageBus): BusPublisher {
  const sendBatch = bus.publishBatch?.bind(bus);
  const pending: {
    envelope: Envelope;
    partitionKey: string;
    resolve(): void;
    reject(err: unknown): void;
  }[] = [];
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;

  function schedule() {
    if (timer || active || pending.length === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, 5);
  }

  function drain(): Promise<void> {
    if (active) return active;
    active = (async () => {
      while (pending.length > 0) {
        const batch = pending.splice(0, 200);
        try {
          await sendBatch!(TOPICS.TELEMETRY_RAW, batch);
          for (const record of batch) record.resolve();
        } catch (err) {
          for (const record of batch) record.reject(err);
        }
      }
    })().finally(() => {
      active = undefined;
      schedule();
    });
    return active;
  }

  return {
    async publish(topic, env, partitionKey = env.source) {
      if (!sendBatch || topic !== TOPICS.TELEMETRY_RAW) {
        return bus.publish(topic, env, { partitionKey });
      }
      if (pending.length >= 20000) throw new Error('Telemetry publish buffer is full');
      await new Promise<void>((resolve, reject) => {
        pending.push({ envelope: env, partitionKey, resolve, reject });
        schedule();
      });
    },
    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      do {
        await drain();
      } while (pending.length > 0);
    },
  };
}
