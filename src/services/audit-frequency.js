const { performance } = require('node:perf_hooks')

const CACHE_TTL_MS = 750
const CACHE_SIZE = 200
const MAX_CONCURRENT_QUERIES = 3

function auditError(message, code = 'INVALID_PARAMETER', statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode })
}

function parseInteger(value, name, min, max) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw auditError(`${name} 必须是 ${min}～${max} 的整数`)
  }
  return Number(value)
}

function parseAuditFrequencyQuery(query) {
  const { room_id: roomId, window = '10s', threshold = '5', limit = '50', ...other } = query
  if (Object.keys(other).length) throw auditError('包含不支持的查询参数')
  if (typeof roomId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roomId)) {
    throw auditError('room_id 必须是监听器房间 UUID')
  }
  if (window !== '10s' && window !== '30s') throw auditError('window 只支持 10s 或 30s')
  return { roomId: roomId.toLowerCase(), window,
    threshold: parseInteger(threshold, 'threshold', 2, 1000), limit: parseInteger(limit, 'limit', 1, 100) }
}

function createAuditFrequencyService(database, options = {}) {
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : CACHE_TTL_MS
  const cacheSize = Number.isFinite(options.cacheSize) ? options.cacheSize : CACHE_SIZE
  const maxConcurrent = Number.isFinite(options.maxConcurrent) ? options.maxConcurrent : MAX_CONCURRENT_QUERIES
  const cache = new Map()
  const pending = new Map()
  return async ({ roomId, window, threshold, limit }) => {
    if (!database.ready) throw auditError('数据源暂不可用', 'DATA_SOURCE_UNAVAILABLE', 503)
    const key = JSON.stringify([roomId, window, threshold, limit])
    const started = performance.now()
    const cached = cache.get(key)
    if (cached && cached.expiresAt > started) return cached.value
    cache.delete(key)
    if (pending.has(key)) return pending.get(key)
    if (pending.size >= maxConcurrent) {
      throw Object.assign(auditError('高频统计繁忙', 'ANALYTICS_BUSY', 429), { retryAfter: 2 })
    }

    const end = new Date(Date.now())
    const start = new Date(end.getTime() - (window === '10s' ? 10_000 : 30_000))
    const query = (async () => {
      let result
      try {
        result = await database.auditFrequency({ roomId, start, end, threshold, limit })
      } catch {
        throw auditError('高频统计查询失败', 'ANALYTICS_QUERY_FAILED', 503)
      }
      if (!result) throw auditError('房间不存在', 'ROOM_NOT_FOUND', 404)
      const value = {
        room_id: roomId, window, threshold,
        window_start: start.toISOString(), window_end: end.toISOString(),
        generated_at: new Date(Date.now()).toISOString(), ...result
      }
      const expiresAt = started + cacheTtlMs
      if (expiresAt > performance.now()) {
        if (cache.size >= cacheSize) cache.delete(cache.keys().next().value)
        cache.set(key, { expiresAt, value })
      }
      return value
    })()
    pending.set(key, query)
    try {
      return await query
    } finally {
      pending.delete(key)
    }
  }
}

module.exports = { parseAuditFrequencyQuery, createAuditFrequencyService }
