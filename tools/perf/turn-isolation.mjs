// Repeatable probe of late frames after a cancelled turn. Use only mock sessions.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'

const [src = '.', dest, loops = '100'] = process.argv.slice(2)
assert.ok(homedir().startsWith(resolve('dist/perf-')), 'Run tools/perf/isolate.ps1 first')
const file = pathToFileURL(resolve(src, 'antigravity-acp/index.js')).href
const hooks = registerHooks({
  load(url, context, next) {
    if (url === file)
      return {
        format: 'module',
        shortCircuit: true,
        source: readFileSync(new URL(file), 'utf8') + '\nexport { Conversation }\n',
      }
    return next(url, context)
  },
})
const { Conversation } = await import(file)
hooks.deregister()
const results = { iterations: Number(loops), lateText: 0, staleActivity: 0, wrongLiveText: 0, staleUsage: 0 }
const text = (messageId, text) => ({
  sessionUpdate: 'agent_message_chunk',
  messageId,
  content: { type: 'text', text },
})
for (let i = 0; i < results.iterations; i++) {
  const session = new Conversation('fixture-' + i)
  session.link = { agentVersion: '1.6.0', notify() {} }
  session.sessionId = 'local'
  session.activeTurn = await session.beginTurn()
  const old = 'interrupted-' + i
  session.onUpdate(text(old, 'interrupted'))
  session.cancelTurn()
  session.activeTurn = await session.beginTurn()
  session.lastUpdateAt = 7
  session.onUpdate(text(old, 'late'))
  if (session.stepText) results.lateText++
  if (session.lastUpdateAt !== 7) results.staleActivity++
  session.onUpdate({ sessionUpdate: 'usage_update', messageId: old, used: 100000, size: 101000 })
  if (session.lastUsageUsed === 100000) results.staleUsage++
  session.onUpdate(text('fresh-' + i, 'fresh'))
  if (!session.stepText.endsWith('fresh')) results.wrongLiveText++
  session.cancelTurn()
}
const report = { source: resolve(src), node: process.version, time: new Date(), results }
console.log(JSON.stringify(report))
if (dest) {
  mkdirSync(dirname(resolve(dest)), { recursive: true })
  writeFileSync(dest, JSON.stringify(report, null, 2))
}
if (resolve(src) === resolve('.')) assert.deepEqual(Object.values(results).slice(1), [0, 0, 0, 0])
