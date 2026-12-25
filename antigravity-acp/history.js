// Narrow boundary for ACP history. The Rust side receives only protocol
// scalars. Keep the original messages, attachment handles and tool arguments
// in Node so a large image or cyclic attachment object is never serialized.
import { hash } from 'node:crypto'
import { native } from './native.js'

// Must match the (flags, n, call count) triples in native/src/acp.rs.
const USER = 1, ASSISTANT = 2, TOOL = 3, SYSTEM = 4
const ID = 1 << 3, CALL = 1 << 4, TEXT = 1 << 5, PARAGRAPHS = 1 << 6
const CHECKPOINT = 1 << 7, CHECKPOINT_ID = 1 << 8
const MEDIA = 1 << 9, FILE = 1 << 10, IMAGE = 1 << 11, BLOCK_HASH = 1 << 12

// Do not stringify attachment handles. They can contain cycles, stores or
// actual file bytes. Only the reference and delivery fields identify an edit.
function mediaKey(ref) {
  if (ref == null || typeof ref !== 'object') return ref
  return [ref.id, ref.sha256, ref.name, ref.mediaType, ref.size, ref.key, ref.path, ref.uri, ref.digest]
    .map(value => typeof value === 'string' || typeof value === 'number' ? value : null)
}
function metadata(blocks) {
  if (!Array.isArray(blocks) || !blocks.length || (blocks.length === 1 && blocks[0]?.type === 'text')) return ''
  let parts
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (block?.type === 'tool-call') {
      parts ??= []
      parts.push([i, block.type, block.id, block.name, block.arguments ?? block.args])
    } else if (block?.type === 'image' || block?.type === 'file') {
      parts ??= []
      parts.push([i, block.type, Boolean(block.offloaded), mediaKey(block.attachment)])
    }
  }
  if (!parts) return ''
  try { return JSON.stringify(parts) } catch { return '' } // non-JSON tool extension
}
function digestOf(value) {
  return value ? hash('sha256', value, 'hex').slice(0, 16) : ''
}
export function blockHashOf(content) {
  return digestOf(metadata(content))
}

// A weak entry expires with its original message. Each committed snapshot
// holds only opaque tags and a Rust digest list, never raw message strings.
// Recheck all snapshot inputs before reusing a tag, including mutated blocks.
const seen = new WeakMap()
function part(block) {
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
}
function matches(msg, memo, blockKey = metadata(msg.content)) {
  const content = msg.content
  const n = Array.isArray(content) ? content.length : 0
  if (memo.n !== n || memo.blockKey !== blockKey || memo.role !== msg.role || memo.id !== (msg.id ?? '') ||
      memo.call !== (msg.toolCallId || msg.source?.callId || '') ||
      (memo.role === 'user' && (memo.checkpoint !== (msg.source?.kind === 'compact-checkpoint') ||
        memo.compactionId !== String(msg.source?.compactionId || '')))) return false
  if (n === 1) return memo.parts === part(content[0])
  for (let i = 0; i < n; i++) {
    if (memo.parts[i] !== part(content[i])) return false
  }
  return true
}
function canExtend(previous, messages) {
  if (!(previous instanceof StoredHistory) || !previous.length || previous.length > messages.length) return false
  for (let i = 0; i < previous.length; i++) {
    const msg = messages[i]
    if (!msg || typeof msg !== 'object') return false
    const current = seen.get(msg)
    const tag = previous.tags[i]
    // DSH may reconstruct every message. A weak reference allows a value
    // comparison across clones while the old record still exists. A GC miss
    // simply takes the complete Rust hashing path.
    const memo = current?.tag === tag ? current : tag.deref()
    if (!memo || !matches(msg, memo)) return false
    if (memo !== current) seen.set(msg, memo)
  }
  return true
}

// JSON.stringify calls toJSON only during the existing debounced store flush.
class StoredHistory {
  #entries
  constructor(handle, tags) {
    this.handle = handle
    this.tags = tags
    this.length = tags.length
  }
  toJSON() {
    return this.#entries ??= JSON.parse(this.handle.serialize())
  }
}

export function isHistory(value) {
  return Array.isArray(value) || value instanceof StoredHistory
}

export function historyEntries(value) {
  return value instanceof StoredHistory ? value.toJSON() : value
}

class CapturedTurn {
  #previous
  #comparison
  #full
  constructor(handle, tags, parent, messages) {
    this.handle = handle
    this.tags = tags
    this.parent = parent
    this.messages = messages
  }
  // A model switch / remote session loss may demand a cold replay even if
  // the input was a pure extension. Reconstitute the full transcript then.
  expand() {
    return this.#full ??= captureHistory(this.messages)
  }
  compare(previous) {
    if (!isHistory(previous)) return null
    if (this.#previous === previous) return this.#comparison
    if (this.parent) {
      if (previous !== this.parent) return this.expand()?.compare(previous)
      this.#comparison = this.handle.compareTail(this.parent.handle)
      this.#previous = previous
      return this.#comparison
    }
    let stored
    if (previous instanceof StoredHistory) {
      stored = previous.handle
    } else {
      // Only an initial cold resume or a legacy caller supplies a JS array.
      // A malformed/old cache (e.g. unpaired UTF-16 in text.slice(0, 160))
      // uses the original strict JS comparison instead of silently normalizing.
      // Serde also accepts positional arrays for structs and treats null as a
      // missing Option. Both would bypass the original strict field checks.
      if (previous.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
          row.textHash === null || row.blockHash === null || row.text === null)) return null
      try { stored = new native.AcpHistory(JSON.stringify(previous)) } catch { return null }
    }
    this.#comparison = this.handle.compare(stored)
    this.#previous = previous
    return this.#comparison
  }
  snapshot() {
    if (this.#full) return this.#full.snapshot()
    const handle = this.parent ? this.handle.appendTo(this.parent.handle) : this.handle.snapshot()
    return new StoredHistory(handle, this.tags)
  }
  replay(from, dedupe, maxBytes, preserveHead, screenshotDir, mediaLimit) {
    if (this.parent) return this.expand()?.replay(from, dedupe, maxBytes, preserveHead, screenshotDir, mediaLimit)
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 0xffff_ffff) return null
    return this.handle.replay(from, Boolean(dedupe), maxBytes, Boolean(preserveHead), screenshotDir, mediaLimit)
  }
  resultIndices(wanted) {
    const ids = [...wanted]
    return this.parent ? this.parent.handle.resultIndices(this.handle, ids) : this.handle.resultIndices(ids)
  }
  delta(from, dedupe, previous) {
    const offset = this.parent?.length ?? 0
    if (from < offset) return this.expand()?.delta(from, dedupe, previous)
    const digests = ['session-context', 'skill-catalog', 'runtime-context']
      .map(key => previous.get(key)).map(value => typeof value === 'string' ? value : '')
    return this.handle.delta(from - offset, Boolean(dedupe), digests)
  }
}

const valid = value => typeof value === 'string' && value.isWellFormed()

/**
 * Read each turn once, including mutable messages. Never cache by object
 * identity: DSH edits checkpoints and replaces blocks in place between steps.
 * Unknown message shapes stay on the compatible JS serializer.
 */
export function captureHistory(messages, previous = null) {
  if (!native || !Array.isArray(messages)) return null
  const parent = canExtend(previous, messages) ? previous : null
  const start = parent?.length ?? 0
  const tags = parent ? parent.tags.slice() : []
  const layout = new Uint32Array((messages.length - start) * 3)
  const fields = []
  for (let i = start; i < messages.length; i++) {
    const msg = messages[i]
    const role = msg?.role
    let flags = role === 'user' ? USER : role === 'assistant' ? ASSISTANT
      : role === 'system' ? SYSTEM : role === 'tool' ? TOOL : 0
    if (!flags) return null
    const id = msg.id ?? ''
    const call = msg.toolCallId || msg.source?.callId || ''
    if (!valid(id) || !valid(call)) return null
    if (id) { flags |= ID; fields.push(id) }
    if (call) { flags |= CALL; fields.push(call) }

    const content = msg.content
    const n = Array.isArray(content) ? content.length : 0
    let text = '', paragraphs, calls
    for (let j = 0; j < n; j++) {
      const block = content[j]
      const type = block?.type
      if (type === 'text' && typeof block.text === 'string' && block.text) {
        if (role === 'system' && text) (paragraphs ??= [text]).push(block.text)
        text += block.text
      } else if (type === 'image') {
        flags |= MEDIA
        if (!block.offloaded) flags |= IMAGE
      } else if (type === 'file') {
        flags |= MEDIA | FILE
      } else if (type === 'tool-call' && role === 'assistant') {
        const name = String(block.name || 'tool')
        const toolId = String(block.id || '')
        if (!valid(name) || !valid(toolId)) return null
        calls ??= []
        calls.push(name, toolId)
      }
    }
    if (text) {
      if (!valid(text)) return null
      flags |= TEXT
      fields.push(text)
    }
    if (paragraphs) {
      const body = paragraphs.join('\n\n').trim()
      if (!valid(body)) return null
      flags |= PARAGRAPHS
      fields.push(body)
    }
    if (role === 'user') {
      if (msg.source?.kind === 'compact-checkpoint') flags |= CHECKPOINT
      if (msg.source?.compactionId) {
        const key = String(msg.source.compactionId)
        if (!valid(key)) return null
        flags |= CHECKPOINT_ID
        fields.push(key)
      }
    }
    const blockKey = metadata(content)
    let memo = seen.get(msg)
    if (!memo || !matches(msg, memo, blockKey)) {
      const parts = n > 1 ? Array.from(content, part) : text
      memo = { role, id, call, n, parts, blockKey, blockHash: digestOf(blockKey),
        checkpoint: (flags & CHECKPOINT) !== 0,
        compactionId: role === 'user' ? String(msg.source?.compactionId || '') : '' }
      memo.tag = new WeakRef(memo)
      seen.set(msg, memo)
    }
    tags.push(memo.tag)
    if (memo.blockHash) { flags |= BLOCK_HASH; fields.push(memo.blockHash) }
    if (calls) for (const value of calls) fields.push(value)
    const offset = 3 * (i - start)
    layout[offset] = flags
    layout[offset + 1] = n
    layout[offset + 2] = calls ? calls.length / 2 : 0
  }
  return new CapturedTurn(new native.AcpTurn(layout, fields), tags, parent, messages)
}
