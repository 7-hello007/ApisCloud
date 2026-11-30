import {
  createMqtt,
  type CommandAck,
  type AppConfig,
  type HealthCheckResult,
  type MqttWrapper,
} from '@apiscloud/libs';

import type { VehicleState } from './types';

export interface MqttPublisher {
  subscribeCommands(
    prefix: string,
    handler: (topic: string, payload: Buffer) => void,
  ): Promise<void>;
  publishAck(ack: CommandAck): Promise<void>;
  publish(state: VehicleState): Promise<void>;
  health(): Promise<HealthCheckResult>;
  close(): Promise<void>;
}

/**
 * 创建 MQTT 发布器。
 * 复用 @apiscloud/libs 的 MQTT 封装。
 */
export function createMqttPublisher(
  config: AppConfig,
  topic: string,
  persistent: boolean,
): MqttPublisher {
  const client: MqttWrapper = createMqtt(config, {
    clientId: persistent
      ? (process.env.SIMULATOR_MQTT_CLIENT_ID ?? 'apiscloud-simulator')
      : `apiscloud-simulator-${Math.random().toString(16).slice(2)}`,
    clean: !persistent,
  });

  return {
    async subscribeCommands(prefix, handler) {
      const raw = client.raw();
      raw.handleMessage = (packet, done) => {
        try {
          if (packet.topic.startsWith(prefix) && !packet.topic.slice(prefix.length).includes('/')) {
            handler(packet.topic, Buffer.from(packet.payload));
          }
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
          raw.stream.destroy();
          return;
        }
        done();
      };
      await client.connect();
      await raw.subscribeAsync(`${prefix}+`, { qos: 1 });
    },

    publishAck(ack) {
      return client.publish(topic, ack, 1);
    },

    async publish(state) {
      await client.publish(topic, JSON.stringify(state), 1);
    },

    async health() {
      return client.health();
    },

    async close() {
      await client.close();
    },
  };
}
