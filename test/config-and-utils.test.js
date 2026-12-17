const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { loadConfig, validateConfig, buildSslConfig, parseRoomIdList } = require('../src/config')
const { redactSensitive, sanitizeError } = require('../src/utils')

function withEnv(vars, fn) {
  const previous = {}
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('loadConfig returns unified retention and pool defaults', () => {
  const cfg = withEnv({
    NODE_ENV: 'development',
    DATABASE_URL: undefined,
    HOT_RETENTION_DAYS: undefined,
    RAW_PAYLOAD_RETENTION_DAYS: undefined,
    DATABASE_POOL_MAX: undefined,
    DATABASE_SSL: undefined,
    DATABASE_SSL_REJECT_UNAUTHORIZED: undefined,
    SPOOL_MAX_BYTES: undefined
  }, () => loadConfig())

  assert.equal(cfg.hotRetentionDays, 90)
  assert.equal(cfg.rawPayloadRetentionDays, 7)
  assert.equal(cfg.databasePoolMax, 8)
  assert.equal(cfg.databaseSsl, false)
  assert.equal(cfg.databaseSslRejectUnauthorized, true)
  assert.equal(cfg.spoolMaxBytes, 2 * 1024 * 1024 * 1024)
  assert.ok(cfg.databaseUrl.startsWith('postgres://'))
})

test('parseRoomIdList merges single and comma-separated room ids without duplicates', () => {
  assert.deepEqual(parseRoomIdList('1001', '1002, 1001, 1003, ,1002'), ['1001', '1002', '1003'])
  assert.deepEqual(parseRoomIdList('', ''), [])
})

test('validateConfig rejects missing and placeholder credentials in production', () => {
  const prodBase = () => withEnv({
    NODE_ENV: 'production',
    DATABASE_URL: undefined,
    ADMIN_API_TOKEN: undefined,
    DANMU_READONLY_API_TOKEN: undefined
  }, () => loadConfig())

  // Missing DATABASE_URL does not fall back silently in production
  const missingUrl = prodBase()
  assert.equal(missingUrl.databaseUrl, '')
  assert.throws(() => validateConfig(missingUrl), /DATABASE_URL/)

  for (const badPass of ['change-me', 'REPLACE_WITH_REAL_DB_PASSWORD', 'huya', 'replace-with-a-long-random-password', '']) {
    const cfg = { ...missingUrl, databaseUrl: `postgres://huya:${badPass}@10.0.0.14:5432/huya_danmu`, apiToken: 'valid-admin-token-123' }
    assert.throws(() => validateConfig(cfg), /密码/)
  }

  const missingToken = { ...missingUrl, databaseUrl: 'postgres://huya:Str0ngPass!@10.0.0.14:5432/huya_danmu', apiToken: '' }
  assert.throws(() => validateConfig(missingToken), /ADMIN_API_TOKEN/)

  const placeholderToken = { ...missingToken, apiToken: 'replace-with-a-long-random-token' }
  assert.throws(() => validateConfig(placeholderToken), /占位/)

  const sameTokens = { ...missingToken, apiToken: 'same-token', readonlyApiToken: 'same-token' }
  assert.throws(() => validateConfig(sameTokens), /不能相同/)

  const valid = { ...missingToken, apiToken: 'admin-strong-token', readonlyApiToken: 'readonly-strong-token' }
  assert.throws(() => validateConfig({ ...valid, readonlyApiToken: 'change-me' }), /占位/)
  assert.doesNotThrow(() => validateConfig(valid))
})

test('buildSslConfig verifies certificates by default and supports CA file', async t => {
  assert.equal(buildSslConfig({ databaseSsl: false }), false)
  assert.deepEqual(buildSslConfig({ databaseSsl: true, databaseSslRejectUnauthorized: true }), { rejectUnauthorized: true })

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'huya-ssl-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const caPath = path.join(dir, 'ca.crt')
  await fs.writeFile(caPath, '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n')
  const ssl = buildSslConfig({
    databaseSsl: true,
    databaseSslRejectUnauthorized: true,
    databaseSslCaPath: caPath,
    databaseSslServername: 'pg.emby.internal'
  })
  assert.equal(ssl.rejectUnauthorized, true)
  assert.ok(ssl.ca.includes('BEGIN CERTIFICATE'))
  assert.equal(ssl.servername, 'pg.emby.internal')
})

test('redactSensitive and sanitizeError hide secrets', () => {
  const raw = 'postgres://huya:mySecret123@10.0.0.14:5432/huya_danmu Bearer tok_abc123 password=xyz'
  const redacted = redactSensitive(raw)
  assert.ok(!redacted.includes('mySecret123'))
  assert.ok(!redacted.includes('tok_abc123'))
  assert.ok(!redacted.includes('xyz'))
  assert.ok(redacted.includes('postgres://huya:[REDACTED]@10.0.0.14:5432/huya_danmu'))

  const safe = sanitizeError(Object.assign(new Error(raw), { code: 'ECONNREFUSED' }))
  assert.equal(safe.code, 'ECONNREFUSED')
  assert.ok(!safe.message.includes('mySecret123'))
})
