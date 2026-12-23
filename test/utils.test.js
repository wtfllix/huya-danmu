const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeContent, storageStatus } = require('../src/utils')

test('弹幕文本只合并首尾空白和 Unicode 等价形式', () => {
  assert.equal(normalizeContent(' 666 '), '666')
  assert.equal(normalizeContent('e\u0301'), 'é')
  assert.notEqual(normalizeContent('666'), normalizeContent('666！'))
})

test('磁盘水位状态边界正确', () => {
  assert.equal(storageStatus(null), 'unknown')
  assert.equal(storageStatus(69.9), 'normal')
  assert.equal(storageStatus(70), 'warning')
  assert.equal(storageStatus(80), 'high')
  assert.equal(storageStatus(90), 'critical')
})

test('PostgreSQL 写入前剔除 NUL 字节且保持内容规范化语义', () => {
  const { sanitizePgText, sanitizePgJson, normalizeContent } = require('../src/utils')
  assert.equal(sanitizePgText('a\u0000b\u0000'), 'ab')
  assert.equal(sanitizePgText(null), null)
  assert.equal(normalizeContent('\u0011\u001a\u0000*oL'), '\u0011\u001a*oL')
  assert.equal(normalizeContent(' \u0000 666 \u0000 '), '666')
  const payload = { content: 'x\u0000y', items: [{ name: 'n\u0000' }], count: 2 }
  assert.deepEqual(sanitizePgJson(payload), { content: 'xy', items: [{ name: 'n' }], count: 2 })
  assert.ok(!JSON.stringify(sanitizePgJson(payload)).includes('\u0000'))
})
