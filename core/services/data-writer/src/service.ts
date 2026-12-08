import {
  CommandAckSchema,
  createPg,
  createRedis,
  type AppConfig,
  type PgClient,
  type RedisWrapper,
} from '@apiscloud/libs';
import {
  createMessageBus,
  TOPICS,
  type Envelope,
  type MessageBus,
  type Subscription,
} from '@apiscloud/message-bus';
import {
  createObservabilityService,
  createServiceTracing,
  type ObservabilityService,
} from '@apiscloud/observability';

import { loadDataWriterConfig } from './config';
import { findDispatchTrace, publishDispatchOutbox } from './dispatch-outbox';
import { handleEventsAlerts } from './handlers/events-alerts';
import { handleEventsCommands } from './handlers/events-commands';
import { handleTelemetryAggregated } from './handlers/telemetry-aggregated';
import { handleTelemetryRaw } from './handlers/telemetry-raw';
import { extractTelemetryRaw } from './mapper';
import { createPgWriter, saveCommandAck, writeTelemetryBatch, type PgWriter } from './pg-writer';
import { createRedisWriter, type RedisWriter } from './redis-writer';
import { createDataWriterServer, type DataWriterServer } from './server';
import type { DataWriterConfig } from './types';

export interface DataWriterServiceOptions {
  config: AppConfig;
  port: number;
  pg?: PgClient;
  redis?: RedisWrapper;
  bus?: MessageBus;
  publishQueuedTasks?: boolean;
}

export interface DataWriterService {
  readonly observability: ObservabilityService;
  readonly dataWriterConfig: DataWriterConfig;
  port(): number;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createDataWriterService(options: DataWriterServiceOptions): DataWriterService {
  const dwConfig = loadDataWriterConfig(options.config);
  const tracing = createServiceTracing('data-writer');

  const observability = createObservabilityService({
    service: 'data-writer',
    layer: options.config.LAYER,
    port: options.port,
    logLevel: options.config.LOG_LEVEL,
    prettyLogs: options.config.NODE_ENV === 'development',
  });

  const bus = options.bus ?? createMessageBus(options.config);
  const pg = options.pg ?? createPg(options.config);
  const redis = options.redis ?? createRedis(options.config);

  const pgWriter: PgWriter = createPgWriter(pg);
  const redisWriter: RedisWriter = createRedisWriter(redis);

  const subscriptions: Subscription[] = [];
  let stopped = false;
  let outboxTimer: NodeJS.Timeout | undefined;
  let outboxRun: Promise<void> | undefined;

  async function pollOutbox(): Promise<void> {
    try {
      for (let count = 0; !stopped && count < 25; count++) {
        if (!(await publishDispatchOutbox(pg, bus, tracing))) break;
      }
    } catch (err) {
      observability.logger.error({ err }, '待发送调度指令处理失败');
    } finally {
      if (!stopped) scheduleOutbox();
    }
  }

  function scheduleOutbox(): void {
    outboxTimer = setTimeout(() => {
      outboxRun = pollOutbox();
    }, 250);
  }

  async function onTelemetryRaw(env: Envelope): Promise<void> {
    try {
      await tracing.consume('telemetry.persist', [env], () =>
        handleTelemetryRaw(env, {
          pgWriter,
          redisWriter,
          logger: observability.logger,
          metrics: observability.metrics,
          config: dwConfig,
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.error({ err: message }, 'telemetry.raw 处理失败');
      throw err;
    }
  }

  async function onTelemetryAggregated(env: Envelope): Promise<void> {
    try {
      await handleTelemetryAggregated(env, {
        redisWriter,
        logger: observability.logger,
        metrics: observability.metrics,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.error({ err: message }, 'telemetry.aggregated 处理失败');
      throw err;
    }
  }

  async function onEventsAlerts(env: Envelope): Promise<void> {
    try {
      await handleEventsAlerts(env, {
        pgWriter,
        redisWriter,
        logger: observability.logger,
        metrics: observability.metrics,
        config: dwConfig,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.error({ err: message }, 'events.alerts 处理失败');
      throw err;
    }
  }

  async function onEventsCommands(env: Envelope): Promise<void> {
    try {
      await handleEventsCommands(env, {
        pgWriter,
        logger: observability.logger,
        metrics: observability.metrics,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.error({ err: message }, 'events.commands 处理失败');
      throw err;
    }
  }

  const server: DataWriterServer = createDataWriterServer({
    port: options.port,
    service: 'data-writer',
    logger: observability.logger,
    metrics: observability.metrics,
    redis,
    pg,
    config: dwConfig,
    tracing,
  });

  return {
    observability,
    dataWriterConfig: dwConfig,

    port() {
      return server.port();
    },

    async start() {
      await bus.connect();
      // 不启动 observability 的 HTTP 服务器，用 data-writer 自己的
      await server.start();

      const writeOptions = {
        groupId: dwConfig.consumerGroup,
        deadLetterTopic: TOPICS.DATA_WRITER_DLQ,
        partitionsConsumedConcurrently: 6,
      };
      const sub1 = await bus.subscribe(TOPICS.TELEMETRY_RAW, onTelemetryRaw, {
        ...writeOptions,
        async batchHandler(events) {
          await tracing.consume('telemetry.persist', events, async () => {
            const latest = await writeTelemetryBatch(
              pg,
              events.map((event) => ({
                id: event.id,
                payload: extractTelemetryRaw(event),
              })),
            );
            await Promise.all(
              latest.map((payload) =>
                redisWriter.writeVehicleLatest(payload, dwConfig.vehicleLatestTtlSec),
              ),
            );
            observability.metrics.dataFlowMessages.inc(
              { topic: TOPICS.TELEMETRY_RAW, direction: 'in' },
              events.length,
            );
          });
        },
      });
      subscriptions.push(sub1);

      const sub2 = await bus.subscribe(
        TOPICS.TELEMETRY_AGGREGATED,
        (env) => tracing.resume('telemetry.aggregate.cache', env, () => onTelemetryAggregated(env)),
        writeOptions,
      );
      subscriptions.push(sub2);

      const sub3 = await bus.subscribe(
        TOPICS.EVENTS_ALERTS,
        (env) => tracing.resume('alert.persist', env, () => onEventsAlerts(env)),
        writeOptions,
      );
      subscriptions.push(sub3);

      const sub4 = await bus.subscribe(
        TOPICS.EVENTS_COMMANDS,
        (env) => tracing.resume('dispatch.audit.persist', env, () => onEventsCommands(env)),
        writeOptions,
      );
      subscriptions.push(sub4);

      const ackSub = await bus.subscribe(
        TOPICS.COMMAND_ACKS,
        async (env) => {
          const ack = CommandAckSchema.parse(env.payload);
          const persist = () => saveCommandAck(pg, ack);
          if (!tracing.enabled) return persist();
          const dispatch = await findDispatchTrace(pg, ack.command_id, ack.vehicle_id);
          return tracing.resume('dispatch.ack.persist', dispatch ?? env, persist, env);
        },
        writeOptions,
      );
      subscriptions.push(ackSub);
      if (options.publishQueuedTasks) scheduleOutbox();

      observability.logger.info(
        {
          consumerGroup: dwConfig.consumerGroup,
          port: server.port(),
          topics: [
            TOPICS.TELEMETRY_RAW,
            TOPICS.TELEMETRY_AGGREGATED,
            TOPICS.EVENTS_ALERTS,
            TOPICS.EVENTS_COMMANDS,
          ],
        },
        'data-writer 服务已启动',
      );
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(outboxTimer);
      await outboxRun;

      for (const sub of subscriptions) {
        await sub.unsubscribe();
      }
      subscriptions.length = 0;

      await server.stop();
      await bus.close();
      await pg.close();
      await redis.close();
      await tracing.stop();

      observability.logger.info('data-writer 服务已停止');
    },
  };
}
