const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { Transform } = require('node:stream')
const { Pool } = require('pg')
const QueryStream = require('pg-query-stream')
const { normalizeContent, sanitizePgText, sanitizePgJson, sha256, sanitizeError, sleep } = require('../utils')
const { windowTopMessages } = require('./window-top-messages')
const { auditFrequency } = require('./audit-frequency')
const { DAY_MS, PARTITION_NAME_PATTERN, dayBounds, messagePartitionName, parsePartitionName } = require('./partition')
const { validIsoTime } = require('../services/live-status')

const MIGRATION_LOCK_KEY = 4829173645123n

function resolvePoolSsl(ssl) {
  if (!ssl) return false
  if (ssl === true) return { rejectUnauthorized: true }
  return ssl
}

class Database {
  constructor({
    connectionString,
    ssl = false,
    max = 8,
    idleTimeoutMillis = 30000,
    connectionTimeoutMillis = 10000,
    statementTimeoutMillis = 15000,
    queryTimeoutMillis = 20000,
    applicationName = 'huya-danmu',
    logger = console
  }) {
    this.max = max
    const poolConfig = {
      connectionString,
      ssl: resolvePoolSsl(ssl),
      max,
      idleTimeoutMillis,
      connectionTimeoutMillis,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      application_name: applicationName
    }
    if (statementTimeoutMillis > 0) poolConfig.statement_timeout = statementTimeoutMillis
    if (queryTimeoutMillis > 0) poolConfig.query_timeout = queryTimeoutMillis
    this.pool = new Pool(poolConfig)
    this.logger = logger
    this.ready = false
    this.connected = false
    this.lastConnectedAt = null
    this.lastWriteAt = null
    this.lastError = null
    this.partitionCache = new Set()
    this.pool.on('error', error => {
      const safe = sanitizeError(error)
      this.connected = false
      this.lastError = safe
      this.logger.error?.({ error: safe }, 'PostgreSQL 连接池异常')
    })
    this.pool.on('connect', () => {
      this.connected = true
      this.lastConnectedAt = new Date().toISOString()
    })
  }

  poolStats() {
    return {
      total: this.pool?.totalCount ?? 0,
      idle: this.pool?.idleCount ?? 0,
      waiting: this.pool?.waitingCount ?? 0,
      max: this.max ?? null
    }
  }

  async ping(timeoutMs = 3000) {
    let timer
    try {
      const result = await Promise.race([
        this.pool.query('SELECT 1'),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('数据库连接探活超时'), { code: 'ETIMEDOUT' })), timeoutMs)
          timer.unref?.()
        })
      ])
      if (result) {
        this.connected = true
        this.lastConnectedAt = new Date().toISOString()
        this.lastError = null
      }
      return true
    } catch (error) {
      this.connected = false
      this.lastError = sanitizeError(error)
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async connectWithRetry({ retries = 10, initialDelayMs = 2000, maxDelayMs = 30000 } = {}) {
    let attempt = 0
    while (true) {
      try {
        await this.pool.query('SELECT 1')
        this.connected = true
        this.lastConnectedAt = new Date().toISOString()
        this.lastError = null
        return
      } catch (error) {
        this.connected = false
        this.lastError = sanitizeError(error)
        if (attempt >= retries) throw Object.assign(new Error(this.lastError.message), { code: this.lastError.code })
        const base = Math.min(initialDelayMs * (2 ** attempt), maxDelayMs)
        const delay = base + Math.floor(Math.random() * Math.min(base * 0.25, 1000))
        attempt += 1
        this.logger.warn?.({ attempt, maxRetries: retries, delayMs: delay, error: this.lastError }, '数据库连接失败，准备退避重试')
        await sleep(delay)
      }
    }
  }

  query(text, params) {
    return this.pool.query(text, params)
  }

  async migrate() {
    const migrationsDir = path.resolve(__dirname, '../../migrations')
    const hasConnect = typeof this.pool.connect === 'function'
    const lockClient = hasConnect ? await this.pool.connect() : this.pool
    let locked = false
    try {
      if (hasConnect) {
        await lockClient.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY.toString()])
        locked = true
      }
      await lockClient.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `)
      const files = (await fs.readdir(migrationsDir))
        .filter(file => /^\d+_.+\.sql$/.test(file))
        .sort()
      for (const file of files) {
        const version = file.replace(/\.sql$/, '')
        const applied = await lockClient.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version])
        if (applied.rowCount) continue
        const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8')
        try {
          await lockClient.query('BEGIN')
          await lockClient.query(sql)
          await lockClient.query(
            `INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING`, [version]
          )
          await lockClient.query('COMMIT')
        } catch (error) {
          await lockClient.query('ROLLBACK').catch(() => {})
          throw error
        }
      }
      this.ready = true
      this.connected = true
      this.lastConnectedAt = new Date().toISOString()
    } finally {
      if (locked) {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY.toString()]).catch(() => {})
      }
      if (hasConnect) lockClient.release()
    }
  }

  async close() {
    this.ready = false
    this.connected = false
    await this.pool.end()
  }

  // 按天建分区，便于保留策略直接 DROP 整日分区（DROP 才能立即归还磁盘）
  async ensureMessagePartition(dateValue, client = this.pool) {
    const { start, end } = dayBounds(dateValue)
    const table = messagePartitionName(dateValue)
    if (this.partitionCache.has(table)) return
    try {
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${table} PARTITION OF danmu_messages
         FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
      )
    } catch (error) {
      // 42P17: 该范围已被旧的历史月分区覆盖，插入会落到覆盖分区上，跳过即可
      if (!['42P17', '23P01'].includes(error.code)) throw error
      this.logger.warn?.({ table }, '该日期已有覆盖分区，跳过按日分区创建')
      this.partitionCache.add(table)
      return
    }
    await client.query(`CREATE INDEX IF NOT EXISTS ${table}_room_time_idx ON ${table} (room_id, occurred_at DESC)`)
    await client.query(`CREATE INDEX IF NOT EXISTS ${table}_sender_time_idx ON ${table} (room_id, sender_uid, occurred_at DESC)`)
    this.partitionCache.add(table)
  }

  async listRooms() {
    const { rows } = await this.query(`SELECT * FROM rooms WHERE deleted_at IS NULL ORDER BY created_at`)
    return rows
  }

  async getRoom(id) {
    const { rows } = await this.query(`SELECT * FROM rooms WHERE id = $1 AND deleted_at IS NULL`, [id])
    return rows[0] || null
  }

  async getRoomByExternalId(externalRoomId) {
    const { rows } = await this.query(
      `SELECT * FROM rooms WHERE external_room_id = $1 AND deleted_at IS NULL`,
      [String(externalRoomId)]
    )
    return rows[0] || null
  }

  async createRoom({ externalRoomId, anchorUid = null, anchorName = null, metadata = {} }) {
    const id = crypto.randomUUID()
    const { rows } = await this.query(
      `INSERT INTO rooms(id, external_room_id, anchor_uid, anchor_name, metadata)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [id, String(externalRoomId), anchorUid, anchorName, metadata]
    )
    return rows[0]
  }

  async updateRoom(id, patch) {
    const allowed = {
      anchor_uid: patch.anchorUid,
      anchor_name: patch.anchorName,
      enabled: patch.enabled,
      metadata: patch.metadata
    }
    const entries = Object.entries(allowed).filter(([, value]) => value !== undefined)
    if (!entries.length) return this.getRoom(id)
    const values = entries.map(([, value]) => value)
    const sets = entries.map(([key], index) => `${key} = $${index + 2}`)
    const { rows } = await this.query(
      `UPDATE rooms SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
      [id, ...values]
    )
    return rows[0] || null
  }

  async softDeleteRoom(id) {
    const { rowCount } = await this.query(
      `UPDATE rooms SET enabled = false, runtime_status = 'disabled', deleted_at = now(), updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    )
    return rowCount > 0
  }

  async setRoomStatus(roomId, status, { reason = null, source = null, details = {}, error = undefined } = {}) {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const current = await client.query(`SELECT runtime_status FROM rooms WHERE id = $1 FOR UPDATE`, [roomId])
      if (!current.rows[0]) throw new Error('房间不存在')
      const from = current.rows[0].runtime_status
      await client.query(
        `UPDATE rooms SET runtime_status = $2,
         last_error = CASE WHEN $4::boolean THEN $3::jsonb ELSE last_error END,
         updated_at = now() WHERE id = $1`,
        [roomId, status, error === undefined ? null : error, error !== undefined]
      )
      if (from !== status || reason) {
        await client.query(
          `INSERT INTO room_status_history(room_id, from_status, to_status, reason, source, details)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [roomId, from, status, reason, source, details]
        )
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async recordStatusCheck(roomId, result, liveSessionId, client = this) {
    const observedAt = validIsoTime(result.checkedAt)
    if (!observedAt || !['live', 'offline'].includes(result.status)) throw new Error('无效的平台状态观察')
    await client.query(
      `UPDATE rooms SET anchor_uid = COALESCE($2, anchor_uid), anchor_name = COALESCE($3, anchor_name),
       last_checked_at = $4, metadata = metadata || $5::jsonb, last_error = NULL, updated_at = now()
       WHERE id = $1`,
      [roomId, result.anchorUid, result.anchorName, observedAt, {
        ...result.metadata,
        liveStatusState: result.status,
        liveStatusObservedAt: observedAt,
        ...(liveSessionId === undefined ? {} : { liveSessionId }),
        liveStartedAt: result.status === 'live' ? validIsoTime(result.metadata?.liveStartedAt) : null
      }]
    )
  }

  async recordLiveObservation(roomId, result) {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query('SELECT * FROM rooms WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [roomId])
      if (!rows[0]) throw new Error('房间不存在')
      if (!validIsoTime(result.checkedAt) || (rows[0].last_checked_at && new Date(rows[0].last_checked_at) > new Date(result.checkedAt))) {
        throw new Error('无效或过期的平台状态观察')
      }
      const session = result.status === 'live'
        ? await this.startSession(roomId, result.metadata, client)
        : await this.getActiveSession(roomId, client)
      await this.recordStatusCheck(roomId, result, session?.id, client)
      await client.query('COMMIT')
      return session
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async recordLiveStatusFailure(roomId) {
    // Keep last successful raw status, observation time and last_checked_at for diagnosis.
    await this.query(
      `UPDATE rooms SET metadata = metadata || '{"liveStatusState":"unknown"}'::jsonb,
       updated_at = now() WHERE id = $1`, [roomId]
    )
  }

  async resetLiveStatusAuthorities() {
    // A new process must recheck persisted observations before claiming LIVE/OFFLINE.
    await this.query(
      `UPDATE rooms SET metadata = metadata || '{"liveStatusState":"unknown"}'::jsonb,
       updated_at = now() WHERE deleted_at IS NULL`
    )
  }

  async getActiveSession(roomId, client = this) {
    const { rows } = await client.query(
      `SELECT * FROM live_sessions WHERE room_id = $1 AND status = 'active' ORDER BY detected_started_at DESC LIMIT 1`,
      [roomId]
    )
    return rows[0] || null
  }

  async startSession(roomId, metadata = {}, client = this) {
    const platformStartedAt = validIsoTime(metadata.liveStartedAt)
    let active = await this.getActiveSession(roomId, client)
    if (active?.platform_started_at && platformStartedAt
      && new Date(active.platform_started_at).getTime() < Date.parse(platformStartedAt)) {
      // A restart or a missed OFFLINE poll can leave the preceding broadcast active.
      await client.query(`UPDATE live_sessions SET status = 'interrupted', detected_ended_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'active'`, [active.id])
      active = null
    }
    if (active) {
      if (active.platform_started_at || !platformStartedAt) return active
      const { rows } = await client.query(
        `UPDATE live_sessions SET platform_started_at = COALESCE(platform_started_at, $2::timestamptz),
         metadata = metadata || $3::jsonb, updated_at = now() WHERE id = $1 RETURNING *`,
        [active.id, platformStartedAt, metadata]
      )
      return rows[0]
    }
    const { rows } = await client.query(
      `INSERT INTO live_sessions(id, room_id, detected_started_at, status, metadata, platform_started_at)
       VALUES ($1, $2, now(), 'active', $3, $4) RETURNING *`,
      [crypto.randomUUID(), roomId, metadata, platformStartedAt]
    )
    return rows[0]
  }

  async endSession(roomId, status = 'completed') {
    const { rows } = await this.query(
      `UPDATE live_sessions SET status = $2, detected_ended_at = now(), updated_at = now()
       WHERE room_id = $1 AND status = 'active' RETURNING *`,
      [roomId, status]
    )
    return rows[0] || null
  }

  async listSessions(roomId, limit = 50) {
    const { rows } = await this.query(
      `SELECT * FROM live_sessions WHERE room_id = $1 ORDER BY detected_started_at DESC LIMIT $2`,
      [roomId, limit]
    )
    return rows
  }

  async listLatestActivePaidMessageSnapshots() {
    const { rows } = await this.query(
      `SELECT DISTINCT ON (stream.room_id)
         stream.room_id, stream.session_id, stream.occurred_at, stream.received_at, stream.payload
       FROM stream_events stream
       INNER JOIN live_sessions session
         ON session.id = stream.session_id
        AND session.room_id = stream.room_id
        AND session.status = 'active'
       WHERE stream.event_type = 'paid_message_snapshot'
         AND stream.session_id = session.id
       ORDER BY stream.room_id, stream.received_at DESC, stream.occurred_at DESC, stream.ingest_id DESC`
    )
    return rows
  }

  async insertEventBatch(events) {
    if (!events.length) return
    const days = new Map()
    const chats = []
    const streamEvents = []
    for (const event of events) {
      if (event.type === 'chat') {
        const date = new Date(event.occurredAt)
        const key = messagePartitionName(date)
        if (!days.has(key)) days.set(key, date)
        chats.push(event)
      } else {
        streamEvents.push(event)
      }
    }
    for (const date of days.values()) await this.ensureMessagePartition(date)

    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      if (chats.length) await this._insertChatBatch(client, chats)
      if (streamEvents.length) await this._insertStreamEventBatch(client, streamEvents)
      await client.query('COMMIT')
      this.connected = true
      this.lastWriteAt = new Date().toISOString()
      this.lastError = null
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      if (error.code && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P01', '57P02', '57P03'].includes(error.code)) {
        this.connected = false
        this.lastError = sanitizeError(error)
      }
      throw error
    } finally {
      client.release()
    }
  }

  async _insertChatBatch(client, events) {
    const prepared = []
    const seen = new Set()
    for (const event of events) {
      if (seen.has(event.ingestId)) continue
      seen.add(event.ingestId)
      const content = sanitizePgText(event.content ?? '')
      const normalized = normalizeContent(content)
      const hash = sha256(normalized)
      prepared.push({ event, content, normalized, hash })
    }
    if (!prepared.length) return

    const inserted = await client.query(
      `INSERT INTO danmu_messages(
         ingest_id, room_id, session_id, source_event_id, occurred_at, received_at, time_source,
         sender_uid, sender_name, content, content_normalized, content_hash, raw_payload
       )
       SELECT * FROM unnest(
         $1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::timestamptz[], $6::timestamptz[], $7::text[],
         $8::text[], $9::text[], $10::text[], $11::text[], $12::char(64)[], $13::jsonb[]
       )
       ON CONFLICT (ingest_id, occurred_at) DO NOTHING
       RETURNING ingest_id`,
      [
        prepared.map(p => p.event.ingestId),
        prepared.map(p => p.event.roomId),
        prepared.map(p => p.event.sessionId || null),
        prepared.map(p => p.event.sourceEventId || null),
        prepared.map(p => p.event.occurredAt),
        prepared.map(p => p.event.receivedAt),
        prepared.map(p => p.event.timeSource),
        prepared.map(p => (p.event.senderUid ? sanitizePgText(p.event.senderUid) : null)),
        prepared.map(p => sanitizePgText(p.event.senderName ?? '')),
        prepared.map(p => p.content),
        prepared.map(p => p.normalized),
        prepared.map(p => p.hash),
        prepared.map(p => (p.event.rawPayload ? JSON.stringify(sanitizePgJson(p.event.rawPayload)) : null))
      ]
    )
    const insertedIds = new Set(inserted.rows.map(row => row.ingest_id))
    const fresh = prepared.filter(p => insertedIds.has(p.event.ingestId))
    if (!fresh.length) return

    await client.query(
      `INSERT INTO danmu_minute_stats(room_id, bucket_at, message_count)
       SELECT room_id, date_trunc('minute', occurred_at) AS bucket_at, count(*)::bigint
       FROM unnest($1::uuid[], $2::timestamptz[]) AS t(room_id, occurred_at)
       GROUP BY room_id, bucket_at
       ORDER BY room_id, bucket_at
       ON CONFLICT (room_id, bucket_at) DO UPDATE
       SET message_count = danmu_minute_stats.message_count + EXCLUDED.message_count`,
      [fresh.map(p => p.event.roomId), fresh.map(p => p.event.occurredAt)]
    )

    await client.query(
      `INSERT INTO danmu_daily_stats(room_id, local_date, message_count)
       SELECT room_id, (occurred_at AT TIME ZONE 'Asia/Shanghai')::date AS local_date, count(*)::bigint
       FROM unnest($1::uuid[], $2::timestamptz[]) AS t(room_id, occurred_at)
       GROUP BY room_id, local_date
       ORDER BY room_id, local_date
       ON CONFLICT (room_id, local_date) DO UPDATE
       SET message_count = danmu_daily_stats.message_count + EXCLUDED.message_count`,
      [fresh.map(p => p.event.roomId), fresh.map(p => p.event.occurredAt)]
    )

    const withContent = fresh.filter(p => p.normalized)
    if (withContent.length) {
      await client.query(
        `INSERT INTO danmu_daily_content_counts(
           room_id, local_date, content_hash, content_normalized, representative_content, message_count
         )
         SELECT room_id, (occurred_at AT TIME ZONE 'Asia/Shanghai')::date AS local_date,
                content_hash, min(content_normalized), min(content), count(*)::bigint
         FROM unnest($1::uuid[], $2::timestamptz[], $3::char(64)[], $4::text[], $5::text[])
              AS t(room_id, occurred_at, content_hash, content_normalized, content)
         GROUP BY room_id, local_date, content_hash
         ORDER BY room_id, local_date, content_hash
         ON CONFLICT (room_id, local_date, content_hash) DO UPDATE
         SET message_count = danmu_daily_content_counts.message_count + EXCLUDED.message_count`,
        [
          withContent.map(p => p.event.roomId),
          withContent.map(p => p.event.occurredAt),
          withContent.map(p => p.hash),
          withContent.map(p => p.normalized),
          withContent.map(p => p.content)
        ]
      )
    }

    await client.query(
      `UPDATE rooms AS r
       SET last_message_at = GREATEST(COALESCE(r.last_message_at, latest.max_at), latest.max_at),
           updated_at = now()
       FROM (
         SELECT room_id, max(received_at) AS max_at
         FROM unnest($1::uuid[], $2::timestamptz[]) AS t(room_id, received_at)
         GROUP BY room_id
       ) AS latest
       WHERE r.id = latest.room_id`,
      [fresh.map(p => p.event.roomId), fresh.map(p => p.event.receivedAt)]
    )
  }

  async _insertStreamEventBatch(client, events) {
    await client.query(
      `INSERT INTO stream_events(ingest_id, room_id, session_id, event_type, occurred_at, received_at, payload)
       SELECT * FROM unnest(
         $1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::timestamptz[], $6::timestamptz[], $7::jsonb[]
       )
       ON CONFLICT DO NOTHING`,
      [
        events.map(e => e.ingestId),
        events.map(e => e.roomId),
        events.map(e => e.sessionId || null),
        events.map(e => e.type),
        events.map(e => e.occurredAt),
        events.map(e => e.receivedAt),
        events.map(e => (e.rawPayload ? JSON.stringify(sanitizePgJson(e.rawPayload)) : '{}'))
      ]
    )
  }

  async listMessages({ roomId, from, to, senderUid, senderName, keyword, keywordMode, timePrecision, order, cursorAt, cursorId, limit }) {
    const values = [roomId]
    const where = ['room_id = $1']
    const ascending = order === 'asc'
    const direction = ascending ? 'ASC' : 'DESC'
    const add = (sql, value) => {
      values.push(value)
      where.push(sql.replace('?', `$${values.length}`))
    }
    if (from) add('occurred_at >= ?', from)
    if (to) add('occurred_at < ?', to)
    if (senderUid) add('sender_uid = ?', senderUid)
    if (senderName) add(`sender_name ILIKE '%' || ? || '%' ESCAPE chr(92)`, senderName.replace(/[\\%_]/g, '\\$&'))
    if (keyword) {
      const pattern = keywordMode === 'literal' ? keyword.replace(/[\\%_]/g, '\\$&') : keyword
      add(`content ILIKE '%' || ? || '%' ESCAPE chr(92)`, pattern)
    }
    if (cursorAt && cursorId) {
      values.push(cursorAt, cursorId)
      where.push(`(occurred_at, ingest_id) ${ascending ? '>' : '<'} ($${values.length - 1}, $${values.length})`)
    }
    values.push(limit)
    const occurredAt = timePrecision === 'us'
      ? `to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at`
      : 'occurred_at'
    const { rows } = await this.query(
      `SELECT ingest_id, room_id, session_id, ${occurredAt}, received_at, sender_uid, sender_name, content
       FROM danmu_messages WHERE ${where.join(' AND ')}
       ORDER BY danmu_messages.occurred_at ${direction}, ingest_id ${direction} LIMIT $${values.length}`,
      values
    )
    return rows
  }

  auditFrequency(params) {
    return auditFrequency(this, params)
  }

  async messageCsvStream({ roomId, from, to, senderUid, keyword }) {
    const values = [roomId]
    const where = ['room_id = $1']
    const add = (sql, value) => {
      values.push(value)
      where.push(sql.replace('?', `$${values.length}`))
    }
    if (from) add('occurred_at >= ?', from)
    if (to) add('occurred_at < ?', to)
    if (senderUid) add('sender_uid = ?', senderUid)
    if (keyword) add(`content ILIKE '%' || ? || '%'`, keyword)
    const client = await this.pool.connect()
    const query = new QueryStream(
      `SELECT occurred_at, received_at, sender_uid, sender_name, content
       FROM danmu_messages WHERE ${where.join(' AND ')} ORDER BY occurred_at, ingest_id`,
      values,
      { batchSize: 1000 }
    )
    const source = client.query(query)
    let header = true
    const csv = new Transform({
      writableObjectMode: true,
      transform(row, _encoding, callback) {
        const escape = value => `"${String(value ?? '').replaceAll('"', '""')}"`
        const line = [row.occurred_at.toISOString(), row.received_at.toISOString(), row.sender_uid,
          row.sender_name, row.content].map(escape).join(',')
        const prefix = header ? '\uFEFF"occurred_at","received_at","sender_uid","sender_name","content"\n' : ''
        header = false
        callback(null, `${prefix}${line}\n`)
      },
      flush(callback) {
        if (header) this.push('\uFEFF"occurred_at","received_at","sender_uid","sender_name","content"\n')
        callback()
      }
    })
    let released = false
    const release = () => {
      if (released) return
      released = true
      client.release()
    }
    source.once('end', release)
    source.once('error', release)
    source.once('close', release)
    csv.once('close', () => {
      if (!source.destroyed) source.destroy()
      release()
    })
    return source.pipe(csv)
  }

  async messageCounts({ roomId, from, to, interval }) {
    const allowed = { '1m': '1 minute', '5m': '5 minutes', '15m': '15 minutes', '1h': '1 hour' }
    const step = allowed[interval]
    if (!step) throw Object.assign(new Error('interval 只支持 1m、5m、15m、1h'), { statusCode: 400 })
    const { rows } = await this.query(
      `WITH buckets AS (
         SELECT generate_series($2::timestamptz, $3::timestamptz - $4::interval, $4::interval) AS bucket_at
       ), counts AS (
         SELECT date_bin($4::interval, bucket_at, '1970-01-01'::timestamptz) AS bucket_at,
                sum(message_count)::bigint AS message_count
         FROM danmu_minute_stats
         WHERE room_id = $1 AND bucket_at >= $2 AND bucket_at < $3
         GROUP BY 1
       )
       SELECT b.bucket_at, COALESCE(c.message_count, 0)::bigint AS message_count
       FROM buckets b LEFT JOIN counts c USING (bucket_at) ORDER BY b.bucket_at`,
      [roomId, from, to, step]
    )
    return rows
  }

  async topMessages({ roomId, date, limit = 10 }) {
    const { rows } = await this.query(
      `WITH ranked AS (
         SELECT c.content_normalized, c.representative_content, c.message_count,
                d.message_count AS total,
                row_number() OVER (ORDER BY c.message_count DESC, c.content_normalized ASC) AS rank
         FROM danmu_daily_content_counts c
         JOIN danmu_daily_stats d USING (room_id, local_date)
         WHERE c.room_id = $1 AND c.local_date = $2
       )
       SELECT rank, representative_content AS content, message_count,
              CASE WHEN total = 0 THEN 0 ELSE message_count::float8 / total END AS share
       FROM ranked WHERE rank <= $3 ORDER BY rank`,
      [roomId, date, limit]
    )
    if (rows.length) return rows
    const historical = await this.query(
      `SELECT rank, representative_content AS content, message_count, share
       FROM danmu_daily_top_messages WHERE room_id = $1 AND local_date = $2 AND rank <= $3 ORDER BY rank`,
      [roomId, date, limit]
    )
    return historical.rows
  }

  async windowTopMessages(params) {
    return windowTopMessages(this, params)
  }

  async realtimeTopMessages({ roomId, windows, at, limit = 10 }) {
    const durationSeconds = { '1m': 60, '5m': 300, '10m': 600 }
    const durations = windows.map(window => durationSeconds[window])
    const maxDuration = Math.max(...durations)
    const { rows } = await this.query(
      `WITH window_defs AS (
         SELECT requested.window, requested.duration_seconds, requested.ordinal,
                $4::timestamptz - make_interval(secs => requested.duration_seconds) AS from_at
         FROM unnest($2::text[], $3::integer[]) WITH ORDINALITY
              AS requested("window", duration_seconds, ordinal)
       ), candidate_messages AS MATERIALIZED (
         SELECT ingest_id, occurred_at, content_normalized
         FROM danmu_messages
         WHERE room_id = $1
           AND occurred_at >= $4::timestamptz - make_interval(secs => $5)
           AND occurred_at < $4::timestamptz
       ), window_totals AS (
         SELECT w.window, w.ordinal, w.from_at, count(m.ingest_id)::bigint AS total_messages
         FROM window_defs w
         LEFT JOIN candidate_messages m ON m.occurred_at >= w.from_at
         GROUP BY w.window, w.ordinal, w.from_at
       ), content_counts AS (
         SELECT w.window, m.content_normalized AS content, count(*)::bigint AS message_count
         FROM window_defs w
         JOIN candidate_messages m ON m.occurred_at >= w.from_at
         WHERE m.content_normalized <> ''
         GROUP BY w.window, m.content_normalized
       ), ranked AS (
         SELECT "window", content, message_count,
                row_number() OVER (
                  PARTITION BY "window" ORDER BY message_count DESC, content ASC
                ) AS rank
         FROM content_counts
       )
       SELECT t.window, t.from_at, $4::timestamptz AS to_at, t.total_messages,
              CASE WHEN EXISTS (
                SELECT 1 FROM collector_incidents i
                WHERE i.room_id = $1 AND i.started_at < $4::timestamptz
                  AND COALESCE(i.ended_at, $4::timestamptz) > t.from_at
              ) THEN false ELSE NULL END AS data_complete,
              r.rank, r.content, r.message_count,
              CASE WHEN t.total_messages = 0 THEN 0
                   ELSE r.message_count::float8 / t.total_messages END AS share
       FROM window_totals t
       LEFT JOIN ranked r ON r.window = t.window AND r.rank <= $6
       ORDER BY t.ordinal, r.rank NULLS LAST`,
      [roomId, windows, durations, at, maxDuration, limit]
    )

    const result = new Map(windows.map(window => [window, null]))
    for (const row of rows) {
      let item = result.get(row.window)
      if (!item) {
        item = {
          window: row.window,
          from: row.from_at.toISOString(),
          to: row.to_at.toISOString(),
          total_messages: String(row.total_messages),
          data_complete: row.data_complete,
          items: []
        }
        result.set(row.window, item)
      }
      if (row.rank !== null) {
        item.items.push({
          rank: String(row.rank),
          content: row.content,
          message_count: String(row.message_count),
          share: Number(row.share)
        })
      }
    }
    return windows.map(window => result.get(window))
  }

  async sessionTopMessages({ roomId, sessionId, limit = 10 }) {
    const { rows } = await this.query(
      `WITH session_window AS MATERIALIZED (
         SELECT s.status, s.metadata,
                s.detected_started_at, s.detected_ended_at,
                s.platform_started_at, s.platform_ended_at,
                COALESCE(s.platform_started_at, s.detected_started_at) - interval '60 minutes' AS scan_from,
                COALESCE(s.detected_ended_at, s.platform_ended_at, now()) + interval '120 minutes' AS scan_to,
                EXISTS (
                  SELECT 1 FROM collector_incidents i
                  WHERE i.room_id = s.room_id
                    AND i.started_at < COALESCE(s.detected_ended_at, s.platform_ended_at, now())
                    AND COALESCE(i.ended_at, now()) > COALESCE(s.platform_started_at, s.detected_started_at)
                ) AS data_incomplete
         FROM live_sessions s
         WHERE s.id = $2 AND s.room_id = $1
       ), session_totals AS (
         SELECT count(m.ingest_id)::bigint AS total_messages
         FROM session_window w
         JOIN danmu_messages m
           ON m.room_id = $1 AND m.session_id = $2
          AND m.occurred_at >= w.scan_from AND m.occurred_at < w.scan_to
       ), content_counts AS (
         SELECT m.content_normalized AS content, count(*)::bigint AS message_count
         FROM session_window w
         JOIN danmu_messages m
           ON m.room_id = $1 AND m.session_id = $2
          AND m.occurred_at >= w.scan_from AND m.occurred_at < w.scan_to
         WHERE m.content_normalized <> ''
         GROUP BY m.content_normalized
       ), ranked AS (
         SELECT content, message_count,
                row_number() OVER (ORDER BY message_count DESC, content ASC) AS rank
         FROM content_counts
       )
       SELECT w.status, w.metadata, w.detected_started_at, w.detected_ended_at,
              w.platform_started_at, w.platform_ended_at, w.data_incomplete,
              COALESCE(t.total_messages, 0)::bigint AS total_messages,
              r.rank, r.content, r.message_count,
              CASE WHEN COALESCE(t.total_messages, 0) = 0 THEN 0
                   ELSE r.message_count::float8 / t.total_messages END AS share
       FROM session_window w
       CROSS JOIN session_totals t
       LEFT JOIN ranked r ON r.rank <= $3
       ORDER BY r.rank NULLS LAST`,
      [roomId, sessionId, limit]
    )
    if (!rows.length) return null
    const head = rows[0]
    const iso = value => (value instanceof Date ? value.toISOString() : value ? new Date(value).toISOString() : null)
    return {
      session: {
        status: head.status,
        detected_started_at: iso(head.detected_started_at),
        detected_ended_at: iso(head.detected_ended_at),
        platform_started_at: iso(head.platform_started_at),
        platform_ended_at: iso(head.platform_ended_at),
        title: head.metadata?.title ?? null,
        category: head.metadata?.category ?? null
      },
      total_messages: String(head.total_messages),
      data_complete: head.data_incomplete ? false : null,
      items: rows
        .filter(row => row.rank !== null && row.rank <= limit)
        .map(row => ({
          rank: String(row.rank),
          content: row.content,
          message_count: String(row.message_count),
          share: Number(row.share)
        }))
    }
  }

  async finalizeDailyTop(date) {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`DELETE FROM danmu_daily_top_messages WHERE local_date = $1`, [date])
      await client.query(
        `WITH ranked AS (
           SELECT room_id, local_date, c.content_hash, c.content_normalized,
                  c.representative_content, c.message_count AS message_count,
                  row_number() OVER (
                  PARTITION BY room_id, local_date ORDER BY c.message_count DESC, c.content_normalized ASC
                  ) AS rank,
                  d.message_count AS total
           FROM danmu_daily_content_counts c
           JOIN danmu_daily_stats d USING (room_id, local_date)
           WHERE c.local_date = $1
         )
         INSERT INTO danmu_daily_top_messages(
           room_id, local_date, rank, content_hash, content_normalized, representative_content, message_count, share
         )
         SELECT room_id, local_date, rank,
                content_hash, content_normalized, representative_content, message_count,
                message_count::float8 / total
         FROM ranked WHERE rank <= 100`,
        [date]
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async pendingDailyTopDates() {
    const { rows } = await this.query(
      `SELECT DISTINCT local_date
       FROM danmu_daily_content_counts
       WHERE local_date < (now() AT TIME ZONE 'Asia/Shanghai')::date
       ORDER BY local_date`
    )
    return rows.map(row => row.local_date instanceof Date ? row.local_date.toISOString().slice(0, 10) : String(row.local_date))
  }

  async saveStorageSnapshot(snapshot) {
    await this.query(
      `INSERT INTO storage_snapshots(target, total_bytes, used_bytes, available_bytes, category_sizes, status, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [snapshot.target, snapshot.totalBytes, snapshot.usedBytes, snapshot.availableBytes,
        snapshot.categorySizes || {}, snapshot.status, snapshot.error || null]
    )
  }

  async storageHistory(hours = 720) {
    const { rows } = await this.query(
      `SELECT * FROM storage_snapshots WHERE sampled_at >= now() - ($1::text || ' hours')::interval
       ORDER BY target, sampled_at`,
      [hours]
    )
    return rows
  }

  async databaseSizes() {
    const { rows } = await this.query(
      `SELECT pg_database_size(current_database())::bigint AS database_bytes,
              COALESCE((SELECT sum(pg_total_relation_size(format('%I.%I', schemaname, tablename)::regclass))
                FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'danmu_messages%'), 0)::bigint AS messages_bytes,
              COALESCE((SELECT sum(pg_indexes_size(format('%I.%I', schemaname, tablename)::regclass))
                FROM pg_tables WHERE schemaname = 'public'), 0)::bigint AS indexes_bytes`
    )
    try {
      const system = await this.query(
        `SELECT COALESCE((SELECT sum(size) FROM pg_ls_waldir()), 0)::bigint AS wal_bytes,
                COALESCE((SELECT sum(size) FROM pg_ls_tmpdir()), 0)::bigint AS temporary_bytes`
      )
      return { ...rows[0], ...system.rows[0] }
    } catch {
      return rows[0]
    }
  }

  async databaseStorageDetails() {
    const tablesResult = await this.query(
      `SELECT tablename AS name,
              pg_total_relation_size(format('%I.%I', schemaname, tablename)::regclass)::bigint AS total_bytes,
              pg_table_size(format('%I.%I', schemaname, tablename)::regclass)::bigint AS table_bytes,
              pg_indexes_size(format('%I.%I', schemaname, tablename)::regclass)::bigint AS index_bytes
       FROM pg_tables
       WHERE schemaname = 'public' AND tablename NOT LIKE 'danmu_messages_%'
       ORDER BY total_bytes DESC, tablename ASC`
    )
    const partitions = await this.listMessagePartitions()
    return {
      tables: tablesResult.rows.map(row => ({
        name: row.name,
        totalBytes: Number(row.total_bytes || 0),
        tableBytes: Number(row.table_bytes || 0),
        indexBytes: Number(row.index_bytes || 0)
      })),
      partitions: partitions.map(part => ({
        name: part.tableName,
        granularity: part.granularity,
        start: part.start.toISOString(),
        end: part.end.toISOString(),
        totalBytes: part.totalBytes,
        estimatedRows: part.estimatedRows
      }))
    }
  }

  async listMessagePartitions() {
    const { rows } = await this.query(
      `SELECT child.relname AS table_name,
              pg_get_expr(child.relpartbound, child.oid) AS bounds,
              pg_total_relation_size(child.oid)::bigint AS total_bytes,
              GREATEST(child.reltuples, 0)::bigint AS estimated_rows
       FROM pg_inherits
       JOIN pg_class parent ON pg_inherits.inhparent = parent.oid
       JOIN pg_class child ON pg_inherits.inhrelid = child.oid
       JOIN pg_namespace ns ON ns.oid = parent.relnamespace
       WHERE child.relnamespace = parent.relnamespace AND ns.nspname = 'public' AND parent.relname = 'danmu_messages' AND child.relname ~ '${PARTITION_NAME_PATTERN}'
       ORDER BY child.relname`
    )
    const result = []
    for (const row of rows) {
      const parsed = parsePartitionName(row.table_name)
      if (!parsed) continue
      // A renamed partition can look expired even when its actual range is live.
      const bounds = /^FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\)$/.exec(row.bounds)
      if (!bounds || Date.parse(bounds[1]) !== +parsed.start || Date.parse(bounds[2]) !== +parsed.end) {
        throw new Error(`分区名称与实际范围不符，已中止维护: ${row.table_name}`)
      }
      result.push({
        ...parsed,
        totalBytes: Number(row.total_bytes || 0),
        estimatedRows: Number(row.estimated_rows || 0)
      })
    }
    return result
  }

  async listMessagePartitionsBefore(cutoff) {
    const limit = new Date(cutoff).getTime()
    const partitions = await this.listMessagePartitions()
    return partitions
      .filter(parsed => parsed.end.getTime() <= limit)
      .map(parsed => ({ table_name: parsed.tableName }))
  }

  async dropMessagePartition(tableName, { lockTimeoutMs = 2000 } = {}) {
    if (!parsePartitionName(tableName)) throw new Error('非法分区名称')
    const hasConnect = typeof this.pool.connect === 'function'
    if (!hasConnect) {
      await this.query(`DROP TABLE IF EXISTS "${tableName}"`)
      this.partitionCache.delete(tableName)
      return
    }
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL lock_timeout = '${Math.max(100, Math.floor(lockTimeoutMs))}ms'`)
      await client.query(`DROP TABLE IF EXISTS "${tableName}"`)
      await client.query('COMMIT')
      this.partitionCache.delete(tableName)
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  async createArchiveRun({ rangeStart, rangeEnd }) {
    const id = crypto.randomUUID()
    await this.query(
      `INSERT INTO archive_runs(id, started_at, range_start, range_end, status)
       VALUES ($1, now(), $2, $3, 'running')`,
      [id, rangeStart, rangeEnd]
    )
    return id
  }

  async getCompletedArchive(rangeStart, rangeEnd) {
    const { rows } = await this.query(
      `SELECT * FROM archive_runs
       WHERE range_start = $1 AND range_end = $2 AND status = 'completed'
       ORDER BY finished_at DESC LIMIT 1`,
      [rangeStart, rangeEnd]
    )
    return rows[0] || null
  }

  async markArchiveBackedUp(id) {
    await this.query(`UPDATE archive_runs SET backup_status = 'verified' WHERE id = $1`, [id])
  }

  async finishArchiveRun(id, patch) {
    await this.query(
      `UPDATE archive_runs SET finished_at = now(), path = $2, bytes_written = $3, row_count = $4,
       checksum = $5, backup_status = $6, status = $7, error = $8 WHERE id = $1`,
      [id, patch.path, patch.bytesWritten, patch.rowCount, patch.checksum,
        patch.backupStatus || 'pending', patch.status, patch.error || null]
    )
  }

  async listArchiveRuns(limit = 50) {
    const { rows } = await this.query(`SELECT * FROM archive_runs ORDER BY started_at DESC LIMIT $1`, [limit])
    return rows
  }

  async _batchDeleteByCtid(tableName, whereSql, params, batchSize) {
    let total = 0
    while (true) {
      const limitParam = params.length + 1
      const { rows } = await this.query(
        `WITH doomed AS (
           SELECT ctid FROM "${tableName}" WHERE ${whereSql} LIMIT $${limitParam}
         ), deleted AS (
           DELETE FROM "${tableName}" WHERE ctid IN (SELECT ctid FROM doomed) RETURNING 1
         )
         SELECT count(*)::bigint AS count FROM deleted`,
        [...params, batchSize]
      )
      const removed = Number(rows[0]?.count || 0)
      total += removed
      if (removed < batchSize) break
    }
    return total
  }

  async _batchClearRawPayload(tableName, cutoffIso, batchSize) {
    let total = 0
    while (true) {
      const { rows } = await this.query(
        `WITH doomed AS (
           SELECT ctid FROM "${tableName}"
           WHERE raw_payload IS NOT NULL AND occurred_at < $1::timestamptz
           LIMIT $2
         ), updated AS (
           UPDATE "${tableName}" SET raw_payload = NULL
           WHERE ctid IN (SELECT ctid FROM doomed)
           RETURNING 1
         )
         SELECT count(*)::bigint AS count FROM updated`,
        [cutoffIso, batchSize]
      )
      const updated = Number(rows[0]?.count || 0)
      total += updated
      if (updated < batchSize) break
    }
    return total
  }

  // 保留策略：只保留最近 retentionDays 天的业务数据
  // 1) 优先直接 DROP 完全过期的弹幕分区（避免无谓的 DELETE 与 WAL 膨胀）
  // 2) 仅对跨越保留边界的分区执行分批 DELETE
  // 3) 其余未分区时间序列表按时间分批 DELETE
  async pruneExpired(retentionDays = 90, { now = new Date(), batchSize = 5000, dryRun = false } = {}) {
    const days = Math.max(1, Math.floor(Number(retentionDays) || 90))
    const batch = Math.max(100, Math.floor(Number(batchSize) || 5000))
    const nowDate = now instanceof Date ? now : new Date(now)
    const cutoff = new Date(nowDate.getTime() - days * DAY_MS)
    const cutoffIso = cutoff.toISOString()
    const cutoffMs = cutoff.getTime()
    const shanghaiCutoffDate = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(cutoff)

    const partitions = await this.listMessagePartitions()
    const expiredPartitions = []
    const boundaryPartitions = []
    const retainedPartitions = []
    for (const part of partitions) {
      if (part.end.getTime() <= cutoffMs) expiredPartitions.push(part)
      else if (part.start.getTime() < cutoffMs) boundaryPartitions.push(part)
      else retainedPartitions.push(part)
    }

    if (dryRun) {
      const countQuery = async (sql, params) => Number((await this.query(sql, params)).rows[0]?.count || 0)
      const boundaryDetails = []
      let boundaryRows = 0
      for (const part of boundaryPartitions) {
        const rows = await countQuery(
          `SELECT count(*)::bigint AS count FROM "${part.tableName}" WHERE occurred_at < $1::timestamptz`,
          [cutoffIso]
        )
        boundaryRows += rows
        boundaryDetails.push({
          tableName: part.tableName,
          granularity: part.granularity,
          start: part.start.toISOString(),
          end: part.end.toISOString(),
          rowsToDelete: rows
        })
      }
      return {
        dryRun: true,
        retentionDays: days,
        cutoffAt: cutoffIso,
        shanghaiCutoffDate,
        plannedDropPartitions: expiredPartitions.map(part => ({
          tableName: part.tableName,
          granularity: part.granularity,
          start: part.start.toISOString(),
          end: part.end.toISOString(),
          totalBytes: part.totalBytes,
          estimatedRows: part.estimatedRows
        })),
        boundaryPartitions: boundaryDetails,
        retainedPartitionCount: retainedPartitions.length,
        estimatedDeleteCounts: {
          danmuMessagesBoundary: boundaryRows,
          streamEvents: await countQuery(`SELECT count(*)::bigint AS count FROM stream_events WHERE occurred_at < $1::timestamptz`, [cutoffIso]),
          roomStatusHistory: await countQuery(`SELECT count(*)::bigint AS count FROM room_status_history WHERE created_at < $1::timestamptz`, [cutoffIso]),
          danmuMinuteStats: await countQuery(`SELECT count(*)::bigint AS count FROM danmu_minute_stats WHERE bucket_at < $1::timestamptz`, [cutoffIso]),
          storageSnapshots: await countQuery(`SELECT count(*)::bigint AS count FROM storage_snapshots WHERE sampled_at < $1::timestamptz`, [cutoffIso]),
          danmuDailyStats: await countQuery(`SELECT count(*)::bigint AS count FROM danmu_daily_stats WHERE local_date < $1::date`, [shanghaiCutoffDate]),
          danmuDailyTopMessages: await countQuery(`SELECT count(*)::bigint AS count FROM danmu_daily_top_messages WHERE local_date < $1::date`, [shanghaiCutoffDate])
        }
      }
    }

    const droppedPartitions = []
    for (const part of expiredPartitions) {
      await this.dropMessagePartition(part.tableName)
      droppedPartitions.push(part.tableName)
    }

    let boundaryDeleted = 0
    for (const part of boundaryPartitions) {
      boundaryDeleted += await this._batchDeleteByCtid(part.tableName, 'occurred_at < $1::timestamptz', [cutoffIso], batch)
    }

    const deleted = {
      danmuMessages: boundaryDeleted,
      streamEvents: await this._batchDeleteByCtid('stream_events', 'occurred_at < $1::timestamptz', [cutoffIso], batch),
      roomStatusHistory: await this._batchDeleteByCtid('room_status_history', 'created_at < $1::timestamptz', [cutoffIso], batch),
      danmuMinuteStats: await this._batchDeleteByCtid('danmu_minute_stats', 'bucket_at < $1::timestamptz', [cutoffIso], batch),
      storageSnapshots: await this._batchDeleteByCtid('storage_snapshots', 'sampled_at < $1::timestamptz', [cutoffIso], batch),
      danmuDailyStats: await this._batchDeleteByCtid('danmu_daily_stats', 'local_date < $1::date', [shanghaiCutoffDate], batch),
      danmuDailyTopMessages: await this._batchDeleteByCtid('danmu_daily_top_messages', 'local_date < $1::date', [shanghaiCutoffDate], batch)
    }

    return {
      retentionDays: days,
      cutoffAt: cutoffIso,
      deleted,
      droppedPartitions,
      boundaryPartitions: boundaryPartitions.map(part => part.tableName)
    }
  }

  async runMaintenance(rawPayloadRetentionDays = 7, retentionDays = 90, { now = new Date(), batchSize = 5000, dryRun = false } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now)
    const rawDays = Math.max(1, Math.floor(Number(rawPayloadRetentionDays) || 7))
    const batch = Math.max(100, Math.floor(Number(batchSize) || 5000))
    const rawCutoff = new Date(nowDate.getTime() - rawDays * DAY_MS)
    const rawCutoffIso = rawCutoff.toISOString()
    const workingCutoffDate = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(nowDate.getTime() - 7 * DAY_MS))

    // 先裁剪/DROP 过期分区，避免对即将删除的分区重复执行 raw_payload UPDATE
    const pruned = await this.pruneExpired(retentionDays, { now: nowDate, batchSize: batch, dryRun })
    const partitions = await this.listMessagePartitions()
    const droppedSet = new Set(dryRun ? pruned.plannedDropPartitions.map(p => p.tableName) : pruned.droppedPartitions)
    const rawCandidatePartitions = partitions.filter(
      part => !droppedSet.has(part.tableName) && part.start.getTime() < rawCutoff.getTime()
    )

    if (dryRun) {
      let rawPayloadRows = 0
      for (const part of rawCandidatePartitions) {
        const { rows } = await this.query(
          `SELECT count(*)::bigint AS count FROM "${part.tableName}"
           WHERE raw_payload IS NOT NULL AND occurred_at < $1::timestamptz AND occurred_at >= $2::timestamptz`,
          [rawCutoffIso, pruned.cutoffAt]
        )
        rawPayloadRows += Number(rows[0]?.count || 0)
      }
      const workingRows = Number((await this.query(
        `SELECT count(*)::bigint AS count FROM danmu_daily_content_counts WHERE local_date < $1::date`,
        [workingCutoffDate]
      )).rows[0]?.count || 0)
      return {
        dryRun: true,
        rawPayloadRetentionDays: rawDays,
        rawPayloadCutoffAt: rawCutoffIso,
        estimatedRawPayloadsToClear: rawPayloadRows,
        estimatedWorkingCountsToDelete: workingRows,
        pruned
      }
    }

    let clearedPayloads = 0
    for (const part of rawCandidatePartitions) {
      clearedPayloads += await this._batchClearRawPayload(part.tableName, rawCutoffIso, batch)
    }
    const clearedWorkingCounts = await this._batchDeleteByCtid(
      'danmu_daily_content_counts',
      'local_date < $1::date',
      [workingCutoffDate],
      batch
    )
    return {
      rawPayloadRetentionDays: rawDays,
      clearedPayloads,
      clearedWorkingCounts,
      pruned
    }
  }
}

module.exports = { Database }
