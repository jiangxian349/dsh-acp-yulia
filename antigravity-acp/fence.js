import { native } from './native.js'

function remember(set, id) {
  set.add(id)
  if (set.size > 512) set.delete(set.keys().next().value)
}

class JsFence {
  live = new Set()
  retired = new Set()

  accept(key, active) {
    if (this.retired.has(key)) return false
    if (active) remember(this.live, key)
    return true
  }

  retire() {
    for (const id of this.live) remember(this.retired, id)
    this.live.clear()
  }
}

// A fresh session may reuse all the old message IDs. A cancelled turn on
// the same session must not. Keep a single hot ID to avoid an FFI per token.
export class MessageFence {
  ledger = native ? new native.AcpFence() : new JsFence()
  current = undefined

  accept(id, active) {
    if (id == null || (active && id === this.current)) return true
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return false
    if (typeof id === 'string' && id.length > 4096) return false
    if (!this.ledger.accept((typeof id === 'string' ? 's' : 'n') + id, active)) return false
    if (active) this.current = id
    return true
  }

  retire() {
    this.current = undefined
    this.ledger.retire()
  }
}
