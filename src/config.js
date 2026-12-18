const fs = require('node:fs')
const path = require('node:path')

const projectRoot = path.resolve(__dirname, '..')
const DEFAULT_DEV_DATABASE_URL = 'postgres://huya:huya@127.0.0.1:5432/huya_danmu'
const PLACEHOLDER_PASSWORDS = new Set([
  'change-me',
  'replace-with-a-long-random-password',
  'changeme',
  'replace_with_real_db_password',
  'password'
])
const PLACEHOLDER_TOKENS = new Set([
  'replace-with-a-long-random-token',
  'change-me',
  'changeme'
])
const DEFAULT_SPOOL_MAX_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB

function integer(name, fallback, min = 0) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value) || value < min) throw new Error(`${name} 必须是大于等于 ${min} 的整数`)
  return value
}

function number(name, fallback, min = Number.NEGATIVE_INFINITY) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min) throw new Error(`${name} 必须是大于等于 ${min} 的数字`)
  return value
}

function boolean(name, fallback = false) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
}

function resolvePath(value, fallback) {
  return path.resolve(value || fallback)
}

function parseRoomIdList(single, list) {
  const result = []
  const seen = new Set()
  const add = raw => {
    const id = String(raw || '').trim()
    if (!id || seen.has(id)) return
    seen.add(id)
    result.push(id)
  }
  add(single)
  if (typeof list === 'string') {
    for (const part of list.split(',')) add(part)
  }
  return result
}

function loadConfig() {
  const env = process.env.NODE_ENV || 'development'
  const dataDir = resolvePath(process.env.DATA_DIR, path.join(projectRoot, 'data'))
  const initialRoomId = (process.env.HUYA_ROOM_ID || '').trim()
  const initialRoomIds = parseRoomIdList(initialRoomId, process.env.HUYA_ROOM_IDS)
  const databaseUrl = process.env.DATABASE_URL !== undefined && process.env.DATABASE_URL.trim() !== ''
    ? process.env.DATABASE_URL.trim()
    : (env === 'production' ? '' : DEFAULT_DEV_DATABASE_URL)

  return {
    env,
    host: process.env.HOST || '0.0.0.0',
    port: integer('PORT', 3000, 1),
    trustProxy: boolean('TRUST_PROXY', false),
    databaseUrl,
    databaseSsl: boolean('DATABASE_SSL', false),
    databaseSslRejectUnauthorized: boolean('DATABASE_SSL_REJECT_UNAUTHORIZED', true),
    databaseSslCaPath: process.env.DATABASE_SSL_CA_PATH ? resolvePath(process.env.DATABASE_SSL_CA_PATH) : null,
    databaseSslCa: process.env.DATABASE_SSL_CA || '',
    databaseSslServername: (process.env.DATABASE_SSL_SERVERNAME || '').trim(),
    databasePoolMax: integer('DATABASE_POOL_MAX', 8, 1),
    databasePoolIdleTimeoutMs: integer('DATABASE_POOL_IDLE_TIMEOUT_MS', 30000, 1000),
    databaseConnectionTimeoutMs: integer('DATABASE_CONNECTION_TIMEOUT_MS', 10000, 1000),
    databaseStatementTimeoutMs: integer('DATABASE_STATEMENT_TIMEOUT_MS', 15000, 0),
    databaseQueryTimeoutMs: integer('DATABASE_QUERY_TIMEOUT_MS', 20000, 0),
    databaseApplicationName: (process.env.DATABASE_APPLICATION_NAME || 'huya-danmu').trim(),
    databaseConnectRetries: integer('DATABASE_CONNECT_RETRIES', 10, 0),
    databaseConnectRetryMs: integer('DATABASE_CONNECT_RETRY_MS', 2000, 100),
    databaseConnectMaxRetryMs: integer('DATABASE_CONNECT_MAX_RETRY_MS', 30000, 1000),
    apiToken: process.env.ADMIN_API_TOKEN || '',
    readonlyApiToken: process.env.DANMU_READONLY_API_TOKEN || '',
    siteApiToken: process.env.DANMU_SITE_API_TOKEN || '',
    siteRoomId: process.env.DANMU_SITE_ROOM_UUID || '',
    alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || '',
    initialRoomId,
    initialRoomIds,
    pollIntervalMs: integer('LIVE_POLL_INTERVAL_SECONDS', 60, 15) * 1000,
    statusCheckConcurrency: integer('STATUS_CHECK_CONCURRENCY', 3, 1),
    offlineConfirmations: integer('OFFLINE_CONFIRMATIONS', 2, 1),
    ingestBatchSize: integer('INGEST_BATCH_SIZE', 200, 1),
    ingestFlushMs: integer('INGEST_FLUSH_MS', 250, 25),
    bigGiftThresholdHuyaCoin: number('BIG_GIFT_THRESHOLD_HUYA_COIN', 100, 0),
    realtimeRingSize: integer('REALTIME_RING_SIZE', 3000, 1),
    dataDir,
    spoolDir: resolvePath(process.env.SPOOL_DIR, path.join(dataDir, 'spool')),
    spoolMaxBytes: integer('SPOOL_MAX_BYTES', DEFAULT_SPOOL_MAX_BYTES, 1024),
    spoolMaxMemoryEvents: integer('SPOOL_MAX_MEMORY_EVENTS', 50000, 100),
    spoolWarnDepth: integer('SPOOL_WARN_DEPTH', 5000, 1),
    spoolWarnAgeMs: integer('SPOOL_WARN_AGE_MS', 60000, 1000),
    archiveDir: resolvePath(process.env.ARCHIVE_DIR, path.join(dataDir, 'archives')),
    autoArchiveEnabled: boolean('AUTO_ARCHIVE_ENABLED', true),
    backupPath: process.env.BACKUP_PATH ? resolvePath(process.env.BACKUP_PATH) : null,
    databaseStoragePath: process.env.DATABASE_STORAGE_PATH
      ? resolvePath(process.env.DATABASE_STORAGE_PATH)
      : null,
    storageSampleMinutes: integer('STORAGE_SAMPLE_MINUTES', 60, 1),
    hotRetentionMonths: integer('HOT_RETENTION_MONTHS', 12, 1),
    // 业务数据保留天数：danmu_messages / stream_events / room_status_history 等只留最近 N 天
    hotRetentionDays: integer('HOT_RETENTION_DAYS', 90, 1),
    rawPayloadRetentionDays: integer('RAW_PAYLOAD_RETENTION_DAYS', 7, 1),
    maintenanceDeleteBatchSize: integer('MAINTENANCE_DELETE_BATCH_SIZE', 5000, 100),
    gracefulShutdownTimeoutMs: integer('GRACEFUL_SHUTDOWN_TIMEOUT_MS', 15000, 1000),
    auditFrequencyMaxConcurrent: integer('AUDIT_FREQUENCY_MAX_CONCURRENT', 3, 1),
    auditFrequencyCacheTtlMs: integer('AUDIT_FREQUENCY_CACHE_TTL_MS', 750, 0),
    allowInsecureWs: boolean('HUYA_ALLOW_INSECURE_WS', false),
    proxy: process.env.HUYA_PROXY || '',
    logLevel: process.env.LOG_LEVEL || 'info'
  }
}

function validateConfig(config) {
  if (!config.databaseUrl) {
    throw new Error('缺少必需环境变量 DATABASE_URL（生产环境禁止回退到默认数据库连接）')
  }
  let parsedUrl
  try {
    parsedUrl = new URL(config.databaseUrl)
  } catch {
    throw new Error('DATABASE_URL 格式无效')
  }
  if (!['postgres:', 'postgresql:'].includes(parsedUrl.protocol)) {
    throw new Error('DATABASE_URL 必须使用 postgres:// 或 postgresql:// 协议')
  }

  if (config.env === 'production') {
    const password = decodeURIComponent(parsedUrl.password || '')
    if (!password) {
      throw new Error('生产环境 DATABASE_URL 必须包含数据库密码')
    }
    if (PLACEHOLDER_PASSWORDS.has(password.toLowerCase()) || password === 'huya') {
      throw new Error('生产环境禁止使用默认或占位数据库密码')
    }
    const adminToken = (config.apiToken || '').trim()
    if (!adminToken) {
      throw new Error('生产环境缺少必需环境变量 ADMIN_API_TOKEN')
    }
    if (PLACEHOLDER_TOKENS.has(adminToken.toLowerCase())) {
      throw new Error('生产环境禁止使用占位 ADMIN_API_TOKEN')
    }
    const readonlyToken = (config.readonlyApiToken || '').trim()
    if (PLACEHOLDER_TOKENS.has(readonlyToken.toLowerCase())) {
      throw new Error('生产环境禁止使用占位 DANMU_READONLY_API_TOKEN')
    }
    if (readonlyToken && readonlyToken === adminToken) {
      throw new Error('ADMIN_API_TOKEN 与 DANMU_READONLY_API_TOKEN 不能相同')
    }
  }
}

function buildSslConfig(config) {
  if (!config.databaseSsl) return false
  const ssl = {
    rejectUnauthorized: config.databaseSslRejectUnauthorized !== false
  }
  if (config.databaseSslCaPath) {
    try {
      ssl.ca = fs.readFileSync(config.databaseSslCaPath, 'utf8')
    } catch (error) {
      throw new Error(`无法读取 DATABASE_SSL_CA_PATH 指定的证书文件: ${error.code || error.message}`)
    }
  } else if (config.databaseSslCa) {
    ssl.ca = config.databaseSslCa.replace(/\\n/g, '\n')
  }
  if (config.databaseSslServername) {
    ssl.servername = config.databaseSslServername
  }
  return ssl
}

module.exports = {
  loadConfig,
  validateConfig,
  buildSslConfig,
  parseRoomIdList,
  integer,
  number,
  boolean
}
