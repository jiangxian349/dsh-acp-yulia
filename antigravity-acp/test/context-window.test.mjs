import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * Context-window adoption.
 *
 * agy ≥1.5.21 streams `usage_update {used, size}` for the live session and returns
 * per-turn token usage in the prompt result. The adapter must report the size the
 * agent states (1,048,576 on 1.5.21, not the old 256k default) so DSH computes
 * context occupancy against the real window, and must forward the token usage.
 */
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-context.log')
const PLUGIN_STORE = joinPath(tmpdir(), 'plugin-store-context.json')
for (const file of [MOCK_LOG, PLUGIN_STORE]) { try { rmSync(file) } catch { /* fresh */ } }
writeFileSync(MOCK_LOG, '')

delete process.env.DSH_AGY_CONTEXT_WINDOW
Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-none.json'),
  DSH_AGY_MCP_PORT: '19993',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_SESSION_STORE: PLUGIN_STORE,
  MOCK_USAGE_UPDATE: '1234:2097152',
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

const before = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen')
record('default context window is 1M', before.context?.contextWindow === 1_048_576, String(before.context?.contextWindow))

const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 25_000)
let usage
try {
  const stream = adapter.stream({
    provider: 'antigravity', model: 'gemini-4-hydrogen',
    messages: [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
    tools: [], sessionId: 'context:main', reasoningEffort: 'medium', signal: controller.signal,
  })
  for await (const chunk of stream) if (chunk.type === 'usage') usage = chunk.usage
} finally { clearTimeout(timer) }

record('token usage is forwarded', usage !== undefined && usage.inputTokens > 0, JSON.stringify(usage))

const after = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen')
record('adopts the size the agent reports', after.context?.contextWindow === 2097152, String(after.context?.contextWindow))

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) { console.error('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1 }
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
