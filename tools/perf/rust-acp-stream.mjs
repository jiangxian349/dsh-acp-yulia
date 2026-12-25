// Offline adapter.stream benchmark. Each pair uses fresh Node processes
// and a real loopback ACP/MCP mock. No network, account or desktop session.
// Run after . ./tools/perf/isolate.ps1 from the repository root:
// node tools/perf/rust-acp-stream.mjs [old-root] [pairs] [message-count]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve('dist/perf-rust')
assert.ok(homedir().startsWith(resolve('dist/perf-')) && tmpdir().startsWith(resolve('dist/perf-'))
  && process.env.NODE_OPTIONS?.includes('offline.cjs'), 'use tools/perf/isolate.ps1')
mkdirSync(root, { recursive: true })
const [source = '.', samples = '11', sizeArg = '2400', engine] = process.argv.slice(2)
const size = Number(sizeArg)
assert.ok(Number.isSafeInteger(size) && size >= 16)
const text = value => ({ type: 'text', text: value })
const user = (id, value) => ({ role: 'user', id, content: [text(value)] })
const history = () => Array.from({ length: size }, (_, i) => {
  const role = ['user', 'assistant', 'tool', 'assistant'][i % 4]
  const envelope = i % 16 === 0 ? 'Current runtime context. ' : ''
  const content = [text(`${envelope}turn ${i} · ${('check process 状态🙂 step ' + i + '\n').repeat(24)}`)]
  if (i % 4 === 1) content.push({ type: 'tool-call', id: 'call-' + i, name: 'echo', arguments: '{"probe":true}' })
  return { id: 'message-' + i, role, content, ...(role === 'tool' ? { toolCallId: 'call-' + (i-1) } : {}) }
})

async function run() {
  const plugin = resolve(source, 'antigravity-acp')
  const dir = mkdtempSync(join(root, 'stream-'))
  const store = join(dir, 'sessions.json')
  const prompts = join(dir, 'prompts.jsonl')
  const state = join(dir, 'mock.json')
  Object.assign(process.env, {
    DSH_YULIA_ENGINE: engine,
    DSH_AGY_WARMUP: '0', DSH_AGY_MCP_PORT: '0', DSH_AGY_NO_TUNNEL: '1', DSH_AGY_DOCTOR: '0',
    DSH_AGY_SESSION_STORE: store, MOCK_PROMPT_CAPTURE: prompts, MOCK_STATE: state,
    DSH_AGY_ACP_COMMAND: 'node "' + join(plugin, 'test/mock-agy-acp.mjs') + '"',
  })
  const { apply } = await import(pathToFileURL(join(plugin, 'index.js')))
  if (engine === 'rust') {
    const binding = await import(pathToFileURL(join(plugin, 'native.js')))
    assert.equal(binding.engine, 'rust')
    assert.ok(binding.native.AcpTurn)
  }
  let adapter
  const cleanups = []
  apply({ effect(fn) { cleanups.unshift(fn()) }, logger: { info() {} }, get() {},
    llm: { registerAdapter(_id, value) { adapter = value; return () => {} } } })
  const tools = [{ name:'echo', description:'Echo tool', parameters: { type:'object', properties:{ step: { type:'number' } } } }]
  const times = {}
  async function turn(label, messages, sessionId = 'large-history:main') {
    // The mock derives message IDs from Date.now(). Separate its IDs when
    // testing an explicit zero quiet interval, before measuring the stream.
    if (process.env.DSH_AGY_QUIET_MS === '0') await new Promise(resolve => setTimeout(resolve, 2))
    const stream = adapter.stream({ provider: 'antigravity', model: 'gemini-4-neon', messages,
      tools, sessionId, reasoningEffort:'medium', signal: AbortSignal.timeout(12_000) })
    const chunks = []
    const start = performance.now()
    for await (const chunk of stream) chunks.push(chunk)
    if (label) times[label] = performance.now() - start
    const finish = chunks.find(c => c.type === 'finish')
    assert.ok(['stop','tool-calls'].includes(finish?.reason?.kind), JSON.stringify(finish))
    const reply = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    const call = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')?.block
    const usage = chunks.find(c => c.type === 'usage')?.usage
    assert.ok(reply.includes('mock answer') || reply.includes('MULTI_STEP_DONE') || call)
    return { reply, call, usage }
  }
  const last = () => JSON.parse(readFileSync(prompts, 'utf8').trim().split('\n').at(-1))
  try {
    // All timed cases use the same already-started agent. Producer-side
    // structuredClone and verification are intentionally outside each stream.
    await turn(null, [user('init', 'warm process')], 'warm:main')
    const first = [...history(), user('first','ACPHISTORY_FIRST')]
    await turn('coldReplayMs', first)
    const created = last()
    assert.match(created.text, /ACPHISTORY_FIRST/)
    const next = [...first, user('second','ACPHISTORY_SECOND')]
    await turn('liveExtendMs', next)
    assert.equal(last().sessionId, created.sessionId)
    assert.equal(last().text, 'ACPHISTORY_SECOND')
    const cloned = [...structuredClone(next), user('third','ACPHISTORY_THIRD')]
    await turn('liveClonedMs', cloned)
    assert.equal(last().sessionId, created.sessionId)
    assert.equal(last().text, 'ACPHISTORY_THIRD')
    const edited = structuredClone(cloned)
    edited[size].content[0].text = 'ACPHISTORY_EDITED'
    await turn('editedReplayMs', edited)
    const changed = last()
    assert.notEqual(changed.sessionId, created.sessionId)
    assert.match(changed.text, /ACPHISTORY_EDITED/)
    assert.doesNotMatch(changed.text, /ACPHISTORY_FIRST/)
    const loop = [...edited, user('start-tools','KW_MULTI_STEP_USAGE')]
    let output = await turn('firstCallMs', loop)
    let total = output.usage.totalTokens
    let steps = loop
    for (const label of ['toolHopMs', 'toolFinalMs']) {
      const call = output.call
      assert.equal(call?.name, 'echo')
      steps = [...structuredClone(steps), { role:'assistant', content:[call] },
        { role:'tool', toolCallId:call.id, content:[text('local result')] }]
      output = await turn(label, steps)
      total += output.usage.totalTokens
    }
    assert.equal(total, 323000)
    assert.equal(output.reply, 'MULTI_STEP_DONE')
    times.toolLoopMs = times.firstCallMs + times.toolHopMs + times.toolFinalMs
    if (engine === 'rust') {
      // These edits leave the text, number of messages, block count and
      // enclosing call ID untouched. Each must still rebuild and replay.
      const rich = [user('rich-1','first'), {role:'assistant',content:[
        { type:'tool-call', id:'synthetic-call', name:'echo', arguments:'{}' }]},
      {role:'user',content:[text('second'),{type:'image',attachment:{id:'img'},offloaded:true}]}]
      await turn(null, rich, 'rich-history:main')
      const before = last()
      rich[1].content[0].arguments = '{"query":"PRIVATE_ARGUMENT"}'
      await turn(null, rich, 'rich-history:main')
      const replaced = last()
      assert.notEqual(replaced.sessionId, before.sessionId)
      assert.match(replaced.text, /synthetic-call/)
      assert.doesNotMatch(replaced.text, /PRIVATE_ARGUMENT/)
      rich[2].content[1].offloaded = false
      await turn(null, rich, 'rich-history:main')
      assert.notEqual(last().sessionId, replaced.sessionId)
    }
  } finally {
    for (const off of cleanups) await off?.()
  }
  const saved = readFileSync(store, 'utf8')
  assert.doesNotMatch(saved, /ACPHISTORY_|PRIVATE_ARGUMENT|KW_MULTI_STEP_USAGE/)
  if (engine === 'rust') assert.match(saved, /"blockHash":/)
  for (const filename of [prompts, store, state]) unlinkSync(filename)
  rmdirSync(dir)
  console.log(JSON.stringify(times))
}

if (samples === '--trial') {
  await run()
} else {
  const pairs = Number(samples)
  assert.ok(Number.isSafeInteger(pairs) && pairs > 0)
  const rows = { js: [], rust: [] }
  for (let i = 0; i < pairs; i++) {
    for (const key of i % 2 ? ['rust','js'] : ['js','rust']) {
      const stdout = execFileSync(process.execPath, [fileURLToPath(import.meta.url),
        key === 'js' ? source : '.', '--trial', String(size), key],
      { encoding:'utf8', windowsHide:true, timeout:30_000 })
      rows[key].push(JSON.parse(stdout.trim().split('\n').at(-1)))
    }
  }
  const scenarios = {}
  for (const key of Object.keys(rows.js[0])) {
    const summary = {}
    for (const variant of ['js','rust']) {
      const sorted = rows[variant].map(r => r[key]).sort((a,b) => a-b)
      summary[variant] = { medianMs:sorted[Math.floor(pairs/2)], p95Ms:sorted[Math.ceil(pairs*0.95)-1] }
    }
    const changePct = (summary.rust.medianMs / summary.js.medianMs - 1) * 100
    const fasterPairs = rows.rust.filter((row,i) => row[key] < rows.js[i][key]).length
    scenarios[key] = { ...summary, changePct, fasterPairs }
    console.log(`${key.padEnd(18)} ${summary.js.medianMs.toFixed(3)} → ${summary.rust.medianMs.toFixed(3)} ms  ${changePct.toFixed(2)}%  ${fasterPairs}/${pairs}`)
  }
  const quiet = process.env.DSH_AGY_QUIET_MS ?? 'default'
  assert.match(quiet, /^(?:default|\d+)$/)
  const report = { date:new Date(), node:process.version, source: resolve(source), size, pairs, quiet, rows, scenarios }
  writeFileSync(join(root, 'acp-stream-' + size + '-' + quiet + '.json'), JSON.stringify(report,null,2))
}
