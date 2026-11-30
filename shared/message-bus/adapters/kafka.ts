import type { HealthCheckResult } from '@apiscloud/libs';
import { Kafka, type Consumer, type EachMessagePayload, type Producer } from 'kafkajs';
import type { AppConfig } from '@apiscloud/libs';

import { createEnvelope, parseEnvelope, serializeEnvelope, type Envelope } from '../envelope';
import type {
  MessageBus,
  MessageHandler,
  PublishOptions,
  SubscribeOptions,
  Subscription,
} from '../interface';

/**
 * Kafka 适配器。
 * 支持消费者组、分区键、消费位点提交。
 *
 * 关键设计：每个 topic 用独立的 Kafka 消费组。
 * Kafka 里同一 groupId 的所有 member 必须订阅相同的 topic 集合，
 * 否则会无限 rebalance。为了让一个服务能订阅多个 topic，
 * 这里把 baseGroupId 和 topic 名拼成复合 groupId：
 *   <baseGroupId>--<topic 去点>
 * 例如 baseGroupId = 'apiscloud-data-writer'，topic = 'telemetry.raw'
 * 实际 groupId = 'apiscloud-data-writer--telemetry-raw'
 * 多实例部署时，同 topic 仍共享同一 groupId，保留负载均衡能力。
 */
export class KafkaAdapter implements MessageBus {
  readonly type = 'kafka' as const;

  private readonly kafka: Kafka;
  private producer: Producer | null = null;
  private readonly consumers = new Map<string, Consumer>();
  private connected = false;

  constructor(config: AppConfig) {
    const brokers = config.KAFKA_BROKERS.split(',').map((b) => b.trim());
    this.kafka = new Kafka({
      clientId: config.KAFKA_CLIENT_ID,
      brokers,
    });
  }

  async connect(): Promise<void> {
    this.producer = this.kafka.producer();
    await this.producer.connect();
    this.connected = true;
  }

  async publish(topic: string, env: Envelope, options?: PublishOptions): Promise<void> {
    this.ensureConnected();
    if (!this.producer) {
      throw new Error('Kafka producer 未初始化');
    }
    await this.producer.send({
      topic,
      messages: [
        {
          key: options?.partitionKey ?? env.source,
          value: serializeEnvelope(env),
        },
      ],
    });
  }

  async publishBatch(
    topic: string,
    records: { envelope: Envelope; partitionKey: string }[],
  ): Promise<void> {
    this.ensureConnected();
    if (!this.producer) throw new Error('Kafka producer 未初始化');
    await this.producer.send({
      topic,
      messages: records.map(({ envelope, partitionKey }) => ({
        key: partitionKey,
        value: serializeEnvelope(envelope),
      })),
    });
  }

  async subscribe(
    topic: string,
    handler: MessageHandler,
    options?: SubscribeOptions,
  ): Promise<Subscription> {
    this.ensureConnected();

    const consumers = this.consumers;
    const kafkaGroupId = buildGroupId(options?.groupId, topic);
    const consumer = this.kafka.consumer({ groupId: kafkaGroupId });

    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: false });

    const eachMessage = async ({ message, partition, heartbeat }: EachMessagePayload) => {
      if (!options?.deadLetterTopic && !message.value) return;

      let failure: unknown;
      let env: Envelope | undefined;
      let phase = 'decode';
      try {
        if (!message.value) throw new Error('Kafka message has no value');
        env = parseEnvelope(message.value);
        if (options?.filter && !options.filter(env)) return;
        phase = 'handler';
        for (let attempt = 1; ; attempt++) {
          try {
            await handler(env);
            return;
          } catch (err) {
            if (!options?.deadLetterTopic || attempt >= 3) throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          await heartbeat();
        }
      } catch (err) {
        failure = err;
      }

      const error = failure instanceof Error ? failure.message : String(failure);
      if (!options?.deadLetterTopic) {
        // eslint-disable-next-line no-console
        console.error(`[kafka-adapter] 消息处理失败 topic=${topic}: ${error}`);
        return;
      }
      // Kafka 只有在处理器返回成功后才允许推进当前位点。
      // DLQ 发布失败时抛出，保留源记录供下次消费。
      const deadLetter = createEnvelope({
        topic: options.deadLetterTopic,
        source: kafkaGroupId,
        trace_id: env?.trace_id,
        payload: {
          topic,
          partition,
          offset: message.offset,
          key: message.key?.toString() ?? null,
          phase,
          error,
          envelope: env,
          raw_base64: env ? undefined : message.value?.toString('base64'),
        },
      });
      await this.publish(options.deadLetterTopic, deadLetter, {
        partitionKey: `${topic}:${partition}`,
      });
    };

    const batchHandler = options?.batchHandler;
    const concurrency = options?.partitionsConsumedConcurrently;
    if (batchHandler) {
      await consumer.run({
        partitionsConsumedConcurrently: concurrency,
        eachBatchAutoResolve: false,
        eachBatch: async (context) => {
          const { batch, heartbeat, resolveOffset, isRunning, isStale } = context;
          for (let start = 0; start < batch.messages.length; start += 100) {
            if (!isRunning() || isStale()) return;
            const messages = batch.messages.slice(start, start + 100);
            try {
              const envelopes = messages
                .map(({ value }) => {
                  if (!value) throw new Error('Kafka message has no value');
                  return parseEnvelope(value);
                })
                .filter((env) => !options?.filter || options.filter(env));
              if (envelopes.length) await batchHandler(envelopes);
              if (!isRunning() || isStale()) return;
              resolveOffset(messages[messages.length - 1].offset);
            } catch {
              for (const message of messages) {
                if (!isRunning() || isStale()) return;
                await eachMessage({
                  message,
                  topic: batch.topic,
                  partition: batch.partition,
                  heartbeat,
                  pause: context.pause,
                });
                resolveOffset(message.offset);
              }
            }
            await heartbeat();
          }
        },
      });
    } else {
      await consumer.run({ partitionsConsumedConcurrently: concurrency, eachMessage });
    }

    const consumerKey = `${kafkaGroupId}:${topic}`;
    consumers.set(consumerKey, consumer);

    return {
      topic,
      async unsubscribe() {
        await consumer.disconnect();
        consumers.delete(consumerKey);
      },
    };
  }

  async commit(_topic: string, _offset: string): Promise<void> {
    // kafkajs 的 eachMessage 自动提交位点
  }

  async health(): Promise<HealthCheckResult> {
    if (!this.connected) {
      return { status: 'down', message: 'not connected' };
    }
    try {
      const admin = this.kafka.admin();
      await admin.connect();
      await admin.listTopics();
      await admin.disconnect();
      return { status: 'ok' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { status: 'down', message };
    }
  }

  async close(): Promise<void> {
    if (this.producer) {
      await this.producer.disconnect();
      this.producer = null;
    }
    for (const consumer of this.consumers.values()) {
      await consumer.disconnect();
    }
    this.consumers.clear();
    this.connected = false;
  }

  private ensureConnected(): void {
    if (!this.connected) {
      throw new Error('Kafka MessageBus 未连接，请先调用 connect()');
    }
  }
}

/**
 * 构造 Kafka 消费组 ID。
 * 有 baseGroupId：<base>--<topic 去点>
 * 无 baseGroupId：apiscloud-<topic 去点>
 */
export function buildGroupId(baseGroupId: string | undefined, topic: string): string {
  const suffix = topic.replace(/\./g, '-');
  if (baseGroupId) {
    return `${baseGroupId}--${suffix}`;
  }
  return `apiscloud-${suffix}`;
}
