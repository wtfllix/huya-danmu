const test = require('node:test')
const assert = require('node:assert/strict')
const { startupPhase } = require('../src/server')

test('startup phase logs successful stages without exposing configuration', async () => {
  const messages = []
  const logger = {
    info(message) { messages.push(['info', message]) },
    error(details, message) { messages.push(['error', details, message]) }
  }
  const result = await startupPhase('database connected', async () => 7, logger)
  assert.equal(result, 7)
  assert.deepEqual(messages, [['info', 'database connected']])
})

test('startup phase identifies the failed stage and rethrows', async () => {
  const messages = []
  const failure = new Error('connection refused')
  const logger = {
    info(message) { messages.push(['info', message]) },
    error(details, message) { messages.push(['error', details, message]) }
  }
  await assert.rejects(
    startupPhase('migrations applied', async () => { throw failure }, logger),
    failure
  )
  assert.equal(messages[0][0], 'error')
  assert.equal(messages[0][1].phase, 'migrations applied')
  assert.equal(messages[0][1].error.message, 'connection refused')
  assert.equal(messages[0][2], 'startup failed: migrations applied')
})

test('startup phase redacts sensitive credentials in failure logs', async () => {
  const messages = []
  const logger = {
    info() {},
    error(details, message) { messages.push({ details, message }) }
  }
  const secretErr = new Error('connect failed for postgres://huya:s3cr3tPass@10.0.0.14:5432/huya_danmu')
  await assert.rejects(startupPhase('database connected', async () => { throw secretErr }, logger))
  assert.equal(messages.length, 1)
  assert.ok(!messages[0].details.error.message.includes('s3cr3tPass'))
  assert.ok(messages[0].details.error.message.includes('[REDACTED]'))
})
