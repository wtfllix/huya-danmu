const fs = require('node:fs/promises')
const path = require('node:path')
const readline = require('node:readline')
const { createReadStream, createWriteStream } = require('node:fs')
const { pipeline } = require('node:stream/promises')
const { sanitizeError } = require('../utils')

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB
const DEFAULT_MAX_MEMORY_EVENTS = 50000
// 单条记录必然失败的 PostgreSQL 数据类错误（如 22021 非法字节序列），需要隔离毒丸而不是整队列重试
const POISON_ERROR_CODES = new Set(['22021', '22P02', '22007', '22003', '22001', '23502', '23514'])
// 大批量全部失败视为系统性数据故障（如表结构/约束不匹配），不得清空队列
const SYSTEMIC_BATCH_MIN = 10

function isPoisonError(error) {
  return POISON_ERROR_CODES.has(String(error?.code ?? ''))
}

async function safeFileSize(filePath) {
  try {
    return (await fs.stat(filePath)).size
  } catch (error) {
    if (error.code === 'ENOENT') return 0
    throw error
  }
}

function eventTimestamp(record) {
  return record?.occurredAt || record?.receivedAt || null
}

function selectFairBatch(queue, batchSize) {
  if (queue.length <= batchSize) return { batch: queue.slice(), indices: queue.map((_, i) => i) }
  const buckets = new Map()
  const roomOrder = []
  for (let i = 0; i < queue.length; i += 1) {
    const key = String(queue[i]?.roomId ?? '__default__')
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = []
      buckets.set(key, bucket)
      roomOrder.push(key)
    }
    bucket.push(i)
  }
  const indices = []
  let round = 0
  while (indices.length < batchSize) {
    let picked = false
    for (const key of roomOrder) {
      const bucket = buckets.get(key)
      if (round < bucket.length) {
        indices.push(bucket[round])
        picked = true
        if (indices.length >= batchSize) break
      }
    }
    if (!picked) break
    round += 1
  }
  indices.sort((a, b) => a - b)
  return { batch: indices.map(i => queue[i]), indices }
}

class DurableSpool {
  constructor({
    directory,
    processBatch,
    batchSize = 200,
    flushMs = 250,
    maxBytes = DEFAULT_MAX_BYTES,
    maxMemoryEvents = DEFAULT_MAX_MEMORY_EVENTS,
    warnDepth = 5000,
    warnAgeMs = 60000,
    compactEvery = 10,
    onBacklogWarn = null,
    logger = console
  }) {
    this.directory = directory
    this.file = path.join(directory, 'pending.ndjson')
    this.overflowFile = path.join(directory, 'overflow.ndjson')
    this.corruptFile = path.join(directory, 'corrupt.ndjson')
    this.processBatch = processBatch
    this.batchSize = batchSize
    this.flushMs = flushMs
    this.maxBytes = maxBytes
    this.maxMemoryEvents = maxMemoryEvents
    this.warnDepth = warnDepth
    this.warnAgeMs = warnAgeMs
    this.compactEvery = Math.max(1, compactEvery)
    this.onBacklogWarn = onBacklogWarn
    this.logger = logger

    this.queue = []
    this.fileBytes = 0
    this.overflowBytes = 0
    this.overflowCount = 0
    this.batchesSinceCompact = 0
    this.dirty = false

    this.started = false
    this.processing = false
    this.replaying = false
    this.writeChain = Promise.resolve()
    this.pendingWrites = 0
    this.retryMs = 1000
    this.nextRetryAt = 0
    this.retryTimer = null
    this.lastWarnAt = 0

    this.metrics = {
      processed: 0,
      failures: 0,
      rejected: 0,
      corruptLines: 0,
      poisoned: 0,
      lastBatchDurationMs: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null
    }
  }

  async start() {
    if (this.started) return
    await fs.mkdir(this.directory, { recursive: true })
    this.queue = []
    this.overflowCount = 0

    const pendingSize = await safeFileSize(this.file)
    if (pendingSize === 0) {
      await fs.writeFile(this.file, '')
      this.fileBytes = 0
    } else {
      await this.#loadPendingFile()
    }

    const overflowSize = await safeFileSize(this.overflowFile)
    if (overflowSize > 0) {
      this.overflowBytes = overflowSize
      this.overflowCount = await this.#countLines(this.overflowFile)
      if (this.queue.length === 0) {
        await this.#promoteOverflow()
      }
    } else {
      this.overflowBytes = 0
      this.overflowCount = 0
    }

    this.started = true
    if (this.depth > 0) this.replaying = true
    this.timer = setInterval(() => this.drain(), this.flushMs)
    this.timer.unref?.()
    if (this.depth > 0) await this.drain({ force: true })
  }

  async #countLines(filePath) {
    let count = 0
    const stream = createReadStream(filePath, { encoding: 'utf8' })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    for await (const line of rl) {
      if (line.length > 0) count += 1
    }
    return count
  }

  async #loadPendingFile() {
    const stream = createReadStream(this.file, { encoding: 'utf8' })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    const extraFile = `${this.overflowFile}.merge.tmp`
    let extra
    let changed = false
    try {
      for await (const line of rl) {
        if (!line) continue
        let record
        try {
          record = JSON.parse(line)
        } catch {
          await this.#quarantine(line)
          changed = true
          continue
        }
        if (this.queue.length < this.maxMemoryEvents) {
          this.queue.push(record)
        } else {
          extra ??= await fs.open(extraFile, 'w')
          await extra.appendFile(line + '\n')
        }
      }
    } finally {
      await extra?.close()
    }
    if (extra) {
      // A lower memory limit after restart must not load the old overflow into RAM.
      if (await safeFileSize(this.overflowFile)) {
        await pipeline(createReadStream(this.overflowFile), createWriteStream(extraFile, { flags: 'a' }))
      }
      await fs.rename(extraFile, this.overflowFile)
    }
    if (changed || extra) await this.#rewritePendingImmediate()
    else this.fileBytes = await safeFileSize(this.file)
  }

  async #quarantine(line) {
    await fs.appendFile(this.corruptFile, line + '\n')
    this.metrics.corruptLines += 1
    this.logger.warn?.({ corruptFile: this.corruptFile }, '已隔离损坏的 spool 行')
  }

  async #quarantineEvent(event, error) {
    const record = {
      quarantinedAt: new Date().toISOString(),
      error: sanitizeError(error),
      event
    }
    await fs.appendFile(this.corruptFile, JSON.stringify(record) + '\n')
    this.metrics.corruptLines += 1
    this.metrics.poisoned += 1
    this.logger.warn?.(
      { ingestId: event?.ingestId, error: sanitizeError(error), corruptFile: this.corruptFile },
      '已隔离无法写入的 spool 事件'
    )
  }

  // 批量写入因数据类错误失败时，逐条重试：能写的写入，必错的隔离，瞬时错误交回退避重试。
  async #isolatePoison(batch, indices) {
    const succeeded = []
    const failed = []
    let transientError = null
    for (let i = 0; i < batch.length; i += 1) {
      const event = batch[i]
      try {
        await this.processBatch([event])
        succeeded.push({ index: indices[i], event })
      } catch (error) {
        if (isPoisonError(error)) {
          failed.push({ index: indices[i], event, error })
        } else {
          transientError = error
          break
        }
      }
    }
    const systemic = !transientError && batch.length >= SYSTEMIC_BATCH_MIN &&
      succeeded.length === 0 && failed.length >= SYSTEMIC_BATCH_MIN
    if (systemic) return { handled: false, error: failed[failed.length - 1].error, processed: 0, poisoned: 0 }

    const quarantined = transientError ? [] : failed
    const removed = succeeded.concat(quarantined)
    if (removed.length) {
      const ordered = [...removed].sort((a, b) => b.index - a.index)
      for (const item of ordered) this.queue.splice(item.index, 1)
      this.dirty = true
      this.batchesSinceCompact += 1
      for (const item of quarantined) await this.#quarantineEvent(item.event, item.error)
      if (this.queue.length === 0 || this.batchesSinceCompact >= this.compactEvery) {
        await this.rewritePending()
      }
    }
    if (transientError) {
      this.metrics.processed += succeeded.length
      return { handled: false, error: transientError, processed: succeeded.length, poisoned: 0 }
    }
    this.metrics.processed += succeeded.length
    this.metrics.lastSuccessAt = new Date().toISOString()
    this.metrics.lastError = null
    this.retryMs = 1000
    this.nextRetryAt = 0
    this.replaying = this.depth > 0
    return { handled: true, processed: succeeded.length, poisoned: quarantined.length }
  }

  async #promoteOverflow() {
    if (this.overflowBytes <= 0 || this.queue.length >= this.maxMemoryEvents) return
    const capacity = this.maxMemoryEvents - this.queue.length
    const promoted = []
    const tmp = `${this.overflowFile}.tmp`
    let remainingBytes = 0
    let remainingCount = 0
    const self = this
    async function *remaining() {
      const input = createReadStream(self.overflowFile, { encoding: 'utf8' })
      const lines = readline.createInterface({ input, crlfDelay: Infinity })
      for await (const line of lines) {
        if (!line) continue
        if (promoted.length < capacity) {
          try {
            promoted.push(JSON.parse(line))
          } catch {
            await self.#quarantine(line)
          }
        } else {
          remainingCount += 1
          remainingBytes += Buffer.byteLength(line) + 1
          yield line + '\n'
        }
      }
    }
    await pipeline(remaining(), createWriteStream(tmp))
    // Publish pending first. A crash between renames may replay the same ingest IDs,
    // but cannot remove the only copy of an uncommitted batch.
    await this.#rewritePendingImmediate(this.queue.concat(promoted))
    await fs.rename(tmp, this.overflowFile)
    this.queue = this.queue.concat(promoted)
    this.overflowBytes = remainingBytes
    this.overflowCount = remainingCount
  }

  async enqueue(event) {
    if (!this.started) throw new Error('持久化缓冲尚未启动')
    if (this.pendingWrites >= this.maxMemoryEvents) {
      this.metrics.rejected += 1
      throw Object.assign(new Error('spool 磁盘写入队列已满'), { code: 'SPOOL_BUSY' })
    }
    const serialized = `${JSON.stringify(event)}\n`
    const lineBytes = Buffer.byteLength(serialized, 'utf8')
    const record = JSON.parse(serialized)
    this.pendingWrites += 1

    this.writeChain = this.writeChain.catch(() => {}).then(async () => {
      if (this.fileBytes + this.overflowBytes + lineBytes > this.maxBytes) {
        throw Object.assign(
          new Error(`本地持久化缓冲已达到容量上限 (${this.maxBytes} bytes)`),
          { code: 'SPOOL_FULL' }
        )
      }
      if (this.queue.length < this.maxMemoryEvents && this.overflowCount === 0) {
        await fs.appendFile(this.file, serialized)
        this.fileBytes += lineBytes
        this.queue.push(record)
      } else {
        await fs.appendFile(this.overflowFile, serialized)
        this.overflowBytes += lineBytes
        this.overflowCount += 1
      }
    })
    try {
      await this.writeChain
    } catch (error) {
      this.metrics.rejected += 1
      this.metrics.lastError = sanitizeError(error)
      this.metrics.lastFailureAt = new Date().toISOString()
      this.logger.error?.({ bytes: this.bytes, maxBytes: this.maxBytes, depth: this.depth }, error.message)
      throw error
    } finally {
      this.pendingWrites -= 1
    }
    this.#checkBacklogWarning()
    if (this.queue.length >= this.batchSize && Date.now() >= this.nextRetryAt) this.drain()
  }

  async #rewritePendingImmediate(records = this.queue) {
    const temporary = `${this.file}.tmp`
    const body = records.length ? `${records.map(item => JSON.stringify(item)).join('\n')}\n` : ''
    await fs.writeFile(temporary, body)
    await fs.rename(temporary, this.file)
    this.fileBytes = Buffer.byteLength(body, 'utf8')
    this.batchesSinceCompact = 0
    this.dirty = false
  }

  async rewritePending() {
    this.writeChain = this.writeChain.catch(() => {}).then(() => this.#rewritePendingImmediate())
    await this.writeChain
  }

  #checkBacklogWarning() {
    const now = Date.now()
    if (now - this.lastWarnAt < 60000) return
    const depth = this.depth
    const oldest = this.oldestEventAt
    const ageMs = oldest ? now - Date.parse(oldest) : 0
    if (depth >= this.warnDepth || (Number.isFinite(ageMs) && ageMs >= this.warnAgeMs)) {
      this.lastWarnAt = now
      const info = { depth, bytes: this.bytes, maxBytes: this.maxBytes, oldestEventAt: oldest, ageMs }
      this.logger.warn?.(info, '本地 spool 积压超过阈值')
      this.onBacklogWarn?.(info)
    }
  }

  async drain({ force = false } = {}) {
    if (!this.started || this.processing) return
    if (!force && this.nextRetryAt > Date.now()) return
    this.processing = true
    const startedAt = Date.now()
    let batch = null
    let indices = null
    try {
      if (!this.queue.length && this.overflowCount) {
        this.writeChain = this.writeChain.catch(() => {}).then(() => this.#promoteOverflow())
        await this.writeChain
      }
      if (!this.queue.length) {
        this.replaying = false
        return
      }
      ;({ batch, indices } = selectFairBatch(this.queue, this.batchSize))
      await this.processBatch(batch)
      this.metrics.processed += batch.length
      this.metrics.lastSuccessAt = new Date().toISOString()
      this.metrics.lastError = null
      // 从后往前移除已提交元素，保持剩余元素相对顺序
      for (let i = indices.length - 1; i >= 0; i -= 1) {
        this.queue.splice(indices[i], 1)
      }
      this.dirty = true
      this.batchesSinceCompact += 1
      if (this.queue.length === 0) {
        await this.rewritePending()
        if (this.overflowCount > 0) {
          this.writeChain = this.writeChain.catch(() => {}).then(() => this.#promoteOverflow())
          await this.writeChain
        }
      } else if (this.batchesSinceCompact >= this.compactEvery) {
        await this.rewritePending()
      }
      this.retryMs = 1000
      this.nextRetryAt = 0
      if (this.depth === 0) this.replaying = false
    } catch (error) {
      if (batch && isPoisonError(error)) {
        const isolated = await this.#isolatePoison(batch, indices)
        if (isolated.handled) {
          this.logger.warn?.(
            { processed: isolated.processed, poisoned: isolated.poisoned, queueDepth: this.depth },
            '已隔离毒丸事件并继续消费'
          )
          return
        }
        if (isolated.processed > 0) this.dirty = true
        error = isolated.error || error
      }
      const safe = sanitizeError(error)
      this.metrics.failures += 1
      this.metrics.lastFailureAt = new Date().toISOString()
      this.metrics.lastError = safe
      this.replaying = true
      this.logger.error?.({ error: safe, queueDepth: this.depth, retryMs: this.retryMs }, '弹幕批量写入失败')
      const retry = this.retryMs
      this.retryMs = Math.min(this.retryMs * 2, 30000)
      this.nextRetryAt = Date.now() + retry
      clearTimeout(this.retryTimer)
      this.retryTimer = setTimeout(() => this.drain({ force: true }), retry)
      this.retryTimer.unref?.()
    } finally {
      this.metrics.lastBatchDurationMs = Date.now() - startedAt
      this.processing = false
      if (this.started && this.nextRetryAt === 0 && (this.queue.length >= this.batchSize || (this.queue.length === 0 && this.overflowCount > 0))) {
        setImmediate(() => this.drain())
      }
    }
  }

  async stop({ drain = true, timeoutMs = 15000 } = {}) {
    clearInterval(this.timer)
    clearTimeout(this.retryTimer)
    const deadline = Date.now() + timeoutMs
    while (this.processing && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (drain && this.depth > 0 && !this.processing) {
      while (this.depth > 0 && Date.now() < deadline) {
        const beforeFailures = this.metrics.failures
        await this.drain({ force: true })
        while (this.processing && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        if (this.metrics.failures > beforeFailures) break
      }
    }
    if (this.dirty) {
      await this.rewritePending().catch(error => {
        this.logger.error?.({ error: sanitizeError(error) }, '停止时重写 pending.ndjson 失败')
      })
    }
    await this.writeChain.catch(() => {})
    clearTimeout(this.retryTimer)
    this.started = false
    this.replaying = false
  }

  get depth() {
    return this.queue.length + this.overflowCount
  }

  get bytes() {
    return this.fileBytes + this.overflowBytes
  }

  get oldestEventAt() {
    let oldest = null
    let oldestMs = Number.POSITIVE_INFINITY
    for (const item of this.queue) {
      const ts = eventTimestamp(item)
      if (!ts) continue
      const ms = Date.parse(ts)
      if (Number.isFinite(ms) && ms < oldestMs) {
        oldestMs = ms
        oldest = ts
      }
    }
    return oldest
  }

  getStatus() {
    return {
      depth: this.depth,
      pendingWrites: this.pendingWrites,
      queuedInMemory: this.queue.length,
      overflowCount: this.overflowCount,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      oldestEventAt: this.oldestEventAt,
      replaying: this.replaying,
      processing: this.processing,
      retryMs: this.retryMs,
      nextRetryAt: this.nextRetryAt ? new Date(this.nextRetryAt).toISOString() : null,
      metrics: { ...this.metrics }
    }
  }
}

module.exports = { DurableSpool, selectFairBatch }
