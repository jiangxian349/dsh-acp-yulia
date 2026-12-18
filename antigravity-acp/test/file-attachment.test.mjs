import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * File-attachment regression tests.
 *
 * ACP prompt blocks carry text and images only, so an uploaded file can never
 * travel as bytes. The adapter therefore forwards the stored absolute path and
 * tells the model to open it with a tool. Before this, the file block degraded
 * to a bare `[file name]` with no path: the model could not reach the content
 * and answered "I cannot read files" even though bash/read were available.
 */
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-file.log')
const PLUGIN_STORE = joinPath(tmpdir(), 'plugin-store-file.json')
for (const file of [MOCK_LOG, PLUGIN_STORE]) { try { rmSync(file) } catch { /* fresh */ } }
writeFileSync(MOCK_LOG, '')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-none.json'),
  DSH_AGY_MCP_PORT: '19991',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_MAX_SESSIONS: '16',
  DSH_AGY_MAX_SESSIONS_HARD: '32',
  DSH_AGY_IDLE_MS: '600000',
  DSH_AGY_SWEEP_MS: '600000',
  MOCK_LOG,
  DSH_AGY_SESSION_STORE: PLUGIN_STORE,
})

const { apply } = await import('../index.js')

const HOST_PATH = '/Users/agg/.dsh/attachments/v1/files/ab/abc/deck.pptx'
const attachments = {
  async readImage() { return undefined },
  fileHostPath(ref) {
    if (ref?.name === 'missing.pptx') throw new Error('no stored object')
    if (ref?.name && ref.name !== 'deck.pptx') return `/Users/agg/.dsh/attachments/v1/files/ab/abc/${ref.name}`
    return HOST_PATH
  },
}

let adapter
apply({
  effect: (fn) => fn(),
  get: (name) => (name === 'attachments' ? attachments : undefined),
  logger: { info() {} },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
})

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}
const logText = () => { try { return readFileSync(MOCK_LOG, 'utf8') } catch { return '' } }

async function turn(sessionId, content) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25_000)
  try {
    const stream = adapter.stream({
      provider: 'antigravity', model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', id: 'u1', content }],
      tools: [], sessionId, reasoningEffort: 'medium', signal: controller.signal,
    })
    for await (const _chunk of stream) { /* drain */ }
  } finally {
    clearTimeout(timer)
  }
}

const from = logText().length
await turn('file-attach:main', [
  { type: 'text', text: '看看这个附件里第几页讲了热气球' },
  { type: 'file', attachment: { name: 'deck.pptx', sha256: 'ab'.repeat(32) } },
])
const forwarded = logText().slice(from)

record('file block forwards the stored absolute path', forwarded.includes(HOST_PATH), forwarded.split('\n').find((l) => l.includes('deck.pptx'))?.slice(0, 180))
record('file block tells the model to open it with a tool', /Inspect it with a harness tool/.test(forwarded))
record('file block keeps the user text', forwarded.includes('看看这个附件里第几页讲了热气球'))
record('file block never leaks attachment internals', !forwarded.includes('sha256'))

const from2 = logText().length
await turn('file-attach:fallback', [
  { type: 'text', text: '第二个附件' },
  { type: 'file', attachment: { name: 'missing.pptx', sha256: 'cd'.repeat(32) } },
])
const fallback = logText().slice(from2)
record('unresolvable file degrades to a bare name', fallback.includes('[file missing.pptx]') && !fallback.includes(HOST_PATH))
record('unresolvable file does not fail the turn', fallback.includes('第二个附件'))

const from3 = logText().length
await turn('file-attach:multimodal', [
  { type: 'text', text: '分析这两个多媒体附件' },
  { type: 'file', attachment: { name: 'clip.mp4', mediaType: 'video/mp4' } },
  { type: 'file', attachment: { name: 'scan.pdf', mediaType: 'application/pdf' } },
])
const mm = logText().slice(from3)
record('video/PDF attachments guide the model to whitelisted native read_file', mm.includes('clip.mp4') && mm.includes('scan.pdf') && mm.includes('whitelisted built-in `read_file`'))

const from4 = logText().length
await turn('file-attach:code', [
  { type: 'text', text: '看看脚本' },
  { type: 'file', attachment: { name: 'app.ts', mediaType: 'text/typescript' } },
])
const codeLog = logText().slice(from4)
record('code attachment guides the model to harness read/run_code', codeLog.includes('app.ts') && codeLog.includes('`read` / `run_code`'))

const from5 = logText().length
await turn('file-attach:image', [
  { type: 'text', text: '看看截图' },
  { type: 'file', attachment: { name: 'screen.png', mediaType: 'image/png' } },
])
const imgLog = logText().slice(from5)
record('PNG file attachment guides the model to harness read_image', imgLog.includes('screen.png') && imgLog.includes('`read_image`'))

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
// The adapter keeps watchdog/sweeper timers alive; exit like the other suites.
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
