import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * Context-window adoption.
 *
 * agy ≥1.5.21 streams `usage_update {used, size}` for the live session and returns
 * per-turn token usage in the prompt result. Gemini models default out of the box
 * to a 512,000 ceiling (matching agy's internal checkpointer so DSH preempts hidden
 * compaction on every machine without env vars), while non-Gemini models default to
 * 1M and adopt the agent-reported `usage_update.size`. Token usage must be forwarded.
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

const beforeGemini = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen')
record('Gemini default context window is 512K with zero config', beforeGemini.context?.contextWindow === 512_000, String(beforeGemini.context?.contextWindow))

const beforeClaude = await adapter.resolveModel('antigravity', 'claude-opus-5-5')
record('non-Gemini default context window is 1M', beforeClaude.context?.contextWindow === 1_048_576, String(beforeClaude.context?.contextWindow))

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

const afterGemini = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen')
record('Gemini stays capped at 512K even when agent reports 2M', afterGemini.context?.contextWindow === 512_000, String(afterGemini.context?.contextWindow))

const controller2 = new AbortController()
const timer2 = setTimeout(() => controller2.abort(), 25_000)
try {
  const stream2 = adapter.stream({
    provider: 'antigravity', model: 'claude-opus-5-5',
    messages: [{ role: 'user', id: 'u2', content: [{ type: 'text', text: 'hello claude' }] }],
    tools: [], sessionId: 'context-claude:main', reasoningEffort: 'medium', signal: controller2.signal,
  })
  for await (const _chunk of stream2) { /* drain */ }
} finally { clearTimeout(timer2) }

const afterClaude = await adapter.resolveModel('antigravity', 'claude-opus-5-5')
record('non-Gemini adopts the size the agent reports', afterClaude.context?.contextWindow === 2097152, String(afterClaude.context?.contextWindow))

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) { console.error('FAILED:', failed.map((f) => f.name).join(', ')); process.exitCode = 1 }
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
