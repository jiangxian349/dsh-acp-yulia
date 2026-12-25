// Separate processes exercise the actual sessions.json wire format in both
// directions. The optional argument points to the pre-Rust checkout.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

assert.ok(homedir().startsWith(resolve('dist/perf-')) && process.env.NODE_OPTIONS?.includes('offline.cjs'),
  'Run from the repo root after . ./tools/perf/isolate.ps1')
const [source = '.', trial] = process.argv.slice(2)
const root = resolve('dist/perf-rust')
const script = fileURLToPath(import.meta.url)
if (trial) {
  const index = Number(trial)
  const plugin = resolve(source, 'antigravity-acp')
  Object.assign(process.env, {
    DSH_AGY_WARMUP:'0', DSH_AGY_MCP_PORT:'0', DSH_AGY_NO_TUNNEL:'1', DSH_AGY_DOCTOR:'0',
    DSH_AGY_ACP_COMMAND:'node "' + join(plugin, 'test/mock-agy-acp.mjs') + '"',
  })
  const { apply } = await import(pathToFileURL(join(plugin, 'index.js')))
  if (process.env.DSH_YULIA_ENGINE === 'rust') {
    const { engine, native } = await import(pathToFileURL(join(plugin, 'native.js')))
    assert.ok(engine === 'rust' && native.AcpHistory)
  }
  const cleanup = []
  let adapter
  apply({
    effect(fn) { cleanup.unshift(fn()) }, logger:{ info() {} }, get() {},
    llm:{ registerAdapter(_id, instance) { adapter = instance; return () => {} } },
  })
  const user = text => ({ role:'user', content:[{type:'text', text}] })
  const messages = [
    user('MIGRATION_FIRST'),
    { role:'assistant', content:[{ type:'tool-call', id:'prior-call', name:'echo',
      arguments: JSON.stringify({ key: index >= 4 ? 'PRIVATE_NEW' : 'PRIVATE_OLD' }) }] },
    { role:'tool', toolCallId:'prior-call', content:[{type:'text', text:'TOOL_RESPONSE'}] },
    { role:'user', content:[{ type:'image', offloaded:true, attachment:{ id:index >= 6 ? 'IMG_NEW' : 'IMG_OLD' } }] },
    ...Array.from({ length:index }, (_,i) => user('MIGRATION_STEP_' + (i+1))).flatMap((request,i) => {
      if (i === 7) return [{ ...user('<compacted-summary>CHECKPOINT_APPEND</compacted-summary>'),
        source:{ kind:'compact-checkpoint', compactionId:'checkpoint-1' } }, request]
      if (i === 9) return [{ role:'assistant', source:{provider:'other'}, content:[{type:'text',text:'FOREIGN_APPEND'}] }, request]
      return [request]
    }),
  ]
  try {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider:'antigravity', model:'gemini-4-neon', sessionId:'migration:main',
      messages, tools:[], reasoningEffort:'medium', signal:AbortSignal.timeout(10_000),
    })) chunks.push(chunk)
    assert.equal(chunks.find(c => c.type === 'finish')?.reason?.kind, 'stop')
    assert.match(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /mock answer/)
  } finally {
    for (const off of cleanup) await off?.()
  }
} else {
  mkdirSync(root, { recursive:true })
  const dir = mkdtempSync(join(root, 'resume-'))
  const store = join(dir, 'sessions.json')
  const state = join(dir, 'mock-state.json')
  const prompts = join(dir, 'prompts.jsonl')
  const phases = [
    [source, 'js', 'create'],
    ['.', 'rust', 'resume'],
    ['.', 'js', 'resume'],
    ['.', 'rust', 'edit tool arguments'],
    ['.', 'js', 'resume'],
    ['.', 'rust', 'edit attachment reference'],
    [source, 'js', 'resume'],
    ['.', 'rust', 'appended checkpoint'],
    ['.', 'js', 'resume'],
    ['.', 'rust', 'foreign assistant answer'],
    ['.', 'js', 'resume'],
  ]
  let last
  for (const [i, [dir, engine, expected]] of phases.entries()) {
    execFileSync(process.execPath, [script, dir, String(i+1)], {
      env:{ ...process.env, DSH_YULIA_ENGINE:engine, DSH_AGY_SESSION_STORE:store,
        MOCK_STATE:state, MOCK_PROMPT_CAPTURE:prompts }, windowsHide:true, timeout:20_000,
    })
    const entry = JSON.parse(readFileSync(prompts, 'utf8').trim().split('\n').at(-1))
    const saved = readFileSync(store,'utf8')
    assert.doesNotMatch(saved, /PRIVATE_|IMG_|MIGRATION_|TOOL_RESPONSE/)
    assert.doesNotMatch(entry.text, /PRIVATE_|IMG_/)
    const baseline = Object.values(JSON.parse(saved)).find(row => row.sessionId === entry.sessionId)?.baseline
    assert.equal(baseline?.length, i+5+(i >= 7 ? 1 : 0)+(i >= 9 ? 1 : 0))
    if (i === 7) assert.match(entry.text, /CHECKPOINT_APPEND/)
    if (i === 9) assert.match(entry.text, /FOREIGN_APPEND/)
    if (dir === '.') assert.ok(baseline[1].blockHash && baseline[3].blockHash)
    if (expected === 'resume') {
      assert.equal(entry.sessionId, last.sessionId)
      assert.doesNotMatch(entry.text, /MIGRATION_FIRST/)
    } else {
      assert.notEqual(entry.sessionId, last?.sessionId)
      assert.match(entry.text, /MIGRATION_FIRST/)
    }
    assert.match(entry.text, new RegExp('MIGRATION_STEP_' + (i+1)))
    last = entry
    console.log('PASS', i+1, engine, expected)
  }
}
