// Keep discovery and explicit calls intact. Only DSH's picker catalog is filtered.
// No entry means automatic discovery. An empty list deliberately hides every model.
export class ModelVisibility {
  constructor({ initial, catalog, save, notify, stopped }) {
    this.catalog = catalog
    this.save = save
    this.notify = notify
    this.stopped = stopped
    // A reloaded backend must supersede a still-mounted panel's last edit.
    this.revision = Date.now()
    this.selected = new Map()
    if (initial && typeof initial === 'object' && !Array.isArray(initial)) {
      for (const [provider, ids] of Object.entries(initial)) {
        if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) {
          this.selected.set(provider, new Set(ids))
        }
      }
    }
  }

  allows(provider, id) {
    return this.selected.get(provider)?.has(id) ?? true
  }

  hidden(provider) {
    return this.selected.get(provider)?.size === 0
  }

  snapshot() {
    const selected = []
    if (!this.selected.size) return { revision: this.revision, selected: {} }
    for (const [provider, ids] of this.catalog()) {
      const allowed = this.selected.get(provider)
      if (allowed) selected.push([provider, ids.filter(id => allowed.has(id))])
    }
    return { revision: this.revision, selected: Object.fromEntries(selected) }
  }

  // Apply individual edits to the latest committed state, even across multiple
  // open settings panels. The file writer is synchronous and replaces atomically.
  update({ action, provider, id, visible } = {}) {
    if (this.stopped()) return { ok: false, error: '插件已卸载，请重新打开设置。' }
    if (action === 'read') return { ok: true, modelVisibility: this.snapshot() }
    const catalog = this.catalog()
    const next = new Map(this.selected)
    const changed = []
    if (action === 'set') {
      if (typeof visible !== 'boolean' || typeof id !== 'string' || !catalog.get(provider)?.includes(id)) {
        return { ok: false, error: '模型列表已变化，请刷新模型后重试。' }
      }
      if (this.allows(provider, id) !== visible) {
        const ids = new Set(next.get(provider) ?? catalog.get(provider))
        if (visible) ids.add(id)
        else ids.delete(id)
        next.set(provider, ids)
        changed.push(provider)
      }
    } else if (action === 'all' || action === 'none') {
      for (const key of catalog.keys()) {
        if (action === 'all' ? !next.has(key) : next.get(key)?.size === 0) continue
        if (action === 'all') next.delete(key)
        else next.set(key, new Set())
        changed.push(key)
      }
    } else {
      return { ok: false, error: '无效的模型选择操作。' }
    }
    if (changed.length) {
      try {
        this.save(next.size ? Object.fromEntries([...next].map(([key, ids]) => [key, [...ids]])) : undefined)
      } catch {
        return { ok: false, error: '模型选择未保存，请检查本地配置文件的格式和写入权限。' }
      }
      this.selected = next
      this.revision = Math.max(this.revision + 1, Date.now())
      for (const key of changed) this.notify(key)
    }
    return { ok: true, modelVisibility: this.snapshot() }
  }

  route(path) {
    return {
      path, methods: ['POST'], requestBody: 'buffered',
      fetch: async request => {
        const respond = (data, status) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
        if (request.method !== 'POST') return respond({ ok: false, error: '请使用 POST。' }, 405)
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return respond({ ok: false, error: '请求格式无效。' }, 415)
        }
        const body = await request.json().catch(() => null)
        const data = this.update(body ?? {})
        return respond(data, data.ok ? 200 : 400)
      },
    }
  }
}
