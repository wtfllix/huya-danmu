# 虎牙弹幕监听器审计接口开发交付报告

任务版本 V1.1。历史弹幕继续使用现有路径，高频统计使用新增路径。两个入口均支持独立的服务端审计凭证。

## 1. 变更文件

| 文件 | 变更 |
| --- | --- |
| [src/app.js](../src/app.js) | 只读鉴权、生产环境空令牌处理、历史查询兼容参数、高频路由和限流 |
| [src/config.js](../src/config.js)、[.env.example](../.env.example)、[compose.yaml](../compose.yaml) | 读取并传入 `DANMU_READONLY_API_TOKEN` |
| [src/db/index.js](../src/db/index.js) | 历史查询的字面量搜索、微秒时间输出和高频查询入口 |
| [src/db/audit-frequency.js](../src/db/audit-frequency.js) | 窗口 SQL、榜单组装、事务内语句超时 |
| [src/services/audit-frequency.js](../src/services/audit-frequency.js) | 参数校验、窗口时钟、短缓存和并发合并 |
| [test/audit-interface.test.js](../test/audit-interface.test.js)、[test/database-audit.test.js](../test/database-audit.test.js) | 路由、权限、缓存、限流、隔离数据库及执行计划测试 |
| [README.md](../README.md)、[docs/PUBLIC_DATA_API_CATALOG.md](PUBLIC_DATA_API_CATALOG.md)、本报告 | API 文档及接入说明 |

## 2. 历史弹幕接口

`GET /api/v1/rooms/:id/messages` 返回 JSON 数组，按 `occurred_at DESC, ingest_id DESC` 排序。`:id` 是监听器 `rooms.id` 的内部 UUID。查询读取数据库中实际保留的热数据，主站将请求限制在最近 30 天。

| 参数 | 可选及默认值 | 行为 |
| --- | --- | --- |
| `from` | 可选 | 包含下界，`occurred_at >= from` |
| `to` | 可选 | 排除上界，`occurred_at < to` |
| `sender_uid` | 可选 | 文本精确匹配，保留原 UID 字符串。可与关键词同时使用 |
| `keyword` | 可选 | 不区分大小写的子字符串匹配，空值省略筛选。具体转义规则见下一行 |
| `keyword_mode` | `like`（默认）或 `literal` | `like` 保留原 ILIKE 模式，`%` 表示任意长度文本，`_` 表示单个字符，反斜杠是转义符。`literal` 将三者按原样匹配，适合审计搜索 |
| `cursor_at` | 可选 | 上一页最后一条的 `occurred_at` |
| `cursor_id` | 可选 | 上一页最后一条的 `ingest_id`。两项游标齐全才应用严格小于的元组条件 |
| `time_precision` | `ms`（默认）或 `us` | `ms` 保留毫秒时间格式与原有日期解析。`us` 要求三个时间参数使用带秒、带 `Z` 或数值时区偏移的 ISO 8601，秒小数最多六位，`occurred_at` 返回六位小数的 UTC 字符串 |
| `limit` | 默认 100，最大 500 | 保留十进制 `parseInt` 解析方式，小于 1 或无法解析使用默认值，超过 500 截为 500 |

| 返回字段 | 类型 | 含义 |
| --- | --- | --- |
| `ingest_id` | UUID 字符串 | 监听器入库消息标识，也是游标第二项 |
| `room_id` | UUID 字符串 | 监听器内部房间 ID |
| `session_id` | UUID 字符串或 `null` | 对应直播场次 |
| `occurred_at` | UTC ISO 8601 字符串 | 存储的弹幕发生时间，默认三位秒小数，`us` 为六位 |
| `received_at` | UTC ISO 8601 字符串 | 监听器接收时间，三位秒小数 |
| `sender_uid` | 字符串或 `null` | 原始存储 UID |
| `sender_name` | 字符串 | 发送者显示名，可为空字符串 |
| `content` | 字符串 | 完整弹幕内容 |

成功为 `200`，无匹配记录返回 `[]`。沿用历史行为，格式合法但不存在的 UUID 查询返回 `[]`。时间无法解析、兼容模式选项非法或 `literal` 模式重复传入关键词时返回 `400`。凭证缺失或无效返回 `401`。历史接口沿用数据库错误处理，主站应在请求前验证房间和游标 UUID。成功响应设置 `Cache-Control: no-store`，无游标元数据。

SQL 的过滤值、游标和 LIMIT 均为绑定参数。语句拼接项来自固定 SQL 片段。两项排序键构成表主键，使用 `us` 模式原样回传元组可稳定遍历同时间戳和不同微秒的数据。多页请求各自读取数据库快照，分页中途写入游标之前的记录需重新查询才能看到。固定 `from`、`to` 及过滤条件可保持浏览范围一致。

UID 从协议解析到存储和 JSON 保持字符串，隔离测试验证了两个相邻的 64 位数值 UID。消息标识本身是 UUID，按字符串传输。默认 `ms` 模式可完整翻页毫秒对齐的数据。表内若有微秒级历史记录，默认响应会丢失游标小数信息并可能跳过记录，审计请求应使用 `us`。

## 3. 高频统计接口

`GET /api/v1/analytics/audit-frequency` 返回同一房间、同一时刻截止的用户榜和内容榜。

| 参数 | 类型及范围 | 默认 |
| --- | --- | --- |
| `room_id` | 必填，监听器内部房间 UUID，响应返回小写 UUID | 无 |
| `window` | `10s` 或 `30s` | `10s` |
| `threshold` | 十进制整数，2～1000 | 5 |
| `limit` | 十进制整数，1～100，每类榜单各自应用 | 50 |

重复传参、未声明参数、外显虎牙房间号和其他非法值返回 `400 INVALID_PARAMETER`。未知或已软删除的房间返回 `404 ROOM_NOT_FOUND`。已存在的房间无弹幕时返回 `200`，总数为零，榜单为空，两个截断标志均为 false。

| 字段 | 类型及含义 |
| --- | --- |
| `room_id` | 字符串，内部房间 UUID |
| `window` | 字符串，请求的滚动时长 |
| `threshold` | 整数，两类榜单的最低出现次数 |
| `window_start`、`window_end` | UTC ISO 8601 字符串。统计 `(window_start, window_end]`，以 `occurred_at` 为准 |
| `generated_at` | UTC ISO 8601 字符串，原始统计完成后的服务器时间 |
| `total_messages` | 整数，窗口内已持久化的全部弹幕行数 |
| `users_truncated`、`contents_truncated` | 布尔值，对应榜单命中条目多于 `limit` 时为 true |
| `high_frequency_users` | 数组。每项含 `sender_uid`（字符串）、`count`（整数）、`last_occurred_at`（UTC ISO 8601 字符串，六位秒小数） |
| `high_frequency_contents` | 数组。每项含 `content`（字符串）、`count`、`unique_sender_count`（两个整数）及同格式的 `last_occurred_at` |

UID 有效条件为包含至少一个非零位的 ASCII 十进制数字串，按存储字符串分组。缺失、空、全零和非数字值仍计入内容榜及总行数。内容按原始文本精确分组，包含大小写、空格、标点和 Unicode 编码形式的差别。内容榜的去重人数仅统计有效 UID。两榜均按次数降序，同次数按各自键的 `C` 排序规则升序。响应设置 `Cache-Control: no-store`。

| HTTP | 错误码 | 场景 |
| --- | --- | --- |
| 400 | `INVALID_PARAMETER` | 查询参数非法 |
| 401 | `REQUEST_FAILED` | 凭证失效、缺失或无权调用 |
| 404 | `ROOM_NOT_FOUND` | 房间未找到 |
| 429 | `RATE_LIMITED`、`ANALYTICS_BUSY` | 请求配额或查询并发已满，响应带 `Retry-After` |
| 503 | `DATA_SOURCE_UNAVAILABLE`、`ANALYTICS_QUERY_FAILED` | 数据源未就绪或查询失败，含语句超时 |

错误体沿用 `{"error":"房间不存在","code":"ROOM_NOT_FOUND"}` 的结构。

## 4. 请求和响应示例

历史查询按 UID 精确匹配并搜索字面量 `100%`。

```http
GET /api/v1/rooms/11111111-1111-1111-1111-111111111111/messages?from=2026-10-25T10%3A00%3A10Z&to=2026-11-24T10%3A00%3A10Z&sender_uid=9223372036854775807&keyword=100%25&keyword_mode=literal&time_precision=us&limit=50
Authorization: Bearer <DANMU_READONLY_API_TOKEN>
```

```json
[
  {
    "ingest_id": "ffffffff-ffff-ffff-ffff-ffffffffffff",
    "room_id": "11111111-1111-1111-1111-111111111111",
    "session_id": null,
    "occurred_at": "2026-11-24T10:00:09.123456Z",
    "received_at": "2026-11-24T10:00:09.124Z",
    "sender_uid": "9223372036854775807",
    "sender_name": "观众甲",
    "content": "进度 100%"
  }
]
```

续页保留原查询并添加 `cursor_at=2026-11-24T10%3A00%3A09.123456Z&cursor_id=ffffffff-ffff-ffff-ffff-ffffffffffff`。示例仅用于演示游标格式，实际请求可在收到少于一页数据时结束。

```http
GET /api/v1/analytics/audit-frequency?room_id=11111111-1111-1111-1111-111111111111&window=10s&threshold=5&limit=50
Authorization: Bearer <DANMU_READONLY_API_TOKEN>
```

```json
{
  "room_id": "11111111-1111-1111-1111-111111111111",
  "window": "10s",
  "threshold": 5,
  "window_start": "2026-11-24T10:00:00.000Z",
  "window_end": "2026-11-24T10:00:10.000Z",
  "generated_at": "2026-11-24T10:00:10.100Z",
  "total_messages": 128,
  "users_truncated": false,
  "contents_truncated": false,
  "high_frequency_users": [
    {"sender_uid": "10082", "count": 12, "last_occurred_at": "2026-11-24T10:00:09.123456Z"}
  ],
  "high_frequency_contents": [
    {"content": "开播了", "count": 16, "unique_sender_count": 8, "last_occurred_at": "2026-11-24T10:00:08.000000Z"}
  ]
}
```

## 5. 高频查询实现

[实际 PostgreSQL SQL](../src/db/audit-frequency.js) 在一条 SELECT 中查验房间，物化满足 `room_id = $1 AND occurred_at > $2 AND occurred_at <= $3` 的完整消息集，并从该集合分别取总数、按 UID 分组、按原文分组。有效 UID 在物化步骤判定。两榜先聚合并应用 `HAVING count(*) >= $4`，再排序并各取 `limit + 1`。多取的一项用于确定截断标志，原始消息集没有 LIMIT。房间与消息读取共享这条语句的 MVCC 快照。窗口开始与结束由监听器确定，两个榜单使用同一对边界。

## 6. 索引、性能和流量控制

`danmu_messages` 按 `occurred_at` 分区。现有按日建分区逻辑创建 `(room_id, occurred_at DESC)` 和 `(room_id, sender_uid, occurred_at DESC)` 索引，现有主键为 `(ingest_id, occurred_at)`。本次复用现有索引，没有新增索引与迁移。

在隔离的 PGlite 0.6.0 用生产同款建分区代码创建 31 个分区，写入 300,620 行合成弹幕后执行 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`。下表耗时是该样本的数据库执行时间。

| 查询 | 执行时间 | 执行计划要点 |
| --- | ---: | --- |
| 30 秒高频统计，跨 UTC 日界 | 2.885 ms | 仅访问 2 个相关分区并读取 623 行。较大的分区使用房间时间索引的位图扫描，小分区采用顺序扫描 |
| 30 天 UID 查询，取 50 条 | 0.297 ms | 使用房间 UID 时间索引，执行阶段只读到满足页大小的 1 个分区 |
| 30 天 UID + 关键词查询 | 0.607 ms | 30 个分区使用 UID 索引，另一个小分区顺扫，返回 7 行 |
| 30 天关键词稀有命中 | 114.248 ms | 顺扫 31 个分区，返回 34 行 |
| 30 天关键词无命中 | 129.851 ms | 顺扫 31 个分区，过滤 300,620 行 |

合成样本中 UID 与组合查询耗时低。纯关键词任意位置匹配缺少专用索引，稀有或空结果可读完整个区间，缩小分页大小对这种情况帮助有限。生产可用性需用实际房间行数、常见与最坏关键词、并发写入和长查询 P95/P99 验证。索引变更需依据生产计划与写入成本另行评估。

- 高频 SELECT 在只读事务内设置 PostgreSQL `statement_timeout = 1500ms`，连接获取沿用现有连接池的 10 秒等待配置。查询失败返回 503。历史接口沿用既有数据库执行策略。
- 高频进程缓存以房间、窗口、阈值和 limit 为键，最多 200 项，TTL 为查询启动后 750 ms。命中时原样返回三个时间字段。同键在途查询合并，其他参数独立。不缓存 404、失败或查询完成时已经过期的结果。
- 高频路由每来源 IP、每进程每 60 秒最多 360 次，缓存命中也计数。每进程最多 3 条不同键的查询在途，同键可共享。并发拒绝带 2 秒 `Retry-After`。单客户端每 2 秒轮询约 30 次/分钟，12 路同 IP 的同速轮询已达到配额。主站可合并同房间同参数的在途轮询，为多管理员预留余量。
- 来源 IP 为连接对端。经反代时可能共用反代 IP 配额。生产有效限流还取决于 Nginx 等上游策略。

## 7. 只读权限和配置

监听器 Compose 从部署环境读取 `DANMU_READONLY_API_TOKEN`。使用独立、随机的值，通过服务端秘密配置分发，且须与 `ADMIN_API_TOKEN` 不同。两者相同会拒绝启动。空值和纯空白按未配置处理。

只读 Bearer 白名单仅包括 `GET /api/v1/rooms/:id/messages` 与 `GET /api/v1/analytics/audit-frequency`。房间列表、其他榜单、SSE、CSV、写入、重建和归档均需要原有管理凭证。白名单覆盖所有房间，主站负责授权房间选择。生产环境管理员凭证为空时，所有管理 API 拒绝访问，独立配置的审计凭证仍可访问两条白名单路由。历史及高频在各环境中均要求有效凭证。静态页面、健康检查和既有指标端点沿用原访问方式。

## 8. Docker 与传输接入

仓库监听器 Compose 的应用和 PostgreSQL 使用项目默认网络。应用监听 `0.0.0.0:3000` 并映射宿主机 `${PORT:-3000}`。本地主站仓库的 `web` 也使用自己的项目默认网络，宿主机端口绑定到回环地址。仓库 Compose 中未声明共同外部网络。监听器仓库无 Nginx 站点配置，本机仅看到默认站点。主站仓库有自己的 Nginx 示例及主站弹幕路由，线上监听器代理、端口和容器网络仍需在部署机核对。此次保留监听器现有端口映射。

如果线上尚未共享网络，可以为两个 Compose 项目各加一份部署覆盖配置。用 `docker network create --internal danmu-audit` 建立共享内部网络，仅把监听器 `app` 和主站 `web` 接入。两个服务继续加入各自原有网络。监听器侧覆盖如下。

```yaml
services:
  app:
    networks:
      default: {}
      danmu_audit:
        aliases: [danmu-listener]
networks:
  danmu_audit:
    external: true
    name: danmu-audit
```

主站侧覆盖如下。

```yaml
services:
  web:
    networks:
      default: {}
      danmu_audit: {}
networks:
  danmu_audit:
    external: true
    name: danmu-audit
```

上线时验证容器内 DNS 能解析 `danmu-listener`，并从 `web` 测试健康检查和带审计凭证的两条路由。各容器的 `127.0.0.1` 对应各自网络命名空间。保持数据库仅连接原项目网络。覆盖配置是接入建议，当前提交范围仅包含监听器的令牌环境变量映射。

主站当前 `lib/danmu/client.ts` 与 `lib/danmu/studio-server.ts` 在生产拒绝非 HTTPS 上游。以下两种接入均保留现有检查。

- 内网 HTTPS。复用可接入共享网络的 Nginx，给私有 DNS 名如 `danmu-audit.internal` 签发匹配 SAN 的证书，TLS 反代到 `http://danmu-listener:3000`。仅在内网监听并透传客户端 Bearer。私有 CA 通过主站运行时信任库或 `NODE_EXTRA_CA_CERTS` 加入信任。主站仍验证证书及主机名。
- 内网 HTTP。新增服务端专用审计客户端，单独允许部署配置中固定的 `http://danmu-listener:3000` origin，限制为两条审计 GET 路径并拒绝重定向。在共享网络经过验证且允许明文容器间通信时使用此选项。现有主站数据源保持 HTTPS，禁止使用全局关闭证书校验的环境变量。

## 9. 兼容性与数据保留

历史 JSON 字段和默认 LIKE、毫秒格式、LIMIT 规则保留，审计客户端显式选择 `literal` 和 `us`。CSV、原有排行榜、SSE、采集、维护、归档逻辑保持现状。现有管理令牌继续调用原有接口。过去生产空管理令牌下的匿名 API 调用将被拒绝。开发环境完全未配置凭证时，其余旧 API 仍可沿用本地匿名模式，历史及高频必须先配置有效凭证。

本地 `.env` 未设 `HOT_RETENTION_DAYS`，监听器代码默认 30 天。仓库 Compose 没有显式传入该变量，因此按仓库配置部署时由程序默认值生效。实际生产覆盖配置尚未读取。本地 `.env` 的 `HOT_RETENTION_MONTHS` 为 12，亦与代码默认一致。

服务启动约 1 分钟后开始维护，之后约每 24 小时执行一次。维护按截止时间删除旧行，再移除已完全到期的分区。归档仍走既有逻辑，历史 API 读取热表。采集断线、解析失败、入库延迟、实际保留起点及已清理数据都可能造成缺口。目前普通弹幕由协议客户端用 `Date.now()` 记录，`time_source` 是 `received`。本接口使用存储的 `occurred_at`，其精度通常为毫秒，代表监听器收到消息一侧的时间。高频窗口只能纳入当前快照已提交的记录。

## 10. 验证结果

- `npm run check` 通过。
- 全量 `npm test` 开启三个 PGlite 测试变量，实际 148 项通过，0 失败，0 跳过。
- 历史测试经 Fastify 路由到隔离数据库，覆盖 UID 精确匹配、大小写、组合条件、三种 LIKE 特殊字符、两个时间边界、分页同时间戳、微秒分页、超出 JavaScript 安全整数范围的 UID 及 UUID 原样输出。
- 高频测试覆盖两个滚动窗口及起止边界、恰好达到阈值、低于阈值、同用户多内容、跨用户同文本、无效 UID、Unicode 与大小写和空白差异、超过 500 条的原始窗口、排序、榜单截断、空窗口、房间与软删除隔离。Fastify 测试另覆盖缓存时钟与四维键、并发合并、配额与 Retry-After、非法参数、404 和 503。数据库失败路径验证了局部超时设置、回滚和释放连接。
- 权限测试覆盖匿名、错误与空凭证、两个只读入口及方法白名单、写入、重建、归档和其他读取权限、重复配置令牌、原管理凭证读写。测试数据库和临时数据均在隔离环境。

可以用以下命令复现。

```sh
npm install --prefix /tmp/huya-audit-validation --no-audit --no-fund @electric-sql/pglite@0.6.0
export AUDIT_TEST_PGLITE=/tmp/huya-audit-validation/node_modules/@electric-sql/pglite
export WINDOW_TEST_PGLITE="$AUDIT_TEST_PGLITE"
export RETENTION_TEST_PGLITE="$AUDIT_TEST_PGLITE"
npm run check
npm test
```

## 11. 生产待验证事项

发布前核对运行中容器的网络、端口、监听地址、Nginx 生效配置及限流、内部 DNS、TLS 信任和代理是否转发 Authorization。核对监听器实际保留参数、库中最早热数据、分区及索引情况、采集缺口。用实际房间验证 2 秒轮询的高频负载和 30 天关键词慢查询，并检查现有主站和管理调用方的响应。核对凭证配置仅需确认是否存在、是否独立，输出中避免包含值。本次未连接生产数据库或部署生产。

## 12. 发布与回滚

先确认监听器现有管理凭证已配置且现有主站客户端能合法调用。发布监听器镜像和新增环境变量，验证旧调用及两个审计端点，再启用主站审计页面。上线检查应包含历史同时间戳续页、高频空窗口、401、429 和内网 TLS 或固定 HTTP origin。保留上一版镜像和配置。回滚时先关闭主站审计入口，再恢复监听器上一版，保留有效管理凭证，防止旧版空令牌重新开放管理 API。没有数据库迁移或数据回退步骤。

## 13. 给三千牛棚主站 Codex 的接入说明

1. 用独立的服务端配置，如 `DANMU_AUDIT_API_BASE_URL`、`DANMU_AUDIT_API_TOKEN`、`DANMU_AUDIT_ROOM_ID`。最后一项使用监听器内部 UUID，从既有受信任配置或管理员查询取得。只读令牌无法列出房间。既有 `DANMU_API_BASE_URL`、`DANMU_API_TOKEN` 及工作台客户端保持原值。
2. 主站服务端先验证审计页面密码会话与房间权限，再请求上述两个固定路径。通过 `Authorization: Bearer ...` 传令牌，使用 `cache: 'no-store'`、`redirect: 'error'` 和请求超时。服务端环境变量勿带 `NEXT_PUBLIC_` 前缀。响应、前端代码、日志、URL 和浏览器调试信息均不传令牌。现有主站的排行、直播状态和 SSE 调用仍走原有凭证。
3. 历史检索传 `time_precision=us` 和 `keyword_mode=literal`。用 `URLSearchParams` 编码关键词、时区和游标。每次搜索固定 `from`、`to`、过滤条件和页大小，限制在最近 30 天，可用 50 条起步。展示字段取 `ingest_id`、`sender_uid`、`content`、`occurred_at`。UID、UUID 和游标时间保留原字符串。格式化展示可用 Date，发回游标直接使用原值。切换条件后清空游标。收到空页或不足一页时结束。
4. 监控页每 2 秒请求一次完整频率响应，避免同一浏览器发起重叠轮询。用响应自带 `window_start`、`window_end` 和 `generated_at` 显示时间。暂停隐藏页轮询，并在主站服务端尽量合并同参数在途请求。按需支持 `window`、`threshold` 和 `limit`。遇到 429 尊重 Retry-After，遇到 503 显示数据暂不可用。HTTP 200 的空窗口正常展示，截断标志只关联各自榜单。
5. 弹幕内容作为纯文本渲染。历史中可查看的数据以服务端实际返回为准。频率是已保存记录的计数，页面只呈现发言次数与重复内容，不添加违规标记。
