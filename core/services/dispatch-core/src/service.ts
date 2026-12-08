import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { AppConfig } from '@apiscloud/libs';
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
  currentTrace,
  type ObservabilityService,
} from '@apiscloud/observability';

import { AlgorithmRegistry } from './algorithm-registry';
import { loadAlgorithmsFromDir } from './algorithm-loader';
import { buildDispatchCommand } from './command-builder';
import { loadDispatchCoreConfig } from './config';
import { filterCandidates } from './constraints';
import type { DispatchStore } from './dispatch-store';
import { commandToEnvelope, telemetryToVehicle } from './mapper';
import type {
  DispatchAlgorithm,
  DispatchAlgorithmInput,
  DispatchAlgorithmResult,
  DispatchCoreConfig,
  DispatchTask,
  DispatchVehicle,
} from './types';
import { DispatchTaskSchema, parseTask } from './validation';

type DispatchResult =
  | { status: 'dispatched' | 'queued'; command_id: string; vehicle_id: string }
  | { status: 'no_candidates' | 'unavailable' | 'task_id_conflict' };

const MAX_TASK_BODY_BYTES = 64 * 1024;
const TASK_DEDUP_MS = 60 * 60 * 1000;
const MAX_RECENT_TASKS = 10_000;

export interface DispatchCoreServiceOptions {
  config: AppConfig;
  port: number;
  /** 可注入的 MessageBus（测试用） */
  bus?: MessageBus;
  dispatchStore?: DispatchStore;
  /** 算法插件目录，默认 <repo>/plugins/dispatch */
  algorithmPluginsDir?: string;
}

export interface DispatchCoreService {
  readonly observability: ObservabilityService;
  readonly dispatchConfig: DispatchCoreConfig;
  readonly registry: AlgorithmRegistry;
  readonly vehicles: Map<string, DispatchVehicle>;
  /** 提交任务，走完整调度流程 */
  submitTask(task: DispatchTask): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * 创建 dispatch-core 服务。
 * 组合：配置 + 算法插件 + 总线 + 可观测性。
 */
export function createDispatchCoreService(
  options: DispatchCoreServiceOptions,
): DispatchCoreService {
  const dcConfig = loadDispatchCoreConfig(options.config);
  const tracing = createServiceTracing('dispatch-core');

  const observability = createObservabilityService({
    service: 'dispatch-core',
    layer: options.config.LAYER,
    port: options.port,
    logLevel: options.config.LOG_LEVEL,
    prettyLogs: options.config.NODE_ENV === 'development',
    routes: {
      'DELETE /api/tasks': async (req, res) => {
        const taskId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('task_id');
        const send = (code: number, status: string) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status }));
        };
        if (!taskId || taskId.length > 128) return send(400, 'invalid_task_id');
        if (!options.dispatchStore) return send(503, 'unavailable');
        try {
          const store = options.dispatchStore;
          const status = await tracing.request(
            'dispatch.task.cancel',
            req.headers.traceparent,
            () => store.cancel(taskId),
          );
          send(
            { cancelled: 200, cancellation_queued: 202, not_found: 404, already_finished: 409 }[
              status
            ],
            status,
          );
        } catch (err) {
          observability.logger.error({ err, taskId }, '任务取消失败');
          send(503, 'unavailable');
        }
      },
      'POST /api/tasks': async (req, res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += Buffer.byteLength(chunk);
          if (bytes <= MAX_TASK_BODY_BYTES) chunks.push(Buffer.from(chunk));
        }
        const send = (status: number, data: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        };
        if (bytes > MAX_TASK_BODY_BYTES) return send(413, { error: 'task_body_too_large' });

        let input: unknown;
        try {
          input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return send(400, { error: 'invalid_json' });
        }
        const parsed = DispatchTaskSchema.safeParse(input);
        if (!parsed.success)
          return send(400, { error: 'invalid_task', issues: parsed.error.issues });

        const task = parsed.data as DispatchTask;
        const fingerprint = JSON.stringify(task);
        const existing = options.dispatchStore ? undefined : recentTasks.get(task.task_id);
        if (existing && existing.expiresAt > Date.now() && existing.fingerprint !== fingerprint) {
          return send(409, { error: 'task_id_conflict' });
        }
        const result = await tracing.request('dispatch.task.submit', req.headers.traceparent, () =>
          options.dispatchStore ? handleTask(task) : dispatchOnce(task, fingerprint),
        );
        const status = {
          dispatched: 202,
          queued: 202,
          no_candidates: 409,
          unavailable: 503,
          task_id_conflict: 409,
        }[result.status];
        send(status, { task_id: task.task_id, ...result });
      },
    },
  });

  const bus = options.bus ?? createMessageBus(options.config);
  const registry = new AlgorithmRegistry();
  const vehicles = new Map<string, DispatchVehicle>();
  const subscriptions: Subscription[] = [];
  let stopped = false;
  const recentTasks = new Map<
    string,
    { fingerprint: string; expiresAt: number; result: Promise<DispatchResult> }
  >();

  function dispatchOnce(task: DispatchTask, fingerprint: string): Promise<DispatchResult> {
    const now = Date.now();
    const existing = recentTasks.get(task.task_id);
    if (existing && existing.expiresAt > now) return existing.result;

    for (const [id, record] of recentTasks) {
      if (record.expiresAt > now) break;
      recentTasks.delete(id);
    }
    if (recentTasks.size >= MAX_RECENT_TASKS) return Promise.resolve({ status: 'unavailable' });

    const result = handleTask(task);
    recentTasks.set(task.task_id, { fingerprint, result, expiresAt: now + TASK_DEDUP_MS });
    void result.then((outcome) => {
      if (outcome.status !== 'dispatched' && outcome.status !== 'queued') {
        recentTasks.delete(task.task_id);
      }
    });
    return result;
  }

  // 加载算法插件
  const algorithmDir =
    options.algorithmPluginsDir ??
    process.env.DISPATCH_ALGORITHM_DIR ??
    path.resolve(__dirname, '..', '..', '..', '..', 'plugins', 'dispatch');

  try {
    const algorithms = loadAlgorithmsFromDir(algorithmDir);
    for (const algo of algorithms) {
      registry.register(algo);
    }
    observability.logger.info(
      { count: algorithms.length, names: registry.names(), dir: algorithmDir },
      '算法插件加载完成',
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    observability.logger.error({ err: message }, '算法插件加载失败');
  }

  /**
   * 处理一条遥测，更新车辆注册表。
   */
  function handleTelemetry(env: Envelope): void {
    try {
      const vehicle = telemetryToVehicle(env);
      vehicles.set(vehicle.vehicle_id, vehicle);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.warn({ err: message }, '遥测处理失败');
    }
  }

  /**
   * 处理一个任务：过滤 → 算法 → 构建命令 → 发布。
   */
  async function handleTask(task: DispatchTask): Promise<DispatchResult> {
    const startMs = Date.now();
    try {
      const stored = await options.dispatchStore?.find(task.task_id);
      if (stored) {
        const { command_id, vehicle_id } = stored.envelope.payload;
        return isDeepStrictEqual(task, stored.request)
          ? { status: 'queued', command_id, vehicle_id }
          : { status: 'task_id_conflict' };
      }

      // 1. 硬约束过滤
      const candidates = Array.from(vehicles.values());
      const { passed } = filterCandidates(task, candidates, dcConfig);

      observability.metrics.dataFlowMessages.inc({
        topic: 'dispatch.tasks',
        direction: 'in',
      });

      if (passed.length === 0) {
        observability.metrics.dispatchTasks.inc({
          task_type: task.task_type,
          algorithm: 'none',
          result: 'no_candidates',
        });
        observability.logger.warn(
          { taskId: task.task_id, totalCandidates: candidates.length },
          '无候选车辆',
        );
        return { status: 'no_candidates' };
      }

      // 2. 选择算法
      let algorithm: DispatchAlgorithm | undefined =
        registry.get(dcConfig.defaultAlgorithm) ?? registry.get(dcConfig.fallbackAlgorithm);

      if (!algorithm) {
        observability.metrics.dispatchTasks.inc({
          task_type: task.task_type,
          algorithm: 'none',
          result: 'no_algorithm',
        });
        observability.logger.error('无可用算法');
        return { status: 'unavailable' };
      }

      // 3. 调算法，失败回退
      const input: DispatchAlgorithmInput = { task, candidates: passed };
      let result = await tryAlgorithm(algorithm, input, dcConfig.algorithmTimeoutMs);

      if (!result && algorithm.name !== dcConfig.fallbackAlgorithm) {
        const fallback = registry.get(dcConfig.fallbackAlgorithm);
        if (fallback) {
          observability.logger.warn(
            { failed: algorithm.name, fallback: fallback.name },
            '算法失败，回退',
          );
          algorithm = fallback;
          result = await tryAlgorithm(fallback, input, dcConfig.algorithmTimeoutMs);
        }
      }

      if (!result || result.ranked.length === 0) {
        observability.metrics.dispatchTasks.inc({
          task_type: task.task_type,
          algorithm: algorithm.name,
          result: 'empty_output',
        });
        observability.logger.warn({ taskId: task.task_id }, '算法无输出');
        return { status: 'unavailable' };
      }

      // 4. 取最优
      const top = result.ranked[0];
      const chosen = passed.find((v) => v.vehicle_id === top.vehicle_id);
      if (!chosen) {
        observability.metrics.dispatchTasks.inc({
          task_type: task.task_type,
          algorithm: algorithm.name,
          result: 'invalid_output',
        });
        observability.logger.error({ vehicleId: top.vehicle_id }, '算法返回的车辆不在候选集');
        return { status: 'unavailable' };
      }

      // 5. 构建命令 + 签名
      const command = buildDispatchCommand({
        task,
        vehicle: chosen,
        algorithm: algorithm.name,
        signSecret: dcConfig.signSecret,
        signTtlSec: dcConfig.signTtlSec,
      });

      // 6. 发布 events.commands
      const env = commandToEnvelope(command);
      if (options.dispatchStore) {
        const taskRecord = await options.dispatchStore.enqueue(
          task,
          env,
          env.timestamp + dcConfig.signTtlSec * 1000,
        );
        if (!isDeepStrictEqual(task, taskRecord.request)) return { status: 'task_id_conflict' };
        return {
          status: 'queued',
          command_id: taskRecord.envelope.payload.command_id,
          vehicle_id: taskRecord.envelope.payload.vehicle_id,
        };
      }
      await tracing.publish(TOPICS.EVENTS_COMMANDS, () =>
        bus.publish(
          TOPICS.EVENTS_COMMANDS,
          { ...env, ...currentTrace() },
          { partitionKey: command.vehicle_id },
        ),
      );

      observability.metrics.dataFlowMessages.inc({
        topic: TOPICS.EVENTS_COMMANDS,
        direction: 'out',
      });

      observability.metrics.dispatchTasks.inc({
        task_type: task.task_type,
        algorithm: algorithm.name,
        result: 'dispatched',
      });

      const durationMs = Date.now() - startMs;
      observability.logger.info(
        {
          taskId: task.task_id,
          vehicleId: chosen.vehicle_id,
          algorithm: algorithm.name,
          durationMs,
        },
        '任务已调度',
      );
      return {
        status: 'dispatched',
        command_id: command.command_id,
        vehicle_id: command.vehicle_id,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      observability.logger.error({ taskId: task.task_id, err: message }, '任务处理失败');
      return { status: 'unavailable' };
    }
  }

  return {
    observability,
    dispatchConfig: dcConfig,
    registry,
    vehicles,

    async submitTask(task) {
      const parsed = parseTask(task);
      await handleTask(parsed);
    },

    async start() {
      await bus.connect();
      await observability.start();

      const sub = await bus.subscribe(
        TOPICS.TELEMETRY_RAW,
        (env) => {
          handleTelemetry(env);
          return Promise.resolve();
        },
        { groupId: dcConfig.consumerGroup },
      );
      subscriptions.push(sub);

      observability.addHealthTarget({
        name: 'bus',
        check: async () => bus.health(),
      });

      observability.addHealthTarget({
        name: 'algorithms',
        check: async () => ({
          status: registry.size() > 0 ? 'ok' : 'degraded',
          message: `algorithms: ${registry.names().join(',') || 'none'}`,
        }),
      });

      observability.logger.info(
        {
          consumerGroup: dcConfig.consumerGroup,
          algorithm: dcConfig.defaultAlgorithm,
          subscribedTopics: [TOPICS.TELEMETRY_RAW],
          publishedTopics: [TOPICS.EVENTS_COMMANDS],
        },
        'dispatch-core 已启动',
      );
    },

    async stop() {
      if (stopped) return;
      stopped = true;

      for (const sub of subscriptions) {
        await sub.unsubscribe();
      }
      subscriptions.length = 0;

      await bus.close();
      await observability.stop();
      await tracing.stop();

      observability.logger.info('dispatch-core 已停止');
    },
  };
}

/**
 * 带超时地调用算法，超时或抛错返回 null。
 */
async function tryAlgorithm(
  algorithm: DispatchAlgorithm,
  input: DispatchAlgorithmInput,
  timeoutMs: number,
): Promise<DispatchAlgorithmResult | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const promise = Promise.resolve().then(() => algorithm.rank(input));
    promise.catch(() => undefined);

    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`算法 ${algorithm.name} 超时 ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 上层会用日志记录，这里只返回 null
    void message;
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
