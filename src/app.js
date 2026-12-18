const path = require('node:path')
const { createHash, timingSafeEqual } = require('node:crypto')
const Fastify = require('fastify')
const fastifyStatic = require('@fastify/static')
const { clampLimit, parseDate, sanitizeError, redactSensitive } = require('./utils')
const { parseWindowQuery, createWindowTopService } = require('./services/window-top-service')
const { RealtimeEventBus } = require('./services/realtime-event-bus')
const { roomLiveStatus } = require('./services/live-status')
const { parseAuditFrequencyQuery, createAuditFrequencyService } = require('./services/audit-frequency')
const { version: appVersion } = require('../package.json')

const REALTIME_TOP_CACHE_TTL_MS = 5_000
const HISTORY_ROUTE = '/api/v1/rooms/:id/messages'
const AUDIT_FREQUENCY_ROUTE = '/api/v1/analytics/audit-frequency'
const AUDIT_READ_ROUTES = new Set([HISTORY_ROUTE, AUDIT_FREQUENCY_ROUTE])
const SITE_ROOMS = '/api/v1/rooms'
const SITE_ROOM_ROUTES = new Set([
  HISTORY_ROUTE, '/api/v1/rooms/:id/live-status', '/api/v1/rooms/:id/sessions', '/api/v1/rooms/:id/events'
])
const SITE_ANALYTICS = new Set([
  'message-counts', 'top-messages', 'window-top-messages', 'realtime-top-messages', 'session-top-messages'
].map(name => '/api/v1/analytics/' + name))

function siteReadAllowed(request, roomId) {
  const route = request.routeOptions.url
  if (route === SITE_ROOMS) return true
  if (SITE_ANALYTICS.has(route)) return request.query.room_id === roomId
  if (!SITE_ROOM_ROUTES.has(route) || request.params.id !== roomId) return false
  // Public panel and studio only bootstrap the latest 30 messages.
  return route !== HISTORY_ROUTE ||
    (request.query.limit === '30' && Object.keys(request.query).length === 1)
}

const auditLogging = {
  logSerializers: {
    req(request) {
      return {
        method: request.method,
        url: request.routeOptions.url,
        host: request.host,
        remoteAddress: request.ip
      }
    }
  }
}
const tokenDigest = token => createHash('sha256').update(token).digest()

function buildApp({ config, database, detector, supervisor, spool, storage, archives, eventBus, getMaintenanceState, loggerOptions } = {}) {
  const adminToken = config.apiToken?.trim()
  const readonlyToken = config.readonlyApiToken?.trim()
  if (adminToken && adminToken === readonlyToken) throw new Error('管理令牌和只读令牌必须不同')
  const siteToken = config.siteApiToken?.trim()
  const siteRoomId = config.siteRoomId?.trim().toLowerCase()
  if (siteToken || siteRoomId) {
    if (!siteToken || siteToken.length < 32 || siteToken === adminToken || siteToken === readonlyToken ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(siteRoomId || '')) {
      throw new Error('主站需配置独立的至少 32 字符令牌及有效的房间 UUID')
    }
  }
  const siteDigest = siteToken ? tokenDigest(siteToken) : null
  const adminDigest = adminToken ? tokenDigest(adminToken) : null
  const readonlyDigest = readonlyToken ? tokenDigest(readonlyToken) : null
  const app = Fastify({ logger: loggerOptions || { level: config.logLevel }, trustProxy: Boolean(config.trustProxy) })
  const realtimeEventBus = eventBus || new RealtimeEventBus({ ringSize: config.realtimeRingSize || 3000 })
  const realtimeTopCache = new Map()
  const realtimeTopPending = new Map()
  const sessionTopCache = new Map()
  const getWindowTop = createWindowTopService(database)
  const getAuditFrequency = createAuditFrequencyService(database, {
    maxConcurrent: config.auditFrequencyMaxConcurrent,
    cacheTtlMs: config.auditFrequencyCacheTtlMs
  })

  function analyticsError(message, code = 'INVALID_PARAMETER', statusCode = 400) {
    return Object.assign(new Error(message), { code, statusCode })
  }

  function parseRealtimeWindows(value) {
    const windows = String(value || '1m,5m,10m').split(',').map(item => item.trim())
    const allowed = new Set(['1m', '5m', '10m'])
    if (!windows.length || windows.some(window => !allowed.has(window)) || new Set(windows).size !== windows.length) {
      throw analyticsError('windows 只支持不重复的 1m、5m、10m')
    }
    return windows
  }

  function parseRealtimeLimit(value) {
    if (value === undefined) return 10
    if (!/^\d+$/.test(String(value))) throw analyticsError('limit 必须是 1～50 的整数')
    const limit = Number(value)
    if (limit < 1 || limit > 50) throw analyticsError('limit 必须是 1～50 的整数')
    return limit
  }

  function parseRealtimeAt(value) {
    if (value === undefined) return new Date()
    if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(String(value))) {
      throw analyticsError('at 必须是带时区的 ISO 8601 时间')
    }
    return parseDate(value, 'at')
  }

  function createRateLimiter(limitPerMinute) {
    const requests = new Map()
    return ip => {
      const now = Date.now()
      let entry = requests.get(ip)
      if (!entry || now - entry.startedAt >= 60000) entry = { startedAt: now, count: 0 }
      if (entry.count >= limitPerMinute) {
        throw Object.assign(analyticsError('请求过于频繁', 'RATE_LIMITED', 429), {
          retryAfter: Math.max(1, Math.ceil((entry.startedAt + 60000 - now) / 1000))
        })
      }
      entry.count += 1
      requests.set(ip, entry)
      if (requests.size > 10000) {
        for (const [key, value] of requests) {
          if (now - value.startedAt >= 60000) requests.delete(key)
        }
      }
    }
  }
  const enforceRealtimeTopRateLimit = createRateLimiter(60)
  const enforceSessionTopRateLimit = createRateLimiter(60)
  const enforceWindowTopRateLimit = createRateLimiter(6)
  const enforceAuditFrequencyRateLimit = createRateLimiter(360)

  function setCacheEntry(cache, key, value, ttlMs) {
    if (cache.size >= 200) cache.delete(cache.keys().next().value)
    cache.set(key, { expiresAt: Date.now() + ttlMs, value })
  }

  app.register(fastifyStatic, {
    root: path.resolve(__dirname, '../public'),
    prefix: '/'
  })

  app.decorateRequest('siteRoomId', null)
  app.addHook('onRequest', async request => {
    const route = request.routeOptions.url
    if (!route?.startsWith('/api/') && !request.url.startsWith('/api/')) return
    const auditRoute = AUDIT_READ_ROUTES.has(route)
    if (!adminDigest && !readonlyDigest && !siteDigest && config.env !== 'production' && !auditRoute) return
    const authorization = request.headers.authorization || ''
    const digest = tokenDigest(authorization.replace(/^Bearer\s+/i, ''))
    if (adminDigest && timingSafeEqual(digest, adminDigest)) return
    if (siteDigest && timingSafeEqual(digest, siteDigest) && /^Bearer\s+/i.test(authorization) &&
        request.method === 'GET' && siteReadAllowed(request, siteRoomId)) {
      request.siteRoomId = siteRoomId
      return
    }
    if (readonlyDigest && timingSafeEqual(digest, readonlyDigest) && /^Bearer\s+/i.test(authorization) &&
        request.method === 'GET' && auditRoute) return
    throw Object.assign(new Error('未授权'), { statusCode: 401 })
  })

  app.setErrorHandler((error, request, reply) => {
    const statusCode = error.statusCode || (error.code === '23505' ? 409 : 500)
    if (statusCode >= 500) {
      const auditRoute = AUDIT_READ_ROUTES.has(request.routeOptions.url)
      const fields = auditRoute ? { statusCode, route: request.routeOptions.url } : { err: sanitizeError(error) }
      request.log.error(fields, '请求处理失败')
    }
    if (statusCode === 429) reply.header('Retry-After', error.retryAfter || 60)
    reply.code(statusCode).send({ error: redactSensitive(error.message), code: error.code || 'REQUEST_FAILED' })
  })

  app.get('/health/live', async () => ({ status: 'ok' }))
  app.get('/health/ready', async (_request, reply) => {
    if (!database.ready) return reply.code(503).send({ status: 'not_ready' })
    if (typeof database.ping === 'function') {
      const ok = await database.ping(2000)
      if (!ok) return reply.code(503).send({ status: 'not_ready', reason: 'database_unavailable' })
    }
    return { status: 'ready', spoolDepth: spool.depth }
  })

  app.get('/metrics', async (_request, reply) => {
    const rooms = await database.listRooms()
    const lines = [
      '# HELP huya_spool_depth Number of events waiting for PostgreSQL',
      '# TYPE huya_spool_depth gauge',
      `huya_spool_depth ${spool.depth}`,
      '# HELP huya_spool_processed_total Events persisted from the durable spool',
      '# TYPE huya_spool_processed_total counter',
      `huya_spool_processed_total ${spool.metrics?.processed || 0}`,
      '# HELP huya_spool_failures_total PostgreSQL batch failures',
      '# TYPE huya_spool_failures_total counter',
      `huya_spool_failures_total ${spool.metrics?.failures || 0}`,
      '# HELP huya_rooms Number of rooms by runtime status',
      '# TYPE huya_rooms gauge'
    ]
    const statuses = new Map()
    for (const room of rooms) statuses.set(room.runtime_status, (statuses.get(room.runtime_status) || 0) + 1)
    for (const [status, count] of statuses) lines.push(`huya_rooms{status="${status}"} ${count}`)
    lines.push('# HELP huya_collector_messages_total Huya events received by type', '# TYPE huya_collector_messages_total counter')
    for (const type of ['chat', 'gift', 'paid_message_snapshot', 'online']) {
      lines.push(`huya_collector_messages_total{type="${type}"} ${supervisor.metrics?.[type] || 0}`)
    }
    lines.push('# HELP huya_collector_errors_total Collector errors', '# TYPE huya_collector_errors_total counter')
    lines.push(`huya_collector_errors_total{type="connection"} ${supervisor.metrics?.errors || 0}`)
    lines.push(`huya_collector_errors_total{type="parse"} ${supervisor.metrics?.parseErrors || 0}`)
    lines.push(`huya_collector_errors_total{type="status_check"} ${supervisor.metrics?.statusCheckErrors || 0}`)
    lines.push('# HELP huya_collector_reconnects_total Collector disconnects followed by reconnect attempts', '# TYPE huya_collector_reconnects_total counter')
    lines.push(`huya_collector_reconnects_total ${supervisor.metrics?.reconnects || 0}`)
    lines.push('# HELP huya_storage_used_percent Filesystem used percent', '# TYPE huya_storage_used_percent gauge')
    for (const item of storage.latest) {
      if (Number.isFinite(item.percent)) lines.push(`huya_storage_used_percent{target="${item.target}"} ${item.percent}`)
    }
    if (typeof spool.getStatus === 'function') {
      const spoolStatus = spool.getStatus()
      lines.push('# HELP huya_spool_bytes Bytes currently stored in local durable spool', '# TYPE huya_spool_bytes gauge')
      lines.push(`huya_spool_bytes ${spoolStatus.bytes}`)
    }
    if (typeof database.poolStats === 'function') {
      const pool = database.poolStats()
      lines.push('# HELP huya_db_pool_connections PostgreSQL pool connection counts', '# TYPE huya_db_pool_connections gauge')
      lines.push(`huya_db_pool_connections{state="total"} ${pool.total}`)
      lines.push(`huya_db_pool_connections{state="idle"} ${pool.idle}`)
      lines.push(`huya_db_pool_connections{state="waiting"} ${pool.waiting}`)
    }
    reply.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`)
  })

  app.get(SITE_ROOMS, async request => {
    if (request.siteRoomId) {
      const room = await database.getRoom(request.siteRoomId)
      if (!room || room.id !== request.siteRoomId) return []
      const { id, external_room_id, anchor_name, runtime_status, last_checked_at, last_message_at, metadata } = room
      const { title, category, liveStatus } = metadata || {}
      return [{ id, external_room_id, anchor_name, runtime_status, last_checked_at, last_message_at,
        metadata: { title, category, liveStatus } }]
    }
    const rooms = await database.listRooms()
    return rooms.map(room => ({
      ...room,
      is_default: Boolean(config.initialRoomId) && room.external_room_id === String(config.initialRoomId)
    }))
  })

  app.post('/api/v1/rooms', async (request, reply) => {
    const externalRoomId = String(request.body?.roomId || '').trim()
    if (!externalRoomId) throw Object.assign(new Error('roomId 不能为空'), { statusCode: 400 })
    if (await database.getRoomByExternalId(externalRoomId)) {
      throw Object.assign(new Error('该房间已经存在'), { statusCode: 409 })
    }
    const detected = await detector.detect(externalRoomId)
    const customName = typeof request.body?.anchorName === 'string' ? request.body.anchorName.trim() : ''
    const room = await database.createRoom({
      externalRoomId,
      anchorUid: detected.anchorUid,
      anchorName: customName || detected.anchorName,
      metadata: detected.metadata
    })
    await supervisor.checkRoom(room)
    reply.code(201).send(await database.getRoom(room.id))
  })

  app.get('/api/v1/rooms/:id', async request => {
    const room = await database.getRoom(request.params.id)
    if (!room) throw Object.assign(new Error('房间不存在'), { statusCode: 404 })
    return room
  })

  app.get('/api/v1/rooms/:id/live-status', async (request, reply) => {
    const room = await database.getRoom(request.params.id)
    if (!room) throw Object.assign(new Error('房间不存在'), { statusCode: 404 })
    reply.header('Cache-Control', 'no-store')
    return roomLiveStatus(room, config.pollIntervalMs)
  })

  app.patch('/api/v1/rooms/:id', async request => {
    const patch = {}
    if (typeof request.body?.enabled === 'boolean') patch.enabled = request.body.enabled
    if (typeof request.body?.anchorName === 'string') patch.anchorName = request.body.anchorName.trim() || null
    const room = await database.updateRoom(request.params.id, patch)
    if (!room) throw Object.assign(new Error('房间不存在'), { statusCode: 404 })
    await supervisor.tick()
    return database.getRoom(room.id)
  })

  app.delete('/api/v1/rooms/:id', async (request, reply) => {
    const room = await database.getRoom(request.params.id)
    if (!room) throw Object.assign(new Error('房间不存在'), { statusCode: 404 })
    await supervisor.stopCollector(room, 'disabled')
    await database.softDeleteRoom(room.id)
    reply.code(204).send()
  })

  app.get('/api/v1/rooms/:id/sessions', async request => {
    return database.listSessions(request.params.id, clampLimit(request.query.limit, 50, 200))
  })

  app.get(HISTORY_ROUTE, auditLogging, async (request, reply) => {
    const query = request.query
    const { keyword_mode: keywordMode = 'like', time_precision: timePrecision = 'ms', order = 'desc' } = query
    if (!['like', 'literal'].includes(keywordMode) || !['ms', 'us'].includes(timePrecision)) {
      throw analyticsError('keyword_mode 只支持 like 或 literal，time_precision 只支持 ms 或 us')
    }
    if (keywordMode === 'literal' && query.keyword !== undefined && typeof query.keyword !== 'string') {
      throw analyticsError('keyword 必须是单个字符串')
    }
    if (!['asc', 'desc'].includes(order)) throw analyticsError('order 只支持 asc 或 desc')
    const senderName = query.sender_name
    if (senderName !== undefined &&
        (typeof senderName !== 'string' || senderName.length > 128 || senderName.includes('\0'))) {
      throw analyticsError('sender_name 必须是最多 128 个字符的字符串')
    }
    const historyTime = name => {
      if (!query[name]) return null
      const date = parseDate(query[name], name)
      if (timePrecision === 'ms') return date
      const match = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,6}))?(?:Z|[+-]\d{2}:\d{2})$/i.exec(query[name])
      if (!match) throw analyticsError(`${name} 必须是带时区且最多六位小数的 ISO 8601 时间`)
      const microseconds = (match[1] || '').padEnd(6, '0').slice(3)
      return date.toISOString().replace(/Z$/, `${microseconds}Z`)
    }
    reply.header('Cache-Control', 'no-store')
    reply.header('X-Danmu-History-Order', order)
    if (senderName) reply.header('X-Danmu-History-Name-Filter', 'literal')
    return database.listMessages({
      roomId: request.params.id,
      from: historyTime('from'),
      to: historyTime('to'),
      senderUid: query.sender_uid || null,
      senderName,
      keyword: query.keyword || null,
      keywordMode,
      timePrecision,
      order,
      cursorAt: historyTime('cursor_at'),
      cursorId: query.cursor_id || null,
      limit: clampLimit(query.limit, 100, 500)
    })
  })

  app.get('/api/v1/rooms/:id/events', async (request, reply) => {
    reply.hijack()
    const response = reply.raw
    const roomId = String(request.params.id)
    const lastEventId = request.headers['last-event-id']
    let closed = false
    let unsubscribe = () => {}
    let heartbeat = null

    const close = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      unsubscribe()
      if (!response.destroyed) response.end()
    }
    const write = chunk => {
      if (closed || response.destroyed || response.writableEnded) return false
      try {
        response.write(chunk)
        return true
      } catch (_) {
        close()
        return false
      }
    }
    const writeEvent = event => {
      if (!event) return
      const payload = event.event_type === 'paid_message_snapshot'
        ? { event_type: 'paid_message_snapshot', items: event.items || [] }
        : event
      write(`id: ${event.event_id}\nevent: ${event.event_type}\ndata: ${JSON.stringify(payload)}\n\n`)
    }

    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    response.flushHeaders?.()
    request.raw.on('close', close)
    response.on('close', close)
    response.on('error', close)
    unsubscribe = realtimeEventBus.subscribe(roomId, writeEvent)

    if (lastEventId) {
      const replay = realtimeEventBus.getSince(roomId, String(lastEventId))
      if (replay === null) write('event: reset\ndata: {"reason":"buffer_miss"}\n\n')
      else for (const event of replay) writeEvent(event)
    }
    const current = realtimeEventBus.getCurrentPaidSnapshot(roomId)
    if (current && (!lastEventId || current.event_id !== String(lastEventId))) {
      const replay = lastEventId ? realtimeEventBus.getSince(roomId, String(lastEventId)) : []
      if (!replay || !replay.some(event => event.event_id === current.event_id)) writeEvent(current)
    }
    heartbeat = setInterval(() => write(': heartbeat\n\n'), 15_000)
    heartbeat.unref?.()
    return reply
  })

  app.get('/api/v1/rooms/:id/messages.csv', async (request, reply) => {
    const query = request.query
    const stream = await database.messageCsvStream({
      roomId: request.params.id,
      from: query.from ? parseDate(query.from, 'from') : null,
      to: query.to ? parseDate(query.to, 'to') : null,
      senderUid: query.sender_uid || null,
      keyword: query.keyword || null
    })
    const name = `huya-danmu-${new Date().toISOString().slice(0, 10)}.csv`
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${name}"`)
      .send(stream)
  })

  app.get('/api/v1/analytics/message-counts', async request => {
    const { room_id: roomId, from, to, interval = '15m' } = request.query
    if (!roomId) throw Object.assign(new Error('room_id 不能为空'), { statusCode: 400 })
    const fromDate = parseDate(from, 'from')
    const toDate = parseDate(to, 'to')
    if (toDate <= fromDate) throw Object.assign(new Error('to 必须晚于 from'), { statusCode: 400 })
    const maxDays = { '1m': 31, '5m': 90, '15m': 366, '1h': 366 }[interval]
    if (!maxDays) throw Object.assign(new Error('interval 只支持 1m、5m、15m、1h'), { statusCode: 400 })
    if (toDate - fromDate > maxDays * 86400000) {
      throw Object.assign(new Error(`${interval} 粒度单次查询最多 ${maxDays} 天`), { statusCode: 400 })
    }
    return database.messageCounts({ roomId, from: fromDate, to: toDate, interval })
  })

  app.get('/api/v1/analytics/top-messages', async request => {
    const { room_id: roomId, date } = request.query
    if (!roomId || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
      throw Object.assign(new Error('room_id 和 YYYY-MM-DD 格式的 date 必填'), { statusCode: 400 })
    }
    return database.topMessages({ roomId, date, limit: clampLimit(request.query.limit, 10, 100) })
  })

  app.get('/api/v1/analytics/window-top-messages', async (request, reply) => {
    enforceWindowTopRateLimit(request.ip)
    const params = parseWindowQuery(request.query)
    reply.header('Cache-Control', 'no-store')
    return getWindowTop(params, request.log)
  })

  app.get(AUDIT_FREQUENCY_ROUTE, auditLogging, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    enforceAuditFrequencyRateLimit(request.ip)
    return getAuditFrequency(parseAuditFrequencyQuery(request.query))
  })

  app.get('/api/v1/analytics/realtime-top-messages', async request => {
    const { room_id: roomId, at: atValue } = request.query
    if (!roomId) throw analyticsError('room_id 不能为空')
    const windows = parseRealtimeWindows(request.query.windows)
    const limit = parseRealtimeLimit(request.query.limit)
    const at = parseRealtimeAt(atValue)
    enforceRealtimeTopRateLimit(request.ip)

    const cacheKey = `${roomId}|${windows.join(',')}|${limit}|${atValue || 'now'}`
    const cached = realtimeTopCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.value
    if (cached) realtimeTopCache.delete(cacheKey)

    const existingPending = realtimeTopPending.get(cacheKey)
    if (existingPending) return await existingPending

    const pending = (async () => {
      if (!database.ready) throw analyticsError('数据源暂不可用', 'DATA_SOURCE_UNAVAILABLE', 503)
      const room = await database.getRoom(roomId)
      if (!room) throw analyticsError('房间不存在', 'ROOM_NOT_FOUND', 404)

      const resultWindows = await database.realtimeTopMessages({ roomId, windows, at, limit })
      const value = {
        room_id: roomId,
        as_of: at.toISOString(),
        generated_at: new Date().toISOString(),
        windows: resultWindows
      }
      setCacheEntry(realtimeTopCache, cacheKey, value, REALTIME_TOP_CACHE_TTL_MS)
      return value
    })()
    realtimeTopPending.set(cacheKey, pending)

    try {
      return await pending
    } finally {
      if (realtimeTopPending.get(cacheKey) === pending) realtimeTopPending.delete(cacheKey)
    }
  })

  app.get('/api/v1/analytics/session-top-messages', async request => {
    const { room_id: roomId, session_id: sessionId } = request.query
    if (!roomId) throw analyticsError('room_id 不能为空')
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(sessionId || ''))) {
      throw analyticsError('session_id 必须是直播场次 UUID')
    }
    const limit = clampLimit(request.query.limit, 10, 100)
    enforceSessionTopRateLimit(request.ip)

    const cacheKey = `${roomId}|${sessionId}|${limit}`
    const cached = sessionTopCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.value
    if (cached) sessionTopCache.delete(cacheKey)

    if (!database.ready) throw analyticsError('数据源暂不可用', 'DATA_SOURCE_UNAVAILABLE', 503)
    const room = await database.getRoom(roomId)
    if (!room) throw analyticsError('房间不存在', 'ROOM_NOT_FOUND', 404)

    const result = await database.sessionTopMessages({ roomId, sessionId, limit })
    if (!result) throw analyticsError('直播场次不存在', 'SESSION_NOT_FOUND', 404)
    const value = {
      room_id: roomId,
      session_id: sessionId,
      generated_at: new Date().toISOString(),
      ...result
    }
    setCacheEntry(sessionTopCache, cacheKey, value, result.session.status === 'active' ? 12000 : 300000)
    return value
  })

  app.post('/api/v1/analytics/rebuild', async request => {
    const date = request.body?.date
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
      throw Object.assign(new Error('YYYY-MM-DD 格式的 date 必填'), { statusCode: 400 })
    }
    await database.finalizeDailyTop(date)
    return { status: 'completed', date }
  })

  app.get('/api/v1/system/status', async () => {
    const rooms = await database.listRooms()
    const summary = { configured: rooms.length, enabled: 0, live: 0, listening: 0, degraded: 0, offline: 0, unknown: 0 }
    for (const room of rooms) {
      if (room.enabled) summary.enabled += 1
      if (room.metadata?.liveStatusState === 'live') summary.live += 1
      if (room.runtime_status === 'listening') summary.listening += 1
      else if (room.runtime_status === 'degraded') summary.degraded += 1
      else if (room.runtime_status === 'offline') summary.offline += 1
      else if (room.runtime_status === 'unknown') summary.unknown += 1
    }
    return {
      version: appVersion,
      uptimeSeconds: Math.floor(process.uptime()),
      rooms: summary,
      database: {
        ready: Boolean(database.ready),
        connected: Boolean(database.connected ?? database.ready),
        pool: typeof database.poolStats === 'function' ? database.poolStats() : null,
        lastConnectedAt: database.lastConnectedAt || null,
        lastWriteAt: database.lastWriteAt || null,
        lastError: database.lastError || null
      },
      spool: typeof spool.getStatus === 'function' ? spool.getStatus() : { depth: spool.depth },
      maintenance: typeof getMaintenanceState === 'function' ? getMaintenanceState() : null
    }
  })

  app.get('/api/v1/system/maintenance/preview', async request => {
    if (typeof database.runMaintenance !== 'function') {
      throw Object.assign(new Error('当前环境不支持维护预览'), { statusCode: 501 })
    }
    const rawDays = request.query?.raw_payload_retention_days !== undefined
      ? clampLimit(request.query.raw_payload_retention_days, config.rawPayloadRetentionDays || 7, 3650)
      : (config.rawPayloadRetentionDays || 7)
    const hotDays = request.query?.hot_retention_days !== undefined
      ? clampLimit(request.query.hot_retention_days, config.hotRetentionDays || 90, 3650)
      : (config.hotRetentionDays || 90)
    return database.runMaintenance(rawDays, hotDays, { dryRun: true })
  })

  app.get('/api/v1/system/storage', async () => storage.latest.length ? storage.latest : storage.sample())
  app.get('/api/v1/system/storage/history', async request => storage.history(clampLimit(request.query.hours, 168, 2160)))
  app.post('/api/v1/system/storage/sample', async () => storage.sample())
  app.get('/api/v1/system/archives', async request => database.listArchiveRuns(clampLimit(request.query.limit, 50, 200)))
  app.post('/api/v1/system/archives/run', async () => ({ results: await archives.archiveDue(config.hotRetentionMonths) }))

  app.get('/', async (_request, reply) => reply.sendFile('index.html'))
  return app
}

module.exports = { buildApp }
