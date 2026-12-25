import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'

// Use the production dispatcher without exposing extra plugin entry points.
// No front, host, configuration changes or network calls are needed.
const source = new URL('../index.js', import.meta.url)
const body = readFileSync(source, 'utf8').replace(/from '(\.\/[^']+)'/g,
  (_, name) => "from '" + new URL(name, source).href + "'")
  .replace('class Runtime {', 'class Runtime { testHttp(req,res) { return this.#http(req,res) }') +
  '\nexport { Conversation, Runtime }\n'
const { Conversation, Runtime } = await import('data:text/javascript;base64,' + Buffer.from(body).toString('base64'))
function active(t) {
  const conversation = new Conversation(t.name)
  conversation.activeTurn = conversation.epoch
  t.after(() => conversation.cancelTurn())
  return conversation
}
const result = (id, text = 'done') => ({ id, content: [{ type: 'text', text }], isError: false })
const sole = conversation => {
  assert.equal(conversation.openCalls.size, 1)
  return conversation.openCalls.values().next().value
}

test('MCP retries bind to the original wire name and full arguments before alias resolution', t => {
  const c = active(t)
  for (const id of [0, '0', 23, '23', '', 'r'.repeat(600)]) {
    const replies = []
    const send = (name, args) => c.onTool(name, args, value => replies.push(value), id)
    const args = { name: 'read', arguments: { path: 'first', range: [5, 1] } }
    const clone = { arguments: { range: [5, 1], path: 'first' }, name: 'read' }
    send('dsh_call_tool', args)
    send('dsh_call_tool', clone)
    const call = sole(c)
    assert.equal(call.name, 'read')
    assert.equal(replies.length, 0)
    send('dsh_call_tool', { ...args, name: 'write' })
    send('dsh_call_tool', { name: 'read', arguments: { range: [1, 5], path: 'first' } })
    send('read', args.arguments)
    assert.deepEqual(replies.map(r => r.isError), [true, true, true])
    const answer = 'secret-' + typeof id + String(id)
    c.deliverResults([result(call.id, answer)])
    send('dsh_call_tool', clone)
    send('dsh_call_tool', { name: 'read', arguments: { range: [5, 1], path: 'second' } })
    assert.deepEqual(replies.map(r => r.isError), [true, true, true, false, false, false, true])
    for (const reply of replies) assert.equal(reply.content[0].text === answer, !reply.isError)
    assert.equal(c.openByRequest.size, 0)
    assert.equal(c.busy, false)
  }
  assert.equal(c.recent.size, 6)
})

test('MCP retries receive the same reply after dropped listeners or a cancelled call', t => {
  const c = active(t)
  const replies = []
  const receive = payload => replies.push(payload)
  c.onTool('read', {}, () => { throw Error('gone') }, 23)
  c.onTool('read', {}, receive, 23)
  c.deliverResults([result(sole(c).id)])
  c.onTool('read', {}, receive, 23)
  assert.deepEqual(replies.map(r => r.isError), [false, false])
  c.onTool('write', {}, receive, 24)
  c.cancelTurn()
  c.activeTurn = ++c.epoch
  c.onTool('write', {}, receive, 24)
  assert.deepEqual(replies.map(r => r.isError), [false, false, true, true])
  assert.equal(c.busy, false)
  assert.equal(c.openByRequest.size, 0)
})

test('MCP await_result retries join pending waits and replay one collected reply', t => {
  const c = active(t)
  const replies = []
  const receive = payload => replies.push(payload)
  for (const pending of [true, false]) {
    const request = pending ? 'a' : 'b'
    c.onTool('run', {}, receive, request)
    const call = sole(c)
    call.relayed = true
    call.respond = undefined
    const wait = () => c.onTool('dsh_await_result', { call_id: call.id }, receive, request + '-wait')
    if (pending) { wait(); wait() }
    c.deliverResults([result(call.id)])
    wait()
    if (!pending) { wait(); wait() }
    c.onTool('write', {}, receive, request + '-wait')
    assert.equal(c.openByRequest.size, 0)
    assert.equal(c.busy, false)
  }
  assert.deepEqual(replies.map(r => r.isError), [false, false, false, true, false, false, false, true])
})

test('MCP caches at most 4 MiB while preserving 256 recent ids, even on oversized replies', t => {
  const c = active(t)
  const payload = 'x'.repeat(560000)
  const request = (id, receive = () => {}) => c.onTool('read', { id }, receive, id)
  for (let id = 0; id < 260; id++) {
    request(id)
    c.deliverResults([result(sole(c).id, payload + id)])
  }
  const limit = 4 * 1024 * 1024
  const retained = [...c.recent.values()].filter(entry => entry.payload)
  assert.equal(c.recent.size, 256)
  assert.equal(retained.length, 7)
  assert.ok(c.recent.bytes <= limit)
  assert.equal(c.recent.bytes, retained.reduce((sum, entry) => sum + entry.bytes, 0))
  const replies = []
  const receive = payload => replies.push(payload)
  request(259, receive)
  request(4, receive)
  assert.deepEqual(replies.map(r => r.isError), [false, true])
  assert.match(replies[1].content[0].text, /already completed/)
  assert.equal(c.busy, false)
  const previous = c.recent.bytes
  request(260)
  c.deliverResults([{ id: sole(c).id, content: [{ type: 'image', data: 'a'.repeat(limit), mimeType: 'image/png' }] }])
  assert.equal(c.recent.bytes, previous)
  request(260, receive)
  assert.equal(replies[2].isError, true)
  assert.equal(c.busy, false)
  request(261)
  c.deliverResults([result(sole(c).id, '中'.repeat(1_500_000))])
  request(261, receive)
  assert.equal(replies[3].isError, true)
  c.fail(new Error('gone'))
  assert.equal(c.recent.size, 0)
  assert.equal(c.recent.bytes, 0)
})

test('a flood of concurrent retries and result collectors cannot retain unbounded callbacks', t => {
  const c = active(t)
  const replies = []
  const receive = value => replies.push(value.isError)
  c.onTool('read', {}, receive, 0)
  const call = sole(c)
  for (let i = 0; i < 511; i++) c.onTool('read', {}, receive, 0)
  for (let i = 0; i < 512; i++) c.onTool('dsh_await_result', { call_id: call.id }, receive, i + 1)
  assert.equal(call.extraResponders.length, 16)
  assert.equal(c.awaiters.get(call.id).length, 16)
  assert.equal(replies.length, 1024 - 33)
  assert.ok(replies.every(Boolean))
  c.deliverResults([result(call.id)])
  assert.equal(replies.length, 1024)
  assert.ok(replies.slice(-33).every(v => v === false))
  assert.equal(c.busy, false)
  assert.equal(c.openByRequest.size, 0)
})

test('the per-session cap includes ordinary calls, pending collectors, retries and unclaimed results', t => {
  const c = active(t)
  const errors = []
  const receive = value => { if (value.isError) errors.push(value.content[0].text) }
  c.onTool('read', {}, receive, 0)
  const first = sole(c)
  c.onTool('read', {}, receive, 0)
  c.onTool('dsh_await_result', { call_id: first.id }, receive, 'collector')
  c.onTool('dsh_await_result', { call_id: first.id }, receive, 'collector')
  for (let i = 1; i <= 4092; i++) c.onTool('read', { i }, receive, i)
  assert.equal(c.pendingToolRequests, 4096)
  assert.equal(c.openCalls.size, 4093)
  c.onTool('read', {}, receive, 0)
  c.onTool('dsh_await_result', { call_id: first.id }, receive, 'new-collector')
  c.onTool('write', {}, receive, 'new-call')
  assert.equal(errors.length, 3)
  assert.ok(errors.every(v => /pending MCP requests/.test(v)))
  assert.equal(c.openCalls.size, 4093)
  assert.equal(c.openByRequest.size, 4094)
  c.deliverResults([result(first.id)])
  assert.equal(c.pendingToolRequests, 4092)
  for (let i = 0; i < 4; i++) c.onTool('read', {}, receive, 'more-' + i)
  const relay = c.openCalls.values().next().value
  relay.relayed = true
  relay.respond = undefined
  c.deliverResults([result(relay.id)])
  assert.equal(c.pendingToolRequests, 4095)
  assert.equal(c.ready.size, 1)
  c.onTool('read', {}, receive, 'extra')
  assert.equal(errors.length, 4)
  c.onTool('dsh_await_result', { call_id: relay.id }, receive, 'collect-now')
  c.onTool('read', {}, receive, 'extra')
  assert.equal(errors.length, 4)
  assert.equal(c.pendingToolRequests, 4096)
  c.cancelTurn()
  assert.equal(c.pendingToolRequests, 0)
  assert.equal(c.pendingToolUnits, 0)
  assert.equal(c.busy, false)
})

test('the 64 Mi UTF-16 tool argument budget is shared, reversible and independent of call count', t => {
  const c = active(t)
  const data = '字'.repeat(1024 * 1024)
  const errors = []
  const receive = payload => { if (payload.isError) errors.push(payload.content[0].text) }
  for (let i = 0; i < 64; i++) c.onTool('write', { data }, receive, i)
  assert.equal(c.pendingToolRequests, 63)
  assert.equal(c.openCalls.size, 63)
  assert.equal(errors.length, 1)
  assert.match(errors[0], /arguments exceed/)
  assert.ok(c.pendingToolUnits > data.length * 63 && c.pendingToolUnits <= data.length * 64)
  const ids = [...c.openCalls.keys()]
  c.deliverResults([result(ids.shift())])
  c.onTool('write', { data }, receive, 63)
  assert.equal(c.openCalls.size, 63)
  assert.equal(errors.length, 1)
  c.deliverResults([...c.openCalls.keys()].map(id => result(id)))
  assert.equal(c.pendingToolRequests, 0)
  assert.equal(c.pendingToolUnits, 0)
  assert.equal(c.busy, false)
})

test('delayed results awaiting collection are bounded and report overflow without rerunning tools', t => {
  const c = active(t)
  const data = 'x'.repeat(1024 * 1024)
  const ids = []
  for (let i = 0; i < 66; i++) {
    c.onTool('write', { i }, () => {}, i)
    const call = sole(c)
    ids.push(call.id)
    call.relayed = true
    call.respond = undefined
    c.deliverResults([result(call.id, data)])
  }
  assert.equal(c.ready.size, 66)
  assert.ok(c.readyBytes > 63 * data.length && c.readyBytes <= 64 * data.length)
  const replies = []
  for (const call_id of ids) c.onTool('dsh_await_result', { call_id }, r => replies.push(r))
  assert.ok(replies.slice(0, 63).every(r => r.content[0].text === data))
  assert.ok(replies.slice(63).every(r => r.isError && /completed/.test(r.content[0].text)))
  assert.equal(c.readyBytes, 0)
  assert.equal(c.busy, false)
})

function bridge(t) {
  const c = active(t)
  const runtime = new Runtime({ logger:{ info() {} } }, {id:'test',provider:'offline',staticModels:true})
  runtime.tenants.set(c.tenant, c)
  t.after(() => clearInterval(runtime.sweeper))
  async function post(body, request = {}) {
    const req = {
      url: '/test/' + c.tenant,
      headers: { authorization: 'Bearer ' + c.secret, ...request.headers },
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        if (request.chunks) yield* request.chunks()
        else yield Buffer.from(JSON.stringify(body))
      },
    }
    const res = Object.assign(new EventEmitter(), {
      writes: [], ends: 0, afterClose: 0,
      writeHead(status, headers) { this.headersSent = true; this.status = status; this.headers = headers },
      write(message) { if (this.gone || this.writableEnded) this.afterClose++; this.writes.push(message); return true },
      end(payload) { this.ends++; this.payload = payload; this.writableEnded = true; this.emit('finish'); this.emit('close') },
      drop() { this.gone = true; this.emit('close') },
      events() { return this.writes.filter(s => s.startsWith('event:')).map(s => JSON.parse(s.split('data: ')[1])) },
    })
    await runtime.testHttp(req, res)
    return res
  }
  return { c, post }
}

const tool = (id, name = 'read') => ({ jsonrpc:'2.0', id, method:'tools/call', params:{ name, arguments:{ source:id } } })
test('mixed MCP batches share one SSE response, including cached and out-of-order replies', async t => {
  const { c, post } = bridge(t)
  const res = await post([tool(0), {id:'ping',method:'ping'}, tool('0'), {method:'notify'}])
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'text/event-stream')
  assert.equal(res.ends, 0)
  const calls = [...c.openCalls.values()]
  assert.equal(calls.length, 2)
  c.deliverResults([result(calls[1].id, 'string')])
  assert.equal(res.ends, 0)
  c.deliverResults([result(calls[0].id, 'number')])
  assert.equal(res.ends, 1)
  assert.equal(res.afterClose, 0)
  assert.deepEqual(res.events().map(m => [m.id, m.result.content?.[0].text]), [['ping',undefined],['0','string'],[0,'number']])
  const cached = await post([tool(0), tool('0'), tool(1)])
  assert.equal(cached.ends, 0)
  assert.equal(cached.events().length, 2)
  c.deliverResults([result(sole(c).id)])
  assert.equal(cached.ends, 1)
  assert.deepEqual(cached.events().map(m => m.id), [0,'0',1])
  const ordinary = await post([{ id:0, method:'ping' }, { id:'0', method:'ping' }])
  assert.deepEqual(JSON.parse(ordinary.payload).map(m => m.id), [0, '0'])
  assert.equal(ordinary.ends, 1)
})

test('a dropped MCP socket cannot receive later writes or trigger a second execution', async t => {
  const { c, post } = bridge(t)
  const first = await post(tool('abc'))
  const call = sole(c)
  first.drop()
  const retry = await post(tool('abc'))
  assert.equal(sole(c), call)
  c.deliverResults([result(call.id)])
  assert.equal(first.afterClose, 0)
  assert.equal(first.ends, 0)
  assert.equal(retry.ends, 1)
  assert.equal(retry.events()[0].result.content[0].text, 'done')
  const final = await post(tool('abc'))
  assert.equal(final.ends, 1)
  assert.deepEqual(final.events(), retry.events())
  assert.equal(c.busy, false)
})

test('MCP rejects oversized or malformed requests before any member is dispatched', async t => {
  const { c, post } = bridge(t)
  const tooMany = await post(Array.from({length:257}, (_,id) => tool(id)))
  assert.equal(tooMany.status, 413)
  const malformed = await post([tool(0), null])
  assert.equal(malformed.status, 400)
  let read = 0
  const chunk = Buffer.alloc(1024 * 1024)
  function* chunks() { for (let i = 0; i < 80; i++) { read++; yield chunk } }
  const declared = await post(null, { headers:{ 'content-length': String(64 * chunk.length + 1) }, chunks })
  assert.equal(declared.status, 413)
  assert.equal(read, 0)
  const chunked = await post(null, { chunks })
  assert.equal(chunked.status, 413)
  assert.equal(read, 65)
  assert.equal(c.busy, false)
  assert.equal(c.pendingToolRequests, 0)
})

test('an early relay notice still dispatches one tool and limits the lifetime of retry listeners', async t => {
  const original = { DSH_AGY_RELAY_AFTER_MS:process.env.DSH_AGY_RELAY_AFTER_MS, DSH_AGY_PARK_SETTLE_MS:process.env.DSH_AGY_PARK_SETTLE_MS }
  let c
  try {
    process.env.DSH_AGY_RELAY_AFTER_MS = '5'
    process.env.DSH_AGY_PARK_SETTLE_MS = '20'
    const probe = await import('data:text/javascript;base64,' + Buffer.from(body + '\n// relay timer').toString('base64'))
    c = new probe.Conversation('timers')
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  c.activeTurn = c.epoch
  c.streaming = true
  t.after(() => c.cancelTurn())
  const replies = []
  const receive = value => replies.push(value.content[0].text)
  c.onTool('slow', {}, receive, 0)
  const units = c.pendingToolUnits
  c.onTool('slow', {}, receive, 0)
  await new Promise(resolve => setTimeout(resolve, 45))
  const call = sole(c)
  assert.equal(call.relayed, true)
  assert.equal(call.announced, true)
  assert.equal(call.extraResponders.length, 0)
  assert.equal(c.pendingToolRequests, 1)
  assert.equal(c.pendingToolUnits, units)
  c.onTool('slow', {}, receive, 0)
  assert.equal(replies.length, 3)
  assert.ok(replies.every(text => text.includes('Still running') && text.includes(call.id)))
  c.deliverResults([result(call.id)])
  c.onTool('dsh_await_result', {call_id:call.id}, receive, 1)
  assert.equal(replies[3], 'done')
  assert.equal(c.pendingToolRequests, 0)
  assert.equal(c.pendingToolUnits, 0)
})
