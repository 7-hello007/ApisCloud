import {
  CommandAckSchema,
  createCommandSignature,
  type AppConfig,
  type SignedCommand,
} from '@apiscloud/libs';
import {
  createEnvelope,
  createMessageBus,
  TOPICS,
  type Envelope,
  type MessageBus,
  type Subscription,
} from '@apiscloud/message-bus';
import { createObservabilityService, type ObservabilityService } from '@apiscloud/observability';

import { createBusPublisher } from './bus-publisher';
import { createBusSubscriber } from './bus-subscriber';
import { loadIngestConfig } from './config';
import { envelopeToCommand, telemetryToEnvelope } from './mapper';
import { createMqttPublisher, type MqttPublisher } from './mqtt-publisher';
import { createMqttSubscriber, type MqttSubscriber } from './mqtt-subscriber';
import type { IngestConfig } from './types';
import { DownlinkCommandSchema, UplinkTelemetrySchema } from './validation';

export interface IngestServiceOptions {
  config: AppConfig;
  port: number;
  /** 可注入的 MQTT 订阅器（测试用） */
  mqttSubscriber?: MqttSubscriber;
  /** 可注入的 MQTT 发布器（测试用） */
  mqttPublisher?: MqttPublisher;
  /** 可注入的 MessageBus（测试用） */
  bus?: MessageBus;
}

export interface IngestService {
  readonly observability: ObservabilityService;
  readonly ingestConfig: IngestConfig;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * 创建 ingest 服务。
 * 组合：配置 + MQTT 订阅/发布 + 总线发布/订阅 + 可观测性。
 */
export function createIngestService(options: IngestServiceOptions): IngestService {
  const ingestConfig = loadIngestConfig(options.config);

  const observability = createObservabilityService({
    service: 'ingest',
    layer: options.config.LAYER,
    port: options.port,
    logLevel: options.config.LOG_LEVEL,
    prettyLogs: options.config.NODE_ENV === 'development',
  });

  const bus = options.bus ?? createMessageBus(options.config);
  const mqttSubscriber = options.mqttSubscriber ?? createMqttSubscriber(options.config);
  const mqttPublisher = options.mqttPublisher ?? createMqttPublisher(options.config);

  const busPublisher = createBusPublisher(bus);
  const busSubscriber = createBusSubscriber(bus);

  const subscriptions: Subscription[] = [];
  let stopped = false;

  /**
   * 上行处理：MQTT payload → 校验 → Envelope → 总线。
   */
  async function handleUplink(payload: Buffer): Promise<void> {
    try {
      const raw = JSON.parse(payload.toString('utf-8'));
      if (raw?.type === 'command_ack') {
        const ack = CommandAckSchema.parse(raw);
        const env = createEnvelope({ topic: TOPICS.COMMAND_ACKS, source: 'ingest', payload: ack });
        await busPublisher.publish(TOPICS.COMMAND_ACKS, env, ack.vehicle_id);
        return;
      }
      const parsed = UplinkTelemetrySchema.safeParse(raw);
      if (!parsed.success) {
        observability.logger.warn({ issues: parsed.error.issues }, '上行数据校验失败');
        return;
      }

      const env = telemetryToEnvelope(parsed.data);
      await busPublisher.publish(TOPICS.TELEMETRY_RAW, env, parsed.data.vehicle_id);

      observability.metrics.dataFlowMessages.inc({
        topic: TOPICS.TELEMETRY_RAW,
        direction: 'in',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.error({ err: message }, '上行处理失败');
    }
  }

  /**
   * 下行处理：总线 Envelope → 校验 → MQTT。
   */
  async function handleDownlink(env: Envelope): Promise<void> {
    try {
      const parsed = DownlinkCommandSchema.safeParse(env.payload);
      if (!parsed.success) {
        observability.logger.warn({ issues: parsed.error.issues }, '下行命令校验失败');
        return;
      }

      const cmd = envelopeToCommand(env);

      // 阶段六：签名校验（可选）
      if (ingestConfig.verifySignature) {
        const signed = extractSignedCommand(cmd.payload);
        if (!signed) {
          observability.logger.warn({ commandId: cmd.command_id }, '下行命令缺签名，拒绝');
          return;
        }
        const verifier = createCommandSignature({
          secret: ingestConfig.signSecret,
          ttlSec: ingestConfig.signTtlSec,
        });
        const result = verifier.verify(signed);
        if (cmd.command_type === 'cancel') {
          const target = (cmd.payload as { target_command_id?: unknown }).target_command_id;
          const signedTarget = (
            signed.command.payload as { target_command_id?: unknown } | undefined
          )?.target_command_id;
          if (
            typeof target !== 'string' ||
            target !== signedTarget ||
            signed.command.command_type !== 'cancel' ||
            signed.command.command_id !== cmd.command_id ||
            signed.command.vehicle_id !== cmd.vehicle_id
          ) {
            observability.logger.warn({ commandId: cmd.command_id }, '撤销指令与签名内容不匹配');
            return;
          }
        }
        if (!result.ok) {
          observability.logger.warn(
            { commandId: cmd.command_id, reason: result.error },
            '下行命令签名校验失败，拒绝',
          );
          return;
        }
      }
      const mqttTopic = `${ingestConfig.mqttCommandPrefix}${cmd.vehicle_id}`;

      await mqttPublisher.publish(mqttTopic, cmd);

      observability.metrics.dataFlowMessages.inc({
        topic: TOPICS.EVENTS_COMMANDS,
        direction: 'out',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.error({ err: message }, '下行处理失败');
      throw err;
    }
  }

  return {
    observability,
    ingestConfig,

    async start() {
      await bus.connect();
      await mqttSubscriber.connect();
      await mqttPublisher.connect();
      await observability.start();

      await mqttSubscriber.subscribe(ingestConfig.mqttUplinkTopic, (payload) => {
        void handleUplink(payload);
      });

      const sub = await busSubscriber.subscribe(
        TOPICS.EVENTS_COMMANDS,
        ingestConfig.consumerGroup,
        handleDownlink,
        TOPICS.COMMAND_DLQ,
      );
      subscriptions.push(sub);

      observability.addHealthTarget({
        name: 'mqtt',
        check: async () => mqttSubscriber.health(),
      });

      observability.addHealthTarget({
        name: 'bus',
        check: async () => bus.health(),
      });

      observability.logger.info(
        {
          mqttUplinkTopic: ingestConfig.mqttUplinkTopic,
          mqttCommandPrefix: ingestConfig.mqttCommandPrefix,
          busUplinkTopic: TOPICS.TELEMETRY_RAW,
          busCommandTopic: TOPICS.EVENTS_COMMANDS,
        },
        'ingest 服务已启动',
      );
    },

    async stop() {
      if (stopped) return;
      stopped = true;

      for (const sub of subscriptions) {
        await sub.unsubscribe();
      }
      subscriptions.length = 0;

      await mqttSubscriber.close();
      await mqttPublisher.close();
      await bus.close();
      await observability.stop();

      observability.logger.info('ingest 服务已停止');
    },
  };
}

/**
 * 从命令 payload 里提取签名信息。
 * 约定格式：payload.signed = { command, signature, algorithm }
 */
function extractSignedCommand(payload: unknown): SignedCommand | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as { signed?: unknown };
  if (!p.signed || typeof p.signed !== 'object') return null;
  const s = p.signed as { command?: unknown; signature?: unknown; algorithm?: unknown };
  if (!s.command || typeof s.command !== 'object') return null;
  if (typeof s.signature !== 'string' || typeof s.algorithm !== 'string') return null;
  return {
    command: s.command as SignedCommand['command'],
    signature: s.signature,
    algorithm: s.algorithm,
  };
}
