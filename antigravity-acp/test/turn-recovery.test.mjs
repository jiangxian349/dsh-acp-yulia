import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'acp-turn-recovery-'))
process.env.DSH_AGY_ACP_COMMAND = 'node "mock-agy-acp.mjs"'
process.env.DSH_AGY_LOCAL_FILE = join(tmp, 'no-config.json')
process.env.DSH_AGY_SESSION_STORE = join(tmp, 'store.json')
process.env.DSH_AGY_WARMUP = '0'

// Keep the public provider API unchanged. This probe never calls start().
const file = new URL('../index.js', import.meta.url)
const code = readFileSync(file, 'utf8').replace(/from '(\.\/[^']+)'/g,
  (_, name) => "from '" + new URL(name, file).href + "'") + '\nexport { Runtime, continuationResults, permissionOutcome }\n'
const { Runtime, continuationResults, permissionOutcome } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
test.after(() => rmSync(tmp, { recursive: true, force: true }))
const runtime = () => {
  const rt = new Runtime({ logger: { info() {} } }, { id: 'test', provider: 'fake', staticModels: true })
  Object.defineProperty(rt, 'store', { value: new Map() })
  return rt
}

test('permissions only apply to the live prompt and a recognized, single-use option', () => {
  const c = { sessionId: 's', activeTurn: 4, generation: 7, refusals: [] }
  const params = { sessionId: 's', toolCall: { toolName: 'search_web' }, options: [
    {kind:'allow_always',optionId:'all'}, {kind:'allow_once',optionId:'once'}, {kind:'reject_once',optionId:'no'},
  ] }
  assert.equal(permissionOutcome(c, params).optionId, 'once')
  for (const owner of [undefined, {...c, activeTurn:undefined}, {...c, confirmedPrompt:7}, {...c, disposed:true},
    {...c, sessionId:'x'}, {...c, failed:Error('gone')}]) assert.equal(permissionOutcome(owner, params).optionId, 'no')
  for (const name of [['search_web'], {toString:null}, 'not_search_web']) {
    assert.equal(permissionOutcome(c, {...params, toolCall:{toolName:name}}).optionId, 'no')
  }
  for (const options of [{}, null, [null], [{kind:'allow_always',optionId:'all'}]]) {
    assert.equal(permissionOutcome(c,{...params, options}).outcome, 'cancelled')
  }
})

test('front exit settles calls, retries, awaiters and readers once, then allows a full replay', async () => {
  const rt = runtime()
  const c = rt.conversationFor({sessionId: 'gone'})
  c.reservations--
  c.sessionId = 'old'
  c.activeTurn = c.epoch = 9
  c.baseline = [1,2]
  c.recent.set('previous', {})
  c.ready.set('waiting', {})
  rt.store.set(rt.persistedKey(c.key), {sessionId: 'old'})
  const responses = []
  const respond = result => responses.push(result)
  c.onTool('read', {}, respond, 'A')
  c.onTool('read', {}, respond, 'A')
  c.onTool('write', {}, respond, 'B')
  const ids = [...c.openCalls.keys()]
  for (const call of c.openCalls.values()) call.announced = true
  c.onTool('dsh_await_result', {call_id: ids[0]}, respond)
  const pending = assert.rejects(c.next(), /gone/)
  const generation = c.generation
  c.fail(new Error('gone'))
  c.fail(new Error('gone'))
  await pending
  assert.ok(c.generation > generation)
  assert.equal(responses.length, 4)
  assert.ok(responses.every(p => p.isError))
  assert.equal(c.busy, false)
  assert.equal(c.sessionId, undefined)
  assert.equal(c.settle, undefined)
  assert.equal(c.lastMessageId, undefined)
  assert.equal(rt.store.has(rt.persistedKey(c.key)), false)
  for (const table of [c.openCalls, c.awaiters, c.openByRequest, c.ready, c.recent]) assert.equal(table.size, 0)
  assert.equal(continuationResults(ids.map(id => ({role:'tool',toolCallId: id, content:[]})), c), undefined)
  clearInterval(rt.sweeper)
})

test('EOF before or after the prompt microtask preserves only an acknowledged end_turn', async () => {
  for (const delayed of [true, false]) for (const complete of [true, false]) {
    const rt = runtime()
    const c = rt.conversationFor({sessionId: 'end'})
    let acknowledge
    c.sessionId = 'local'
    c.streaming = true
    c.link = { agentVersion:'1.6.0', notify() {}, unregister() {}, request(_method, _params, _timeout, ack) {
      return new Promise(resolve => { acknowledge = value => { ack(value); resolve(value) } })
    } }
    await c.beginTurn()
    const generation = c.generation
    const pending = c.requestPrompt([], 0).then(value => {
      if (c.generation === generation) c.finishPrompt(value, generation)
    })
    const update = text => c.onUpdate({sessionUpdate:'agent_message_chunk', messageId:'m', content:{type:'text',text}})
    update('hello')
    const chunks = (await c.next()).chunks
    update(' world')
    acknowledge({stopReason: complete ? 'end_turn' : 'max_tokens'})
    update(' must not cross the prompt reply')
    if (delayed) await pending
    const draining = c.detachCompleted()
    assert.equal(draining, complete)
    if (!draining) c.fail(new Error('lost'))
    await pending
    if (complete) {
      chunks.push(...(await c.next()).chunks, ...(await c.next()).chunks)
      assert.equal(chunks.filter(e=>e.type==='text-delta').map(e=>e.text).join(''), 'hello world')
      assert.equal(chunks.at(-1).block.text, 'hello world')
      assert.equal((await c.next()).kind, 'done')
    } else await assert.rejects(c.next(), /lost/)
    assert.equal(c.sessionId, undefined)
    await c.close()
    await assert.rejects(c.next(), /aborted/)
    clearInterval(rt.sweeper)
  }
})

test('native progress retains bounded labels and drops irrelevant or malformed payloads', async () => {
  const rt = runtime()
  const c = rt.conversationFor({sessionId:'metadata'})
  c.activeTurn = await c.beginTurn()
  const data = 'x'.repeat(256 * 1024)
  c.onUpdate({sessionUpdate:'agent_message_chunk', content:{type:'text',text:{}}})
  for (let i=0; i<600; i++) {
    c.onUpdate({ sessionUpdate:'tool_call', toolCallId:String(i), toolName:'mock', args:{data}, title:data })
  }
  c.onUpdate({sessionUpdate:'tool_call', toolCallId:'x', name:'search_web', args:{query:'needle',data}})
  assert.equal(c.toolCallMeta.size, 512)
  for (const meta of c.toolCallMeta.values()) {
    assert.equal(meta.args?.data, undefined)
    assert.ok((meta.title?.length ?? 0) <= 192)
  }
  assert.deepEqual(c.toolCallMeta.get('x').args, { query:'needle' })
  assert.ok(c.builtinCalls.length <= 64)
  c.cancelTurn()
  clearInterval(rt.sweeper)
})

test('eager consumption cannot grow a live assistant block without limit', async () => {
  const rt = runtime()
  const c = rt.conversationFor({sessionId:'huge'})
  c.activeTurn = await c.beginTurn()
  const piece = 'x'.repeat(256 * 1024)
  for (let i = 0; i <= 256; i++) {
    const event = c.next()
    c.onUpdate({sessionUpdate:'agent_message_chunk', messageId:'m', content:{type:'text',text:piece}})
    const data = await event
    assert.equal(data.kind, i === 256 ? 'error' : 'chunks')
  }
  assert.equal(c.activeTurn, undefined)
  assert.equal(c.text.text.length + c.queuedText + c.queue.length, 0)
  clearInterval(rt.sweeper)
})

test('cancelling a queued request cannot clear the owner stream or permit its eviction', async () => {
  const rt = runtime()
  const opts = {sessionId: 'lock', messages: [], tools: []}
  const owner = rt.conversationFor(opts)
  const release = await rt.lock(owner.key)
  owner.streaming = true
  try {
    const others = Array.from({ length: 40 }, () => new AbortController())
    const work = others.map(async signal => {
      const result = []
      for await (const item of rt.stream({ ...opts, signal: signal.signal })) result.push(item)
      return result.at(-1)?.reason?.kind
    })
    assert.equal(owner.reservations, 41)
    for (const c of others) c.abort()
    assert.deepEqual(await Promise.all(work), Array(40).fill('aborted'))
    assert.equal(owner.streaming, true)
    assert.equal(owner.busy, true)
    assert.equal(owner.reservations, 1)
  } finally {
    owner.streaming = false
    owner.reservations--
    release()
    clearInterval(rt.sweeper)
  }
  await Promise.all(rt.locks.values())
  assert.equal(owner.busy, false)
  assert.equal(rt.locks.size, 0)
})
