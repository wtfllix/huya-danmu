const crypto = require('node:crypto')

// PostgreSQL 的 text/jsonb 不接受 NUL 字节；虎牙推送里的二进制脏数据会触发 22021
function sanitizePgText(value) {
  if (value === null || value === undefined) return value
  return String(value).replace(/\u0000/g, '')
}

function sanitizePgJson(value) {
  if (typeof value === 'string') return sanitizePgText(value)
  if (Array.isArray(value)) return value.map(sanitizePgJson)
  if (value && typeof value === 'object') {
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      result[sanitizePgText(key)] = sanitizePgJson(item)
    }
    return result
  }
  return value
}

function normalizeContent(content) {
  return sanitizePgText(String(content ?? '')).trim().normalize('NFC')
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

function clampLimit(value, fallback = 100, max = 1000) {
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed < 1) return fallback
  return Math.min(parsed, max)
}

function parseDate(value, name) {
  const date = new Date(value)
  if (!value || Number.isNaN(date.getTime())) {
    const error = new Error(`${name} 不是有效的 ISO 8601 时间`)
    error.statusCode = 400
    throw error
  }
  return date
}

function storageStatus(percent) {
  if (percent === null || !Number.isFinite(percent)) return 'unknown'
  if (percent >= 90) return 'critical'
  if (percent >= 80) return 'high'
  if (percent >= 70) return 'warning'
  return 'normal'
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function redactSensitive(value) {
  if (typeof value !== 'string' || !value) return value
  return value
    .replace(/\b(postgres(?:ql)?:\/\/[^:/@\s]+):([^@\s]+)@/gi, '$1:[REDACTED]@')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/((?:password|passwd|pwd|token|secret)\s*[=:]\s*)([^\s,;'"&]+)/gi, '$1[REDACTED]')
}

function sanitizeError(error) {
  if (!error) return null
  if (typeof error === 'string') return { message: redactSensitive(error), code: null }
  return {
    name: error.name || 'Error',
    message: redactSensitive(error.message || 'Unknown error'),
    code: error.code || null
  }
}

module.exports = { normalizeContent, sanitizePgText, sanitizePgJson, sha256, clampLimit, parseDate, storageStatus, sleep, redactSensitive, sanitizeError }
