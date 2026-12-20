/**
 * Regression tests for context-window ceiling preservation, per-step usage delta
 * accounting across multi-step ACP tool loops, and soft upstream error interception
 * (protecting DSH compaction from committing 429 warning banners as summaries).
 */
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { writeFileSync, rmSync } from 'node:fs'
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
  resolveContextWindow,
  toDshUsageChunk,
  detectSoftErrorText,
} = await import('../index.js')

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
  const w1 = resolveContextWindow({ reportedContextWindows: { 'gemini-4-neon': 1_048_576 } }, 'gemini-4-neon', { explicitEnv: 512_000 })
  record('explicit env 512K ceiling is NOT raised by 1M usage_update.size', w1 === 512_000, String(w1))

  const w2 = resolveContextWindow({ reportedContextWindows: { 'small-model': 200_000 } }, 'small-model', { explicitEnv: 512_000 })
  record('explicit ceiling still clamps down when model true window is smaller', w2 === 200_000, String(w2))

  const w3 = resolveContextWindow({ configuredContextWindows: { 'gemini-4-neon': 400_000 }, reportedContextWindows: { 'gemini-4-neon': 1_048_576 } }, 'gemini-4-neon', { explicitEnv: 512_000 })
  record('per-model route config overrides env ceiling', w3 === 400_000, String(w3))

  const w4 = resolveContextWindow({ reportedContextWindows: { 'gemini-4-neon': 2_097_152 } }, 'gemini-4-neon', { explicitEnv: undefined })
  record('without explicit override, reported agent size is adopted', w4 === 2_097_152, String(w4))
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

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) { console.error('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1 }
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
