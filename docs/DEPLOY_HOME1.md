# huya-danmu home1 独立部署手册

本手册面向 **home1**（国内，仅运行 Node.js 监听器）与 **Emby**（国内 `10.0.0.14:5432`，PostgreSQL 17.12）分离部署场景。
原有香港 VPS 的 [compose.yaml](../compose.yaml) 保持不变，互不影响。

> **架构约定**
> - home1 监听器仅绑定宿主机 `127.0.0.1:13000`（容器内部为 `3000`），通过既有 SSH 反向隧道（香港 `127.0.0.1:13001 -> home1 127.0.0.1:13000`）提供服务。
> - home1 不运行 PostgreSQL 容器，不挂载远程数据库物理目录，不依赖 SMB/NFS。
> - 所有命令均不含真实凭据；请先在 `home1` 上替换为实际密钥。

---

## 1. 项目拉取及版本确认

```bash
sudo mkdir -p /opt/huya-danmu
sudo chown "$(id -u):$(id -g)" /opt/huya-danmu
cd /opt/huya-danmu

# 首次拉取（按实际仓库地址）
git clone git@github.com:wtfllix/huya-danmu.git .

# 切换到审核通过的 commit 或分支
git fetch --all --tags
git checkout <TARGET_BRANCH_OR_COMMIT>

# 确认版本与工作区状态
git status -sb
git log -n 3 --oneline
```

---

## 2. Docker 构建和部署

确认 Docker 与 Compose 可用：

```bash
docker version
docker compose version
```

完成第 3、7 节的配置文件与目录权限准备后，执行构建并启动：

```bash
cd /opt/huya-danmu
docker compose --env-file .env.home1 -f compose.home1.yaml config --quiet
docker compose --env-file .env.home1 -f compose.home1.yaml up -d --build
docker compose --env-file .env.home1 -f compose.home1.yaml ps
```

---

## 3. 正式环境配置文件创建

```bash
cd /opt/huya-danmu
cp .env.home1.example .env.home1
chmod 600 .env.home1
```

使用编辑器填入真实值（禁止提交 `.env.home1` 到 Git）：

```bash
# 生成强随机令牌参考
openssl rand -hex 32
openssl rand -hex 32
```

---

## 4. 必需环境变量说明

| 变量 | 说明 | 默认/建议值 |
| --- | --- | --- |
| `NODE_ENV` | 运行模式（生产模式强制校验凭据） | `production` |
| `HOST` / `PORT` | 容器内部监听地址与端口 | `0.0.0.0` / `3000` |
| `HOST_PORT` | 宿主机回环映射端口（固定 `127.0.0.1`） | `13000` |
| `DATABASE_URL` | 外部 PostgreSQL 连接串（密码含特殊字符需 URL 编码） | **必填，无默认值** |
| `DATABASE_SSL` | 是否启用 TLS | `false`（后续启用见下） |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | TLS 证书校验开关 | `true`（禁止生产随意关闭） |
| `DATABASE_SSL_CA_PATH` | 自定义 CA 证书路径（容器内） | 留空 |
| `DATABASE_POOL_MAX` | 连接池上限（目标库 `max_connections=30`） | `8` |
| `ADMIN_API_TOKEN` | 管理 API 令牌 | **必填，无默认值** |
| `DANMU_READONLY_API_TOKEN` | 只读审计令牌（须与管理令牌不同） | 按需填写 |
| `HOT_RETENTION_DAYS` | 业务数据保留天数 | `90` |
| `RAW_PAYLOAD_RETENTION_DAYS` | 原始协议调试载荷保留天数 | `7` |
| `SPOOL_MAX_BYTES` | 本地 spool 容量上限（字节） | `2147483648`（2 GiB） |
| `AUTO_ARCHIVE_ENABLED` | 是否在 home1 本地自动导出 Parquet 归档 | `false` |
| `TZ` | 时区 | `Asia/Shanghai` |

**后续启用 PostgreSQL TLS 示例**：
1. 将 CA 证书放到 `/opt/huya-danmu/certs/pg-ca.crt`（`chmod 644`）。
2. 在 `compose.home1.yaml` 中取消 `- /opt/huya-danmu/certs:/app/certs:ro` 注释。
3. 在 `.env.home1` 中设置 `DATABASE_SSL=true`、`DATABASE_SSL_REJECT_UNAUTHORIZED=true`、`DATABASE_SSL_CA_PATH=/app/certs/pg-ca.crt`（如需要 SNI/主机名校验可设置 `DATABASE_SSL_SERVERNAME`）。

---

## 5. 数据库账号权限要求

应用使用非超级用户 `huya`，**不需要**将 `huya` 提升为超级用户，也不需要安装额外 PostgreSQL 扩展。

所需最小权限（当前 Emby 已满足）：
- `huya` 拥有数据库 `huya_danmu` 的连接与创建对象权限（或为数据库所有者）。
- `huya` 为 `public` schema 所有者，可在 `public` 下执行 `CREATE/ALTER/DROP TABLE`（含分区子表 `danmu_messages_*`）、`CREATE INDEX` 及 DML。
- 可调用标准会话级咨询锁 `pg_advisory_lock` / `pg_advisory_unlock`（默认所有用户可用）。

> 注：`pg_ls_waldir()` 与 `pg_ls_tmpdir()` 需要超级用户或 `pg_monitor` 角色；普通账号下应用会自动降级忽略，仅统计 `pg_database_size()` 与各表/分区大小，不会报错。

---

## 6. 数据库迁移流程

应用启动时会自动执行 [migrations/](../migrations) 目录下的增量 SQL（`001_init.sql`、`002_realtime_stream_events.sql`），并通过 `pg_advisory_lock` 防止并发启动重复执行。

- 空数据库首次启动会自动建表并记录 `schema_migrations`。
- 重复启动幂等跳过已执行迁移。
- `migration/003_daily_message_partitions.sql` 是旧月分区一次性转换脚本，**新空库无需执行**。
- 如启动时 Emby 短暂不可用，应用会按 `DATABASE_CONNECT_RETRIES`（默认 10 次，指数退避最大 30s）自动重试。

验证迁移完成（查看启动日志出现 `migrations applied`）：

```bash
docker compose --env-file .env.home1 -f compose.home1.yaml logs app | grep -E "database connected|migrations applied|http server listening"
```

---

## 7. 持久化目录及权限

容器以内置 `node` 用户（`UID 1000` / `GID 1000`）运行。首次启动前创建目录并授权：

```bash
sudo mkdir -p /opt/huya-danmu/data/spool /opt/huya-danmu/data/archives
sudo chown -R 1000:1000 /opt/huya-danmu/data
sudo chmod -R 750 /opt/huya-danmu/data
```

---

## 8. 一个房间的试运行步骤

建议 `.env.home1` 中先留空 `HUYA_ROOM_ID` / `HUYA_ROOM_IDS`，启动后通过 API 添加单个房间：

```bash
export ADMIN_TOKEN="<YOUR_ADMIN_API_TOKEN>"

# 1. 添加单个房间
curl -fsS -X POST http://127.0.0.1:13000/api/v1/rooms \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"roomId":"<HUYA_ROOM_ID>"}'

# 2. 查看房间列表与 UUID
curl -fsS http://127.0.0.1:13000/api/v1/rooms \
  -H "Authorization: Bearer ${ADMIN_TOKEN}"

# 3. 检查运行状态（观察 spoolDepth、lastWriteAt、rooms.listening）
curl -fsS http://127.0.0.1:13000/api/v1/system/status \
  -H "Authorization: Bearer ${ADMIN_TOKEN}"
```

确认监听端口仅绑定回环地址：

```bash
ss -tlnp | grep 13000
# 预期仅看到 127.0.0.1:13000，不得出现 0.0.0.0:13000 或 [::]:13000
```

确认只读令牌隔离（使用 `DANMU_READONLY_API_TOKEN` 请求 `/api/v1/system/status` 应返回 `401`）：

```bash
export RO_TOKEN="<YOUR_READONLY_TOKEN>"
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:13000/api/v1/system/status \
  -H "Authorization: Bearer ${RO_TOKEN}"
```

---

## 9. 多房间启用方法

单房间稳定运行后，逐个调用 `POST /api/v1/rooms` 添加其余 5 个房间（或在 `.env.home1` 中配置 `HUYA_ROOM_IDS=id1,id2,id3,id4,id5,id6` 后重启）：

```bash
for rid in <ID1> <ID2> <ID3> <ID4> <ID5>; do
  curl -fsS -X POST http://127.0.0.1:13000/api/v1/rooms \
    -H "Authorization: Bearer ${ADMIN_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{\"roomId\":\"${rid}\"}"
  echo ""
done
```

禁用 / 重新启用 / 删除（软删除）房间：

```bash
# 禁用
curl -fsS -X PATCH http://127.0.0.1:13000/api/v1/rooms/<ROOM_UUID> \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"enabled":false}'

# 启用
curl -fsS -X PATCH http://127.0.0.1:13000/api/v1/rooms/<ROOM_UUID> \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'

# 软删除
curl -fsS -X DELETE http://127.0.0.1:13000/api/v1/rooms/<ROOM_UUID> \
  -H "Authorization: Bearer ${ADMIN_TOKEN}"
```

---

## 10. 健康检查

```bash
# 存活探针（进程存活即 200）
curl -fsS http://127.0.0.1:13000/health/live

# 就绪探针（校验数据库连通；所有主播未开播仍返回 200 ready；DB 不可用返回 503）
curl -fsS http://127.0.0.1:13000/health/ready

# 受保护的综合运行状态（需管理员令牌）
curl -fsS http://127.0.0.1:13000/api/v1/system/status \
  -H "Authorization: Bearer ${ADMIN_TOKEN}"

# Prometheus 指标
curl -fsS http://127.0.0.1:13000/metrics
```

---

## 11. 日志检查

```bash
# 实时查看日志
docker compose --env-file .env.home1 -f compose.home1.yaml logs -f --tail=200 app

# 筛选错误与告警
docker compose --env-file .env.home1 -f compose.home1.yaml logs --tail=500 app | grep -iE '"level":(40|50)|error|warn|spool'
```

---

## 12. 数据库断连处理

- 当 Emby PostgreSQL 重启或短暂断网时：
  - `/health/ready` 会返回 `503`（`database_unavailable`），`/health/live` 保持 `200`。
  - 采集到的弹幕和事件会继续写入 `/opt/huya-danmu/data/spool/`（`pending.ndjson`，超出 `SPOOL_MAX_MEMORY_EVENTS` 时自动溢出到 `overflow.ndjson`）。
  - 写入协程按指数退避（1s → 2s → … → 30s）重试，不会高频空转打爆数据库。
  - Emby 恢复后自动按房间轮询公平重放积压数据，依赖 `ingest_id` 主键幂等去重（**at-least-once + 幂等写入**）。
- 如断连持续时间极长，请关注 `/api/v1/system/status` 中的 `spool.bytes` 与 `spool.maxBytes`（默认 2 GiB）。达到上限时，新入队事件会显式报错 `SPOOL_FULL` 并记录日志，不会静默丢弃。

> **已知数据丢失窗口说明**
> 1. 进程在收到 WebSocket 帧但尚未完成 `fs.appendFile` 落盘前被 `SIGKILL` / 宿主机断电。
> 2. 操作系统页缓存尚未 `fsync` 到物理磁盘前宿主机突然断电。
> 3. spool 达到 `SPOOL_MAX_BYTES` 上限或宿主机磁盘满时，后续到达的事件会被拒绝。
> 4. 优雅停止超过 `GRACEFUL_SHUTDOWN_TIMEOUT_MS`（默认 15s）时，未刷完的队列仍保留在 `pending.ndjson` / `overflow.ndjson` 中，下次启动自动恢复（但若发生极端断电可能有半行损坏，启动时会自动隔离到 `corrupt.ndjson`）。

---

## 13. spool 检查及恢复

```bash
ls -lh /opt/huya-danmu/data/spool/
du -sh /opt/huya-danmu/data/spool/
```

- `pending.ndjson`：待写入/重放的活跃缓冲文件（正常空闲时为 0 字节）。
- `overflow.ndjson`：超出内存队列上限（默认 50,000 条）时的磁盘溢出文件，恢复后自动删除。
- `corrupt.ndjson`：若曾因异常断电出现半行损坏 JSON，启动恢复时会自动隔离到此文件，供人工排查。

容器重建后恢复：只要宿主机 `/opt/huya-danmu/data` 保留，直接 `docker compose ... up -d` 即可自动加载并重放。

---

## 14. 数据保留预览

可在不执行任何删除的前提下预览当前保留策略（默认 90 天业务 / 7 天原始载荷）的影响范围：

```bash
curl -fsS http://127.0.0.1:13000/api/v1/system/maintenance/preview \
  -H "Authorization: Bearer ${ADMIN_TOKEN}"
```

返回内容包含 `plannedDropPartitions`（将直接 `DROP` 的完全过期分区）、`boundaryPartitions`（跨边界需分批 `DELETE` 的分区及行数）、`estimatedDeleteCounts` 与 `estimatedRawPayloadsToClear`。

---

## 15. 更新及回滚方法

**更新**：

```bash
cd /opt/huya-danmu
git fetch --all --tags
git checkout <NEW_COMMIT>
docker compose --env-file .env.home1 -f compose.home1.yaml up -d --build
```

**回滚**：

```bash
cd /opt/huya-danmu
git checkout <PREVIOUS_COMMIT>
docker compose --env-file .env.home1 -f compose.home1.yaml up -d --build
```

> 停止服务请使用 `docker compose --env-file .env.home1 -f compose.home1.yaml down`（不会删除 `/opt/huya-danmu/data` 中的持久化数据）。

---

## 16. 常见故障排查

| 现象 | 排查方向 |
| --- | --- |
| 启动报 `DATABASE_URL is required` 或占位密码错误 | 检查 `.env.home1` 是否已填写真实 `DATABASE_URL`、`ADMIN_API_TOKEN`，且不要使用 `change-me` / `huya` 等默认值 |
| 启动报 `EACCES: permission denied` 写 `/app/data/spool` | 执行第 7 节 `chown -R 1000:1000 /opt/huya-danmu/data` |
| `/health/ready` 返回 `503` | 检查 Emby `10.0.0.14:5432` 网络连通性、PostgreSQL 容器状态及日志中脱敏后的错误码 |
| 存储接口显示 `database.status = "unknown"` | **正常现象**。远程模式不挂载 Emby 物理盘，无法用普通账号读取 SSD 总容量；仅展示 `pg_database_size()` 与各表/分区体积 |
| `SPOOL_FULL` 告警 | Emby 长期不可用导致积压超过 `SPOOL_MAX_BYTES`，优先恢复数据库连接；确认 home1 磁盘空间充足后可临时调大 `SPOOL_MAX_BYTES` |
| 香港 VPS 通过隧道访问返回 `429` | 隧道后所有请求共享同一 `request.ip`，请核对高频接口调用频率或检查 `AUDIT_FREQUENCY_MAX_CONCURRENT` / `AUDIT_FREQUENCY_CACHE_TTL_MS` |

---

## 17. 本机测试与生产环境之间的差异

- **数据库**：本机开发环境未安装 Docker 与 PostgreSQL/PGlite，因此自动化测试基于 `node:test` + 模拟 `Pool`/协议 fixture 运行；真实 PostgreSQL 17.12 迁移、384 MiB 内存下的查询计划、锁超时与 418 GiB SSD I/O 需在 Emby 隔离/预发库验证。
- **网络与延迟**：本机并发吞吐压测使用内存模拟写入与可选延迟，不能直接替代 home1 ↔ Emby（约 2ms RTT）及香港 SSH 反向隧道的真实链路表现。
- **Docker 构建**：需在 home1 上执行 `docker compose --env-file .env.home1 -f compose.home1.yaml up -d --build` 完成真实镜像构建与容器健康检查验证。
