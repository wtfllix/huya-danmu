const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { CollectorSupervisor } = require('../src/services/collector-supervisor')
const { RealtimeEventBus } = require('../src/services/realtime-event-bus')

class FakeClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.started = false
    this.stopped = false
    this._client = {}
  }
  async start() {
    this.started = true
  }
  stop() {
    this.stopped = true
    this._client = null
  }
}

function createFakeDb(rooms) {
  const roomMap = new Map(rooms.map(r => [r.id, { ...r, metadata: { ...(r.metadata || {}) } }]))
  const sessions = new Map()
  let sessionSeq = 0
  return {
    roomMap,
    sessions,
    resetLiveStatusAuthorities: async () => {},
    listRooms: async () => [...roomMap.values()].filter(r => !r.deleted_at),
    getRoomByExternalId: async ext => [...roomMap.values()].find(r => r.external_room_id === String(ext) && !r.deleted_at) || null,
    createRoom: async ({ externalRoomId }) => {
      const id = `uuid-${externalRoomId}`
      const room = { id, external_room_id: String(externalRoomId), enabled: true, runtime_status: 'unknown', metadata: {} }
      roomMap.set(id, room)
      return room
    },
    recordLiveObservation: async (roomId, result) => {
      const room = roomMap.get(roomId)
      room.last_checked_at = result.checkedAt
      room.metadata.liveStatusState = result.status
      if (result.status === 'live') {
        if (!sessions.has(roomId)) sessions.set(roomId, { id: `sess-${++sessionSeq}`, room_id: roomId, status: 'active' })
        return sessions.get(roomId)
      }
      return sessions.get(roomId) || null
    },
    recordLiveStatusFailure: async roomId => {
      roomMap.get(roomId).metadata.liveStatusState = 'unknown'
    },
    startSession: async roomId => {
      if (!sessions.has(roomId)) sessions.set(roomId, { id: `sess-${++sessionSeq}`, room_id: roomId, status: 'active' })
      return sessions.get(roomId)
    },
    getActiveSession: async roomId => sessions.get(roomId) || null,
    endSession: async roomId => {
      const s = sessions.get(roomId)
      if (s) {
        s.status = 'completed'
        sessions.delete(roomId)
      }
      return s || null
    },
    setRoomStatus: async (roomId, status) => {
      const room = roomMap.get(roomId)
      if (room) room.runtime_status = status
    }
  }
}

test('6 rooms collect independently with bounded check concurrency and full isolation', async () => {
  const rooms = Array.from({ length: 6 }, (_, i) => ({
    id: `room-${i + 1}`,
    external_room_id: `${1001 + i}`,
    enabled: true,
    runtime_status: 'unknown'
  }))
  const db = createFakeDb(rooms)
  const statuses = new Map(rooms.map(r => [r.external_room_id, 'live']))
  let inFlight = 0
  let maxInFlight = 0
  const detector = {
    async detect(extId) {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 10))
      inFlight -= 1
      return {
        status: statuses.get(extId),
        checkedAt: new Date().toISOString(),
        source: 'mock',
        anchorUid: `uid-${extId}`,
        anchorName: `主播-${extId}`,
        metadata: { liveStartedAt: '2026-12-01T00:00:00.000Z' }
      }
    }
  }

  const clientsByRoom = new Map()
  const createdCounts = new Map()
  const enqueued = []
  const spool = { enqueue: async item => enqueued.push(item), depth: 0 }
  const eventBus = new RealtimeEventBus({ ringSize: 100 })
  const supervisor = new CollectorSupervisor({
    database: db,
    detector,
    spool,
    eventBus,
    config: { pollIntervalMs: 60000, statusCheckConcurrency: 2, offlineConfirmations: 2, bigGiftThresholdHuyaCoin: 10 },
    clientFactory: opts => {
      const c = new FakeClient(opts)
      clientsByRoom.set(opts.roomid, c)
      createdCounts.set(opts.roomid, (createdCounts.get(opts.roomid) || 0) + 1)
      return c
    },
    logger: { info() {}, warn() {}, error() {} }
  })

  await supervisor.start()
  await supervisor.tickDone
  assert.ok(maxInFlight <= 2, `expected concurrency <= 2, got ${maxInFlight}`)
  assert.equal(clientsByRoom.size, 6)

  for (const client of clientsByRoom.values()) client.emit('ready')
  await new Promise(resolve => setTimeout(resolve, 10))
  for (const r of rooms) assert.equal(db.roomMap.get(r.id).runtime_status, 'listening')

  // Same UID & same content across all 6 rooms stay isolated by room_id and session_id
  const sseReceived = new Map(rooms.map(r => [r.id, []]))
  const unsubs = rooms.map(r => eventBus.subscribe(r.id, ev => sseReceived.get(r.id).push(ev)))
  for (const r of rooms) {
    const client = clientsByRoom.get(r.external_room_id)
    client.emit('message', { type: 'chat', from: { rid: '99999', name: '同观众' }, content: '666', time: Date.now() })
    client.emit('message', { type: 'gift', from: { rid: '99999', name: '同观众' }, name: '虎粮', count: 1, totalHuyaCoin: 50, time: Date.now() })
  }
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(enqueued.length, 12)
  for (const r of rooms) {
    const roomEvents = enqueued.filter(e => e.roomId === r.id)
    assert.equal(roomEvents.length, 2)
    assert.equal(roomEvents[0].sessionId, db.sessions.get(r.id).id)
    assert.equal(sseReceived.get(r.id).length, 2)
  }

  // Room 1 disconnects (error + close with no underlying ws -> cleared for reconnect)
  const r1Client = clientsByRoom.get('1001')
  r1Client._client = null
  r1Client.emit('error', new Error('ws reset'))
  r1Client.emit('close')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(db.roomMap.get('room-1').runtime_status, 'degraded')
  assert.equal(db.roomMap.get('room-2').runtime_status, 'listening')

  // Room 2 goes offline (2 confirmations)
  statuses.set('1002', 'offline')
  await supervisor.tick()
  await supervisor.tickDone
  assert.equal(db.roomMap.get('room-2').runtime_status, 'stopping')
  // Room 1 should have been recreated once (reconnect), rooms 3..6 NOT recreated
  assert.equal(createdCounts.get('1001'), 2)
  for (const ext of ['1003', '1004', '1005', '1006']) assert.equal(createdCounts.get(ext), 1)

  await supervisor.tick()
  await supervisor.tickDone
  assert.equal(db.roomMap.get('room-2').runtime_status, 'offline')
  assert.equal(clientsByRoom.get('1002').stopped, true)

  // Room 3 disabled -> stopped and session ended
  db.roomMap.get('room-3').enabled = false
  await supervisor.tick()
  await supervisor.tickDone
  assert.equal(db.roomMap.get('room-3').runtime_status, 'disabled')
  assert.equal(clientsByRoom.get('1003').stopped, true)
  assert.equal(db.roomMap.get('room-4').runtime_status, 'listening')

  for (const u of unsubs) u()
  await supervisor.stop()
})

test('initialRoomIds seeds multiple rooms without duplicates on start', async () => {
  const db = createFakeDb([{ id: 'existing', external_room_id: '1001', enabled: true, runtime_status: 'unknown' }])
  const supervisor = new CollectorSupervisor({
    database: db,
    detector: { detect: async () => ({ status: 'offline', checkedAt: new Date().toISOString(), source: 'mock', metadata: {} }) },
    spool: { enqueue: async () => {}, depth: 0 },
    config: { initialRoomIds: ['1001', '1002', '1003'], pollIntervalMs: 60000, offlineConfirmations: 2 },
    logger: { info() {}, warn() {}, error() {} }
  })
  await supervisor.start()
  await supervisor.tickDone
  assert.equal((await db.listRooms()).length, 3)
  await supervisor.stop()
})
