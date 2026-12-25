// Run from repo root after tools/perf/isolate.ps1 and node tools/build-native.mjs.
// Optionally pass the original checkout as argv[2] for a third oracle.
import assert from 'node:assert/strict'
import { loadAdapter } from './rust-acp-probe.mjs'

process.env.DSH_YULIA_ENGINE = 'rust'
const rust = await loadAdapter('rust')
const fallback = await loadAdapter('js')
const js = process.argv[2] ? await loadAdapter('js', process.argv[2]) : fallback
const { captureHistory } = await import('../history.js')
assert.equal(rust.native.engineId(), 'dsh-acp-core/1')
assert.equal(rust.SCREENSHOT_DIR, js.SCREENSHOT_DIR)

const checks = {}
function equal(group, got, expected) {
  checks[group] = (checks[group] ?? 0) + 1
  assert.deepStrictEqual(got, expected, group + ' case ' + checks[group])
}

let seed = 0x8bca90d
const next = max => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % max)
const pick = values => values[next(values.length)]
const block = text => ({ type: 'text', text })
const item = (role, text, rest = {}) => ({ role, content: [block(text)], ...rest })
const context = 'Current runtime context. machine-2'
const skill = '<system-reminder>The available skill catalog changed. It replaces every earlier catalog.</system-reminder>'
const runtime = '<system-reminder>The following information describes your current session. Current working directory: home</system-reminder>'
const time = '<system-reminder>\nTime sampled while preparing turn 123\n</system-reminder>'
const cp = '<compacted-summary>first</compacted-summary>'
const bodies = ['', '\uFEFF\x85\xA0', 'hello', '\na\0b\n', '字🙂'.repeat(63), context, skill, runtime, time,
  time + runtime, cp, '<system-reminder>keep</system-reminder>', '[model changed: m1]', '## Referenced sessions',
  'Time sampled while preparing turn', 'This is an automatically generated checkpoint ...', 'ask: ' + 'a'.repeat(114) + '🙂!']
const fixture = {
  fileHostPath: ref => 'D:/test/' + ref.name,
  async readImage(ref) {
    if (ref.fail) throw Error('offline')
    return { bytes: Buffer.from([ref.id, 2, 255]), mediaType: 'image/png' }
  },
}
function randomMessage(i) {
  const role = pick(['user','assistant','user','tool','system','user'])
  const id = 'id-' + i
  const m = item(role, '  ' + pick(bodies) + '\n', { id })
  if (role === 'tool') m.source = { callId: 'call-' + i }
  if (role === 'assistant') m.content.push({ type: 'tool-call', id, name: 'search_' + i }, { type: 'tool-call' })
  if (next(5) === 0) m.content.push(block(''), block(pick(bodies)))
  if (next(9) === 0) m.content.push({ type: 'file', attachment: { name: id + '.txt' } })
  if (next(4) === 0) m.content.push({ type: 'image', offloaded: next(3) === 0, attachment: { id: i, fail: next(4) === 0 } })
  if (role === 'user' && next(8) === 0) m.source = { kind: 'compact-checkpoint', compactionId: 'checkpoint-' + i }
  return m
}

async function compareTurn(messages, from, dedupe, maxBytes, preserveHead) {
  const turn = captureHistory(messages)
  assert.ok(turn, 'ordinary DSH messages must use Rust')
  const rest = messages.slice(from)
  const opts = { dedupe, maxBytes, preserveHead, from }
  const expectedSnapshots = new Map()
  const actualSnapshots = new Map()
  const replay = await rust.renderTranscript(rest, fixture, { ...opts, history: turn, snapshotOut: actualSnapshots })
  const ref = await js.renderTranscript(rest, fixture, { ...opts, snapshotOut: expectedSnapshots })
  equal('replay and media', replay, ref)
  equal('snapshot category hashes', [...actualSnapshots], [...expectedSnapshots])
  const last = next(2) ? expectedSnapshots : new Map()
  const delta = turn.delta(from, dedupe, last)
  const expected = fallback.planDelta(rest, dedupe, last)
  equal('live deltas', {
    ...delta,
    requests: delta.requests.map(i => rest[i]),
    contexts: delta.contexts.map(i => rest[i]),
  }, { ...expected, snapshots: [...expected.snapshots] })

  const prior = js.snapshotOf(messages)
  const saved = turn.snapshot()
  const serialized = JSON.parse(JSON.stringify(saved))
  equal('session disk format', serialized, fallback.snapshotOf(messages))
  if (js !== fallback) equal('legacy fields', serialized.map(({ blockHash, ...row }) => row), prior)
  const mutated = structuredClone(messages)
  if (mutated.length) {
    const m = mutated[next(mutated.length)]
    switch (next(8)) {
      case 0: m.id += '-edited'; break
      case 1: m.content.push(block('updated')); break
      case 2: mutated.pop(); break
      case 3: mutated.unshift(item('system','fresh system')); break
      case 4: m.toolCallId = 'changed'; break
      case 5: mutated.push(item('user',cp)); break
      case 6: mutated.push(item('user','ordinary')); break
      default: break
    }
  }
  const later = captureHistory(mutated, saved)
  const expectedComparison = {
    prefix: js.samePrefix(prior, mutated, null),
    compacted: js.hasHistoryCompaction(prior, mutated, null),
  }
  equal('live prefix and compaction', later.compare(saved), expectedComparison)
  equal('cold prefix and compaction', later.compare(prior), expectedComparison)
}

for (let i = 0; i < 350; i++) {
  const messages = Array.from({ length: next(44) }, (_, j) => randomMessage(j))
  const from = next(messages.length + 1)
  await compareTurn(messages, from, !!(i & 1), pick([0,1,2,3,5,100,307,309,480,1000,8000,120000]), !!(i & 2))
}
for (const body of bodies) await compareTurn([item('user', body)], 0, true, 10000, false)
const attachment = {}
attachment.parent = attachment
const cyclic = { role: 'user', content: [{ type: 'image', attachment }, block('nonserializable')] }
assert.doesNotThrow(() => JSON.stringify(captureHistory([cyclic]).snapshot()))
assert.equal(captureHistory([item('user', '\ud83d')]), null)
const oldBody = 'a'.repeat(159) + '🙂suffix'
const old = [{ role: 'user', text: oldBody.slice(0,160), n: 1 }]
for (const body of [oldBody, oldBody + ' extra', 'changed']) {
  const messages = [item('user', body)]
  const turn = captureHistory(messages)
  equal('legacy surrogate prefix', rust.samePrefix(old, messages, turn), js.samePrefix(old, messages, null))
  equal('legacy surrogate compaction', rust.hasHistoryCompaction(old, messages, turn), js.hasHistoryCompaction(old, messages, null))
}

for (const text of ['abc多语言😀'.repeat(101), '\uD800x\uDC00é'.repeat(187), '😺'.repeat(310), 'W'.repeat(901)]) {
  for (let budget = 0; budget < 903; budget++) {
    equal('UTF-8 budget', rust.fitInbandSystemPrompt(text, budget), js.fitInbandSystemPrompt(text, budget))
  }
}
for (const n of [0, 198,199,200,201,1998,1999,2000,2001,3000,32768]) {
  for (const head of ['', 'data:image/png;base64,', 'DATA:IMAGE/X.JpG+Q;BASE64,', 'data:image/;base64,']) {
    for (const prose of ['', '🙂'.repeat(2000), '✓'.repeat(23), '✓'.repeat(24)]) {
      const text = prose + head + 'A'.repeat(n) + '=='
      equal('binary payload filtering', rust.sanitizeToolText(text), js.sanitizeToolText(text))
    }
  }
}
const multiple = 'data:image/jpeg;base64,' + '/1A+'.repeat(800) + ' example ' + 'Y'.repeat(3000)
await compareTurn([item('tool', multiple)], 0, true, 9000, true)
const registry = ['mcp__srv__lookup', 'mcp__abc__ask','mcp__xyz__ask','read','dsh_read','user_工具']
const names = ['lookup','ask','read','工具','mcp_dsh_await_result','mcp_dsh_read','mcp_other_search','dsh_foo','mcp_dsh_dsh_call_tool','',...registry]
for (const tools of [[], registry, registry.slice(0,2)]) {
  const resolver = new rust.native.AcpTools(tools)
  for (const name of names) equal('tool routing', resolver.resolve(name), js.resolveToolName(name,new Set(tools)))
}
const maybeCount = () => pick([NaN, '10.22', -20, 0.5, null, undefined, Number.MAX_SAFE_INTEGER + 1, next(500_000)])
function counts() {
  return { inputTokens: maybeCount(), cachedReadTokens: maybeCount(), cachedWriteTokens: maybeCount(),
    outputTokens: maybeCount(), thoughtTokens: maybeCount(), cacheReadTokens: maybeCount(), reasoningTokens: maybeCount() }
}
for (let i = 0; i < 2000; i++) {
  const raw = counts()
  const options = { prevCumulative: i % 2 ? counts() : undefined, usedCeiling: i % 3 ? next(150000) : maybeCount() }
  equal('step usage', rust.toDshUsageChunk(raw,options), js.toDshUsageChunk(raw,options))
}
const actual = new rust.Conversation('test')
const expected = new js.Conversation('test')
for (let i = 0; i < 50; i++) {
  if (i % 7 === 0) { actual.resetPromptUsage(); expected.resetPromptUsage() }
  const update = { sessionUpdate: 'usage_update', used: next(150000), _meta: { antigravity: { turnUsage: counts() } } }
  actual.onUpdate(update)
  expected.onUpdate(update)
  equal('prompt meter', actual.takeStepUsage(), expected.takeStepUsage())
  equal('prompt duplicates', actual.takeStepUsage(), expected.takeStepUsage())
}
// Exact-value cache hits across cloned histories, mutable inputs, rollback
// branches and replays forced independently by a foreign model or lost session.
const live = [
  { role: 'system', id: 'system', content: [block('planning'), block('constraints')] },
  item('user','preserve me', { id: 'q1' }),
  { role: 'assistant', id: 'assistant', content: [{ type: 'tool-call', name: 'search', id: 'request-1', arguments: { query: 'secret-args' } }] },
  item('tool', 'tool-output', { id: 'tool', source: { callId: 'request-1' } }),
  { role: 'user', id: 'upload', content: [{ type: 'file', attachment: { name: 'private.txt', sha256: 'a'.repeat(64) } },
    { type: 'image', attachment: { id: 'image-private', mediaType: 'image/png' } }] },
  item('user', cp, { source: { kind: 'compact-checkpoint', compactionId: 'initial' } }),
]
const committed = captureHistory(live).snapshot()
const disk = JSON.parse(JSON.stringify(committed))
const oldDisk = disk.map(({ blockHash, ...old }) => old)
assert.ok(disk[2].blockHash && disk[4].blockHash)
assert.doesNotMatch(JSON.stringify(committed), /secret-args|private\.txt|image-private|preserve me|tool-output/)
const extension = [...structuredClone(live), item('user', 'new question')]
const extensionView = captureHistory(extension, committed)
equal('verified clone', extensionView.compare(committed), { prefix:true, compacted:false })
equal('partial delta', extensionView.delta(live.length,true,new Map()).requests, [0])
const replayOptions = { from: 1, dedupe: true, preserveHead: true, maxBytes: 1300 }
equal('forced full replay after cache hit',
  await rust.renderTranscript(extension.slice(1), fixture, { ...replayOptions, history: extensionView }),
  await js.renderTranscript(extension.slice(1), fixture, replayOptions))
equal('forced replay commit', JSON.parse(JSON.stringify(extensionView.snapshot())), fallback.snapshotOf(extension))
const branches = [item('user','branch A'),item('user','branch B')]
const first = captureHistory([...live, branches[0]], committed).snapshot()
const second = captureHistory([...live, branches[1]], committed).snapshot()
equal('rollback immutable', JSON.parse(JSON.stringify(committed)), disk)
equal('rollback excludes old branch', captureHistory([...live, branches[0]], second).compare(second), { prefix:false, compacted:true })
equal('rollback keeps old branch', captureHistory([...live, branches[0]], first).compare(first), { prefix:true, compacted:false })
for (const changed of [
  m => { m[2].content[0].name = 'other' },
  m => { m[2].content[0].id = 'request-2' },
  m => { m[2].content[0].arguments.query = 'edited' },
  m => { m[4].content[0].attachment.name = 'rewritten.txt' },
  m => { m[4].content[0].attachment.sha256 = 'b'.repeat(64) },
  m => { m[4].content[1].attachment.id = 'image-changed' },
  m => { m[4].content[1].attachment.mediaType = 'image/jpeg' },
  m => { m[4].content[1].offloaded = true },
  m => { m[4].content.reverse() },
]) {
  const messages = structuredClone(live)
  const snapshot = captureHistory(messages).snapshot()
  changed(messages)
  const edited = captureHistory(messages, snapshot)
  const diverged = { prefix: false, compacted: true }
  equal('mutable rich blocks', edited.compare(snapshot), diverged)
  equal('stored rich blocks', edited.compare(disk), diverged)
  equal('JS rich fallback prefix', fallback.samePrefix(disk, messages, null), false)
  equal('JS rich fallback compaction', fallback.hasHistoryCompaction(disk, messages, null), true)
  equal('legacy rich resume', edited.compare(oldDisk), { prefix:true, compacted:false })
}
for (const [mutate, compacted] of [
  [m => { m[0].content[0].text = 'planning\\n' }, false],
  [m => { m[1].id = 'other-id' }, false],
  [m => { m[1].content.push(block('')) }, false],
  [m => { m[1].content[0].text = 'changed question' }, true],
  [m => { m[3].source.callId = 'other-call' }, true],
  [m => { m[5].source.compactionId = 'other-compaction' }, true],
]) {
  const messages = structuredClone(live)
  const prior = captureHistory(messages).snapshot()
  mutate(messages)
  equal('mutable prefix', captureHistory(messages, prior).compare(prior), { prefix:false, compacted })
}
for (const id of ['initial', 'new']) {
  const more = [...live, item('user', cp, { source:{kind:'compact-checkpoint', compactionId:id} })]
  equal('appended checkpoint', captureHistory(more,committed).compare(committed), { prefix:true, compacted:id !== 'initial' })
}
// Release all original message objects before testing the weak-cache miss.
let transient = structuredClone(live)
const withoutParents = captureHistory(transient).snapshot()
transient = null
await new Promise(resolve => setImmediate(resolve))
global.gc?.()
equal('reclaimed source messages', captureHistory(structuredClone(live),withoutParents).compare(withoutParents), { prefix:true, compacted:false })
for (const usage of [counts(), counts(), null, counts()]) {
  equal('terminal override', actual.takeStepUsage(usage), expected.takeStepUsage(usage))
  equal('last update after override', actual.takeStepUsage(), expected.takeStepUsage())
}
for (const [role, original, replacement] of [
  ['user', block(''), {type:'image',attachment:{id:'new'}}],
  ['assistant', {type:'reasoning',text:'analysis'}, {type:'tool-call',name:'echo',id:'a'}],
]) {
  const before = [{ role, content:[original] }]
  const prior = captureHistory(before).snapshot()
  const stored = JSON.parse(JSON.stringify(prior))
  equal('explicit empty blockHash', stored[0].blockHash, '')
  const legacy = stored.map(({ blockHash, ...row }) => row)
  before[0].content[0] = replacement
  const current = captureHistory(before, prior)
  equal('empty to rich live', current.compare(prior), {prefix:false,compacted:true})
  equal('empty to rich disk', current.compare(stored), {prefix:false,compacted:true})
  equal('empty to rich JS', fallback.samePrefix(stored, before, null), false)
  equal('old empty to rich still readable', current.compare(legacy), {prefix:true,compacted:false})
}
{
  const messages = [item('user', 'x')]
  const row = fallback.snapshotOf(messages)[0]
  const turn = captureHistory(messages)
  for (const malformed of [
    ['user', '', '', row.textHash, 1, null, null, null, null],
    { ...row, textHash: null, text: 'x' }, { ...row, blockHash: null },
    { ...row, textHash: undefined, text: null }, null, false,
  ]) {
    const baseline = [malformed]
    equal('malformed cache guard', turn.compare(baseline), null)
    equal('malformed cache prefix', rust.samePrefix(baseline, messages, turn), false)
    equal('malformed cache compaction', rust.hasHistoryCompaction(baseline, messages, turn), true)
  }
}
const active = () => ({
  openCalls: new Map([['A',{announced:true}], ['B',{announced:true}], ['not-yet',{announced:false}]]),
  ready: new Map(), awaiters: new Map(),
})
const toolResult = id => item('tool', 'ok', { source:{ callId:id } })
for (const [keys, valid, invalid] of [
  [['A','A'], false, true], [['A','A','B'], false, true], [['A'], false, true],
  [['Z'], false, false], [['Z','B','A'], true, false], [['B','A','not-yet'], true, false],
]) {
  const messages = keys.map(toolResult)
  const history = captureHistory(messages)
  const first = captureHistory(messages.slice(0,1)).snapshot()
  for (const [lib, view] of [[fallback, null], [rust, history], [rust, captureHistory(messages,first)]]) {
    const status = {}
    const found = lib.continuationResults(messages, active(), view, status)
    equal('announced tool set', found?.map(m => m.source.callId), valid ? ['B','A'] : undefined)
    equal('invalid tool result batch', Boolean(status.invalid), invalid)
  }
}
for (const lib of [rust, fallback]) {
  const runtime = new lib.Runtime({ logger:{info(){}} }, { id:'offline', provider:'antigravity', staticModels:true })
  const conversation = new lib.Conversation('invalid-tools:main')
  conversation.sessionId = 'mock'
  const calls = [], replies = []
  conversation.link = { notify(method) { calls.push(method) }, request(method) { calls.push(method); throw Error('unexpected prompt') } }
  for (const id of ['A','B']) conversation.openCalls.set(id, {
    id, announced:true, name:'echo', respond:reply => replies.push([id, reply.isError]),
  })
  runtime.conversations.set(conversation.key, conversation)
  const chunks = []
  for await (const chunk of runtime.stream({sessionId:'invalid-tools',messages:[toolResult('A'),toolResult('A')]})) chunks.push(chunk)
  equal('no replay of duplicate result', calls, ['session/cancel'])
  equal('all invalid calls released', replies, [['A',true],['B',true]])
  equal('invalid result terminal', chunks.map(c => [c.type, c.reason?.kind, c.reason?.failure?.code]), [['finish','error','INVALID_REQUEST']])
  equal('no stranded calls', conversation.busy, false)
}
const invalidName = 'tool_\uD800_name'
const registeredName = 'tool_\uFFFD_name'
const utf16Tools = new rust.native.AcpTools([registeredName])
equal('invalid tool spelling', utf16Tools.resolve(invalidName), invalidName)
assert.throws(() => new rust.native.AcpTools([invalidName]))
for (const [name, args] of [[invalidName,{}], ['dsh_call_tool',{name:invalidName,arguments:{}}]]) {
  const c = new rust.Conversation('names')
  c.activeTurn = c.epoch
  c.toolNames = new Set([registeredName])
  c.toolLookup = utf16Tools
  c.onTool(name,args,()=>{},0)
  equal('no Unicode alias dispatch', [...c.openCalls.values()].map(call => call.name), [invalidName])
  c.cancelTurn()
}
console.log(JSON.stringify({ engine: rust.native.engineId(), oracle: process.argv[2] ?? 'js', checks, total: Object.values(checks).reduce((a,b) => a+b,0) },null,2))
