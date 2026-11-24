const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { Database } = require('../src/db')
const { AUDIT_FREQUENCY_SQL, auditFrequency } = require('../src/db/audit-frequency')
const { buildApp } = require('../src/app')

const PGLITE = process.env.AUDIT_TEST_PGLITE
const ROOM = '11111111-1111-1111-1111-111111111111'
const OTHER = '22222222-2222-2222-2222-222222222222'
const LARGE_UID = '9223372036854775807'
const CLOSE_UID = '9223372036854775806'
const TIME = '2026-11-24T00:00:10.000Z'

async function fixture(t) {
  const { PGlite } = require(PGLITE)
  const pg = new PGlite()
  t.after(() => pg.close())
  await pg.exec(await fs.readFile(path.join(__dirname, '../migrations/001_init.sql'), 'utf8'))
  await pg.exec("SET TIME ZONE 'Asia/Shanghai'")
  const query = (sql, values) => pg.query(sql, values)
  const database = Object.assign(Object.create(Database.prototype), {
    ready: true, partitionCache: new Set(),
    pool: { query, connect: async () => ({ query, release() {} }) }
  })
  await pg.query("INSERT INTO rooms(id, external_room_id) VALUES ($1, 'test'), ($2, 'other')", [ROOM, OTHER])
  const add = (at, uid, content, id = null, room = ROOM) => pg.query(`
    INSERT INTO danmu_messages(ingest_id, room_id, occurred_at, received_at, time_source,
      sender_uid, content, content_normalized, content_hash)
    VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $3, 'received', $4, $5, normalize(lower(btrim($5))), repeat('0', 64))
    RETURNING ingest_id`, [id, room, at, uid, content])
  return { pg, database, add }
}

test('audit DB sets a transaction-local timeout and releases the client after failures', async () => {
  const statements = []
  let released = false
  const database = { pool: { connect: async () => ({
    query: async (sql, values) => {
      statements.push(sql)
      if (sql === AUDIT_FREQUENCY_SQL) {
        assert.deepEqual(values, [ROOM, 'start', 'end', 5, 51])
        throw new Error('statement timeout')
      }
    },
    release: () => { released = true }
  }) } }
  await assert.rejects(auditFrequency(database, { roomId: ROOM, start: 'start', end: 'end', threshold: 5, limit: 50 }),
    /statement timeout/)
  assert.deepEqual(statements, ['BEGIN READ ONLY', "SET LOCAL statement_timeout = '1500ms'", AUDIT_FREQUENCY_SQL, 'ROLLBACK'])
  assert.ok(released)
})

test('PostgreSQL history filters, compatibility modes, precision and stable pagination', { skip: !PGLITE }, async t => {
  const { pg, database, add } = await fixture(t)
  await database.ensureMessagePartition(TIME)
  const timestamp = '2026-11-24T00:00:10.123456Z'
  const high = 'ffffffff-ffff-ffff-ffff-ffffffffffff'
  const low = 'ffffffff-ffff-ffff-ffff-fffffffffffe'
  const [percent, underscore, backslash, plain, other, bothExtra] = await Promise.all([
    add(timestamp, LARGE_UID, 'MiXeD 100%!', high),
    add(timestamp, LARGE_UID, 'mixed underscore_', low),
    add('2026-11-24T00:00:10.123455Z', LARGE_UID, 'other \\'),
    add('2026-11-24T00:00:10.123454Z', CLOSE_UID, 'Mixed 1000!'),
    add('2026-11-24T00:00:09Z', LARGE_UID, 'Mixed outside', null, OTHER),
    add('2026-11-24T00:00:10.123453Z', LARGE_UID + '1', 'MixEd 100X!')
  ]).then(results => results.map(result => result.rows[0].ingest_id))

  const app = buildApp({ config: { logLevel: 'silent', readonlyApiToken: 'read-test' }, database })
  t.after(() => app.close())
  async function request(params) {
    const res = await app.inject({
      url: `/api/v1/rooms/${ROOM}/messages?${new URLSearchParams(params)}`,
      headers: { authorization: 'Bearer read-test' }
    })
    assert.equal(res.statusCode, 200, res.body)
    return res.json()
  }
  const ids = rows => rows.map(row => row.ingest_id)
  assert.deepEqual(ids(await request({ sender_uid: LARGE_UID })), [percent, underscore, backslash])
  assert.deepEqual(ids(await request({ keyword: 'mixED' })), [percent, underscore, plain, bothExtra])
  assert.deepEqual(ids(await request({ sender_uid: LARGE_UID, keyword: 'mixED' })), [percent, underscore])
  await pg.query('UPDATE danmu_messages SET sender_name = $1 WHERE ingest_id = $2', ['MiXeD_%昵称', percent])
  assert.deepEqual(ids(await request({ sender_name: 'mixed_', sender_uid: LARGE_UID, keyword: 'mixED' })), [percent])
  assert.deepEqual(ids(await request({ sender_name: '%昵称' })), [percent])
  assert.deepEqual(await request({ sender_name: 'mixedX' }), [])
  assert.deepEqual(ids(await request({ keyword: '100%' })), [percent, plain, bothExtra])
  for (const [keyword, expected] of [['%', percent], ['_', underscore], ['\\', backslash]]) {
    assert.deepEqual(ids(await request({ keyword, keyword_mode: 'literal' })), [expected])
  }
  assert.deepEqual(await request({ keyword: "' OR true --", keyword_mode: 'literal' }), [])
  assert.deepEqual(await request({ sender_uid: "' OR true --" }), [])
  assert.deepEqual(ids(await request({ from: '2026-11-24T08:00:10.123455+08:00', to: timestamp, time_precision: 'us' })), [backslash])
  assert.deepEqual(ids(await request({ from: '2026-11-24T00:00:10.123Z', to: '2026-11-24T00:00:10.124Z' })),
    [percent, underscore, backslash, plain, bothExtra])

  const results = []
  const cursor = { time_precision: 'us', limit: '1' }
  for (let n = 0; n < 5; n++) {
    const page = await request(cursor)
    assert.equal(page.length, 1)
    results.push(page[0])
    cursor.cursor_at = page[0].occurred_at
    cursor.cursor_id = page[0].ingest_id
  }
  assert.deepEqual(await request(cursor), [])
  assert.deepEqual(ids(results), [high, low, backslash, plain, bothExtra])
  const ascending = { order: 'asc', time_precision: 'us', limit: '1' }
  for (const expected of [bothExtra, plain, backslash, low, high]) {
    const page = await request(ascending)
    assert.deepEqual(ids(page), [expected])
    ascending.cursor_at = page[0].occurred_at
    ascending.cursor_id = page[0].ingest_id
  }
  assert.deepEqual(await request(ascending), [])
  assert.ok(!ids(results).includes(other))
  assert.deepEqual(results[0], { ingest_id: high, room_id: ROOM, session_id: null, sender_uid: LARGE_UID,
    sender_name: 'MiXeD_%昵称', content: 'MiXeD 100%!', occurred_at: timestamp, received_at: '2026-11-24T00:00:10.123Z' })

  const later = '2026-11-24T00:00:11.123Z'
  await add(later, LARGE_UID, 'later', high)
  await add(later, CLOSE_UID, 'later', low)
  const originalFirst = (await request({ limit: '1' }))[0]
  assert.equal(originalFirst.occurred_at, later)
  assert.equal(originalFirst.sender_uid, LARGE_UID)
  assert.equal(originalFirst.ingest_id, high)
  const originalNext = await request({ limit: '1', cursor_at: originalFirst.occurred_at, cursor_id: high })
  assert.equal(originalNext[0].ingest_id, low)
})

test('PostgreSQL frequency groups the complete rolling window, with exact text and stable rankings', { skip: !PGLITE }, async t => {
  const { pg, database, add } = await fixture(t)
  await database.ensureMessagePartition(TIME)
  await database.ensureMessagePartition('2026-11-23T23:59:59Z')
  const at = offset => new Date(Date.parse(TIME) + offset).toISOString()
  await pg.query(`
    INSERT INTO danmu_messages(ingest_id, room_id, occurred_at, received_at, time_source,
      sender_uid, content, content_normalized, content_hash)
    SELECT gen_random_uuid(), $1, $2, $2, 'received',
      CASE WHEN n <= 500 THEN $3 ELSE $4 END, 'bulk', 'bulk', repeat('0', 64)
    FROM generate_series(1, 520) AS n`, [ROOM, at(-4000), LARGE_UID, CLOSE_UID])
  for (const [time, uid, content] of [
    [at(-10000), LARGE_UID, 'bulk'], [at(-30000), LARGE_UID, 'bulk'],
    [at(-29999), LARGE_UID, 'older'], [at(-12000), CLOSE_UID, 'older'],
    [at(0), LARGE_UID, 'exact'], [at(1), LARGE_UID, 'exact'],
    [at(-500), CLOSE_UID, 'exact'], [at(-9999), null, 'exact'], [at(-1000), '0', 'exact'],
    [at(-1000), '', 'exact'], [at(-900), '-7', 'exact'], [at(-800), 'unknown', 'exact'],
    [at(-2000), '100', 'Exact'], [at(-2100), '100', 'Exact'],
    [at(-2200), '2', 'exact '], [at(-2300), '2', 'exact '],
    [at(-3000), '200', 'é'], [at(-3100), '300', 'e\u0301']
  ]) await add(time, uid, content)
  await add(at(-500), LARGE_UID, 'bulk', null, OTHER)

  const query = (seconds, threshold, limit = 50, roomId = ROOM, end = TIME) =>
    database.auditFrequency({ roomId, start: new Date(Date.parse(end) - seconds * 1000), end: new Date(end), threshold, limit })
  const short = await query(10, 2)
  assert.equal(short.total_messages, 533)
  assert.deepEqual(short.high_frequency_users.map(item => [item.sender_uid, item.count]), [
    [LARGE_UID, 501], [CLOSE_UID, 21], ['100', 2], ['2', 2]
  ])
  assert.deepEqual(short.high_frequency_contents.map(item => [item.content, item.count, item.unique_sender_count]), [
    ['bulk', 520, 2], ['exact', 7, 2], ['Exact', 2, 1], ['exact ', 2, 1]
  ])
  assert.equal(short.high_frequency_users[0].last_occurred_at, '2026-11-24T00:00:10.000000Z')
  assert.equal(short.high_frequency_contents[1].last_occurred_at, '2026-11-24T00:00:10.000000Z')
  assert.equal(short.users_truncated, false)
  assert.equal(short.contents_truncated, false)

  const long = await query(30, 2)
  assert.equal(long.total_messages, 536)
  assert.deepEqual(long.high_frequency_contents.map(item => [item.content, item.count]),
    [['bulk', 521], ['exact', 7], ['Exact', 2], ['exact ', 2], ['older', 2]])
  const truncated = await query(10, 2, 1)
  assert.equal(truncated.total_messages, short.total_messages)
  assert.deepEqual(truncated.high_frequency_users, short.high_frequency_users.slice(0, 1))
  assert.deepEqual(truncated.high_frequency_contents, short.high_frequency_contents.slice(0, 1))
  assert.equal(truncated.users_truncated, true)
  assert.equal(truncated.contents_truncated, true)
  const exactLimit = await query(10, 2, 4)
  assert.equal(exactLimit.users_truncated, false)
  assert.equal(exactLimit.contents_truncated, false)
  const highThreshold = await query(10, 521)
  assert.equal(highThreshold.total_messages, 533)
  assert.deepEqual(highThreshold.high_frequency_contents, [])
  assert.deepEqual(highThreshold.high_frequency_users, [])
  const isolated = await query(30, 2, 50, OTHER)
  assert.equal(isolated.total_messages, 1)
  assert.deepEqual(isolated.high_frequency_contents, [])
  const empty = await query(10, 2, 50, ROOM, at(31_000))
  assert.deepEqual(empty, { total_messages: 0, users_truncated: false, contents_truncated: false,
    high_frequency_users: [], high_frequency_contents: [] })
  const missing = '33333333-3333-3333-3333-333333333333'
  assert.equal(await query(10, 2, 50, missing), null)
  await pg.query('UPDATE rooms SET deleted_at = now() WHERE id = $1', [OTHER])
  assert.equal(await query(10, 2, 50, OTHER), null)
})

test('PostgreSQL plans for a 30-day history and a 30-second frequency window', { skip: !PGLITE }, async t => {
  const { pg, database } = await fixture(t)
  const end = new Date(TIME)
  const from = new Date(end.getTime() - 30 * 86_400_000)
  for (let day = 0; day <= 30; day++) await database.ensureMessagePartition(new Date(from.getTime() + day * 86_400_000))
  await pg.query(`
    INSERT INTO danmu_messages(ingest_id, room_id, occurred_at, received_at, time_source,
      sender_uid, content, content_normalized, content_hash)
    SELECT gen_random_uuid(), $1::uuid, stamp, stamp, 'received',
      CASE WHEN n % 5000 = 0 THEN $4 ELSE '1' END,
      CASE WHEN n % 9000 = 0 THEN 'rare audit term' ELSE 'common' END, 'unused', repeat('0', 64)
    FROM generate_series(0, 299999) AS n
    CROSS JOIN LATERAL (SELECT $2::timestamptz + n * interval '8.64 seconds' AS stamp) AS times
    UNION ALL
    SELECT gen_random_uuid(), $1::uuid, $3::timestamptz - n * interval '0.04 seconds', $3::timestamptz,
      'received', $4, 'burst', 'burst', repeat('0', 64)
    FROM generate_series(0, 619) AS n`, [ROOM, from, end, LARGE_UID])
  await pg.exec('ANALYZE danmu_messages')

  async function explain(label, sql, values) {
    const { rows } = await pg.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, values)
    const report = rows[0]['QUERY PLAN'][0]
    const scans = []
    const indexes = []
    function visit(node) {
      if (node['Relation Name']?.startsWith('danmu_messages_') && node['Actual Loops']) scans.push(node)
      if (node['Index Name'] && node['Actual Loops']) indexes.push(node['Index Name'])
      for (const child of node.Plans || []) visit(child)
    }
    visit(report.Plan)
    t.diagnostic(JSON.stringify({ label, planning_ms: report['Planning Time'], execution_ms: report['Execution Time'],
      rows: report.Plan['Actual Rows'], partitions_scanned: scans.length,
      scan_types: [...new Set(scans.map(scan => scan['Node Type']))],
      room_time_index_scans: indexes.filter(index => index.endsWith('_room_time_idx')).length,
      sender_time_index_scans: indexes.filter(index => index.endsWith('_sender_time_idx')).length,
      rows_removed_by_filter: scans.reduce((sum, scan) => sum + (scan['Rows Removed by Filter'] || 0), 0),
      temp_written_blocks: report.Plan['Temp Written Blocks'] }))
    return { scans, indexes }
  }
  const start = new Date(end.getTime() - 30_000)
  const { scans, indexes } = await explain('frequency-30s', AUDIT_FREQUENCY_SQL, [ROOM, start, end, 2, 51])
  assert.deepEqual(scans.map(scan => scan['Relation Name']).sort(), ['danmu_messages_2026_11_23', 'danmu_messages_2026_11_24'])
  assert.ok(indexes.some(index => index.endsWith('_room_time_idx')))
  assert.equal(scans.reduce((sum, scan) => sum + scan['Actual Rows'], 0), 623)

  for (const [label, filters] of [
    ['history-30d-uid', { senderUid: LARGE_UID }],
    ['history-30d-keyword', { keyword: 'rare audit term' }],
    ['history-30d-combined', { senderUid: LARGE_UID, keyword: 'rare audit term' }],
    ['history-30d-keyword-miss', { keyword: 'never present in generated data' }]
  ]) {
    database.query = async (sql, values) => {
      const history = await explain(label, sql, values)
      if (filters.senderUid) assert.ok(history.indexes.some(index => index.endsWith('_sender_time_idx')))
      return { rows: [] }
    }
    await database.listMessages({ roomId: ROOM, from, to: end, keywordMode: 'literal', timePrecision: 'us', limit: 50, ...filters })
  }
})
