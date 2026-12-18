const test = require('node:test')
const assert = require('node:assert/strict')
const { buildApp } = require('../src/app')
const room = '12345678-1234-4234-8234-123456789012'
const other = '12345678-1234-4234-8234-123456789013'
const site = 's'.repeat(64)
const audit = 'r'.repeat(64)
const config = {
  env: 'production', logLevel: 'silent', siteRoomId: room, siteApiToken: site,
  apiToken: 'a'.repeat(64), readonlyApiToken: audit
}
const deps = {
  config,
  database: {
    ready: true,
    getRoom: async id => ({ id, external_room_id: '116864', last_error: 'hidden', metadata: { title: 'test', secret: 'hidden' } }),
    listRooms: async () => [{ id: room }, { id: other }],
    listSessions: async () => [], listMessages: async () => [],
    messageCounts: async () => [], topMessages: async () => [], realtimeTopMessages: async () => [],
    sessionTopMessages: async () => null
  }
}
const headers = { authorization: 'Bearer ' + site }

test('site credentials must be independent and scoped', () => {
  for (const change of [{ siteRoomId: '' }, { siteApiToken: '' }, { siteApiToken: audit },
    { siteApiToken: config.apiToken }, { siteApiToken: 'short' }, { siteRoomId: '116864' }]) {
    assert.throws(() => buildApp({ ...deps, config: { ...config, ...change } }), /主站/)
  }
})

test('site scope restricts discovery, room paths and all analytics', async t => {
  const app = buildApp(deps)
  t.after(() => app.close())
  const get = url => app.inject({ url: '/api/v1/' + url, headers })
  const rooms = await get('rooms')
  assert.deepEqual(rooms.json(), [{ id: room, external_room_id: '116864', metadata: { title: 'test' } }])
  for (const path of ['sessions', 'messages?limit=30', 'live-status']) {
    assert.equal((await get('rooms/' + room + '/' + path)).statusCode, 200, path)
  }
  for (const path of ['sessions', 'messages?limit=30', 'live-status', 'events']) {
    assert.equal((await get('rooms/' + other + '/' + path)).statusCode, 401)
  }
  for (const path of ['messages', 'messages?limit=30&keyword=x', 'messages.csv']) {
    assert.equal((await get('rooms/' + room + '/' + path)).statusCode, 401)
  }
  for (const path of ['message-counts','top-messages','window-top-messages','realtime-top-messages','session-top-messages']) {
    const prefix = 'analytics/' + path + '?room_id='
    assert.equal((await get(prefix + other)).statusCode, 401)
    assert.equal((await get(prefix + room + '&room_id=' + other)).statusCode, 401)
    assert.notEqual((await get(prefix + room)).statusCode, 401)
  }
  for (const path of ['system/status','system/storage', 'analytics/audit-frequency?room_id=' + room]) {
    assert.equal((await get(path)).statusCode, 401)
  }
  for (const method of ['POST','DELETE','PATCH']) {
    assert.equal((await app.inject({ method, url: '/api/v1/rooms' + (method === 'POST' ? '' : '/' + room), headers })).statusCode, 401)
  }
  const list = token => app.inject({ url: '/api/v1/rooms', headers: { authorization: 'Bearer ' + token } })
  assert.equal((await list(audit)).statusCode, 401)
  assert.equal((await list(config.apiToken)).json().length, 2)
})

test('site SSE accepts a reconnect only for the assigned room', async t => {
  const app = buildApp(deps)
  t.after(() => app.close())
  const res = await app.inject({ url: '/api/v1/rooms/' + room + '/events', payloadAsStream: true,
    headers: { ...headers, 'last-event-id': 'expired' } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'text/event-stream')
  const stream = res.stream()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(String(stream.read()), /event: reset/)
  res.raw.res.emit('close')
})
