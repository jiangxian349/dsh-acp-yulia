/**
 * Regression tests for context-window ceiling preservation, per-step usage delta
 * accounting across multi-step ACP tool loops, and soft upstream error interception
 * (protecting DSH compaction from committing 429 warning banners as summaries).
 */
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-usage-compact.log')
const PLUGIN_STORE = joinPath(tmpdir(), 'plugin-store-usage-compact.json')
const LOCAL_CFG = joinPath(tmpdir(), 'dsh-agy-local-usage-compact.json')
for (const file of [MOCK_LOG, PLUGIN_STORE, LOCAL_CFG]) { try { rmSync(file) } catch { /* fresh */ } }
writeFileSync(MOCK_LOG, '')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: LOCAL_CFG,
  DSH_AGY_MCP_PORT: '19996',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_SESSION_STORE: PLUGIN_STORE,
  DSH_AGY_CONTEXT_WINDOW: '512000',
  DSH_AGY_DOCTOR: '0',
  MOCK_LOG,
})

const {
  apply,
  isGeminiModel,
  resolveContextWindow,
  toDshUsageChunk,
  detectSoftErrorText,
  isCompactionCheckpointMessage,
  hasHistoryCompaction,
} = await import('../index.js')
const { classifyRepairableError } = await import('../doctor/index.js')

let adapter
apply({
  effect: (fn) => fn(),
  get: () => undefined,
  logger: { info() {} },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
})

const results = []
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

/** Verify DSH dsh-token-meter/turn-usage.js invariants on every emitted usage object. */
function validDshUsage(u) {
  if (!u) return false
  const ints = [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.reasoningTokens, u.totalTokens]
  if (!ints.every((n) => Number.isSafeInteger(n) && n >= 0)) return false
  if (u.reasoningTokens > u.outputTokens) return false
  return u.totalTokens === u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens
}

// --- Unit assertions: resolveContextWindow ---
{
  record(
    'isGeminiModel identifies Gemini family models without matching Claude/GPT/empty',
    isGeminiModel('gemini-4-neon') && isGeminiModel('gemini-4-carbon') && isGeminiModel('gemini-4-hydrogen')
      && isGeminiModel('gemini-helium') && isGeminiModel('gemini-pro-orchestrator-neon')
      && isGeminiModel('google/gemini-2.5-pro')
      && !isGeminiModel('claude-opus-5-5') && !isGeminiModel('claude-sonnet-5-5') && !isGeminiModel('gpt-5') && !isGeminiModel(''),
  )

  const w0 = resolveContextWindow({}, 'gemini-4-neon', { explicitEnv: undefined })
  record('zero-config Gemini defaults to 512K before any usage_update', w0 === 512_000, String(w0))

  const w0b = resolveContextWindow({ reportedContextWindows: { 'gemini-4-neon': 1_048_576 } }, 'gemini-4-neon', { explicitEnv: undefined })
  record('zero-config Gemini stays capped at 512K when agent reports 1M', w0b === 512_000, String(w0b))

  const w0c = resolveContextWindow({ reportedContextWindows: { 'gemini-tiny': 128_000 } }, 'gemini-tiny', { explicitEnv: undefined })
  record('zero-config Gemini still clamps down when agent reports smaller window', w0c === 128_000, String(w0c))

  const w0d = resolveContextWindow({ configuredContextWindows: { 'gemini-4-neon': 1_048_576 }, reportedContextWindows: { 'gemini-4-neon': 1_048_576 } }, 'gemini-4-neon', { explicitEnv: undefined })
  record('explicit route config can intentionally raise Gemini above built-in 512K default', w0d === 1_048_576, String(w0d))

  const w1 = resolveContextWindow({ reportedContextWindows: { 'gemini-4-neon': 1_048_576 } }, 'gemini-4-neon', { explicitEnv: 512_000 })
  record('explicit env 512K ceiling is NOT raised by 1M usage_update.size', w1 === 512_000, String(w1))

  const w2 = resolveContextWindow({ reportedContextWindows: { 'small-model': 200_000 } }, 'small-model', { explicitEnv: 512_000 })
  record('explicit ceiling still clamps down when model true window is smaller', w2 === 200_000, String(w2))

  const w3 = resolveContextWindow({ configuredContextWindows: { 'gemini-4-neon': 400_000 }, reportedContextWindows: { 'gemini-4-neon': 1_048_576 } }, 'gemini-4-neon', { explicitEnv: 512_000 })
  record('per-model route config overrides env ceiling', w3 === 400_000, String(w3))

  const w4 = resolveContextWindow({ reportedContextWindows: { 'claude-opus-5-5': 2_097_152 } }, 'claude-opus-5-5', { explicitEnv: undefined })
  record('without explicit override, non-Gemini adopts reported agent size', w4 === 2_097_152, String(w4))
}

// --- Unit assertions: toDshUsageChunk ---
{
  const s1 = toDshUsageChunk({ inputTokens: 3858, cachedReadTokens: 0, outputTokens: 127, thoughtTokens: 95, totalTokens: 3985 })
  const s2 = toDshUsageChunk(
    { inputTokens: 7096, cachedReadTokens: 1619, outputTokens: 178, thoughtTokens: 114, totalTokens: 8893 },
    { prevCumulative: { inputTokens: 3858, cachedReadTokens: 0, outputTokens: 127, thoughtTokens: 95 }, usedCeiling: 4908 },
  )
  const s3 = toDshUsageChunk(
    { inputTokens: 9207, cachedReadTokens: 5288, outputTokens: 189, thoughtTokens: 123, totalTokens: 14684 },
    { prevCumulative: { inputTokens: 7096, cachedReadTokens: 1619, outputTokens: 178, thoughtTokens: 114 }, usedCeiling: 5791 },
  )
  const sumTotals = s1.usage.totalTokens + s2.usage.totalTokens + s3.usage.totalTokens
  const lastPressure = s3.usage.inputTokens + s3.usage.cacheReadTokens
  record(
    'cumulative turnUsage deltas match per-step occupancy and preserve exact turn total',
    validDshUsage(s1.usage) && validDshUsage(s2.usage) && validDshUsage(s3.usage)
      && s2.usage.inputTokens === 3238 && s2.usage.cacheReadTokens === 1619 && s2.usage.outputTokens === 51
      && s3.usage.inputTokens === 2111 && s3.usage.cacheReadTokens === 3669 && s3.usage.outputTokens === 11
      && lastPressure === 5780 && sumTotals === 14684,
    `lastPressure=${lastPressure} sumTotals=${sumTotals}`,
  )

  const dup = toDshUsageChunk(
    { inputTokens: 9207, cachedReadTokens: 5288, outputTokens: 189, thoughtTokens: 123 },
    { prevCumulative: { inputTokens: 9207, cachedReadTokens: 5288, outputTokens: 189, thoughtTokens: 123 } },
  )
  record('identical cumulative snapshot emits undefined instead of double-counting', dup === undefined, String(dup))

  const clamped = toDshUsageChunk(
    { inputTokens: 68108, cachedReadTokens: 1698009, outputTokens: 28484, thoughtTokens: 7179, totalTokens: 1794601 },
    { usedCeiling: 121400 },
  )
  const clampedPressure = clamped.usage.inputTokens + clamped.usage.cacheReadTokens + clamped.usage.cacheWriteTokens
  record(
    'fallback usedCeiling bounds 1.8M cumulative billing usage to live ~121K occupancy',
    validDshUsage(clamped.usage) && clampedPressure <= 121400 && clampedPressure > 80000,
    `pressure=${clampedPressure} total=${clamped.usage.totalTokens}`,
  )

  const cappedReason = toDshUsageChunk({ inputTokens: 10, outputTokens: 5, thoughtTokens: 7 })
  record(
    'reasoningTokens is clamped to outputTokens to satisfy DSH turn-usage invariants',
    validDshUsage(cappedReason.usage) && cappedReason.usage.reasoningTokens === 5,
    JSON.stringify(cappedReason.usage),
  )
}

// --- Unit assertions: detectSoftErrorText ---
{
  const hit429 = detectSoftErrorText('\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n')
  record('detectSoftErrorText catches agy 429 warning banner', hit429?.code === 'QUOTA', JSON.stringify(hit429))

  const hit503 = detectSoftErrorText('⚠ UNAVAILABLE (code 503): Service temporarily unavailable')
  record('detectSoftErrorText catches agy 503 warning banner', hit503?.code === 'UPSTREAM_ERROR', JSON.stringify(hit503))

  const normal = detectSoftErrorText('排查结论：此前出现 ⚠ RESOURCE_EXHAUSTED (code 429) 是因为超大系统提示词进入了 _meta 通道，现在已经修复。')
  record('detectSoftErrorText does NOT false-positive on normal prose mentioning 429', normal === null, String(normal))
}

// --- End-to-end stream assertions against mock ACP ---
async function collectStream(options) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25_000)
  const chunks = []
  try {
    for await (const chunk of adapter.stream({ ...options, signal: controller.signal })) chunks.push(chunk)
  } finally { clearTimeout(timer) }
  return chunks
}

// 1) Multi-step tool loop: each step gets exact delta usage, final pressure ~112K (not 320K), and window stays 512K
{
  const tools = [{ name: 'echo', description: 'Echo tool', inputSchema: { type: 'object', properties: { step: { type: 'number' } } } }]
  const messages = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'KW_MULTI_STEP_USAGE' }] }]
  const stepUsages = []
  let finalText = ''

  for (let step = 0; step < 5; step += 1) {
    const chunks = await collectStream({
      provider: 'antigravity', model: 'gemini-4-neon', messages, tools,
      sessionId: 'usage-multi:main', reasoningEffort: 'medium',
    })
    const usage = chunks.find((c) => c.type === 'usage')?.usage
    if (usage) stepUsages.push(usage)
    const finish = chunks.find((c) => c.type === 'finish')
    const toolCalls = chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call').map((c) => c.block)
    const texts = chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'text').map((c) => c.block.text)
    if (texts.length) finalText += texts.join('')
    if (finish?.reason?.kind === 'tool-calls' && toolCalls.length > 0) {
      messages.push({ role: 'assistant', id: `a${step}`, content: toolCalls.map((tc) => ({ type: 'tool-call', id: tc.id, name: tc.name, arguments: tc.arguments })) })
      for (const tc of toolCalls) {
        messages.push({ role: 'tool', id: `t${step}`, toolCallId: tc.id, name: tc.name, content: [{ type: 'text', text: `ok-${step}` }] })
      }
      continue
    }
    break
  }

  const totalAcrossSteps = stepUsages.reduce((acc, u) => acc + u.totalTokens, 0)
  const lastStep = stepUsages.at(-1)
  const lastPressure = lastStep ? lastStep.inputTokens + lastStep.cacheReadTokens + lastStep.cacheWriteTokens : -1
  record(
    'e2e multi-step tool loop emits 3 per-step delta usages, preserves 323K total, and keeps last pressure at 114K',
    finalText.includes('MULTI_STEP_DONE') && stepUsages.length === 3 && stepUsages.every(validDshUsage) && totalAcrossSteps === 323000 && lastPressure === 114000,
    `steps=${stepUsages.length} total=${totalAcrossSteps} lastPressure=${lastPressure}`,
  )

  const resolvedAfter = await adapter.resolveModel('antigravity', 'gemini-4-neon')
  record(
    'e2e resolveModel keeps 512000 ceiling even after mock emitted 1048576 usage_update.size',
    resolvedAfter.context?.contextWindow === 512000,
    String(resolvedAfter.context?.contextWindow),
  )
}

// 2) Legacy/cumulative-only fallback without _meta.turnUsage
{
  const chunks = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon', tools: [],
    messages: [{ role: 'user', id: 'u2', content: [{ type: 'text', text: 'KW_CUMULATIVE_FALLBACK_USAGE' }] }],
    sessionId: 'usage-fallback:main', reasoningEffort: 'medium',
  })
  const u = chunks.find((c) => c.type === 'usage')?.usage
  const pressure = u ? u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens : -1
  record(
    'e2e fallback clamps 1.8M cumulative billing total down to live ~121K used ceiling',
    validDshUsage(u) && pressure <= 121400 && pressure > 80000,
    `pressure=${pressure} total=${u?.totalTokens}`,
  )
}

// 3) Soft 429 error during compaction must finish with error, never stop
{
  const chunks = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon', tools: [],
    messages: [{ role: 'user', id: 'u3', content: [{ type: 'text', text: 'KW_SOFT_ERROR_429' }] }],
    sessionId: 'compact-guard:compaction', purpose: 'compaction', reasoningEffort: 'medium',
  })
  const finish = chunks.find((c) => c.type === 'finish')
  record(
    'e2e compaction soft 429 warning banner terminates with finish.kind=error (RATE_LIMIT) & detailed Chinese guidance, preventing summary corruption',
    finish?.reason?.kind === 'error' && finish.reason.failure?.code === 'RATE_LIMIT' && /请求被限流|配额不足/.test(finish.reason.failure?.message ?? '') && (finish.reason.failure?.message ?? '').includes('原因：') && (finish.reason.failure?.message ?? '').includes('修复方法：'),
    JSON.stringify(finish?.reason),
  )
}

// 4) Normal answer discussing 429 succeeds normally
{
  const chunks = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon', tools: [],
    messages: [{ role: 'user', id: 'u4', content: [{ type: 'text', text: 'KW_DISCUSS_429' }] }],
    sessionId: 'discuss-429:main', reasoningEffort: 'medium',
  })
  const finish = chunks.find((c) => c.type === 'finish')
  record(
    'e2e normal answer mentioning 429 finishes cleanly with kind=stop',
    finish?.reason?.kind === 'stop',
    JSON.stringify(finish?.reason),
  )
}

// 5) Compaction checkpoint detection & 1-for-1 checkpoint replacement detection
{
  const preamble = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'
  const sys1 = { role: 'system', content: [{ type: 'text', text: 'System v1' }] }
  const sys2 = { role: 'system', content: [{ type: 'text', text: 'System v2 (skill catalog updated)' }] }
  const u1 = { role: 'user', id: 'u-1', content: [{ type: 'text', text: 'do task' }] }
  const a1 = { role: 'assistant', id: 'a-1', content: [{ type: 'tool-call', id: 'c1', name: 'echo', arguments: '{}' }] }
  const t1 = { role: 'tool', id: 't-1', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }
  const cp1 = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cp-1' }, content: [{ type: 'text', text: `${preamble}\n\n<compacted-summary>Summary v1</compacted-summary>` }] }
  const cp2 = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cp-2' }, content: [{ type: 'text', text: `${preamble}\n\n<compacted-summary>Summary v2</compacted-summary>` }] }
  const cpNoId1 = { role: 'user', content: [{ type: 'text', text: `${preamble}\n\n<compacted-summary>Summary alpha</compacted-summary>` }] }
  const cpNoId2 = { role: 'user', content: [{ type: 'text', text: `${preamble}\n\n<compacted-summary>Summary beta</compacted-summary>` }] }
  record(
    'isCompactionCheckpointMessage recognizes compact-checkpoint source and <compacted-summary> tags',
    isCompactionCheckpointMessage(cp1) && isCompactionCheckpointMessage(cpNoId1) && !isCompactionCheckpointMessage(u1),
  )
  const baseNormal = [{ role: 'system', id: '', call: '', text: 'System v1', n: 1, hash: 'h1' }, { role: 'user', id: 'u-1', call: '', text: 'do task', n: 1 }]
  record(
    'hasHistoryCompaction ignores normal tool continuation and system-only prompt refresh',
    !hasHistoryCompaction(baseNormal, [sys1, u1, a1, t1]) && !hasHistoryCompaction(baseNormal, [sys2, u1, a1, t1]),
  )
  record(
    'hasHistoryCompaction detects leading history replaced by compaction checkpoint during tool step',
    hasHistoryCompaction(baseNormal, [sys2, cp1, a1, t1]),
  )
  const baseCp1 = [{ role: 'system', id: '', call: '', text: 'System v1', n: 1, hash: 'h1' }, { role: 'user', id: '', call: '', text: preamble.slice(0, 160), n: 1, checkpoint: 'cp-1' }]
  record(
    'hasHistoryCompaction detects 1-for-1 compaction checkpoint replacement despite identical 206-char preamble',
    hasHistoryCompaction(baseCp1, [sys1, cp2]) && hasHistoryCompaction(baseCp1, [sys1, cpNoId2]),
  )
  const emptyErr = Object.assign(new Error('empty'), { code: 'EMPTY_RESPONSE', emptyAuxiliaryResponse: true })
  const classified = classifyRepairableError(emptyErr)
  record(
    'classifyRepairableError skips auto-repair and ACP restart on EMPTY_RESPONSE',
    classified.repairable === false && classified.category === 'empty_response',
    JSON.stringify(classified),
  )
}

// 6) E2E: compaction persistent empty turn must fail closed (never commit error banner as summary)
{
  const logBefore = readFileSync(MOCK_LOG, 'utf8').length
  const chunks = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon',
    tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', id: 'u-empty-c', content: [{ type: 'text', text: 'KW_EMPTY_ALWAYS summarize this' }] }],
    sessionId: 'compact-empty-fail:compaction', purpose: 'compaction', reasoningEffort: 'medium',
  })
  const logDelta = readFileSync(MOCK_LOG, 'utf8').slice(logBefore)
  const finish = chunks.find((c) => c.type === 'finish')
  const textDeltas = chunks.filter((c) => c.type === 'text-delta')
  record(
    'e2e compaction empty turn fails closed with finish.kind=error, zero text chunks, no tool inventory, clean compaction nudge, and closes ephemeral session',
    finish?.reason?.kind === 'error'
      && textDeltas.length === 0
      && (finish.reason.failure?.message ?? '').includes('本轮未收到模型输出')
      && !logDelta.includes('<harness_tools>')
      && logDelta.includes('Output ONLY the plain-text handoff checkpoint summary')
      && !logDelta.includes('你刚才调用了被禁用的内置工具')
      && logDelta.includes('session/close'),
    `kind=${finish?.reason?.kind} textDeltas=${textDeltas.length} close=${logDelta.includes('session/close')}`,
  )
}

// 7) E2E: compaction empty turn once recovers cleanly on text-only nudge
{
  const chunks = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon', tools: [],
    messages: [{ role: 'user', id: 'u-empty-once', content: [{ type: 'text', text: 'KW_EMPTY_ONCE summarize this' }] }],
    sessionId: 'compact-empty-recover:compaction', purpose: 'compaction', reasoningEffort: 'medium',
  })
  const finish = chunks.find((c) => c.type === 'finish')
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  record(
    'e2e compaction recovers on single text-only retry nudge without tool accusation',
    finish?.reason?.kind === 'stop' && text.includes('RECOVERED_NUDGE:Your previous response produced no text'),
    `kind=${finish?.reason?.kind} text=${text.slice(0, 90)}`,
  )
}

// 8) E2E: main turn persistent empty response remains backward-compatible (emits Chinese notice + stop)
{
  const chunks = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon', tools: [],
    messages: [{ role: 'user', id: 'u-empty-main', content: [{ type: 'text', text: 'KW_EMPTY_ALWAYS hello' }] }],
    sessionId: 'main-empty-notice:main', reasoningEffort: 'medium',
  })
  const finish = chunks.find((c) => c.type === 'finish')
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  record(
    'e2e main turn empty response still surfaces user-friendly Chinese notice and stops cleanly',
    finish?.reason?.kind === 'stop' && text.includes('【本轮未收到模型输出】'),
    `kind=${finish?.reason?.kind} text=${text.slice(0, 60)}`,
  )
}

// 9) E2E: mid-turn DSH compaction between tool steps MUST rebuild lightweight ACP session instead of continuing bloated session
{
  const echoTool = { name: 'echo', description: 'echo', parameters: { type: 'object', properties: { probe: { type: 'boolean' } } } }
  const sysMsg = { role: 'system', content: [{ type: 'text', text: 'Main DSH system prompt' }] }
  const oldUser = { role: 'user', id: 'old-u1', content: [{ type: 'text', text: 'KW_TOOL:mcp_dsh_echo run echo tool' }] }
  const logStart = readFileSync(MOCK_LOG, 'utf8').length
  const step1 = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon', tools: [echoTool],
    messages: [sysMsg, oldUser],
    sessionId: 'midturn-compact:main', reasoningEffort: 'medium',
  })
  const step1Finish = step1.find((c) => c.type === 'finish')
  const tc = step1.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')?.block
  const logAfterStep1 = readFileSync(MOCK_LOG, 'utf8').slice(logStart)
  const newCount1 = (logAfterStep1.match(/session\/new ->/g) ?? []).length

  // Simulate DSH pre-step compaction replacing oldUser with a compact-checkpoint before delivering the tool result
  const checkpoint = {
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'cp-midturn-1' },
    content: [{
      type: 'text',
      text: 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.\n\n<compacted-summary>Earlier 136 turns summarized cleanly.</compacted-summary>',
    }],
  }
  const compactedMessages = [
    { role: 'system', content: [{ type: 'text', text: 'Main DSH system prompt (post-compaction)' }] },
    checkpoint,
    { role: 'assistant', id: 'a-mid', content: [{ type: 'tool-call', id: tc?.id, name: tc?.name, arguments: tc?.arguments }] },
    { role: 'tool', id: 't-mid', toolCallId: tc?.id, name: tc?.name, content: [{ type: 'text', text: 'echo:compacted-ok' }] },
  ]
  const logBeforeStep2 = readFileSync(MOCK_LOG, 'utf8').length
  const step2 = await collectStream({
    provider: 'antigravity', model: 'gemini-4-neon', tools: [echoTool],
    messages: compactedMessages,
    sessionId: 'midturn-compact:main', reasoningEffort: 'medium',
  })
  const logDelta2 = readFileSync(MOCK_LOG, 'utf8').slice(logBeforeStep2)
  const newCount2 = (logDelta2.match(/session\/new ->/g) ?? []).length
  const step2Finish = step2.find((c) => c.type === 'finish')
  record(
    'e2e mid-turn compaction closes bloated ACP session, opens fresh session, replays checkpoint+tool result with continuation footer',
    step1Finish?.reason?.kind === 'tool-calls' && Boolean(tc) && newCount1 === 1
      && newCount2 === 1 && step2Finish?.reason?.kind === 'stop'
      && logDelta2.includes('Earlier 136 turns summarized cleanly.')
      && logDelta2.includes('echo:compacted-ok')
      && logDelta2.includes('ending with the latest tool result(s)')
      && !logDelta2.includes('Answer ONLY the newest user message: "This is an automatically generated checkpoint'),
    `new1=${newCount1} new2=${newCount2} finish2=${step2Finish?.reason?.kind}`,
  )
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) { console.error('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1 }
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
