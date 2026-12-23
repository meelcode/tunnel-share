import { Transform } from 'node:stream'

export const PACKET_SIZE = 64 * 1024

export function totalPackets(totalBytes, packetSize = PACKET_SIZE) {
  if (!(totalBytes > 0)) return 0
  return Math.ceil(totalBytes / packetSize)
}

export function createPacketCounter(totalBytes, { packetSize = PACKET_SIZE, onUpdate = () => {} } = {}) {
  const total = totalPackets(totalBytes, packetSize)
  let queued = 0
  let completed = 0
  const snapshot = () => ({
    packetSize,
    total,
    queued,
    completed,
    pending: Math.max(0, queued - completed),
  })
  return {
    snapshot,
    queued() {
      queued += 1
      const state = snapshot()
      onUpdate(state)
      return state
    },
    completed() {
      completed = Math.min(queued, completed + 1)
      const state = snapshot()
      onUpdate(state)
      return state
    },
  }
}

export function createPacketizer(packetSize = PACKET_SIZE) {
  let pending = Buffer.alloc(0)
  return new Transform({
    transform(chunk, encoding, callback) {
      const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      pending = pending.length ? Buffer.concat([pending, input]) : input
      while (pending.length >= packetSize) {
        this.push(pending.subarray(0, packetSize))
        pending = pending.subarray(packetSize)
      }
      callback()
    },
    flush(callback) {
      if (pending.length) this.push(pending)
      pending = Buffer.alloc(0)
      callback()
    },
  })
}

export function initialSenderPackets(totalBytes, packetSize = PACKET_SIZE) {
  return { packetSize, total: totalPackets(totalBytes, packetSize), sent: 0, pending: 0 }
}

export function senderPackets(state) {
  return {
    packetSize: state.packetSize,
    total: state.total,
    sent: state.completed,
    pending: state.pending,
  }
}

export function initialReceiverPackets(totalBytes, packetSize = PACKET_SIZE) {
  return { packetSize, total: totalPackets(totalBytes, packetSize), received: 0, saved: 0, pending: 0 }
}

export function receiverPackets(state) {
  return {
    packetSize: state.packetSize,
    total: state.total,
    received: state.queued,
    saved: state.completed,
    pending: state.pending,
  }
}
