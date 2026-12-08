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

应用清单也启用 JWT 角色授权。JWT 的 `role` 决定网关权限，`admin` 可以访问受保护 API，`viewer` 可以查询车辆、指令、告警和报表，`operator` 还可以提交和撤销任务，`ingest` 可以上报遥测、心跳、环境及指令回执。数据上报仍要求 Ingest 令牌。缺少或无效的 JWT 返回 401，令牌有效但权限不足返回 403。宿主机开发可同时设置 `GATEWAY_AUTH_ENABLED=true` 和 `GATEWAY_RBAC_ENABLED=true` 复现此配置。

## 发布验收与集中日志

`scripts/smoke-app.js` 用合成车辆执行完整派单流程，应在隔离测试环境中运行。它检查五个应用服务、JWT 鉴权、HTTP 遥测落库、MQTT 签名派单和 gRPC 回执。GitHub Actions 的 **Container release** 可以手动构建并验收镜像。启用 `publish` 后，验收通过的镜像才会推送到 GHCR，使用提交 SHA 标记。

新建或重建基础设施容器时，宿主机端口默认绑定 `127.0.0.1`。确需其他接口时，可以显式设置 `INFRA_BIND_ADDRESS`。

集中日志覆盖应用服务，通过可选的 Alloy 清单写入现有 Loki。下载 `grafana/alloy:v1.22.0` 后，可以使用以下命令启动。采集器通过 Docker socket 读取容器日志，适用于受信任的本地 Docker 主机。

```powershell
docker compose -f docker-compose.infra.yml -f docker-compose.observability.yml up -d --pull never alloy
```

Grafana Explore 中使用 Loki 数据源查询 `{project="apiscloud-infra",service="gateway"}`。采用自定义 Compose 项目名时，将同一个项目名传给 Compose 并用于查询。

Alloy 过滤超过 167 小时的容器日志，给 Loki 的 168 小时写入上限留出传输时间。2026-12-07 在现有容器上验证了新产生的 Gateway 日志可通过 Loki 查询，且 Gateway、Ingest、Data Writer、Dispatch Core 和 Aggregator 均有对应的服务标签。

本地 PostgreSQL 和 Redis 指标可由同一 Alloy 镜像中的 exporter 采集。以下命令启动指标采集和 Prometheus。Prometheus 使用 Compose 配置的回环地址，供本机查询。

```powershell
docker compose -f docker-compose.infra.yml -f docker-compose.observability.yml up -d --no-build --pull never alloy-metrics
```

在 Prometheus 中可查询 `pg_up`、`pg_stat_database_numbackends`、`redis_up` 和 `redis_memory_used_bytes`。

应用运行在 Docker 中时，启动监控也需包含 `docker-compose.app.yml`，Prometheus 会通过 Docker 网络采集五个后端的 `/metrics`。仅启动基础设施清单时，Prometheus 仍从宿主机采集本地开发进程的指标。

## OpenTelemetry 追踪

用现有的可观测性清单启动 Jaeger，并在启动新版应用镜像前为 Compose 设置 OTLP 端点。

```powershell
docker compose -f docker-compose.infra.yml -f docker-compose.observability.yml up -d --pull never jaeger
$env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'http://jaeger:4318/v1/traces'
```

宿主机上直接启动应用服务时，将端点改为 `http://127.0.0.1:4318/v1/traces`。未设置端点时，服务不启动追踪导出器。应用 Compose 默认按父级采样，本地生成的根追踪采样率为 10%。在 Jaeger 的本地 UI `http://127.0.0.1:16686` 中查看追踪。该本地实例使用内存存储，重启后历史追踪会丢失。

HTTP 与 gRPC 接入都可以接收 `traceparent`。Kafka 信封中的追踪采样位为可选字段，旧信封仍可处理。原始遥测可按 `gateway.proxy → ingest.telemetry → kafka.publish → telemetry.persist` 查询。聚合窗口使用独立追踪，关联窗口内至多 32 条已采样的输入追踪，并沿 Kafka 传递到 Data Writer 的 Redis 缓存写入。告警事件携带采样上下文时，Data Writer 记录 `alert.persist`。

持久化任务的提交与撤销分别保留自己的追踪。Data Writer 从 outbox 信封继续追踪 Kafka 发布，Ingest 记录 MQTT 发送。收到回执时，Data Writer 根据指令和车辆 ID 找到关联的 outbox 信封，将该次持久化记入对应的任务追踪。回执从另一个已采样的 HTTP 或 gRPC 入口发来时，持久化 span 同时链接该入口的追踪。

## 本地验收记录

2026-11-30 在独立 Compose 项目中验证了 HTTP 与 gRPC 遥测落库、任务提交及 ACK 更新、两个网关实例的 Redis 共享限流。四个 MQTT 发送端模拟 5000 辆车以 1 Hz 上报，在约 120 秒内提交 600,000 条。PostgreSQL 最终记录 600,000 个不同的车辆和时间戳对，Kafka 积压归零。该记录覆盖单层合成负载。
