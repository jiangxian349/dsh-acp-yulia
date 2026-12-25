// In-process, alternating pairs. Only the adapter's CPU work is timed.
// Usage (repo root, after . ./tools/perf/isolate.ps1):
// node --expose-gc tools/perf/rust-acp-history.mjs [original-tree] [samples] [messages]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadAdapter } from '../../antigravity-acp/test/rust-acp-probe.mjs'

process.env.DSH_YULIA_ENGINE = 'rust'
const [before = '.', samplesArg = '21', messagesArg = '2400'] = process.argv.slice(2)
const samples = Math.max(5, Number(samplesArg))
const size = Math.max(8, Number(messagesArg))
const rust = await loadAdapter('rust')
const js = await loadAdapter('js', before)
const { captureHistory } = await import('../../antigravity-acp/history.js')
const dir = resolve('dist/perf-rust')
mkdirSync(dir, { recursive: true })
const content = text => [{ type: 'text', text }]
const messages = Array.from({ length: size }, (_, i) => {
  const role = ['user', 'assistant', 'tool', 'assistant'][i % 4]
  const envelope = i % 16 === 0 ? 'Current runtime context. ' : ''
  const parts = content(`${envelope}turn ${i} · ${('check process 状态🙂 step ' + i + '\n').repeat(24)}`)
  if (i % 4 === 1) parts.push({ type: 'tool-call', id: 'call-' + i, name: 'echo', arguments: { x: i } })
  return { id: 'message-' + i, role, content: parts, ...(role === 'tool' ? { toolCallId: 'call-' + (i-1) } : {}) }
})
const previous = { js: js.snapshotOf(messages), rust: captureHistory(messages).snapshot() }
const appended = [...messages, { id: 'follow-up', role: 'user', content: content('continue 最新要求') }]
const prompt = 'abc多语言😀'.repeat(64000)
const base64 = 'before: data:image/png;base64,' + 'bA5e64+/'.repeat(16_384) + ' after: keep this descriptive suffix'
const names = Array.from({ length: 600 }, (_, i) => `mcp__server-${i}__read-${i}`)
const registry = { js: new Set(names), rust: new rust.native.AcpTools(names) }
const api = { js, rust }
const report = {
  node: process.version, engine: rust.native.engineId(), before: resolve(before),
  date: new Date(), messages: size, samples, transcriptJsonBytes: Buffer.byteLength(JSON.stringify(messages)),
  scenarios: {},
}
const originalRows = entries => entries.map(({ blockHash, ...row }) => row)
assert.deepEqual(originalRows(JSON.parse(JSON.stringify(previous.rust))), originalRows(previous.js))
assert.equal(js.sanitizeToolText(base64), rust.sanitizeToolText(base64))
assert.equal(js.fitInbandSystemPrompt(prompt), rust.fitInbandSystemPrompt(prompt))
const options = { maxBytes: 159744, preserveHead: true, dedupe: true }
assert.deepEqual(await js.renderTranscript(messages, null, options),
  await rust.renderTranscript(messages, null, { ...options, history: captureHistory(messages) }))
function p(rows, q) {
  return [...rows].sort((a, b) => a-b)[Math.ceil(q * rows.length) - 1]
}
async function paired(name, fn, count = 1, prepare = () => undefined) {
  const rounds = { js: [], rust: [] }
  for (let i = -7; i < samples; i++) {
    for (const engine of i%2 ? ['js', 'rust'] : ['rust', 'js']) {
      if (i === 0) global.gc?.()
      const input = prepare()
      const start = performance.now()
      const checksum = await fn(engine, count, input)
      const elapsed = (performance.now() - start) / count
      if (i >= 0) rounds[engine].push(elapsed)
      assert.ok(checksum)
    }
  }
  const summary = Object.fromEntries(['js','rust'].map(key =>
    [key, { medianMs: p(rounds[key],0.5), p95Ms: p(rounds[key],0.95) }]))
  const changePct = (summary.rust.medianMs / summary.js.medianMs - 1) * 100
  const fasterPairs = rounds.rust.filter((value,i) => value < rounds.js[i]).length
  report.scenarios[name] = { count, ...summary, changePct, fasterPairs, rounds }
  console.log(`${name.padEnd(24)} ${summary.js.medianMs.toFixed(6)} → ${summary.rust.medianMs.toFixed(6)} ms  ${changePct.toFixed(2)}%  ${fasterPairs}/${samples}`)
}
function live(engine, flush, input = appended, prior = previous[engine]) {
  const adapter = api[engine]
  const history = engine === 'rust' ? captureHistory(input, prior) : null
  if (adapter.hasHistoryCompaction(prior, input, history)) return false
  // The entry fence and post-handshake reuse decision both require a prefix check.
  if (!adapter.samePrefix(prior, input, history)) return false
  if (!adapter.samePrefix(prior, input, history)) return false
  const next = history?.snapshot() ?? adapter.snapshotOf(input)
  return flush ? JSON.stringify(next).length : next.length
}
await paired('live-extend', engine => live(engine, false))
await paired('live-with-store-json', engine => live(engine, true))
// The producer's deep copy is deliberately outside the timing window.
await paired('live-all-new-objects', (engine, count, input) => live(engine, false, input),
  1, () => structuredClone(appended))
if (global.gc) {
  // Force the cache-miss path too. A real host may reconstruct its messages
  // only after GC has reclaimed the earlier object graph and weak records.
  const detached = captureHistory(structuredClone(messages)).snapshot()
  await new Promise(resolve => setImmediate(resolve))
  global.gc()
  assert.equal(detached.tags[0].deref(), undefined)
  await paired('live-reclaimed-objects', (engine, count, input) =>
    live(engine, false, input, engine === 'rust' ? detached : previous.js), 1, () => structuredClone(appended))
}
const withResult = [...messages,
  { role: 'assistant', content: [{ type: 'tool-call', id: 'last', name: 'echo', arguments: '{}' }] },
  { role: 'tool', toolCallId: 'last', content: content('result') }]
const open = { openCalls: new Map([['last',{ announced:true }]]), ready: new Map(), awaiters: new Map() }
function toolHop(engine, input) {
  const history = engine === 'rust' ? captureHistory(input, previous.rust) : null
  return !api[engine].hasHistoryCompaction(previous[engine], input, history) &&
    api[engine].continuationResults(input, open, history)?.length === 1
}
await paired('tool-hop-comparison', engine => toolHop(engine, withResult))
await paired('tool-hop-new-objects', (engine, count, input) => toolHop(engine, input),
  1, () => structuredClone(withResult))
await paired('edited-replay-commit', async (engine, count, input) => {
  const adapter = api[engine]
  const history = engine === 'rust' ? captureHistory(input, previous.rust) : null
  const prior = previous[engine]
  if (!adapter.hasHistoryCompaction(prior, input, history)) return false
  if (adapter.samePrefix(prior, input, history)) return false
  const blocks = await adapter.renderTranscript(input, null, { ...options, history })
  const next = history?.snapshot() ?? adapter.snapshotOf(input)
  return blocks[0].text.length + next.length
}, 1, () => {
  const input = structuredClone(appended)
  input[Math.floor(size / 2)].content[0].text += ' [edited]'
  return input
})
await paired('cold-first-turn', async (engine, count, input) => {
  const history = engine === 'rust' ? captureHistory(input) : null
  if (!api[engine].samePrefix([], input, history)) return false
  const blocks = await api[engine].renderTranscript(input, null, { ...options, history })
  const next = history?.snapshot() ?? api[engine].snapshotOf(input)
  return blocks[0].text.length + next.length
}, 1, () => structuredClone(messages))
await paired('cold-replay-commit', async engine => {
  const history = engine === 'rust' ? captureHistory(messages) : null
  const blocks = await api[engine].renderTranscript(messages, null, { ...options, history })
  const next = history?.snapshot() ?? api[engine].snapshotOf(messages)
  return blocks[0].text.length + next.length
})
await paired('system-clip', (engine,count) => {
  let length = 0
  for (let j=0; j<count; j++) length += Buffer.byteLength(api[engine].fitInbandSystemPrompt(prompt))
  return length
}, 20)
await paired('tool-sanitize', (engine,count) => {
  let length = 0
  for (let j=0; j<count; j++) length += api[engine].sanitizeToolText(base64).length
  return length
}, 8)
await paired('tool-suffix', (engine,count) => {
  let length = 0
  for (let j=0; j<count; j++) {
    const name = 'read-' + (j%600)
    length += (engine === 'rust' ? registry.rust.resolve(name) : js.resolveToolName(name, registry.js)).length
  }
  return length
}, 600)
await paired('usage-step', (engine,count) => {
  const c = new api[engine].Conversation('offline')
  let result = 0
  for (let i=1; i<=count; i++) {
    c.lastUsageUsed = 1583
    const chunk = c.takeStepUsage({ inputTokens: 905*i, outputTokens: 203*i, cachedReadTokens: 1024*i, thoughtTokens: 10*i })
    result += chunk.usage.totalTokens
  }
  return result
}, 2000)
writeFileSync(resolve(dir, 'acp-history-' + size + '.json'), JSON.stringify(report, null, 2))
