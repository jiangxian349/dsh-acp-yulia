import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * Retry-budget stress: the host loses the session on EVERY retry, not just once.
 *
 * DSH retries a failed model request up to 5 times. Today one loss costs exactly one
 * attempt (the id is forgotten, the next attempt rebuilds). This test forces four
 * losses in a row (prompts 2,3,4,5 of the run) and asserts the request still
 * succeeds inside the budget — the shape a regressed host guard would produce.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-budget.log')
try { rmSync(MOCK_LOG) } catch { /* fresh */ }
writeFileSync(MOCK_LOG, '')
try { rmSync(joinPath(tmpdir(), 'mock-state-budget.json')) } catch { /* fresh */ }
try { rmSync(joinPath(tmpdir(), 'plugin-store-budget.json')) } catch { /* fresh */ }

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-none.json'),
  DSH_AGY_MCP_PORT: '19997',
  DSH_AGY_PROMPT_TIMEOUT_MS: '15000',
  DSH_AGY_MAX_SESSIONS: '16',
  DSH_AGY_MAX_SESSIONS_HARD: '32',
  DSH_AGY_IDLE_MS: '600000',
  DSH_AGY_SESSION_STORE: joinPath(tmpdir(), 'plugin-store-budget.json'),
  MOCK_LOG,
  MOCK_STATE: joinPath(tmpdir(), 'mock-state-budget.json'),
  // Lose prompts 2, 3, 4: three rebuilds in one request.
  MOCK_PROMPT_LOST_AT: '2,3,4',
})

const { apply } = await import('../index.js')

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

let adapter
apply({
  effect: (fn) => fn(),
  get: () => undefined,
  logger: { info() {} },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
})

const logText = () => { try { return readFileSync(MOCK_LOG, 'utf8') } catch { return '' } }
const countLog = (re) => (logText().match(re) ?? []).length
const user = (text) => ({ role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text }] })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function streamOnce(messages) {
  const out = { text: '', failure: undefined }
  try {
    for await (const chunk of adapter.stream({
      provider: 'antigravity', model: 'gemini-4-hydrogen',
      messages, tools: [], sessionId: 'budget-chat', reasoningEffort: 'medium',
    })) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'finish' && chunk.reason?.failure) out.failure = chunk.reason.failure
    }
  } catch (error) {
    out.failure = { message: error.message }
  }
  return out
}

const RETRYABLE = new Set(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
const first = user('FIRST-BUDGET keep this')
const second = user('SECOND-BUDGET the host keeps losing the session')

const failureMessages = []
let attempts = 0
let recovered = null
const historyAfterFirst = []

{
  const warm = await streamOnce([first])
  record('the first turn answers on a live session',
    warm.text.includes('mock answer'),
    `text=${JSON.stringify(warm.text.slice(0, 30))}`)
  historyAfterFirst.push(first, { role: 'assistant', content: [{ type: 'text', text: warm.text }] })
}

{
  const messages = [...historyAfterFirst, second]
  const newBefore = countLog(/session\/new ->/g)
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    attempts += 1
    const result = await streamOnce(messages)
    if (!result.failure) { recovered = result; break }
    failureMessages.push(result.failure.message ?? '')
    const code = result.failure.code ?? 'SERVER'
    if (!RETRYABLE.has(code)) break
    await sleep(50)
  }
  const newAfter = countLog(/session\/new ->/g)
  record('three consecutive losses still recover inside the retry budget',
    Boolean(recovered) && recovered.text.includes('mock answer') && attempts <= 6,
    `attempts=${attempts} failures=${failureMessages.length} text=${JSON.stringify((recovered?.text ?? '').slice(0, 30))}`)
  record('each loss triggered exactly one rebuild',
    newAfter - newBefore === failureMessages.length,
    `session/new ${newBefore} -> ${newAfter} for ${failureMessages.length} loss(es)`)
  record('every failure was the host-side loss, not an internal error',
    failureMessages.length > 0 && failureMessages.every((m) => /Session not found/i.test(m)),
    `messages=${JSON.stringify(failureMessages.map((m) => m.slice(0, 40)))}`)
}

{
  const third = user('THIRD-BUDGET still healthy')
  const after = await streamOnce([
    ...historyAfterFirst, second,
    { role: 'assistant', content: [{ type: 'text', text: recovered?.text ?? 'ok' }] },
    third,
  ])
  record('the conversation is healthy afterwards',
    after.text.includes('mock answer') && !after.failure,
    `text=${JSON.stringify(after.text.slice(0, 30))} failure=${JSON.stringify((after.failure?.message ?? '').slice(0, 40))}`)
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  for (const item of failed) console.log(` - ${item.name}: ${item.detail}`)
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
