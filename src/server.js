const fs = require('node:fs/promises')
const { loadConfig, validateConfig, buildSslConfig } = require('./config')
const { Database } = require('./db')
const { HuyaStatusDetector } = require('./huya/status-detector')
const { DurableSpool } = require('./services/durable-spool')
const { CollectorSupervisor } = require('./services/collector-supervisor')
const { StorageService } = require('./services/storage-service')
const { ArchiveService } = require('./services/archive-service')
const { RealtimeEventBus } = require('./services/realtime-event-bus')
const { buildApp } = require('./app')
const { sanitizeError } = require('./utils')

function shanghaiDate(date = new Date(Date.now() - 86400000)) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date)
}

async function startupPhase(name, action, logger = console) {
  try {
    const result = await action()
    logger.info?.(name)
    return result
  } catch (error) {
    logger.error?.({ error: sanitizeError(error), phase: name }, `startup failed: ${name}`)
    throw error
  }
}

async function main() {
  const config = loadConfig()
  validateConfig(config)
  const ssl = buildSslConfig(config)

  await Promise.all([
    fs.mkdir(config.spoolDir, { recursive: true }),
    fs.mkdir(config.archiveDir, { recursive: true }),
    config.backupPath ? fs.mkdir(config.backupPath, { recursive: true }) : Promise.resolve()
  ])

  const database = new Database({
    connectionString: config.databaseUrl,
    ssl,
    max: config.databasePoolMax,
    idleTimeoutMillis: config.databasePoolIdleTimeoutMs,
    connectionTimeoutMillis: config.databaseConnectionTimeoutMs,
    statementTimeoutMillis: config.databaseStatementTimeoutMs,
    queryTimeoutMillis: config.databaseQueryTimeoutMs,
    applicationName: config.databaseApplicationName
  })
  await startupPhase('database connected', () => database.connectWithRetry({
    retries: config.databaseConnectRetries,
    initialDelayMs: config.databaseConnectRetryMs,
    maxDelayMs: config.databaseConnectMaxRetryMs
  }))
  await startupPhase('migrations applied', () => database.migrate())
  const detector = new HuyaStatusDetector()
  const spool = new DurableSpool({
    directory: config.spoolDir,
    batchSize: config.ingestBatchSize,
    flushMs: config.ingestFlushMs,
    maxBytes: config.spoolMaxBytes,
    maxMemoryEvents: config.spoolMaxMemoryEvents,
    warnDepth: config.spoolWarnDepth,
    warnAgeMs: config.spoolWarnAgeMs,
    processBatch: events => database.insertEventBatch(events)
  })
  await startupPhase('durable spool started', () => spool.start())
  const eventBus = new RealtimeEventBus({ ringSize: config.realtimeRingSize })
  console.info('realtime event bus initialized')
  const supervisor = new CollectorSupervisor({ database, detector, spool, config, eventBus })
  const restoredRooms = await startupPhase('warm restore', () => supervisor.warmRestorePaidSnapshots())
  console.info(`warm restore completed: ${restoredRooms} room(s)`)
  const storage = new StorageService({
    database,
    archiveDir: config.archiveDir,
    spoolDir: config.spoolDir,
    spool,
    backupPath: config.backupPath,
    databaseStoragePath: config.databaseStoragePath,
    webhookUrl: config.alertWebhookUrl
  })
  const archives = new ArchiveService({
    database, archiveDir: config.archiveDir, backupPath: config.backupPath
  })
  const maintenanceState = {
    lastRunAt: null,
    lastStatus: null,
    lastSummary: null,
    lastError: null
  }
  const app = buildApp({
    config,
    database,
    detector,
    supervisor,
    spool,
    storage,
    archives,
    eventBus,
    getMaintenanceState: () => ({ ...maintenanceState })
  })

  // Invalidate old authority before exposing HTTP after a process restart.
  await startupPhase('collector started', () => supervisor.start())
  const address = await startupPhase('http server listen',
    () => app.listen({ host: config.host, port: config.port }))
  console.info(`http server listening: ${address}`)

  const sampleStorage = async () => {
    const samples = await storage.sample()
    if (config.autoArchiveEnabled && samples.some(item => ['high', 'critical'].includes(item.status))) {
      await archives.archiveDue(config.hotRetentionMonths)
    }
    return samples
  }
  sampleStorage().catch(error => app.log.warn({ err: sanitizeError(error) }, '初始存储采样失败'))
  const storageTimer = setInterval(
    () => sampleStorage().catch(error => app.log.error({ err: sanitizeError(error) }, '存储采样或自动归档失败')),
    config.storageSampleMinutes * 60000
  )

  const runMaintenance = async () => {
    const startedAt = new Date().toISOString()
    try {
      const dates = await database.pendingDailyTopDates()
      for (const date of dates) await database.finalizeDailyTop(date)
      const maintenance = await database.runMaintenance(
        config.rawPayloadRetentionDays,
        config.hotRetentionDays,
        { batchSize: config.maintenanceDeleteBatchSize }
      )
      const summary = {
        retentionDays: maintenance.pruned.retentionDays,
        rawPayloadRetentionDays: maintenance.rawPayloadRetentionDays,
        deleted: maintenance.pruned.deleted,
        droppedPartitions: maintenance.pruned.droppedPartitions,
        boundaryPartitions: maintenance.pruned.boundaryPartitions,
        clearedPayloads: maintenance.clearedPayloads,
        clearedWorkingCounts: maintenance.clearedWorkingCounts
      }
      maintenanceState.lastRunAt = startedAt
      maintenanceState.lastStatus = 'ok'
      maintenanceState.lastSummary = summary
      maintenanceState.lastError = null
      app.log.info(summary, '保留策略执行完成')
      if (config.autoArchiveEnabled) {
        await archives.archiveDue(config.hotRetentionMonths)
      }
    } catch (error) {
      const safe = sanitizeError(error)
      maintenanceState.lastRunAt = startedAt
      maintenanceState.lastStatus = 'failed'
      maintenanceState.lastError = safe
      app.log.error({ err: safe }, '每日维护任务失败')
    }
  }
  const initialMaintenanceTimer = setTimeout(runMaintenance, 60000)
  const maintenanceTimer = setInterval(runMaintenance, 86400000)

  let closing = false
  const shutdown = async signal => {
    if (closing) return
    closing = true
    app.log.info({ signal }, '正在停止服务')
    clearInterval(storageTimer)
    clearInterval(maintenanceTimer)
    clearTimeout(initialMaintenanceTimer)
    const hardTimer = setTimeout(() => {
      app.log.error('优雅停止超时，强制退出')
      process.exit(1)
    }, config.gracefulShutdownTimeoutMs + 5000)
    hardTimer.unref?.()
    await supervisor.stop()
    await spool.stop({ drain: true, timeoutMs: config.gracefulShutdownTimeoutMs })
    await app.close()
    await database.close()
    clearTimeout(hardTimer)
  }
  process.once('SIGTERM', () => shutdown('SIGTERM').then(() => process.exit(0)).catch(() => process.exit(1)))
  process.once('SIGINT', () => shutdown('SIGINT').then(() => process.exit(0)).catch(() => process.exit(1)))
}

if (require.main === module) {
  main().catch(error => {
    console.error(sanitizeError(error))
    process.exit(1)
  })
}

module.exports = { main, shanghaiDate, startupPhase }
