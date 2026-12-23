const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { DurableSpool, selectFairBatch } = require('../src/services/durable-spool')

test('selectFairBatch round-robins across rooms to prevent starvation', () => {
  const queue = [
    ...Array.from({ length: 10 }, (_, i) => ({ roomId: 'burst', id: `b${i}` })),
    { roomId: 'quiet-1', id: 'q1' },
    { roomId: 'quiet-2', id: 'q2' }
  ]
  const { batch } = selectFairBatch(queue, 4)
  const rooms = new Set(batch.map(x => x.roomId))
  assert.ok(rooms.has('burst'))
  assert.ok(rooms.has('quiet-1'))
  assert.ok(rooms.has('quiet-2'))
})

test('spool enforces maxBytes limit and rejects instead of silently dropping', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-spool-cap-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const spool = new DurableSpool({
    directory: dir,
    batchSize: 100,
    flushMs: 60000,
    maxBytes: 1200,
    processBatch: async () => { throw new Error('db down') },
    logger: { info() {}, warn() {}, error() {} }
  })
  await spool.start()
  const payload = { ingestId: '1', roomId: 'r1', content: 'x'.repeat(500) }
  await spool.enqueue({ ...payload, ingestId: '1' })
  await spool.enqueue({ ...payload, ingestId: '2' })
  await assert.rejects(() => spool.enqueue({ ...payload, ingestId: '3' }), err => err.code === 'SPOOL_FULL')
  assert.equal(spool.metrics.rejected, 1)
  assert.equal(spool.depth, 2)
  await spool.stop({ drain: false })
})

test('spool spills to overflow.ndjson when exceeding maxMemoryEvents and recovers all', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-spool-ovf-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let fail = true
  const seen = []
  const spool = new DurableSpool({
    directory: dir,
    batchSize: 5,
    flushMs: 60000,
    maxMemoryEvents: 6,
    processBatch: async batch => {
      if (fail) throw new Error('offline')
      seen.push(...batch.map(e => e.ingestId))
    },
    logger: { info() {}, warn() {}, error() {} }
  })
  await spool.start()
  for (let i = 0; i < 15; i += 1) {
    await spool.enqueue({ ingestId: `id-${i}`, roomId: `r${i % 3}`, occurredAt: '2026-12-01T00:00:00.000Z' })
  }
  assert.equal(spool.queue.length, 6)
  assert.equal(spool.overflowCount, 9)
  assert.equal(spool.depth, 15)
  await spool.stop({ drain: false })

  // Restart with DB recovered
  fail = false
  const recovered = new DurableSpool({
    directory: dir,
    batchSize: 5,
    flushMs: 60000,
    maxMemoryEvents: 6,
    processBatch: async batch => { seen.push(...batch.map(e => e.ingestId)) },
    logger: { info() {}, warn() {}, error() {} }
  })
  await recovered.start()
  while (recovered.depth > 0) await recovered.drain({ force: true })
  assert.equal(new Set(seen).size, 15)
  assert.equal(recovered.depth, 0)
  assert.equal(recovered.overflowCount, 0)
  assert.equal(await fs.readFile(path.join(dir, 'pending.ndjson'), 'utf8'), '')
  await recovered.stop()
})

test('spool quarantines corrupt lines on start without losing valid events', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-spool-corrupt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(
    path.join(dir, 'pending.ndjson'),
    '{"ingestId":"ok-1","roomId":"r1"}\n{broken json\n{"ingestId":"ok-2","roomId":"r1"}\n'
  )
  const processed = []
  const spool = new DurableSpool({
    directory: dir,
    batchSize: 10,
    flushMs: 60000,
    processBatch: async batch => processed.push(...batch),
    logger: { info() {}, warn() {}, error() {} }
  })
  await spool.start()
  assert.equal(spool.metrics.corruptLines, 1)
  assert.deepEqual(processed.map(e => e.ingestId), ['ok-1', 'ok-2'])
  const corrupt = await fs.readFile(path.join(dir, 'corrupt.ndjson'), 'utf8')
  assert.ok(corrupt.includes('{broken json'))
  await spool.stop()
})

test('spool respects backoff nextRetryAt during periodic drains', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-spool-backoff-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let calls = 0
  const spool = new DurableSpool({
    directory: dir,
    batchSize: 10,
    flushMs: 50,
    processBatch: async () => {
      calls += 1
      throw new Error('temporary failure')
    },
    logger: { info() {}, warn() {}, error() {} }
  })
  await spool.start()
  await spool.enqueue({ ingestId: '1', roomId: 'r1' })
  await spool.drain({ force: true })
  assert.equal(calls, 1)
  // Immediate non-forced drain should be skipped due to backoff
  await spool.drain()
  assert.equal(calls, 1)
  const status = spool.getStatus()
  assert.equal(status.replaying, true)
  assert.ok(status.nextRetryAt !== null)
  await spool.stop({ drain: false })
})

test('failed pending rename keeps overflow recoverable across restart', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-promote-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const seen = []
  const options = {
    directory: dir, batchSize: 10, maxMemoryEvents: 2, flushMs: 60000,
    logger: { warn() {}, error() {} },
    processBatch: async batch => seen.push(...batch.map(event => event.ingestId))
  }
  const pendingTemp = path.join(dir, 'pending.ndjson.tmp')
  const overflow = path.join(dir, 'overflow.ndjson')
  const rows = [1, 2, 3].map(ingestId => JSON.stringify({ ingestId })).join('\n') + '\n'
  await fs.writeFile(overflow, rows)
  await fs.mkdir(pendingTemp)
  await assert.rejects(new DurableSpool(options).start(), { code: 'EISDIR' })
  assert.equal(await fs.readFile(overflow, 'utf8'), rows)
  await fs.rmdir(pendingTemp)
  const spool = new DurableSpool(options)
  await spool.start()
  await spool.stop()
  assert.deepEqual(seen, [1, 2, 3])
})

test('bounds outstanding appends while the writer is blocked', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-busy-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const spool = new DurableSpool({ directory, maxMemoryEvents: 1, processBatch: async () => {} })
  await spool.start()
  const gate = Promise.withResolvers()
  spool.writeChain = gate.promise
  const first = spool.enqueue({ ingestId: '1' })
  await assert.rejects(spool.enqueue({ ingestId: '2' }), { code: 'SPOOL_BUSY' })
  gate.resolve()
  await first
  await spool.stop()
  assert.equal(spool.metrics.rejected, 1)
  assert.equal(spool.metrics.processed, 1)
})

test('spool isolates poison data-error event and keeps draining the rest', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-spool-poison-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const processed = []
  const poisonError = Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), { code: '22021' })
  const spool = new DurableSpool({
    directory: dir,
    batchSize: 10,
    flushMs: 60000,
    processBatch: async batch => {
      if (batch.some(item => item.ingestId === 'poison')) throw poisonError
      processed.push(...batch.map(item => item.ingestId))
    },
    logger: { info() {}, warn() {}, error() {} }
  })
  await spool.start()
  await spool.enqueue({ ingestId: 'ok-1', roomId: 'r1' })
  await spool.enqueue({ ingestId: 'poison', roomId: 'r1' })
  await spool.enqueue({ ingestId: 'ok-2', roomId: 'r1' })
  await spool.drain({ force: true })
  await spool.drain({ force: true })
  assert.deepEqual(processed, ['ok-1', 'ok-2'])
  assert.equal(spool.depth, 0)
  assert.equal(spool.metrics.poisoned, 1)
  assert.equal(spool.retryMs, 1000)
  const corrupt = await fs.readFile(path.join(dir, 'corrupt.ndjson'), 'utf8')
  assert.ok(corrupt.includes('"ingestId":"poison"'))
  assert.ok(corrupt.includes('22021'))
  assert.equal(await fs.readFile(path.join(dir, 'pending.ndjson'), 'utf8'), '')
  await spool.stop()
})

test('spool does not clear queue when a large batch fails data errors systemically', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-spool-systemic-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let calls = 0
  const spool = new DurableSpool({
    directory: dir,
    batchSize: 20,
    flushMs: 60000,
    processBatch: async () => {
      calls += 1
      throw Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), { code: '22021' })
    },
    logger: { info() {}, warn() {}, error() {} }
  })
  await spool.start()
  for (let i = 0; i < 12; i += 1) {
    await spool.enqueue({ ingestId: `id-${i}`, roomId: 'r1' })
  }
  await spool.drain({ force: true })
  assert.equal(spool.depth, 12)
  assert.equal(spool.metrics.poisoned, 0)
  assert.equal(spool.metrics.failures, 1)
  await assert.rejects(() => fs.access(path.join(dir, 'corrupt.ndjson')))
  await spool.stop({ drain: false })
})
