// Isolated native PostgreSQL test. Never use a caller-supplied database URL.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { Client } = require('pg')
const { Database } = require('../src/db')
const { DurableSpool } = require('../src/services/durable-spool')
const { buildApp } = require('../src/app')

const logger = { warn() {}, error() {}, info() {} }
const message = (room, time = Date.now()) => ({
  ingestId: randomUUID(), roomId: room.id, sessionId: room.sessionId,
  type: 'chat', senderUid: '123', senderName: 'fixture', content: 'same',
  timeSource: 'received', occurredAt: new Date(time).toISOString(),
  receivedAt: new Date(time).toISOString(), rawPayload: { fixture: true }
})

async function retention(db, room) {
  const day = 86400000
  const boundary = Date.parse('2024-02-29T12:00:00Z')
  const now = new Date(boundary + 90 * day)
  const raw = now.getTime() - 7 * day
  await db.query(`CREATE TABLE danmu_messages_2023_12 PARTITION OF danmu_messages
    FOR VALUES FROM ('2023-12-01T00:00:00Z') TO ('2024-01-01T00:00:00Z')`)
  const times = [Date.parse('2023-12-31T16:00:00Z'), boundary - day, boundary - 1, boundary, raw - 1, raw]
  await db.insertEventBatch(times.map(time => message(room, time)))
  await db.query('ALTER TABLE danmu_messages_2024_02_29 RENAME TO danmu_messages_2020_01_01')
  await assert.rejects(db.runMaintenance(7, 90, { now }), /分区名称与实际范围不符/)
  await db.query('ALTER TABLE danmu_messages_2020_01_01 RENAME TO danmu_messages_2024_02_29')
  const preview = await db.runMaintenance(7, 90, { now, dryRun: true })
  assert.equal(preview.pruned.plannedDropPartitions.length, 2)
  assert.equal(preview.estimatedRawPayloadsToClear, 2)
  assert.equal((await db.listMessages({ roomId: room.id, limit: 10 })).length, times.length)
  const result = await db.runMaintenance(7, 90, { now })
  assert.equal(result.clearedPayloads, 2)
  assert.equal(result.pruned.deleted.danmuMessages, 1)
  const { rows } = await db.query('SELECT occurred_at,raw_payload FROM danmu_messages ORDER BY occurred_at')
  assert.deepEqual(rows.map(r => +r.occurred_at), [boundary, raw - 1, raw])
  assert.deepEqual(rows.map(r => !!r.raw_payload), [false, false, true])
  assert.deepEqual((await db.runMaintenance(7, 90, { now })).pruned.droppedPartitions, [])
}

async function load(db, rooms, spool, rate, seconds) {
  const started = performance.now()
  const cpu = process.cpuUsage()
  const latencies = []
  let maxDepth = 0
  let maxConnections = 0
  let peakRss = 0
  let next = 0
  for (let tick = 0; tick < seconds * 10; tick++) {
    const writes = Array.from({ length: rate / 10 }, () => spool.enqueue(message(rooms[next++ % rooms.length])))
    if (tick % 10 === 0) {
      const roomId = rooms[(tick / 10) % rooms.length].id
      const begin = performance.now()
      writes.push(Promise.all([
        db.listMessages({ roomId, limit: 50 }),
        db.auditFrequency({ roomId, start: new Date(Date.now() - 30000), end: new Date(), threshold: 2, limit: 50 })
      ]).then(([history, ranking]) => {
        assert.ok(history.every(row => row.room_id === roomId))
        assert.ok(ranking)
        latencies.push(performance.now() - begin)
      }))
    }
    await Promise.all(writes)
    maxDepth = Math.max(maxDepth, spool.depth)
    maxConnections = Math.max(maxConnections, db.poolStats().total)
    peakRss = Math.max(peakRss, process.memoryUsage.rss())
    await wait(Math.max(0, started + (tick + 1) * 100 - performance.now()))
  }
  await spool.stop()
  const elapsed = performance.now() - started
  const usage = process.cpuUsage(cpu)
  assert.equal(spool.depth, 0)
  assert.equal(spool.metrics.processed, next)
  assert.equal(spool.metrics.failures, 0)
  latencies.sort((a, b) => a - b)
  console.log({ rate, seconds, processed: next, failures: spool.metrics.failures,
    actualRate: +(next * 1000 / elapsed).toFixed(1), maxDepth, finalDepth: spool.depth,
    nodeCpuPercent: +((usage.user + usage.system) / elapsed / 10).toFixed(2),
    nodePeakMiB: Math.round(peakRss / 1048576), maxConnections,
    readPairP95Ms: +latencies[Math.ceil(latencies.length * 0.95) - 1].toFixed(2) })
  return next
}

async function main() {
  const bin = process.env.PG_BIN
  assert.ok(bin && path.isAbsolute(bin), 'Set PG_BIN to the PostgreSQL bin directory')
  for (const key of Object.keys(process.env)) if (key.startsWith('PG')) delete process.env[key]
  const root = fs.mkdtempSync('/tmp/huya-pg-')
  const data = path.join(root, 'cluster')
  const run = (tool, ...args) => execFileSync(path.join(bin, tool), args, { cwd: root, encoding: 'utf8' })
  const ctl = (...args) => run('pg_ctl', '-D', data, '-w', ...args)
  const start = () => ctl('start', '-l', path.join(root, 'pg.log'), '-o',
    `-k ${root} -c listen_addresses='' -c max_connections=30 -c shared_buffers=128MB -c jit=off`)
  const stop = () => ctl('stop', '-m', 'fast')
  const admin = new Client({ host: root, user: 'fixture', database: 'postgres' })
  const db = new Database({ connectionString: 'postgres://collector@localhost/synthetic?host=' + encodeURIComponent(root), logger })
  const makeSpool = () => new DurableSpool({ directory: path.join(root, 'queue'), batchSize: 200,
    flushMs: 250, logger, processBatch: events => db.insertEventBatch(events) })
  const app = buildApp({ database: db, config: { logLevel: 'silent' }, spool: { depth: 0 } })
  try {
    run('initdb', '-D', data, '-U', 'fixture', '-A', 'trust', '--no-locale', '-E', 'UTF8')
    start()
    await admin.connect()
    await admin.query('CREATE ROLE collector LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE')
    await admin.query('CREATE DATABASE synthetic OWNER collector')
    await admin.end()
    assert.equal((await db.query("SELECT current_setting('is_superuser') AS su")).rows[0].su, 'off')
    await Promise.all([db.migrate(), db.migrate()])
    await db.migrate()
    const historyRoom = await db.createRoom({ externalRoomId: 'history' })
    await retention(db, historyRoom)
    const rooms = []
    for (let i = 0; i < 6; i++) {
      const room = await db.createRoom({ externalRoomId: String(1000 + i) })
      room.sessionId = (await db.startSession(room.id)).id
      rooms.push(room)
    }
    const batch = rooms.map(room => message(room))
    await db.insertEventBatch(batch)
    stop()
    assert.equal((await app.inject('/health/ready')).statusCode, 503)
    assert.equal((await app.inject('/health/live')).statusCode, 200)
    const offline = makeSpool()
    await offline.start()
    for (const event of [...batch, ...rooms.map(room => message(room))]) await offline.enqueue(event)
    await offline.stop()
    assert.equal(offline.depth, 12)
    start()
    assert.equal((await app.inject('/health/ready')).statusCode, 200)
    const replay = makeSpool()
    await replay.start()
    await replay.stop()
    assert.equal(replay.depth, 0)
    console.log('Migrations, retention, outage, restart and replay OK')
    let expected = 12
    for (const [rate, duration] of [[60, 30], [300, 10]]) {
      const spool = makeSpool()
      await spool.start()
      expected += await load(db, rooms, spool, rate, duration)
    }
    for (const room of rooms) {
      const { rows } = await db.query(`SELECT count(*) AS n, count(DISTINCT ingest_id) AS ids,
        bool_and(session_id=$2) AS valid FROM danmu_messages WHERE room_id=$1`, [room.id, room.sessionId])
      assert.equal(Number(rows[0].n), expected / 6)
      assert.equal(rows[0].n, rows[0].ids)
      assert.equal(rows[0].valid, true)
      const stats = await db.query('SELECT sum(message_count) AS n FROM danmu_daily_stats WHERE room_id=$1', [room.id])
      assert.equal(Number(stats.rows[0].n), expected / 6)
    }
    console.log({ verified: expected, rooms: rooms.length, duplicates: 0, missing: 0 })
  } finally {
    await app.close()
    await admin.end().catch(() => {})
    await db.close()
    if (fs.existsSync(path.join(data, 'postmaster.pid'))) stop()
    fs.rmSync(root, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
