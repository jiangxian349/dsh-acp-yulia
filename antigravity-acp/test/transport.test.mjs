// Test both grammars identically. No credentials, real CLI, or external traffic.
import assert from 'node:assert/strict'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { native, engine } from '../native.js'
import { RpcReader, writeRpc } from '../transport.js'

const utf8 = value => Buffer.from(value, 'utf8')
const wire = rows => utf8(rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n')
const gpt = (id, text) => ({ method: 'item/agentMessage/delta',
  params: { threadId: 'session', turnId: 'turn', itemId: id, delta: text } })
const acp = (id, text) => ({ method: 'session/update',
  params: { sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } } } })

test('the selected engine is actually loaded, validated and usable in new JS isolates', async () => {
  const choice = process.env.DSH_YULIA_ENGINE || 'auto'
  if (choice !== 'auto') assert.equal(choice, engine)
  assert.equal(engine === 'rust', Boolean(native))
  const entry = new URL('../transport.js', import.meta.url).href
  const code = [
    "import { parentPort } from 'node:worker_threads'",
    "import { RpcReader } from " + JSON.stringify(entry),
    "const reader = new RpcReader('codex', ({id}) => parentPort.postMessage(id))",
    "reader.push(Buffer.from('{\"id\":123}\\n')); reader.end()",
  ].join('\n')
  await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    let value
    const worker = new Worker(new URL('data:text/javascript;base64,' + Buffer.from(code).toString('base64')))
    worker.on('message', data => { value = data })
    worker.on('error', reject)
    worker.on('exit', status => status === 0 && value === 123 ? resolve() : reject(Error('worker failed ' + status)))
  })))
})

test('NEL before JSON must never turn a wrapper banner into an RPC', () => {
  const events = []
  const data = utf8('\u0085{"method":"test","id":1}\n')
  const codex = new RpcReader('codex', event => events.push(event))
  assert.throws(() => codex.push(data), { code:'TRANSPORT' })
  const acp = new RpcReader('acp', event => events.push(event))
  acp.push(data)
  acp.end()
  assert.equal(events.length, 0)
})

for (const [protocol, create] of [['codex', gpt], ['acp', acp]]) {
  test(protocol + ' keeps event identity through arbitrary byte splits and short reads', () => {
    const sample = [
      create('1', 'same'), create('1', '中文🐟'), create('1', ' " '), create('2', '\ud83d'), create('2', '\udef0'),
      { id: 0, method: 'ask', params: { nested: [{ id: 0, text: '}\n{"method":"x"}' }] } },
      create('2', '\\'), create('2', '\n'), create('9', 'last'), { id: 8, result: 0 },
    ]
    const bytes = wire(sample)
    const view = rows => {
      const events = []
      for (const data of rows) {
        const id = protocol === 'codex' ? data.params?.itemId : data.params?.update?.messageId
        if (id == null) events.push(data)
        else {
          const delta = protocol === 'codex' ? data.params.delta : data.params.update.content.text
          if (events.at(-1)?.chunk === id) events.at(-1).text += delta
          else events.push({ chunk: id, text: delta })
        }
      }
      return events
    }
    const expected = view(sample)
    for (let stride = 1; stride <= 131; stride++) {
      const rows = []
      const reader = new RpcReader(protocol, value => rows.push(value))
      for (let i = 0; i < bytes.length; i += stride) reader.push(bytes.subarray(i, i + stride))
      reader.end()
      assert.deepEqual(view(rows), expected)
      assert.equal(reader.buffered, 0)
    }
    if (native) {
      const rows = []
      const reader = new RpcReader(protocol, value => rows.push(value))
      reader.push(wire([create('1', 'a'), create('1', 'b')]))
      assert.deepEqual(rows, [create('1', 'ab')])
      reader.end()
    }
  })

  test(protocol + ' enforces byte limits and drops partial state on error, shutdown and reconnect', () => {
    const result = []
    const sink = m => result.push(m)
    const first = new RpcReader(protocol, sink, 8)
    first.push(utf8('{"id":7}'))
    assert.equal(first.buffered, 8)
    first.push(utf8('\n'))
    assert.deepEqual(result, [{ id: 7 }])
    first.push(utf8('{"id":'))
    assert.throws(() => first.push(utf8('444}')), { code: 'TRANSPORT' })
    assert.equal(first.buffered, 0)
    first.push(utf8('8}\n'))
    first.end()
    const malformed = new RpcReader(protocol, sink)
    assert.throws(() => malformed.push(Buffer.from([123, 255, 125, 10])), { code: 'TRANSPORT' })
    const second = new RpcReader(protocol, sink)
    second.push(utf8('{"id":9}'))
    second.end()
    second.end()
    assert.deepEqual(result, [{ id: 7 }, { id: 9 }])
    const live = new RpcReader(protocol, row => { sink(row); live.close() })
    live.push(utf8('{"id":10}\n{"id":11}\n'))
    assert.equal(result.length, 3)
    assert.deepEqual(result.at(-1), { id: 10 })
    assert.throws(() => new RpcReader(protocol, sink, -1))
  })

  test(protocol + ' excludes the CRLF delimiter even at a split maximum-size frame', () => {
    for (let offset = 0; offset <= 10; offset++) {
      const received = []
      const reader = new RpcReader(protocol, row => received.push(row), 8)
      const bytes = utf8('{"id":0}\r\n')
      reader.push(bytes.subarray(0,offset))
      reader.push(bytes.subarray(offset))
      reader.end()
      assert.deepEqual(received, [{ id:0 }])
    }
    if (protocol === 'acp') {
      const extra = new RpcReader(protocol, () => assert.fail(), 8)
      extra.push(utf8('{"id":0}\r'))
      assert.throws(() => extra.push(utf8('0\n')), {code:'TRANSPORT'})
    }
  })

  test(protocol + ' does not promote text or malformed lines into RPC requests', () => {
    for (const bad of ['not found', 'null', '[]', '1', '{}, {"method":"tool","id":3}', '{"id":1} xx']) {
      const seen = []
      const reader = new RpcReader(protocol, value => seen.push(value))
      const push = () => reader.push(utf8(bad + '\n{"id":2}\n'))
      if (protocol === 'codex') {
        assert.throws(push, e => e.code === 'TRANSPORT' && !e.message.includes(bad))
        assert.deepEqual(seen, [])
      } else {
        push()
        assert.deepEqual(seen, [{ id: 2 }])
      }
      reader.close()
    }
  })
}

test('a blocked or closed pipe fails before queueing another operation', () => {
  const sent = []
  const pipe = { write: data => sent.push(data), writableLength: 0 }
  writeRpc(pipe, '{}')
  pipe.writableLength = 64 * 1024 * 1024
  assert.throws(() => writeRpc(pipe, '{}'), { code: 'TRANSPORT' })
  pipe.writableLength = 0
  pipe.writableEnded = true
  assert.throws(() => writeRpc(pipe, '{}'), { code: 'TRANSPORT' })
  assert.deepEqual(sent, ['{}\n'])
})
