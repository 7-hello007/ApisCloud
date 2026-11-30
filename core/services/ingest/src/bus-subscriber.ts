import type { Envelope, MessageBus, Subscription } from '@apiscloud/message-bus';

export type BusMessageHandler = (env: Envelope) => Promise<void>;

export interface BusSubscriber {
  subscribe(
    topic: string,
    groupId: string,
    handler: BusMessageHandler,
    deadLetterTopic?: string,
  ): Promise<Subscription>;
}

/**
 * 总线订阅器。
 */
export function createBusSubscriber(bus: MessageBus): BusSubscriber {
  return {
    async subscribe(topic, groupId, handler, deadLetterTopic) {
      return bus.subscribe(topic, handler, { groupId, deadLetterTopic });
    },
  };
}
