import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * A missing ACP session is reported differently across agy builds: JSON-RPC
 * -32002 with "Session not found", and 1.5.20 rejects sessions created elsewhere
 * with a wording that can read "trajectory not found". Either way the adapter must
 * forget the id and rebuild instead of retrying it.
 */
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-lost-wording.log')
const PLUGIN_STORE = joinPath(tmpdir(), 'plugin-store-lost-wording.json')
for (const f of [MOCK_LOG, PLUGIN_STORE]) { try { rmSync(f) } catch { /* fresh */ } }
writeFileSync(MOCK_LOG, '')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-none.json'),
  DSH_AGY_MCP_PORT: '19994',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_SESSION_STORE: PLUGIN_STORE,
  MOCK_PROMPT_LOST_AT: '2',
  MOCK_LOST_MESSAGE: 'trajectory not found',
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
const count = (re) => (logText().match(re) ?? []).length

async function turn(text) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25_000)
  let out = { text: '', failed: undefined }
  try {
    const stream = adapter.stream({
      provider: 'antigravity', model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', id: `u-${Math.random()}`, content: [{ type: 'text', text }] }],
      tools: [], sessionId: 'lost-wording:main', reasoningEffort: 'medium', signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      if (chunk.type === 'finish' && chunk.reason?.failure) out.failed = chunk.reason.failure
    }
  } finally { clearTimeout(timer) }
  return out
}

await turn('first turn')
// DSH's retry layer owns the retry: the adapter only forgets the dead id.
let last
for (let attempt = 0; attempt < 3; attempt += 1) {
  last = await turn('second turn must survive a missing session')
  if (last.failed === undefined && last.text.trim().length > 0) break
  if (!/底层对话会话已失效|not found|trajectory/i.test(String(last.failed?.message ?? ''))) break
}
record('rebuilds after a "trajectory not found" loss', last.failed === undefined && last.text.trim().length > 0, String(last.failed?.message ?? '').slice(0, 80))
record('opens a new ACP session', count(/session\/new/g) >= 2, `session/new seen ${count(/session\/new/g)}x`)
record('prompted a rebuilt session, not the dead one', count(/^\[mock-acp.*prompt session=/gm) <= 3, `prompts ${count(/^\[mock-acp.*prompt session=/gm)}`)

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) { console.error('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1 }
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
