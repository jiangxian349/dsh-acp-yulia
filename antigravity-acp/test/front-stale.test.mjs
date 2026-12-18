import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * agy updates itself in place (1.5.21 → 1.5.22 today). The running front keeps the
 * renamed binary as its executable, so the next worker fork — a new session, or an
 * effort change that restarts the session's worker — fails with
 * `fork/exec …/agy.<ts>.old: no such file or directory`. The adapter must replace
 * the front and let the retry use the new binary instead of failing the turn.
 */
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-front-stale.log')
const PLUGIN_STORE = joinPath(tmpdir(), 'plugin-store-front-stale.json')
for (const f of [MOCK_LOG, PLUGIN_STORE, joinPath(tmpdir(), 'mock-acp-front-stale.fired')]) { try { rmSync(f) } catch { /* fresh */ } }
writeFileSync(MOCK_LOG, '')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-none.json'),
  DSH_AGY_MCP_PORT: '19995',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_SESSION_STORE: PLUGIN_STORE,
  MOCK_STALE_EFFORT: 'xhigh',
  MOCK_STALE_MARKER: joinPath(tmpdir(), 'mock-acp-front-stale.fired'),
  MOCK_LOG,
})

const { apply } = await import('../index.js')
let adapter
apply({
  effect: (fn) => fn(),
  get: () => undefined,
  logger: { info() {} },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
})

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}
const logText = () => { try { return readFileSync(MOCK_LOG, 'utf8') } catch { return '' } }

async function turn(text, effort) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25_000)
  let out = { text: '', failed: undefined }
  try {
    const stream = adapter.stream({
      provider: 'antigravity', model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', id: `u-${Math.random()}`, content: [{ type: 'text', text }] }],
      tools: [], sessionId: 'front-stale:main', reasoningEffort: effort, signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      if (chunk.type === 'finish' && chunk.reason?.failure) out.failed = chunk.reason.failure
    }
  } finally { clearTimeout(timer) }
  return out
}

await turn('first turn', 'medium')
const first = await turn('switch to xhigh', 'xhigh')
record('the effort change fails once (stale binary)', first.failed !== undefined && /\.old|starting worker/i.test(String(first.failed?.message ?? '')), String(first.failed?.message ?? '').slice(0, 90))

// DSH retries the turn; the adapter must have replaced the front by then.
let retry
for (let attempt = 0; attempt < 3; attempt += 1) {
  retry = await turn('switch to xhigh', 'xhigh')
  if (retry.failed === undefined) break
}
record('the retry succeeds on a fresh front', retry.failed === undefined && retry.text.trim().length > 0, String(retry.failed?.message ?? '').slice(0, 80))
// Each front is a new mock process, so count distinct pids rather than log words.
const fronts = new Set([...logText().matchAll(/\[mock-acp pid=(\d+)\]/g)].map((m) => m[1]))
record('a new front was started', fronts.size >= 2, `fronts: ${fronts.size}`)

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) { console.error('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1 }
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
