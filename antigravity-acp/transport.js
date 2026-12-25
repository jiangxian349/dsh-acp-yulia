// Node owns DSH callbacks and stdio. The per-child kernel owns byte framing and
// coalescing. Never keep partial bytes across a reconnect or a plugin reload.
import { native } from './native.js'

export const FRAME_LIMIT = 64 * 1024 * 1024
export const PENDING_LIMIT = 4096

// Same input limits on machines without a matching .node binary. Buffering
// bytes, not decoded strings, keeps split UTF-8 characters intact.
class JsDecoder {
  constructor(protocol, limit) {
    this.codex = protocol === 'codex'
    this.limit = limit
    this.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    this.partial = Buffer.alloc(0)
    this.buffered = 0
  }

  append(part) {
    const length = this.buffered + part.length
    if (length > this.limit && !(length === this.limit + 1 &&
        (part.length ? part[part.length - 1] : this.partial[this.buffered - 1]) === 13)) throw new Error('RPC_FRAME_TOO_LARGE')
    if (length > this.partial.length) {
      const next = Buffer.allocUnsafe(Math.min(this.limit + 1, Math.max(256, length, this.partial.length * 2)))
      this.partial.copy(next, 0, 0, this.buffered)
      this.partial = next
    }
    part.copy(this.partial, this.buffered)
    this.buffered = length
  }

  line(part) {
    if (part.length > this.limit && !(part.length === this.limit + 1 && part[part.length - 1] === 13)) {
      throw new Error('RPC_FRAME_TOO_LARGE')
    }
    if (!this.buffered) return this.text.decode(part)
    this.append(part)
    const line = this.text.decode(this.partial.subarray(0, this.buffered))
    if (this.partial.length > 65536) this.partial = Buffer.alloc(0)
    this.buffered = 0
    return line
  }

  feed(chunk) {
    let start = 0
    let out = ''
    const cr = this.codex && chunk.includes(13)
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 10 && (!cr || chunk[i] !== 13)) continue
      const line = this.line(chunk.subarray(start, i))
      if (line) out += (out ? '\n' : '') + line
      start = i + 1
    }
    if (start < chunk.length) this.append(chunk.subarray(start))
    return out
  }

  finish() { return this.line(Buffer.alloc(0)) }
}

export class RpcReader {
  constructor(protocol, receive, limit = FRAME_LIMIT) {
    if (!['codex', 'acp'].includes(protocol) || !Number.isInteger(limit) || limit < 1 || limit > FRAME_LIMIT) {
      throw new RangeError('Invalid RPC protocol or frame limit')
    }
    this.protocol = protocol
    this.receive = receive
    const Decoder = native ? native.RpcDecoder : JsDecoder
    this.decoder = new Decoder(protocol, limit)
  }

  get buffered() { return this.decoder?.buffered ?? 0 }

  push(bytes) {
    if (this.decoder) this.#read(bytes)
  }

  end() {
    try { if (this.decoder) this.#read(null) } finally { this.close() }
  }

  close() {
    this.decoder = null
    this.receive = null
  }

  #read(bytes) {
    let lines
    try { lines = bytes === null ? this.decoder.finish() : this.decoder.feed(bytes) }
    catch (cause) {
      this.close()
      throw Object.assign(new Error(cause.message.includes('RPC_FRAME_TOO_LARGE')
        ? 'RPC frame too large' : 'Invalid RPC byte stream'), { code: 'TRANSPORT' })
    }
    let start = 0
    while (start < lines.length && this.receive) {
      const end = lines.indexOf('\n', start)
      const line = (end < 0 ? lines.slice(start) : lines.slice(start, end)).trim()
      start = end < 0 ? lines.length : end + 1
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { /* never log payloads */ }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        // SSH wrappers can emit banners on stdout. Codex reserves it for RPC.
        if (this.protocol === 'acp') continue
        this.close()
        throw Object.assign(new Error('Codex 返回了无效的 JSON'), { code: 'TRANSPORT' })
      }
      this.receive(message, line.length)
    }
  }
}

// A stalled subprocess must not create an unbounded queue in the host. Limit
// backlog separately so an individual large multimodal request still works.
export function writeRpc(stdin, json, done) {
  if (!stdin || stdin.destroyed || stdin.writableEnded) {
    throw Object.assign(new Error('RPC transport is closed'), { code: 'TRANSPORT' })
  }
  if (stdin.writableLength >= FRAME_LIMIT) {
    throw Object.assign(new Error('RPC write backlog exceeded'), { code: 'TRANSPORT' })
  }
  stdin.write(json + '\n', done)
}
