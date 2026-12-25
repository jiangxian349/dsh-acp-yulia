// Run from work in an isolated PowerShell process using audit/run.ps1. No real subprocess or network.
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import child from 'node:child_process'
import net from 'node:net'
import assert from 'node:assert/strict'
const acp = existsSync('antigravity-acp/index.js')
const plugin = acp ? 'antigravity-acp' : 'chatgpt'
const base = resolve(plugin)
const url = (name) => pathToFileURL(resolve(base, name + '.js')).href
assert(homedir().startsWith(resolve('dist/perf-')), 'isolated home required')
if (acp) assert(process.env.NODE_OPTIONS?.includes('offline.cjs'))
const report = { plugin, engine: process.env.DSH_YULIA_ENGINE }
const alarm = setTimeout(() => {
  console.log(report)
  throw Error('offline probe timed out')
}, 10000)
let instance,
  action = () => {}
class MockPeer extends EventEmitter {
  stdout = new EventEmitter()
  stderr = Object.assign(new EventEmitter(), { setEncoding() {} })
  exitCode = null
  sent = []
  stdin = Object.assign(new EventEmitter(), {
    writableLength: 0,
    write: (s, done) => {
      const row = JSON.parse(s)
      this.sent.push(row)
      queueMicrotask(() => {
        if (row.method === 'initialize')
          this.feed({ id: row.id, result: { agentInfo: { name: 'mock', version: '1.6.0' } } })
        else if (row.method === 'session/new') this.feed({ id: row.id, result: { sessionId: 'local' } })
        else if (row.method === 'turn/start' && this.startHook) this.startHook(row)
        else if (row.method === 'turn/start') this.feed({ id: row.id, result: { turn: { id: 'turn' } } })
        else if (['session/close', 'thread/unsubscribe', 'turn/interrupt'].includes(row.method))
          this.feed({ id: row.id, result: {} })
        else action(row, this)
        done?.()
      })
      return true
    },
    end() {
      this.writableEnded = true
    },
  })
  feed(row, eol = true) {
    this.stdout.emit('data', Buffer.from(JSON.stringify(row) + (eol ? '\n' : '')))
  }
  exit() {
    this.exitCode = 0
    this.emit('exit', 0)
  }
  finish() {
    this.stdout.emit('end')
    this.emit('close', 0)
  }
  kill() {
    this.exitCode = 9
    return true
  }
}
child.spawn = () => {
  instance = new MockPeer()
  return instance
}
child.execFile =
  child.execFileSync =
  child.spawnSync =
    () => {
      throw Error('External process disabled')
    }
net.Socket.prototype.connect = () => {
  throw Error('Network disabled')
}
syncBuiltinESMExports()
const { engine, native } = await import(url('native'))
assert.equal(engine, report.engine)
const { RpcReader, writeRpc, FRAME_LIMIT } = await import(url('transport'))

const users = [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }]
const emit = (name, data) => {
  report[name] = data
}
async function runCase(name, fn) {
  try {
    await fn()
  } catch (e) {
    report[name] = { error: e.message, code: e.code, stack: e.stack.split('\n').slice(1, 3) }
  }
}
await runCase('decoder', async () => {
  for (const protocol of ['codex', 'acp']) {
    const rows = []
    const reader = new RpcReader(protocol, (m) => rows.push(m), 131072)
    const source = { id: 3, result: '💡\u2028\ufeff'.repeat(6000) }
    const payload = Buffer.from(JSON.stringify(source) + '\r\n')
    for (let i = 0; i < payload.length; i += 3) reader.push(payload.subarray(i, i + 3))
    reader.push(Buffer.from('{"id":9}'))
    reader.end()
    assert.deepEqual(rows, [source, { id: 9 }])
    assert.equal(reader.buffered, 0)
    const tiny = new RpcReader(protocol, () => {}, 8192)
    for (let i = 0; i < 8192; i++) tiny.push(Buffer.from('x'))
    assert.throws(() => tiny.push(Buffer.from('x')), { code: 'TRANSPORT' })
    assert.equal(tiny.buffered, 0)
    const invalid = []
    for (const bytes of [
      [0xff, 10],
      [0xc0, 0x80, 10],
      [0xed, 0xa0, 0x80, 10],
      [0xe2, 0x82],
    ]) {
      const check = new RpcReader(protocol, (m) => invalid.push(m))
      assert.throws(
        () => {
          check.push(Buffer.from(bytes))
          check.end()
        },
        { code: 'TRANSPORT' },
      )
      check.push(Buffer.from('{"id":42}\n'))
    }
    assert.deepEqual(invalid, [])
    const bad = new RpcReader(protocol, (m) => invalid.push(m))
    try {
      bad.push(Buffer.from('\u0085{"id":66}\n'))
    } catch (e) {
      assert.equal(protocol, 'codex')
      assert.equal(e.code, 'TRANSPORT')
    }
    const max = []
    const crlf = new RpcReader(protocol, (m) => max.push(m), 8)
    try {
      crlf.push(Buffer.from('{"id":1}\r\n'))
    } catch (e) {
      max.push(e.code)
    }
    emit(protocol + 'Decoder', {
      multibyteBytes: payload.length,
      oversize: true,
      invalidUtf8: true,
      nelDelivered: invalid.length,
      boundaryCRLF: max,
    })
  }
  let count = 0
  const stalled = {
    writableLength: FRAME_LIMIT,
    write() {
      count++
    },
  }
  try {
    writeRpc(stalled, '{}')
  } catch {}
  stalled.writableLength++
  assert.throws(() => writeRpc(stalled, '{}'), { code: 'TRANSPORT' })
  emit('writeAtExactLimit', { writes: count })
})

await runCase('coalescing', async () => {
  for (const protocol of ['codex', 'acp']) {
    const makeRow = (text, id = 'm') =>
      protocol === 'codex'
        ? { method: 'item/agentMessage/delta', params: { threadId: 'T', turnId: 't', itemId: id, delta: text } }
        : {
            method: 'session/update',
            params: {
              sessionId: 'T',
              update: { sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } },
            },
          }
    const rows = [
      '\ud83d',
      '\udca1',
      '\0',
      '\u2029',
      '\n',
      '\\',
      '\ufeff',
      '💡',
      'x'.repeat(16200),
      'more',
      'A',
    ].map((t) => makeRow(t))
    rows.push({
      id: 'barrier',
      method: protocol === 'codex' ? 'item/tool/call' : 'session/request_permission',
      params: {},
    })
    rows.push(
      ...[
        'A',
        'context canceled',
        'B',
        'The request was cancelled by the client.',
        'The request was ',
        'cancelled by the client.',
        '\0',
        '}","id":3}.',
      ].map((t) => makeRow(t)),
    )
    rows.push(makeRow('end', 'm2'), { id: 'final', result: 7 })
    const normalize = (arr) =>
      arr.reduce((all, row) => {
        const p = row.params
        const value = protocol === 'codex' ? p?.delta : p?.update?.content?.text
        if (typeof value !== 'string') {
          all.push(row)
          return all
        }
        const id = protocol === 'codex' ? p.itemId : p.update.messageId
        if (
          protocol === 'acp' &&
          ['context canceled', 'The request was cancelled by the client.'].includes(value.trim())
        )
          return all
        if (all.at(-1)?.name === id) all.at(-1).value += value
        else all.push({ name: id, value })
        return all
      }, [])
    const wire = Buffer.from(rows.map((x) => JSON.stringify(x)).join('\r\n') + '\r\n')
    const delivered = []
    for (const n of [3, 16384, wire.length]) {
      const items = []
      const reader = new RpcReader(protocol, (m) => items.push(m))
      for (let i = 0; i < wire.length; i += n) reader.push(wire.subarray(i, i + n))
      reader.end()
      assert.deepEqual(normalize(items), normalize(rows))
      delivered.push(items.length)
    }
    emit(protocol + 'Coalescing', { source: rows.length, delivered, semantics: true })
  }
})

const entry = url('index')
const loader = registerHooks({
  load(file, c, next) {
    if (file === entry)
      return {
        shortCircuit: true,
        format: 'module',
        source:
          readFileSync(new URL(file), 'utf8').replace(
            'class Runtime {',
            'class Runtime { auditHttp(req,res){ return this.#http(req,res) } ',
          ) + '\nexport { Link, Runtime, Conversation, continuationResults, samePrefix, snapshotOf }\n',
      }
    return next(file, c)
  },
})
const { Link, Runtime, Conversation, continuationResults, samePrefix, snapshotOf } = await import(entry)
loader.deregister()
const { captureHistory } = await import(url('history'))
const make = async () => {
  action = () => {}
  const ctx = { logger: { info() {} } }
  const rt = new Runtime(ctx, {
    id: 'audit',
    provider: 'stub',
    staticModels: true,
    modelId: 'stub',
    mcpPort: 1,
  })
  Object.defineProperty(rt, 'store', { value: new Map() })
  rt.isLocal = true
  rt.deferBridge = false
  rt.workspace = () => '/offline'
  rt.ensureReachable = async () => {}
  rt.configure = async () => {}
  rt.catalog = { ingestAcpSession() {} }
  const link = (rt.link = new Link(ctx, rt))
  await link.start()
  const peer = instance
  const send = (text, id = 'x') =>
    peer.feed({
      method: 'session/update',
      params: {
        sessionId: 'local',
        update: { sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } },
      },
    })
  return {
    rt,
    link,
    peer,
    send,
    end() {
      clearInterval(rt.sweeper)
      link.stop()
      peer.finish()
    },
  }
}
await runCase('rpcExit', async () => {
  const { link, peer, end } = await make()
  const p = link.request('mock', {}, 1000)
  peer.exit()
  peer.feed({ id: peer.sent.at(-1).id, result: 42 }, false)
  peer.finish()
  assert.equal(await p, 42)
  const stale = peer
  await link.start()
  const fresh = instance
  const again = link.request('mock', {}, 1000)
  stale.feed({ id: fresh.sent.at(-1).id, result: 'stale' })
  stale.exit()
  stale.finish()
  fresh.feed({ id: fresh.sent.at(-1).id, result: 'fresh' })
  assert.equal(await again, 'fresh')
  emit('rpcExit', { unterminatedOK: true, staleDropped: true, pending: link.pending.size, alive: link.alive })
  end()
})
await runCase('late', async () => {
  const { link, peer, end } = await make()
  const p = link.request('late', {}, 8)
  const id = peer.sent.at(-1).id
  await assert.rejects(p, /timed out/)
  peer.feed({ id, result: 42 })
  peer.feed({ id, result: 42 })
  const active = link.request('offline', {}, 1000)
  const caught = assert.rejects(active, /exited/)
  peer.exit()
  peer.finish()
  await caught
  emit('late', { pending: link.pending.size, alive: link.alive })
  end()
})
for (const mode of ['normal', 'exit', 'doneThenExit'])
  await runCase(mode, async () => {
    const { rt, peer, send, end } = await make()
    action = (row) => {
      if (row.method === 'session/prompt') send('hello')
    }
    const iter = rt.stream({
      sessionId: 'probe',
      model: 'stub',
      messages: users,
      tools: [],
      signal: AbortSignal.timeout(1200),
    })
    const first = await iter.next()
    const session = rt.conversations.get('probe:main')
    const prompt = peer.sent.find((r) => r.method === 'session/prompt')
    assert(prompt, 'mock prompt was never dispatched')
    if (mode === 'exit') peer.exit()
    send(' world')
    peer.feed({ id: prompt.id, result: { stopReason: 'end_turn' } })
    if (mode === 'doneThenExit') {
      await tick()
      peer.exit()
    }
    if (mode !== 'normal') peer.finish()
    const result = { events: [first.value.type], visible: '', status: null, queued: session.queue.length }
    try {
      for await (const ev of iter) {
        result.events.push(ev.type)
        if (ev.type === 'text-delta') result.visible += ev.text
        if (ev.type === 'finish') {
          result.status = ev.reason.kind
          result.code = ev.reason.failure?.code
        }
      }
    } catch (e) {
      result.status = e.code || e.message
    }
    emit(mode, result)
    end()
  })
async function active() {
  const c = new Conversation('offline')
  c.link = { agentVersion: '1.6.0', notify() {} }
  c.sessionId = 'local'
  c.activeTurn = await c.beginTurn()
  return c
}
const update = (text, id = 'i') => ({
  sessionUpdate: 'agent_message_chunk',
  messageId: id,
  content: { type: 'text', text },
})
await runCase('queueLimit', async () => {
  const c = await active()
  const piece = 'x'.repeat(256 * 1024)
  for (let i = 0; i < 268 && c.activeTurn != null; i++) c.onUpdate(update(piece))
  const result = await c.next()
  emit('queueLimit', {
    kind: result.kind,
    active: c.activeTurn != null,
    queued: c.queue.length,
    units: c.queuedText,
    held: c.text.text.length,
  })
  c.cancelTurn()
})
await runCase('blockLimit', async () => {
  const c = await active()
  const piece = 'x'.repeat(256 * 1024)
  for (let i = 0; i < 268 && c.activeTurn != null; i++) {
    c.onUpdate(update(piece))
    await c.next()
  }
  const held = c.text.text.length
  c.closeBlocks()
  emit('blockLimit', { held, queuedEnd: c.queuedText, active: c.activeTurn != null })
  c.cancelTurn()
})
await runCase('tool', async () => {
  const c = await active()
  const responses = []
  c.onTool('mock_A', { file: 'a' }, (r) => responses.push(['A', !!r.isError]), 23)
  c.onTool('mock_B', { file: 'b' }, (r) => responses.push(['B', !!r.isError]), 23)
  const first = [...c.openCalls.values()][0]
  c.deliverResults([{ id: first.id, content: [{ type: 'text', text: 'A' }] }])
  c.onTool('mock_C', { file: 'c' }, (r) => responses.push(['C', !!r.isError]), 23)
  c.onTool('mock_A', { file: 'a' }, (r) => responses.push(['A2', !!r.isError]), 23)
  for (let i = 0; i < 260; i++) {
    c.onTool('mock_D', { n: i }, () => {}, 1000 + i)
    const call = [...c.openCalls.values()][0]
    if (call)
      c.deliverResults([{ id: call.id, content: [{ type: 'text', text: 'one two three '.repeat(40000) + i }] }])
  }
  const bytes = [...c.recent.values()].reduce(
    (n, p) => n + (p.content?.[0]?.text?.length ?? p.payload?.content?.[0]?.text?.length ?? 0),
    0,
  )
  const retries = {}
  for (const i of [10, 259]) {
    c.onTool(
      'mock_D',
      { n: i },
      (r) =>
        (retries[i] = {
          error: !!r.isError,
          exact: r.content?.[0]?.text === 'one two three '.repeat(40000) + i,
        }),
      1000 + i,
    )
  }
  const queued = c.openCalls.size
  c.cancelTurn()
  emit('tool', { responses, cachedUnitsBeforeCancel: bytes, cachedAfterCancel: c.recent.size, retries, queued })
})
await runCase('failParked', async () => {
  const c = await active()
  const answers = []
  for (const id of ['a', 'b']) c.onTool('mock', { foo: id }, (r) => answers.push(r), id)
  const handles = [...c.openCalls.values()]
  for (const h of handles) h.announced = true
  const [a, b] = handles.map((h) => ({
    role: 'tool',
    toolCallId: h.id,
    content: [{ type: 'text', text: 'ok' }],
  }))
  const status = {}
  const rows = [a, a]
  const invalid = continuationResults(rows, c, captureHistory(rows), status)
  assert.equal(invalid, undefined)
  assert.equal(status.invalid, true)
  c.fail(new Error('link lost'))
  emit('failParked', {
    released: c.openCalls.size === 0 && answers.length === 2 && !c.busy,
    stale: !!continuationResults([a, b], c),
    duplicateRejected: status.invalid,
  })
})
await runCase('history', async () => {
  const m = [{ role: 'user', content: [{ type: 'text', text: 'x' }] }]
  const prior = snapshotOf(m)[0]
  const turn = captureHistory(m)
  const mismatches = []
  for (const [key, prev] of [
    ['array', [['user', '', '', prior.textHash, 1, null, null, null, null]]],
    ['textHash-null', [{ ...prior, textHash: null, text: 'x' }]],
    ['blockHash-null', [{ ...prior, blockHash: null }]],
  ]) {
    if (samePrefix(prev, m, turn) !== samePrefix(prev, m, null)) mismatches.push(key)
  }
  emit('history', { mismatches })
})

await runCase('duplicates', async () => {
  const c = await active()
  let replies = 0
  const respond = () => replies++
  for (let i = 0; i < 512; i++) c.onTool('mock', { n: 1 }, respond, 1)
  const open = c.openCalls.size
  const extras = [...c.openCalls.values()][0]?.extraResponders?.length
  c.cancelTurn()
  emit('duplicates', { open, extras, replies, postCancel: c.openCalls.size })
})
await runCase('permission', async () => {
  const { link, peer, end } = await make()
  const result = {}
  const options = [
    { kind: 'allow_once', optionId: 'allow' },
    { kind: 'reject_once', optionId: 'deny' },
  ]
  function probe(id, sessionId, choices = options) {
    peer.feed({
      id,
      method: 'session/request_permission',
      params: { sessionId, toolCall: { toolName: 'search_web' }, options: choices },
    })
    const out = peer.sent.find((row) => row.id === id)?.result?.outcome
    result[id] = { decision: out?.optionId ?? out?.outcome, alive: link.alive }
  }
  const c = await active()
  link.register('local', c)
  probe('active', 'local')
  probe('missing', 'missing')
  c.cancelTurn()
  probe('retired', 'local')
  probe('badOptions', 'missing', {})
  emit('permission', result)
  end()
})

await runCase('afterPrompt', async () => {
  const { rt, peer, send, end } = await make()
  action = (row) => {
    if (row.method === 'session/prompt') send('hello')
  }
  const iter = rt.stream({
    sessionId: 'probe',
    model: 'stub',
    messages: users,
    tools: [],
    signal: AbortSignal.timeout(1200),
  })
  await iter.next()
  const prompt = peer.sent.find((r) => r.method === 'session/prompt')
  const batch = [
    { id: prompt.id, result: { stopReason: 'end_turn' } },
    { method: 'session/update', params: { sessionId: 'local', update: update(' unexpected tail', 'x') } },
  ]
  peer.stdout.emit('data', Buffer.from(batch.map((r) => JSON.stringify(r) + '\n').join('')))
  const result = { visible: '', status: null }
  for await (const ev of iter) {
    if (ev.type === 'text-delta') result.visible += ev.text
    if (ev.type === 'finish') result.status = ev.reason.kind
  }
  emit('afterPrompt', result)
  end()
})
await runCase('notification', async () => {
  const { link, peer, end } = await make()
  const c = await active()
  link.register('local', c)
  peer.feed({ method: 'session/update', params: { sessionId: 'local', update: update({ invalid: true }) } })
  emit('notification', { active: c.activeTurn !== undefined, alive: link.alive })
  c.cancelTurn()
  end()
})
await runCase('metaLimit', async () => {
  const c = await active()
  const args = { test: 'x'.repeat(256 * 1024) }
  for (let i = 0; i < 268 && c.activeTurn != null; i++)
    c.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'test-' + i, toolName: 'mock', args })
  const retained = [...c.toolCallMeta.values()].reduce((n, x) => n + (x.args?.test?.length ?? 0), 0)
  emit('metaLimit', { retained, keys: c.toolCallMeta.size, queued: c.queuedText, active: c.activeTurn != null })
  c.cancelTurn()
})

await runCase('multiToolHttp', async () => {
  const { rt, end } = await make()
  const c = await active()
  c.tenant = 'offline'
  c.secret = 'offline-test'
  rt.tenants.set(c.tenant, c)
  const body = [10, 11].map((id) => ({
    id,
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name: 'mock', arguments: { n: id } },
  }))
  const req = {
    url: '/mock/offline',
    headers: { authorization: 'Bearer offline-test' },
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body))
    },
  }
  const res = Object.assign(new EventEmitter(), {
    status: null,
    ends: 0,
    afterEnd: 0,
    writeHead(status) {
      this.headersSent = true
      this.status = status
    },
    write(s) {
      if (this.writableEnded) this.afterEnd++
      return true
    },
    end() {
      this.ends++
      this.writableEnded = true
      this.emit('close')
    },
  })
  await rt.auditHttp(req, res)
  const pending = [...c.openCalls.values()]
  if (pending.length)
    c.deliverResults(pending.map((h) => ({ id: h.id, content: [{ type: 'text', text: 'done' }] })))
  emit('multiToolHttp', { status: res.status, open: pending.length, ended: res.ends, afterEnd: res.afterEnd })
  c.cancelTurn()
  end()
})

await runCase('relayLimit', async () => {
  const c = await active()
  const repeated = 'x'.repeat(560000)
  for (let i = 0; i < 130; i++) {
    c.onTool('mock', { n: i }, () => {}, i)
    const call = [...c.openCalls.values()][0]
    if (!call) break
    call.announced = true
    // Simulate the state after an 85 s slow tool exceeded the relay timer.
    call.relayed = true
    call.respond = undefined
    c.deliverResults([{ id: call.id, content: [{ type: 'text', text: repeated }] }])
  }
  const retained = [...c.ready.values()].reduce(
    (n, v) => n + (v.content?.[0]?.text?.length ?? v.payload?.content?.[0]?.text?.length ?? 0),
    0,
  )
  const ready = c.ready.size
  const keys = [...c.ready.keys()]
  const receipts = []
  for (const i of [0, keys.length - 1]) {
    c.onTool(
      'dsh_await_result',
      { call_id: keys[i] },
      (r) => receipts.push({ error: !!r.isError, exact: r.content?.[0]?.text === repeated }),
      9000 + i,
    )
  }
  c.cancelTurn()
  emit('relayLimit', {
    retained,
    ready,
    receipts,
    recent: c.recent.bytes,
    postCancel: c.ready.size,
    units: c.readyBytes,
  })
})

await runCase('runtimeReconnect', async () => {
  const { rt, link, end } = await make()
  const create = async (id) => {
    action = (row, p) => {
      if (row.method === 'session/prompt')
        p.feed({ method: 'session/update', params: { sessionId: 'local', update: update(id, 'x') } })
    }
    const it = rt.stream({
      sessionId: id,
      messages: users,
      model: 'stub',
      tools: [],
      signal: AbortSignal.timeout(1200),
    })
    const first = await it.next()
    assert.equal(first.value.type, 'block-start', JSON.stringify(first.value))
    return { it, p: instance }
  }
  const done = ({ p }) => {
    const id = p.sent.find((row) => row.method === 'session/prompt').id
    p.feed({ id, result: { stopReason: 'end_turn' } })
  }
  const collect = async ({ it }) => {
    const r = { text: '', status: null }
    for await (const ev of it) {
      if (ev.type === 'finish') r.status = ev.reason.kind
      if (ev.type === 'text-delta') r.text += ev.text
    }
    return r
  }
  try {
    const old = await create('old')
    done(old)
    old.p.exit()
    old.p.finish()
    const fresh = await create('fresh')
    const previous = await collect(old)
    const owned = link.listeners.get('local') === rt.conversations.get('fresh:main')
    old.p.feed({ method: 'session/update', params: { sessionId: 'local', update: update('late', 'x') } })
    done(fresh)
    const current = await collect(fresh)
    emit('runtimeReconnect', { previous, current, owned, locks: rt.locks.size })
  } finally {
    end()
    action = () => {}
  }
})

await runCase('multiOwner', async () => {
  const { rt, link, peer, send, end } = await make()
  let prompts = 0
  action = (row) => {
    if (row.method === 'session/prompt') send('row' + ++prompts, 'x')
  }
  const start = async (id) => {
    const it = rt.stream({
      sessionId: id,
      model: 'stub',
      messages: users,
      tools: [],
      signal: AbortSignal.timeout(1500),
    })
    const first = await it.next()
    return { it, first: first.value }
  }
  const a = await start('first'),
    b = await start('second')
  const owner = link.listeners.get('local') === rt.conversations.get('first:main') ? 'first' : 'other'
  send('-line', 'x')
  for (const row of peer.sent.filter((r) => r.method === 'session/prompt'))
    peer.feed({ id: row.id, result: { stopReason: 'end_turn' } })
  const collect = async ({ it, first }) => {
    const r = { text: '', status: first.reason?.kind }
    for await (const ev of it) {
      if (ev.type === 'finish') r.status = ev.reason.kind
      if (ev.type === 'text-delta') r.text += ev.text
    }
    return r
  }
  emit('multiOwner', { owner, prompts, first: await collect(a), second: await collect(b) })
  end()
})

await runCase('httpLimit', async () => {
  const { rt, end } = await make()
  const c = await active()
  c.tenant = 'offline'
  c.secret = 'offline-test'
  rt.tenants.set(c.tenant, c)
  const out = {}
  for (const mode of ['header', 'chunks', 'batch']) {
    let reads = 0
    const headers = { authorization: 'Bearer offline-test' }
    if (mode === 'header') headers['content-length'] = String(64 * 1024 * 1024 + 1)
    const req = {
      url: '/mock/offline',
      headers,
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        if (mode === 'chunks') {
          const part = Buffer.alloc(256 * 1024, 32)
          for (let i = 0; i < 300; i++) {
            reads++
            yield part
          }
        } else {
          reads++
          yield Buffer.from(JSON.stringify(Array.from({ length: 257 }, (_, id) => ({ id, method: 'ping' }))))
        }
      },
    }
    const res = Object.assign(new EventEmitter(), {
      status: null,
      writeHead(status) {
        this.headersSent = true
        this.status = status
      },
      end() {
        this.writableEnded = true
        this.emit('close')
      },
    })
    await rt.auditHttp(req, res)
    out[mode] = { status: res.status, reads }
  }
  emit('httpLimit', out)
  c.cancelTurn()
  end()
})

await runCase('httpDisconnect', async () => {
  const { rt, end } = await make()
  const c = await active()
  c.tenant = 'offline'
  c.secret = 'offline-test'
  rt.tenants.set(c.tenant, c)
  const request = async () => {
    const body = [
      { id: 301, method: 'ping' },
      { id: 302, method: 'tools/call', params: { name: 'mock', arguments: { n: 7 } } },
    ]
    const req = {
      url: '/mock/offline',
      headers: { authorization: 'Bearer offline-test' },
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(body))
      },
    }
    const res = Object.assign(new EventEmitter(), {
      status: null,
      ends: 0,
      writes: [],
      afterEnd: 0,
      writeHead(status) {
        this.headersSent = true
        this.status = status
      },
      write(s) {
        if (this.writableEnded || this.closed) this.afterEnd++
        if (s.startsWith('event: message')) this.writes.push(JSON.parse(s.split('data: ')[1]).id)
        return true
      },
      end() {
        this.ends++
        this.writableEnded = true
        this.emit('close')
      },
    })
    await rt.auditHttp(req, res)
    return res
  }
  const first = await request()
  first.closed = true
  first.emit('close')
  const retry = await request(),
    n = c.openCalls.size
  const pending = [...c.openCalls.values()]
  c.deliverResults(pending.map((h) => ({ id: h.id, content: [{ type: 'text', text: 'done' }] })))
  const cached = await request()
  const summarize = (res) => ({ ids: res.writes, ends: res.ends, afterEnd: res.afterEnd })
  emit('httpDisconnect', {
    requests: n,
    pending: c.pendingToolRequests,
    open: c.openCalls.size,
    first: summarize(first),
    retry: summarize(retry),
    cached: summarize(cached),
  })
  c.cancelTurn()
  end()
})

clearTimeout(alarm)
const checks = {},
  failures = []
function check(name, test) {
  try {
    checks[name] = Boolean(test())
  } catch {
    checks[name] = false
  }
  if (!checks[name]) failures.push(name)
}
const r = report
for (const p of ['acp', 'codex']) {
  const d = r[p + 'Decoder']
  check(p + 'Utf8', () => d.multibyteBytes > 60000 && d.oversize && d.invalidUtf8 && d.nelDelivered === 0)
  check(p + 'Crlf', () => d.boundaryCRLF[0]?.id === 1)
  check(p + 'Coalescing', () => r[p + 'Coalescing'].semantics)
}
check('backlog', () => r.writeAtExactLimit.writes === 0)
check('rpcExit', () => r.rpcExit.unterminatedOK && r.rpcExit.pending === 0)
check(
  'late',
  () =>
    r.late.pending === 0 &&
    (acp ? r.rpcExit.staleDropped : r.late.lateReleases === 1 && r.late.lateIndex === 0),
)
for (const mode of ['normal', 'exit', 'doneThenExit']) {
  check(
    mode,
    () =>
      r[mode].visible === 'hello world' && r[mode].status === 'stop' && r[mode].events.includes('block-end'),
  )
}
check(
  'queueLimit',
  () =>
    r.queueLimit.queued === 0 &&
    r.queueLimit.units === 0 &&
    (acp
      ? r.queueLimit.kind === 'error' && !r.queueLimit.active
      : r.queueLimit.closed === 'INVALID_RESPONSE' && r.queueLimit.sharedOpen),
)
check(
  'runtimeReconnect',
  () =>
    r.runtimeReconnect.owned &&
    r.runtimeReconnect.locks === 0 &&
    r.runtimeReconnect.previous.text === 'old' &&
    r.runtimeReconnect.current.text === 'fresh' &&
    r.runtimeReconnect.previous.status === 'stop' &&
    r.runtimeReconnect.current.status === 'stop',
)
if (acp) {
  check('blockLimit', () => r.blockLimit.held === 0 && !r.blockLimit.active && r.blockLimit.queuedEnd === 0)
  check(
    'tools',
    () =>
      r.tool.responses.length === 4 &&
      r.tool.responses.every(([tag, error]) => error === ['B', 'C'].includes(tag)),
  )
  check('cache', () => r.tool.cachedUnitsBeforeCancel <= 4194304 && r.tool.cachedAfterCancel <= 256)
  check('retries', () => r.tool.retries[10].error && r.tool.retries[259].exact && r.tool.queued === 0)
  check('disconnect', () => r.failParked.released && !r.failParked.stale && r.failParked.duplicateRejected)
  check('history', () => r.history.mismatches.length === 0)
  check(
    'duplicates',
    () =>
      r.duplicates.open === 1 &&
      r.duplicates.extras <= 16 &&
      r.duplicates.replies === 512 &&
      r.duplicates.postCancel === 0,
  )
  check(
    'permission',
    () =>
      r.permission.active.decision === 'allow' &&
      r.permission.missing.decision !== 'allow' &&
      r.permission.retired.decision !== 'allow' &&
      r.permission.badOptions.alive,
  )
  check('afterPrompt', () => r.afterPrompt.visible === 'hello' && r.afterPrompt.status === 'stop')
  check('notification', () => r.notification.alive)
  check('metaLimit', () => r.metaLimit.retained < 1024 * 1024 && r.metaLimit.keys <= 512)
  check(
    'multiToolHttp',
    () =>
      r.multiToolHttp.ended === 1 &&
      r.multiToolHttp.afterEnd === 0 &&
      ((r.multiToolHttp.status === 200 && r.multiToolHttp.open === 2) ||
        (r.multiToolHttp.status >= 400 && r.multiToolHttp.open === 0)),
  )
  check(
    'relayLimit',
    () =>
      r.relayLimit.retained <= 64 * 1024 * 1024 &&
      r.relayLimit.postCancel === 0 &&
      r.relayLimit.units === 0 &&
      r.relayLimit.receipts[0].exact &&
      r.relayLimit.receipts[1].error,
  )
  check(
    'httpLimit',
    () =>
      r.httpLimit.header.reads === 0 &&
      r.httpLimit.chunks.reads === 257 &&
      Object.values(r.httpLimit).every((x) => x.status === 413),
  )
  check(
    'httpDisconnect',
    () =>
      r.httpDisconnect.requests === 1 &&
      r.httpDisconnect.open === 0 &&
      r.httpDisconnect.pending === 0 &&
      r.httpDisconnect.first.afterEnd === 0 &&
      [r.httpDisconnect.retry, r.httpDisconnect.cached].every(
        (x) => x.ends === 1 && x.afterEnd === 0 && x.ids.join(',') === '301,302',
      ),
  )
  check(
    'multiOwner',
    () =>
      r.multiOwner.owner === 'first' &&
      r.multiOwner.prompts === 1 &&
      r.multiOwner.first.text === 'row1-line' &&
      r.multiOwner.second.status === 'error',
  )
} else {
  for (const k of ['tool-string', 'tool-object'])
    check(k, () => r[k].published === 1 && r[k].signatureOK && r[k].idCount === 2)
  check(
    'tool-conflict',
    () => r['tool-conflict'].published === 0 && r['tool-conflict'].error === 'INVALID_REQUEST',
  )
  check(
    'retention',
    () =>
      r.retention.old.replied &&
      r.retention.old.error &&
      r.retention.recent.exact &&
      r.retention.resultUnits <= 4194304 &&
      r.retention.queued === 0,
  )
  check('startBatch', () => r.startBatch.visible === 'hello world' && r.startBatch.status === 'stop')
  for (const k of ['wrongTurn', 'missingDone', 'toolAndEof', 'loggedOut'])
    check(
      k,
      () =>
        r[k].tools === 0 &&
        r[k].visible === '' &&
        r[k].status === (k === 'loggedOut' ? 'INVALID_CREDENTIAL' : 'TRANSPORT'),
    )
  check('multiThreadTool', () => r.multiThreadTool.first.published + r.multiThreadTool.second.published <= 1)
}
for (const [name, v] of Object.entries(report)) if (v?.stack && !failures.includes(name)) failures.push(name)
report.validation = { checks: Object.keys(checks).length, failures }
console.log(JSON.stringify(report, null, 2))
if (failures.length && process.argv.includes('--strict')) process.exitCode = 1
