import { homedir } from 'node:os'
import { resolve as absolute } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import child from 'node:child_process'
import net from 'node:net'
import assert from 'node:assert/strict'
assert(homedir().startsWith(absolute('dist/perf-')), 'isolated home required')
assert.equal(process.env.DSH_YULIA_ENGINE, 'rust')
child.execFile =
  child.execFileSync =
  child.spawn =
  child.spawnSync =
    () => {
      throw Error('External process disabled')
    }
net.Socket.prototype.connect = () => {
  throw Error('Network disabled')
}
syncBuiltinESMExports()

assert(process.env.NODE_OPTIONS?.includes('offline.cjs'))
assert.equal((await import('../../../antigravity-acp/native.js')).engine, 'rust')
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
const file = pathToFileURL(resolve('antigravity-acp/index.js')).href
const hooks = registerHooks({
  load(url, ctx, next) {
    if (url === file)
      return {
        format: 'module',
        shortCircuit: true,
        source:
          readFileSync(new URL(file), 'utf8') +
          '\nexport {Conversation, continuationResults, Runtime, samePrefix, snapshotOf}\n',
      }
    return next(url, ctx)
  },
})
const { Conversation, continuationResults, Runtime, samePrefix, snapshotOf } = await import(file)
hooks.deregister()
const session = new Conversation('offline')
session.link = { agentVersion: '1.6.0', notify() {} }
session.sessionId = 'local'
session.activeTurn = await session.beginTurn()
session.streaming = true
{
  const { captureHistory } = await import('../../../antigravity-acp/history.js')
  const result = (id) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'ok' }] })
  const sampleBase = { role: 'user', content: [{ type: 'text', text: 'test' }] }
  let seed = 47
  const rnd = (n = 8) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
  let dif = 0,
    cases = 0
  for (let i = 0; i < 1600; i++) {
    session.openCalls.clear()
    const wanted = 1 + rnd(9)
    for (let k = 0; k < wanted; k++) session.openCalls.set('k' + k, { announced: true })
    const count = rnd(23)
    const messages = [sampleBase]
    for (let k = 0; k < count; k++) messages.push(result('k' + rnd(wanted + 3)))
    const prefixLength = rnd(messages.length + 1)
    const stored = captureHistory(messages.slice(0, prefixLength)).snapshot()
    for (const turn of [captureHistory(messages), captureHistory(messages, stored)]) {
      let jstatus = {},
        rstatus = {}
      let j = continuationResults(messages, session, null, jstatus)
      let r = continuationResults(messages, session, turn, rstatus)
      if (JSON.stringify(j) !== JSON.stringify(r) || jstatus.invalid !== rstatus.invalid) {
        dif++
        if (dif <= 2) console.log({ messages, j, r, jstatus, rstatus })
      }
      cases++
    }
  }
  console.log({ cases, dif })
  assert.equal(dif, 0)
  assert.equal(cases, 3200)
}
{
  const { captureHistory } = await import('../../../antigravity-acp/history.js')
  const rt = new Runtime(
    {},
    { id: 'audit', provider: 'probe', staticModels: true, modelId: 'stub', mcpPort: 1 },
  )
  Object.defineProperty(rt, 'store', { value: new Map() })
  rt.isLocal = true
  rt.deferBridge = false
  rt.workspace = () => '/tmp/offline'
  rt.catalog = { ingestAcpSession() {} }
  const u = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
  const baseline = snapshotOf([u('first')])
  for (const tail of [
    [u('q')],
    [{ ...u('summary'), source: { kind: 'compact-checkpoint', compactionId: 'cp1' } }, u('q')],
    [{ role: 'assistant', source: { provider: 'other' }, content: [{ type: 'text', text: 'reply' }] }, u('q')],
  ]) {
    const calls = []
    const c = new Conversation('offline')
    c.link = {
      agentVersion: '1.6.0',
      async start() {},
      register() {},
      request: async (m) => {
        calls.push(m)
        return { sessionId: m === 'session/resume' ? 'old' : 'new' }
      },
    }
    rt.store.set(rt.persistedKey(c.key), { baseline, sessionId: 'old' })
    const messages = [u('first'), ...tail],
      history = captureHistory(messages)
    await rt.ensureSession(c, [], { messages, history })
    assert.equal(c.sessionId, tail.length === 1 ? 'old' : 'new')
    console.log('test', tail[0]?.source ?? 'normal', history.compare(baseline), calls, c.sessionId)
  }
  clearInterval(rt.sweeper)
}
session.openCalls.clear()
session.cancelTurn()
