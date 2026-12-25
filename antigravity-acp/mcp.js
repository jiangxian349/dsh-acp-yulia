// Local MCP transport limits and bounded retry state, owned by one conversation.
import { hash } from 'node:crypto'

export const AWAIT_TOOL = 'dsh_await_result'
export const MAX_TOOL_RETRIES = 16
export const MAX_TOOL_ARGUMENT_UNITS = 64 * 1024 * 1024
const RECENT_TOOL_LIMIT = 256
const RECENT_TOOL_BYTES = 4 * 1024 * 1024
export const READY_TOOL_BYTES = 64 * 1024 * 1024
export const MAX_MCP_BYTES = 64 * 1024 * 1024
export const MAX_MCP_BATCH = 256

export function rejectMcpSize(req, res) {
  res.writeHead(413, { connection: 'close' })
  res.end()
  req.resume?.()
}

export function closeMcpStream(stream) {
  clearInterval(stream.ping)
  stream.ping = undefined
  // A dropped transport is not a cancellation of a side-effecting tool. Its
  // answer can be retried by id, but must not keep the socket alive or write to it.
  stream.response = undefined
}

export function mcpClosed(res) {
  return !res || res.destroyed || res.writableEnded || res.closed
}

// A tool retry is bound to its original wire name and arguments, including
// dsh_call_tool's target, before resolving aliases. Preserve array order and
// ignore the order in which a client happened to encode object properties.
export function describeToolRequest(name, args, id) {
  const wire = JSON.stringify([name, args], (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const keys = Object.keys(value)
    if (keys.length < 2) return value
    const sorted = Object.create(null)
    for (const key of keys.sort()) sorted[key] = value[key]
    return sorted
  })
  const units = wire.length + (typeof id === 'string' ? id.length : 0)
  const requestKey = id === undefined || units > MAX_TOOL_ARGUMENT_UNITS ? undefined : hash('sha256', wire, 'hex')
  return { units, requestKey }
}

export function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

export function relayNotice(id) {
  return { content: [{ type: 'text', text: `Still running. Call ${AWAIT_TOOL} with call_id ${id} to collect the result. Do not call the tool again.` }] }
}

// One shared error object for calls whose first result did not fit. Never
// silently drop an uncollected side effect or suggest running the tool again.
export const READY_OVERFLOW = toolError('This tool completed, but its result exceeded the pending collection limit. Do not run the tool again.')

// mcpContentOf emits text and image blocks only. Count their UTF-8 contents
// plus per-block overhead without copying large base64 strings.
export function toolReplyBytes(payload) {
  let bytes = 64
  for (const block of payload.content) {
    bytes += 96
    if (typeof block.text === 'string') bytes += Buffer.byteLength(block.text)
    if (typeof block.data === 'string') bytes += Buffer.byteLength(block.data)
    if (typeof block.mimeType === 'string') bytes += Buffer.byteLength(block.mimeType)
  }
  return bytes
}

// The retry window and retained results have independent limits. A retry of
// an evicted result must never run a side-effecting tool a second time.
export class RecentToolResults extends Map {
  bytes = 0
  clear() {
    super.clear()
    this.bytes = 0
  }

  #discard(record) {
    if (!record?.bytes) return
    this.bytes -= record.bytes
    record.bytes = 0
    record.payload = undefined
  }

  remember(id, requestKey, payload) {
    if (this.size >= RECENT_TOOL_LIMIT) {
      const oldest = this.keys().next().value
      this.#discard(this.get(oldest))
      this.delete(oldest)
    }
    const bytes = toolReplyBytes(payload)
    if (bytes > RECENT_TOOL_BYTES) {
      this.set(id, { requestKey })
      return
    }
    if (this.bytes + bytes > RECENT_TOOL_BYTES) {
      for (const old of this.values()) {
        this.#discard(old)
        if (this.bytes + bytes <= RECENT_TOOL_BYTES) break
      }
    }
    this.bytes += bytes
    this.set(id, { requestKey, payload, bytes })
  }
}
