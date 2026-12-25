// Run under tools/perf/isolate.ps1. The only child is the local mock.
// Use identical mocks and isolation for the baseline, source and packaged entries.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

assert.ok(
  homedir().startsWith(resolve('dist/perf-')) &&
    tmpdir().startsWith(resolve('dist/perf-')) &&
    process.env.NODE_OPTIONS?.includes('offline.cjs'),
  'use tools/perf/isolate.ps1',
)
const [tree = '.', count = '100', width = '12'] = process.argv.slice(2)
const rounds = Number(count),
  sessions = Number(width)
assert.ok([rounds, sessions].every((n) => Number.isSafeInteger(n) && n > 0) && sessions <= 32)
mkdirSync('dist/perf-rust', { recursive: true })
const dir = mkdtempSync(resolve('dist/perf-rust/soak-'))
const fixture = fileURLToPath(new URL('../../antigravity-acp/test/mock-agy-acp.mjs', import.meta.url))
Object.assign(process.env, {
  DSH_AGY_WARMUP: '0',
  DSH_AGY_DOCTOR: '0',
  DSH_AGY_DYNAMIC_MODELS: '0',
  DSH_AGY_QUIET_MS: '0',
  DSH_AGY_PARK_SETTLE_MS: '10',
  DSH_AGY_MAX_SESSIONS: String(sessions),
  DSH_AGY_MAX_SESSIONS_HARD: String(sessions),
  DSH_AGY_SESSION_STORE: join(dir, 'sessions.json'),
  MOCK_STATE: join(dir, 'state.json'),
  DSH_AGY_ACP_COMMAND: 'node "' + fixture + '"',
})
const { apply } = await import(pathToFileURL(resolve(tree, 'antigravity-acp/index.js')))
let adapter
const cleanups = [],
  faults = []
const onReject = (e) => faults.push(e)
process.on('unhandledRejection', onReject)
apply({
  effect(fn) {
    cleanups.unshift(fn())
  },
  logger: { info() {} },
  get() {},
  llm: {
    registerAdapter(_id, value) {
      adapter = value
      return () => {}
    },
  },
})
const tools = [
  {
    name: 'echo',
    description: 'Local echo probe',
    parameters: { type: 'object', properties: { probe: { type: 'boolean' } } },
  },
]
const histories = Array.from({ length: sessions }, () => [])
const text = (value) => [{ type: 'text', text: value }]
const ids = new Set()
const handles = () =>
  process.getActiveResourcesInfo().filter((k) => k === 'ProcessWrap' || k === 'TCPServerWrap')
const baseline = handles()
const collect = () => {
  global.gc?.()
  const { heapUsed, rss, external } = process.memoryUsage()
  return { heapUsed, rss, external }
}
async function stream(key, messages, want) {
  const blocks = [],
    reasons = []
  let answer = ''
  for await (const event of adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: key,
    messages,
    tools,
    reasoningEffort: 'medium',
    signal: AbortSignal.timeout(12000),
  })) {
    if (event.type === 'block-end') blocks.push(event.block)
    if (event.type === 'finish') reasons.push(event.reason)
    if (event.type === 'text-delta') answer += event.text
  }
  assert.deepEqual(
    reasons.map((r) => r.kind),
    [want],
    key + ' ' + JSON.stringify(reasons),
  )
  return { calls: blocks.filter((b) => b.type === 'tool-call'), answer }
}
const samples = []
try {
  for (let i = 0; i < rounds; i++) {
    await Promise.all(
      histories.map(async (msg, j) => {
        const key = 'soak-' + j + ':main',
          value = 'session-' + j + '-round-' + i
        msg.push({ role: 'user', content: text('KW_TOOL:mcp_dsh_echo ' + value) })
        const { calls } = await stream(key, msg, 'tool-calls')
        assert.equal(calls.length, 1)
        const [call] = calls
        assert.equal(call.name, 'echo')
        assert.ok(call.id && !ids.has(key + '|' + call.id))
        ids.add(key + '|' + call.id)
        msg.push(
          { role: 'assistant', content: [call] },
          { role: 'tool', toolCallId: call.id, content: text(value) },
        )
        const result = await stream(key, msg, 'stop')
        assert.equal(result.answer, 'TOOL_RESULT: ' + value)
        assert.equal(result.calls.length, 0)
        msg.push({ role: 'assistant', content: text(result.answer) })
      }),
    )
    if (i === 0 || i === rounds - 1 || (i + 1) % 25 === 0) samples.push({ round: i + 1, ...collect() })
  }
} finally {
  for (const off of cleanups) await off?.()
}
for (let retry = 0; retry < 100 && handles().length > baseline.length; retry++) await delay(25)
await delay(40)
process.off('unhandledRejection', onReject)
assert.deepEqual(handles().sort(), baseline.sort())
assert.deepEqual(faults, [])
assert.equal(ids.size, rounds * sessions)
console.log(
  JSON.stringify({
    tree: resolve(tree),
    engine: process.env.DSH_YULIA_ENGINE,
    sessions,
    rounds,
    roundTrips: ids.size,
    quietMs: 0,
    parkMs: 10,
    samples,
    end: collect(),
    leakedProcessOrServerHandles: 0,
    unhandledRejections: 0,
  }),
)
