const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Database } = require('../src/db')
const { StorageService, addProjection } = require('../src/services/storage-service')
const { buildApp } = require('../src/app')

test('Database.migrate acquires and releases advisory lock and skips applied migrations', async () => {
  const sqls = []
  const applied = new Set()
  const fakeClient = {
    async query(sql, params) {
      sqls.push(sql.trim())
      if (sql.includes('SELECT 1 FROM schema_migrations')) {
        return { rowCount: applied.has(params[0]) ? 1 : 0, rows: [] }
      }
      if (sql.includes('INSERT INTO schema_migrations')) {
        applied.add(params[0])
      }
      return { rowCount: 0, rows: [] }
    },
    release() {}
  }
  const db = Object.assign(Object.create(Database.prototype), {
    pool: { connect: async () => fakeClient, query: fakeClient.query },
    logger: { info() {}, warn() {}, error() {} },
    partitionCache: new Set()
  })
  await db.migrate()
  assert.ok(sqls.some(s => s.includes('pg_advisory_lock')))
  assert.ok(sqls.some(s => s.includes('pg_advisory_unlock')))
  assert.ok(applied.has('001_init'))
  assert.ok(applied.has('002_realtime_stream_events'))
  assert.equal(db.ready, true)

  const countBefore = sqls.length
  await db.migrate()
  const secondRun = sqls.slice(countBefore)
  assert.ok(!secondRun.some(s => s.includes('INSERT INTO schema_migrations')))
})

test('Database.connectWithRetry retries transient failures and succeeds', async () => {
  let attempts = 0
  const db = Object.assign(Object.create(Database.prototype), {
    pool: {
      query: async () => {
        attempts += 1
        if (attempts < 3) throw Object.assign(new Error('ECONNREFUSED postgres://huya:secret@10.0.0.14:5432/huya_danmu'), { code: 'ECONNREFUSED' })
        return { rows: [{ '?column?': 1 }] }
      }
    },
    logger: { info() {}, warn() {}, error() {} }
  })
  await db.connectWithRetry({ retries: 5, initialDelayMs: 10, maxDelayMs: 20 })
  assert.equal(attempts, 3)
  assert.equal(db.connected, true)
  assert.equal(db.lastError, null)
})

test('insertEventBatch creates distinct daily partitions across UTC midnight and batches writes', async () => {
  const ensured = []
  const queries = []
  const fakeClient = {
    async query(sql, params) {
      queries.push({ sql: sql.trim(), params })
      if (sql.includes('INSERT INTO danmu_messages')) {
        // Simulate second message already existed (duplicate replay)
        return { rows: [{ ingest_id: '00000000-0000-0000-0000-000000000001' }] }
      }
      return { rows: [], rowCount: 0 }
    },
    release() {}
  }
  const db = Object.assign(Object.create(Database.prototype), {
    pool: { connect: async () => fakeClient, query: fakeClient.query },
    logger: { info() {}, warn() {}, error() {} },
    partitionCache: new Set(),
    ensureMessagePartition: async date => { ensured.push(date.toISOString().slice(0, 10)) }
  })

  await db.insertEventBatch([
    {
      type: 'chat',
      ingestId: '00000000-0000-0000-0000-000000000001',
      roomId: 'r1',
      sessionId: 's1',
      occurredAt: '2026-12-01T23:59:59.000Z',
      receivedAt: '2026-12-01T23:59:59.100Z',
      timeSource: 'received',
      senderUid: 'u1',
      senderName: 'n1',
      content: 'hi'
    },
    {
      type: 'chat',
      ingestId: '00000000-0000-0000-0000-000000000002',
      roomId: 'r1',
      sessionId: 's1',
      occurredAt: '2026-12-02T00:00:01.000Z',
      receivedAt: '2026-12-02T00:00:01.100Z',
      timeSource: 'received',
      senderUid: 'u2',
      senderName: 'n2',
      content: 'hi'
    },
    {
      type: 'gift',
      ingestId: '00000000-0000-0000-0000-000000000003',
      roomId: 'r1',
      sessionId: 's1',
      occurredAt: '2026-12-02T00:00:02.000Z',
      receivedAt: '2026-12-02T00:00:02.100Z',
      rawPayload: { name: '虎粮' }
    }
  ])

  assert.deepEqual(ensured.sort(), ['2026-12-01', '2026-12-02'])
  // Only 1 fresh chat row should be passed to minute stats upsert
  const minuteCall = queries.find(q => q.sql.includes('INSERT INTO danmu_minute_stats'))
  assert.ok(minuteCall)
  assert.equal(minuteCall.params[0].length, 1)
  assert.ok(queries.some(q => q.sql.includes('INSERT INTO stream_events')))
  assert.ok(db.lastWriteAt !== null)
})

test('pruneExpired drops completely expired partitions before batch deleting boundary partitions', async () => {
  const ops = []
  const now = new Date('2026-04-01T12:00:00.000Z') // 90 days ago = 2026-01-01T12:00:00.000Z (cross-year!)
  const db = Object.assign(Object.create(Database.prototype), {
    pool: {
      query: async sql => {
        ops.push(sql.trim())
        if (sql.includes('FROM pg_inherits')) {
          return {
            rows: [
              { table_name: 'danmu_messages_2025_12', bounds: "FOR VALUES FROM ('2025-12-01 00:00:00+00') TO ('2026-01-01 00:00:00+00')", total_bytes: '1000', estimated_rows: '10' }, // expired month
              { table_name: 'danmu_messages_2026_01_01', bounds: "FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')", total_bytes: '2000', estimated_rows: '20' }, // boundary day
              { table_name: 'danmu_messages_2026_01_02', bounds: "FOR VALUES FROM ('2026-01-02 00:00:00+00') TO ('2026-01-03 00:00:00+00')", total_bytes: '3000', estimated_rows: '30' } // retained day
            ]
          }
        }
        if (sql.includes('DELETE FROM "danmu_messages_2026_01_01"')) {
          return { rows: [{ count: '5' }] }
        }
        return { rows: [{ count: '0' }] }
      }
    },
    partitionCache: new Set(['danmu_messages_2025_12']),
    logger: { info() {}, warn() {}, error() {} }
  })

  // Dry run first
  const preview = await db.pruneExpired(90, { now, dryRun: true })
  assert.equal(preview.dryRun, true)
  assert.deepEqual(preview.plannedDropPartitions.map(p => p.tableName), ['danmu_messages_2025_12'])
  assert.deepEqual(preview.boundaryPartitions.map(p => p.tableName), ['danmu_messages_2026_01_01'])
  assert.equal(preview.retainedPartitionCount, 1)
  assert.ok(!ops.some(s => s.startsWith('DROP TABLE')))

  // Real execution
  ops.length = 0
  const result = await db.pruneExpired(90, { now, batchSize: 100 })
  assert.deepEqual(result.droppedPartitions, ['danmu_messages_2025_12'])
  assert.equal(result.deleted.danmuMessages, 5)
  const dropIdx = ops.findIndex(s => s.includes('DROP TABLE IF EXISTS "danmu_messages_2025_12"'))
  const delIdx = ops.findIndex(s => s.includes('DELETE FROM "danmu_messages_2026_01_01"'))
  assert.ok(dropIdx !== -1 && delIdx !== -1 && dropIdx < delIdx, 'DROP must run before boundary DELETE')
  assert.ok(!ops.some(s => s.includes('danmu_messages_2026_01_02')))
})

test('StorageService separates remote database from local disk and keeps daysRemaining null when unavailable', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-store-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const alerts = []
  const service = new StorageService({
    database: {
      databaseSizes: async () => ({ database_bytes: '500000', messages_bytes: '300000', indexes_bytes: '100000' }),
      databaseStorageDetails: async () => ({ tables: [{ name: 'rooms', totalBytes: 8192 }], partitions: [] }),
      saveStorageSnapshot: async () => {},
      storageHistory: async () => [
        { target: 'database', sampled_at: '2026-12-01T00:00:00.000Z', used_bytes: '100000' },
        { target: 'database', sampled_at: '2026-12-03T00:00:00.000Z', used_bytes: '500000' }
      ]
    },
    archiveDir: path.join(dir, 'archives'),
    spoolDir: path.join(dir, 'spool'),
    databaseStoragePath: null,
    backupPath: null,
    webhookUrl: 'http://example.invalid',
    fetchImpl: async () => { alerts.push(true); return { ok: true } },
    logger: { info() {}, warn() {}, error() {} }
  })
  await fs.mkdir(path.join(dir, 'archives'), { recursive: true })
  await fs.mkdir(path.join(dir, 'spool'), { recursive: true })

  const samples = await service.sample()
  const dbSnap = samples.find(s => s.target === 'database')
  assert.equal(dbSnap.scope, 'remote_database')
  assert.equal(dbSnap.status, 'unknown')
  assert.equal(dbSnap.totalBytes, null)
  assert.equal(dbSnap.availableBytes, null)
  assert.equal(dbSnap.daysRemaining, null)
  assert.equal(dbSnap.details.physicalDisk, 'unknown')
  assert.equal(dbSnap.details.tables.length, 1)
  assert.equal(alerts.length, 0)

  // Verify addProjection directly doesn't turn null / growth into 0
  const proj = addProjection(
    { target: 'database', usedBytes: 500, availableBytes: null },
    [
      { target: 'database', sampled_at: '2026-12-01T00:00:00.000Z', used_bytes: '100' },
      { target: 'database', sampled_at: '2026-12-03T00:00:00.000Z', used_bytes: '500' }
    ]
  )
  assert.equal(proj.daysRemaining, null)
})

test('health/ready checks DB ping and system/status enforces admin-only access', async t => {
  let dbAlive = true
  const app = buildApp({
    config: { logLevel: 'silent', apiToken: 'admin-tok', readonlyApiToken: 'ro-tok', env: 'production', hotRetentionDays: 90, rawPayloadRetentionDays: 7 },
    database: {
      ready: true,
      connected: true,
      ping: async () => dbAlive,
      poolStats: () => ({ total: 2, idle: 2, waiting: 0, max: 8 }),
      lastConnectedAt: '2026-12-01T00:00:00.000Z',
      lastWriteAt: '2026-12-01T00:01:00.000Z',
      lastError: null,
      listRooms: async () => [
        { id: 'r1', enabled: true, runtime_status: 'offline', metadata: { liveStatusState: 'offline' } },
        { id: 'r2', enabled: true, runtime_status: 'listening', metadata: { liveStatusState: 'live' } }
      ],
      runMaintenance: async (rawDays, hotDays, opts) => ({ dryRun: opts.dryRun, rawDays, hotDays })
    },
    detector: { detect: async () => ({}) },
    supervisor: { checkRoom: async () => {}, tick: async () => {}, stopCollector: async () => {}, metrics: {} },
    spool: { depth: 3, getStatus: () => ({ depth: 3, bytes: 120, maxBytes: 1024, replaying: false }) },
    storage: { latest: [], sample: async () => [], history: async () => [] },
    archives: { archiveDue: async () => [] },
    getMaintenanceState: () => ({ lastRunAt: '2026-12-01T00:00:00.000Z', lastStatus: 'ok' })
  })
  t.after(() => app.close())

  // Ready when DB alive
  const ok = await app.inject('/health/ready')
  assert.equal(ok.statusCode, 200)
  assert.deepEqual(ok.json(), { status: 'ready', spoolDepth: 3 })

  // 503 when DB unreachable
  dbAlive = false
  const down = await app.inject('/health/ready')
  assert.equal(down.statusCode, 503)
  assert.equal(down.json().status, 'not_ready')
  assert.ok(!down.body.includes('admin-tok'))

  // Live stays 200
  assert.equal((await app.inject('/health/live')).statusCode, 200)

  // Readonly token rejected on /api/v1/system/status and /api/v1/system/maintenance/preview
  dbAlive = true
  assert.equal((await app.inject({ url: '/api/v1/system/status', headers: { authorization: 'Bearer ro-tok' } })).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/v1/system/maintenance/preview', headers: { authorization: 'Bearer ro-tok' } })).statusCode, 401)

  // Admin token accepted
  const statusRes = await app.inject({ url: '/api/v1/system/status', headers: { authorization: 'Bearer admin-tok' } })
  assert.equal(statusRes.statusCode, 200)
  const body = statusRes.json()
  assert.equal(body.rooms.configured, 2)
  assert.equal(body.rooms.listening, 1)
  assert.equal(body.database.pool.max, 8)
  assert.equal(body.spool.depth, 3)

  const previewRes = await app.inject({ url: '/api/v1/system/maintenance/preview', headers: { authorization: 'Bearer admin-tok' } })
  assert.equal(previewRes.statusCode, 200)
  assert.deepEqual(previewRes.json(), { dryRun: true, rawDays: 7, hotDays: 90 })
})

test('insertEventBatch strips NUL bytes before Postgres text/jsonb writes', async () => {
  const queries = []
  const fakeClient = {
    async query(sql, params) {
      queries.push({ sql: sql.trim(), params })
      if (sql.includes('INSERT INTO danmu_messages')) {
        return { rows: [{ ingest_id: '00000000-0000-0000-0000-0000000000aa' }] }
      }
      return { rows: [], rowCount: 0 }
    },
    release() {}
  }
  const db = Object.assign(Object.create(Database.prototype), {
    pool: { connect: async () => fakeClient, query: fakeClient.query },
    logger: { info() {}, warn() {}, error() {} },
    partitionCache: new Set(),
    ensureMessagePartition: async () => {}
  })
  const dirty = 'bad\u0000text'
  await db.insertEventBatch([
    {
      type: 'chat',
      ingestId: '00000000-0000-0000-0000-0000000000aa',
      roomId: 'r1',
      sessionId: 's1',
      occurredAt: '2026-12-23T11:00:13.281Z',
      receivedAt: '2026-12-23T11:00:13.281Z',
      timeSource: 'received',
      senderUid: 'u\u00001',
      senderName: 'nick\u0000',
      content: dirty,
      rawPayload: { content: dirty, nested: [{ name: 'x\u0000' }] }
    },
    {
      type: 'gift',
      ingestId: '00000000-0000-0000-0000-0000000000bb',
      roomId: 'r1',
      occurredAt: '2026-12-23T11:00:14.000Z',
      receivedAt: '2026-12-23T11:00:14.000Z',
      rawPayload: { gift: { name: 'g\u0000' } }
    }
  ])
  for (const { params } of queries) {
    for (const value of params || []) {
      const rendered = Array.isArray(value) ? JSON.stringify(value) : String(value)
      assert.ok(!rendered.includes('\u0000'), `NUL leaked into SQL params: ${rendered}`)
    }
  }
  const chatInsert = queries.find(q => q.sql.includes('INSERT INTO danmu_messages'))
  assert.equal(chatInsert.params[9][0], 'badtext')
  assert.equal(chatInsert.params[8][0], 'nick')
  const streamInsert = queries.find(q => q.sql.includes('INSERT INTO stream_events'))
  assert.equal(streamInsert.params[6][0], '{"gift":{"name":"g"}}')
})
