# 调度任务与可靠写入

## 调度任务提交与状态

通过网关提交任务，请求路径为 `POST /api/proxy/dispatch-core/api/tasks`。请求体包含 `task_id`、`task_type`、`origin` 和 `priority`，可按需提供 `destination`、`time_window`、`constraints` 和 `service_level`。HTTP 202 返回任务 ID、指令 ID 和车辆 ID。单层启动时，任务和待发指令在 data-writer 的同一笔事务中保存。使用同一个任务 ID 重试相同请求会返回原指令 ID，请求不同则返回 409。没有候选车辆也返回 409，响应状态为 `no_candidates`。

通过 `GET /api/proxy/data-writer/api/query/commands/{command_id}` 查询指令。等候回执时状态为 `pending`。超出指令有效期且仍无回执时显示 `timed_out`。外部系统在现有 MQTT 上行主题提交以下 JSON 回执，状态可以为 `accepted`、`rejected`、`completed`、`failed` 或 `cancelled`。

```json
{
  "type": "command_ack",
  "command_id": "下发指令的 ID",
  "vehicle_id": "v-000001",
  "status": "completed"
}
```

通过 `DELETE /api/proxy/dispatch-core/api/tasks?task_id=任务ID` 撤销任务。尚未尝试发布的任务当场撤销并返回 200。已尝试发布的任务将生成一条签名的 `cancel` 指令，响应为 202 `cancellation_queued`。重复请求复用同一撤销指令。原指令在等待回执期间显示 `cancel_pending`，收到执行方确认后显示 `cancelled`。已结束且无法撤销的任务返回 409。

撤销指令使用同一车辆命令主题，`payload.target_command_id` 指向原指令。车辆执行端应停止原任务，对原指令回传 `cancelled`，并对撤销指令回传 `completed`。若撤销先到，执行端应保留原指令 ID 的撤销记录，以拦截随后到达的原指令。对已完成的原指令，执行端应拒绝撤销并保留原有结果。

默认模拟器用 `SIMULATOR_COMMAND_STATE_FILE` 保存已接收的指令、执行目标和待发回执。它在重启时恢复未完成的任务，并对重复指令重发已有回执。默认文件为 `.data/simulator-commands.json`。保留该文件及 `SIMULATOR_MQTT_CLIENT_ID`，模拟器才能继续使用原有的 MQTT 会话和去重记录。每个实例应使用独立的文件和客户端 ID。外部执行端需要按同一协议自行保证持久化和幂等。

## 数据库升级与 Kafka 死信

首次启动由 Compose 初始化数据库。已有数据卷通过默认启动脚本应用 `deploy/postgres/002-reliable-writes.sql`。外部管理 PostgreSQL 时，在启动新版后端前使用表所有者执行该脚本。dispatch-core 的独立启动入口通过本机回环地址访问 data-writer，部署时将二者放在同一主机并同步配置 `DATA_WRITER_PORT`。

Data Writer 在 Kafka 处理器失败时进行两次重试。失败记录在成功写入 `events.datawriter.deadletter` 后才允许消费位点前移。死信包含原主题、分区、位点、消息键，以及原始信封或编码后的消息字节。修复故障后重放有效信封时保留原信封 ID 和分区键，以便数据库识别重投。

Ingest 的指令 MQTT 发布失败也由 Kafka 重试，耗尽后写入 `events.commands.deadletter`。
