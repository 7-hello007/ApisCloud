# Ingest V2 接入与本地部署

## 接入协议

HTTP 监听 Ingest 的现有端口。经网关访问时，路径前加 `/api/proxy/ingest`。配置 `INGEST_UPLINK_TOKEN` 后，直连客户端使用 `Authorization: Bearer <token>`，经网关时使用 `X-Ingest-Token` 传递同一密钥，网关的 `Authorization` 继续用于 JWT。

| HTTP POST | gRPC 方法 | 处理结果 |
|---|---|---|
| `/api/v2/telemetry` | `ReportTelemetry` | 发布 `telemetry.raw` |
| `/api/v2/command-acks` | `ReportCommandAck` | 发布 `events.commands.acks`，由 Data Writer 持久化 |
| `/api/v2/heartbeats` | `ReportHeartbeat` | 发布 `events.vehicles.heartbeat` |
| `/api/v2/environment` | `ReportEnvironment` | 发布 `events.environment.report` |
| `/api/v2/tasks` | `SubmitTask` | 复用 Dispatch Core 的任务校验与持久化 |

设置 `INGEST_GRPC_ADDRESS=127.0.0.1:50051` 启用 gRPC。gRPC 描述位于 `core/services/ingest/proto/ingest-v2.proto`，客户端通过 `authorization` metadata 传递 Bearer 密钥。当前 gRPC 监听使用明文传输，跨主机入口须由 TLS 代理终止连接。HTTP 与 gRPC 的请求上限均为 64 KiB。发布类接口成功表示 Kafka 已接收事件。心跳和环境事件目前保留在总线，尚未驱动车辆在线状态或调度约束。

MQTT 原有遥测和 ACK 格式保持兼容。新增心跳及环境上行可在现有上行主题使用 `type: heartbeat` 和 `type: environment`。

## 本地应用容器

应用 Compose 与基础设施 Compose 配套。应用服务共享单层网络命名空间，以保留进程间的回环地址。首次构建需要镜像中的包管理器及 Linux 工作区依赖。配置 `JWT_SECRET`、`DISPATCH_SIGN_SECRET` 和 `INGEST_UPLINK_TOKEN` 后运行以下命令。

```bash
docker compose -f docker-compose.infra.yml -f docker-compose.app.yml build gateway
docker compose -f docker-compose.infra.yml -f docker-compose.app.yml up -d gateway ingest data-writer dispatch-core aggregator
```

应用启动会先运行数据库迁移并初始化 Kafka 主题。Compose 仅将 Gateway 与 gRPC 端口映射到宿主机回环地址。此应用清单覆盖单层后端，前端仍由现有构建与发布流程提供。

应用清单启用 Redis 共享限流。普通开发启动可以使用 `GATEWAY_RATE_LIMIT_STORE=redis` 切换到同一模式。Redis 不可用时网关返回 503。只有网关入口受信任代理控制时，才启用 `GATEWAY_TRUST_FORWARDED_FOR=true`。

## 本地验收记录

2026-11-30 在独立 Compose 项目中验证了 HTTP 与 gRPC 遥测落库、任务提交及 ACK 更新、两个网关实例的 Redis 共享限流。四个 MQTT 发送端模拟 5000 辆车以 1 Hz 上报，在约 120 秒内提交 600,000 条。PostgreSQL 最终记录 600,000 个不同的车辆和时间戳对，Kafka 积压归零。该记录覆盖单层合成负载。
