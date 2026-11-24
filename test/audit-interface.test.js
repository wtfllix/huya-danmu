const test = require('node:test')
const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')
const { Writable } = require('node:stream')
const { buildApp } = require('../src/app')

const ROOM = '11111111-1111-1111-1111-111111111111'
const OTHER_ROOM = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const HISTORY = `/api/v1/rooms/${ROOM}/messages`
const FREQUENCY = '/api/v1/analytics/audit-frequency'
const URL = `${FREQUENCY}?room_id=${ROOM}`
const EMPTY = { total_messages: 0, users_truncated: false, contents_truncated: false,
  high_frequency_users: [], high_frequency_contents: [] }

function fixture(t, overrides = {}, loggerOptions) {
  const calls = []
  const database = {
    ready: true,
    listRooms: async () => [],
    listMessages: async () => [],
    listArchiveRuns: async () => [],
    finalizeDailyTop: async date => { calls.push(date) },
    auditFrequency: async params => { calls.push(params); return EMPTY }
  }
  const config = { env: 'production', logLevel: 'silent', apiToken: 'admin-test', readonlyApiToken: 'read-test', ...overrides }
  const app = buildApp({ config, database, loggerOptions, archives: { archiveDue: async () => ['done'] } })
  t.after(() => app.close())
  const request = (url, token = 'read-test', options = {}) => app.inject({
    url, headers: token ? { authorization: `Bearer ${token}` } : {}, ...options
  })
  return { request, database, calls }
}

test('audit credentials are restricted by method and resolved route, and existing admin calls work', async t => {
  const { request, calls } = fixture(t)
  for (const url of [HISTORY, URL]) {
    for (const token of [null, 'wrong']) assert.equal((await request(url, token)).statusCode, 401)
    for (const token of ['read-test', 'admin-test']) assert.equal((await request(url, token)).statusCode, 200)
    assert.equal((await request(url, 'read-test', { method: 'HEAD' })).statusCode, 401)
    assert.equal((await request(url, null, { headers: { authorization: 'read-test' } })).statusCode, 401)
  }
  for (const [method, url] of [
    ['GET', '/api/v1/rooms'], ['GET', HISTORY + '.csv'], ['GET', HISTORY.replace('messages', 'events')],
    ['GET', '/api/v1/system/storage'], ['GET', '/api/v1/system/archives'],
    ['GET', '/api/v1/analytics/realtime-top-messages'], ['POST', '/api/v1/rooms'],
    ['PATCH', `/api/v1/rooms/${ROOM}`], ['DELETE', `/api/v1/rooms/${ROOM}`],
    ['POST', '/api/v1/analytics/rebuild'], ['POST', '/api/v1/system/archives/run']
  ]) {
    assert.equal((await request(url, 'read-test', { method })).statusCode, 401, `${method} ${url}`)
  }
  assert.equal((await request('/api/v1/rooms', null, { headers: { authorization: 'admin-test' } })).statusCode, 200)
  assert.equal((await request('/api/v1/analytics/rebuild', 'admin-test',
    { method: 'POST', payload: { date: '2026-11-24' } })).statusCode, 200)
  assert.equal(calls.at(-1), '2026-11-24')
  assert.deepEqual((await request('/api/v1/system/archives/run', 'admin-test', { method: 'POST' })).json(), { results: ['done'] })
})

test('audit logs keep route and status without request query, bearer token or database detail', async t => {
  const records = []
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      records.push(JSON.parse(chunk.toString()))
      callback()
    }
  })
  const { request, database } = fixture(t, {}, { level: 'info', stream })
  const phrase = 'audit-private-keyword-fixture'
  const uid = '9223372036854775807'
  const detail = 'audit-private-database-detail-fixture'

  assert.equal((await request(`${HISTORY}?keyword=${phrase}&sender_uid=${uid}`)).statusCode, 200)
  assert.equal((await request(`${HISTORY}?keyword=${phrase}`, null)).statusCode, 401)
  database.listMessages = async () => { throw new Error(detail) }
  assert.equal((await request(`${HISTORY}?keyword=${phrase}`)).statusCode, 500)
  database.auditFrequency = async () => { throw new Error(detail) }
  assert.equal((await request(URL)).statusCode, 503)
  assert.equal((await request('/api/v1/rooms?probe=non-audit-log', 'admin-test')).statusCode, 200)

  const loggedUrls = records.filter(record => record.req).map(record => record.req.url)
  assert.deepEqual(loggedUrls, [
    '/api/v1/rooms/:id/messages', '/api/v1/rooms/:id/messages', '/api/v1/rooms/:id/messages',
    FREQUENCY, '/api/v1/rooms?probe=non-audit-log'
  ])
  assert.deepEqual(records.filter(record => record.level === 50).map(record => record.statusCode), [500, 503])
  const logs = JSON.stringify(records)
  for (const privateValue of [phrase, uid, detail, ROOM, 'Bearer', 'read-test', 'admin-test']) {
    assert.equal(logs.includes(privateValue), false)
  }
})

test('empty tokens fail closed in production and audit never allows anonymous access', async t => {
  const empty = fixture(t, { apiToken: ' ', readonlyApiToken: '' })
  for (const url of [HISTORY, URL, '/api/v1/rooms', '/api/v1/system/archives']) {
    assert.equal((await empty.request(url, null)).statusCode, 401)
    assert.equal((await empty.request(url, null, { headers: { authorization: 'Bearer ' } })).statusCode, 401)
  }
  assert.equal((await empty.request('/api/v1/analytics/rebuild', null, { method: 'POST' })).statusCode, 401)
  assert.equal((await empty.request('/health/live', null)).statusCode, 200)

  const readOnly = fixture(t, { apiToken: '' })
  assert.equal((await readOnly.request(HISTORY)).statusCode, 200)
  assert.equal((await readOnly.request('/api/v1/rooms', null)).statusCode, 401)
  const adminOnly = fixture(t, { readonlyApiToken: '' })
  assert.equal((await adminOnly.request(URL)).statusCode, 401)
  assert.equal((await adminOnly.request(URL, 'admin-test')).statusCode, 200)
  const dev = fixture(t, { env: 'development', apiToken: '', readonlyApiToken: '' })
  assert.equal((await dev.request(HISTORY, null)).statusCode, 401)
  assert.equal((await dev.request(URL, null)).statusCode, 401)
  assert.equal((await dev.request('/api/v1/rooms', null)).statusCode, 200)
  assert.throws(() => buildApp({ config: { apiToken: 'same', readonlyApiToken: ' same ' } }), /必须不同/)
})

test('frequency validates parameters and returns 404 and 503 distinctly from an empty window', async t => {
  const { request, database, calls } = fixture(t)
  for (const url of [FREQUENCY, FREQUENCY + '?room_id=30001', ...[
    'window=1m', 'window=', 'threshold=1', 'threshold=1001', 'threshold=2.5', 'threshold=2x', 'threshold=2&threshold=3',
    'limit=0', 'limit=101', 'limit=2.1', 'at=2026-11-24', 'room_id=' + OTHER_ROOM
  ].map(extra => URL + '&' + extra)]) assert.equal((await request(url)).statusCode, 400, url)
  assert.equal(calls.length, 0)
  database.auditFrequency = async () => null
  assert.equal((await request(URL)).statusCode, 404)
  database.ready = false
  assert.equal((await request(URL)).json().code, 'DATA_SOURCE_UNAVAILABLE')
  database.ready = true
  database.auditFrequency = async () => { throw new Error('statement timeout') }
  const failed = await request(URL)
  assert.equal(failed.statusCode, 503)
  assert.equal(failed.json().code, 'ANALYTICS_QUERY_FAILED')
  database.auditFrequency = async params => { calls.push(params); return EMPTY }
  const response = await request(URL + '&threshold=1000&limit=100')
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(response.json().high_frequency_users, [])
  assert.deepEqual(response.json().high_frequency_contents, [])
  assert.equal(calls[0].limit, 100)
})

test('frequency cache preserves original times, coalesces concurrent requests and isolates query keys', async t => {
  let now = Date.parse('2026-11-24T10:00:10.000Z')
  let elapsed = 0
  t.mock.method(Date, 'now', () => now)
  let secondStarted
  t.mock.method(performance, 'now', () => {
    secondStarted?.()
    return elapsed
  })
  const { request, database, calls } = fixture(t)
  let finish
  let started
  const queryStarted = new Promise(resolve => { started = resolve })
  const pending = new Promise(resolve => { finish = resolve })
  database.auditFrequency = async params => { calls.push(params); started(); return pending }

  const first = request(URL)
  await queryStarted
  now += 100
  const secondEnteredService = new Promise(resolve => { secondStarted = resolve })
  const second = request(URL)
  await secondEnteredService
  assert.equal(calls.length, 1)
  now += 25
  finish(EMPTY)
  const original = (await first).json()
  assert.equal(original.window_start, '2026-11-24T10:00:00.000Z')
  assert.equal(original.window_end, '2026-11-24T10:00:10.000Z')
  assert.equal(original.generated_at, '2026-11-24T10:00:10.125Z')
  assert.deepEqual((await second).json(), original)
  assert.equal(calls.length, 1)

  elapsed = 749
  now += 624
  assert.deepEqual((await request(URL)).json(), original)
  for (const url of [URL.replace(ROOM, OTHER_ROOM), URL + '&limit=1', URL + '&threshold=2', URL + '&window=30s']) {
    assert.equal((await request(url)).statusCode, 200)
  }
  assert.equal(calls.length, 5)
  assert.equal(calls[1].roomId, OTHER_ROOM)
  assert.equal(calls[2].limit, 1)
  assert.equal(calls[3].threshold, 2)
  assert.equal(calls[4].end - calls[4].start, 30000)
  elapsed = 750
  now += 1
  const refreshed = (await request(URL)).json()
  assert.equal(refreshed.window_end, '2026-11-24T10:00:10.750Z')
  assert.equal(calls.length, 6)
})

test('frequency enforces concurrency and per-IP request quotas with Retry-After', async t => {
  const { request, database } = fixture(t)
  let finish
  let started
  let active = 0
  const allStarted = new Promise(resolve => { started = resolve })
  const pending = new Promise(resolve => { finish = resolve })
  database.auditFrequency = async () => {
    if (++active === 3) started()
    return pending
  }
  const firstRequests = [request(URL), request(URL + '&window=30s'), request(URL + '&threshold=2')]
  await allStarted
  const busy = await request(URL + '&limit=1')
  assert.equal(busy.statusCode, 429)
  assert.equal(busy.json().code, 'ANALYTICS_BUSY')
  assert.equal(busy.headers['retry-after'], '2')
  finish(EMPTY)
  assert.ok((await Promise.all(firstRequests)).every(response => response.statusCode === 200))

  const nextMinute = Date.now() + 60_000
  t.mock.method(Date, 'now', () => nextMinute)
  for (let n = 0; n < 360; n++) assert.equal((await request(URL)).statusCode, 200)
  const limited = await request(URL)
  assert.equal(limited.statusCode, 429)
  assert.equal(limited.json().code, 'RATE_LIMITED')
  assert.equal(limited.headers['retry-after'], '60')
  assert.equal((await request(URL, 'read-test', { remoteAddress: '192.0.2.42' })).statusCode, 200)
})
