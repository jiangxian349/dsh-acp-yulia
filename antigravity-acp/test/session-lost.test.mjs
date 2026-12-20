import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * A host can lose the ACP session under a live conversation: the host guard or the
 * OOM killer ends its worker, the front restarts, an idle sweep closes it. `agy`
 * then answers the next prompt with `Session not found: <id>`.
 *
 * What must happen: that turn fails, the id is forgotten, and the next attempt
 * opens a new ACP session and replays the transcript. What must not happen: the
 * provider keeps the dead id because ensureSession trusts a bound session, so every
 * retry (and every later turn) burns on the same error until the app restarts.
 *
 * The 2026-11-16 incident looked exactly like this: the host guard SIGTERMed the
 * session worker mid-turn, DSH retried five times, and all five retries prompted
 * the same dead session.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-lost.log')
try { rmSync(MOCK_LOG) } catch { /* fresh */ }
writeFileSync(MOCK_LOG, '')
try { rmSync(joinPath(tmpdir(), 'mock-state-lost.json')) } catch { /* fresh */ }
try { rmSync(joinPath(tmpdir(), 'plugin-store-lost.json')) } catch { /* fresh */ }

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-none.json'),
  DSH_AGY_MCP_PORT: '19995',
  DSH_AGY_PROMPT_TIMEOUT_MS: '15000',
  DSH_AGY_MAX_SESSIONS: '16',
  DSH_AGY_MAX_SESSIONS_HARD: '32',
  DSH_AGY_IDLE_MS: '600000',
  DSH_AGY_SESSION_STORE: joinPath(tmpdir(), 'plugin-store-lost.json'),
  MOCK_LOG,
  MOCK_STATE: joinPath(tmpdir(), 'mock-state-lost.json'),
  // The 2nd and the 4th prompt in the run are the ones the host "loses", so the
  // test covers a loss followed by another loss on the rebuilt session.
  MOCK_PROMPT_LOST_AT: '2,4',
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

const userMessage = (text) => ({ role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text }] })
const logText = () => { try { return readFileSync(MOCK_LOG, 'utf8') } catch { return '' } }
const countLog = (re) => (logText().match(re) ?? []).length

async function runTurn(sessionId, messages) {
  const out = { text: '', finish: undefined, failure: undefined }
  try {
    const stream = adapter.stream({
      provider: 'antigravity', model: 'gemini-4-hydrogen',
      messages, tools: [], sessionId, reasoningEffort: 'medium',
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'finish') {
        out.finish = chunk.reason
        if (chunk.reason?.failure) out.failure = chunk.reason.failure
      }
    }
  } catch (error) {
    out.failure = { message: error.message }
  }
  return out
}

const first = userMessage('FIRST-ONE keep this line')
const second = userMessage('SECOND-ONE the host loses the session here')
const third = userMessage('THIRD-ONE carry on after the loss')
const fourth = userMessage('FOURTH-ONE the host loses it a second time')
const fifth = userMessage('FIFTH-ONE still fine after two rebuilds')

const failures = []
async function turn(sessionId, messages) {
  const out = await runTurn(sessionId, messages)
  if (out.failure) failures.push(out.failure.message ?? '')
  return out
}

// 1. the turn that hits the lost session reports it
{
  const ok = await turn('lost-1', [first])
  record('the first turn answers on a live session',
    ok.text.includes('mock answer'),
    `text=${JSON.stringify(ok.text.slice(0, 40))}`)

  const newBefore = countLog(/session\/new ->/g)

  const lost = await turn('lost-1', [first, second])
  record('a prompt answered Session not found fails that turn',
    /底层对话会话已失效/.test(lost.failure?.message ?? '') && (lost.failure?.message ?? '').includes('修复方法：'),
    `failure=${JSON.stringify((lost.failure?.message ?? lost.text).slice(0, 70))}`)
  record('the failure does not rebuild the session by itself',
    countLog(/session\/new ->/g) === newBefore,
    `session/new ${newBefore} -> ${countLog(/session\/new ->/g)}`)

  // 2. the next attempt must handshake anew, not prompt the id the host forgot
  const resumesBefore = countLog(/session\/resume OK/g)
  const rebuilt = await turn('lost-1', [first, second, third])
  record('the dead session is dropped and a new one is opened',
    countLog(/session\/new ->/g) === newBefore + 1,
    `session/new ${newBefore} -> ${countLog(/session\/new ->/g)}`)
  record('the forgotten id is not resumed',
    countLog(/session\/resume OK/g) === resumesBefore,
    `resume ${resumesBefore} -> ${countLog(/session\/resume OK/g)}`)
  record('the rebuilt session replays the transcript',
    /FIRST-ONE/.test(logText()) && /THIRD-ONE/.test(logText()),
    'transcript present in the rebuilt prompt')
  record('and that turn answers',
    rebuilt.text.includes('mock answer'),
    `text=${JSON.stringify(rebuilt.text.slice(0, 40))} failure=${JSON.stringify((rebuilt.failure?.message ?? '').slice(0, 50))}`)

  // 3. a second loss on the rebuilt session must recover the same way
  const newBefore2 = countLog(/session\/new ->/g)
  const lostAgain = await turn('lost-1', [first, second, third, fourth])
  record('a second loss in the same conversation also rebuilds',
    /底层对话会话已失效/.test(lostAgain.failure?.message ?? '') || lostAgain.text.includes('mock answer'),
    `failure=${JSON.stringify((lostAgain.failure?.message ?? '').slice(0, 50))}`)
  const recovered = await turn('lost-1', [first, second, third, fourth, fifth])
  record('and the conversation recovers again',
    recovered.text.includes('mock answer') && countLog(/session\/new ->/g) === newBefore2 + 1,
    `text=${JSON.stringify(recovered.text.slice(0, 30))} session/new ${newBefore2} -> ${countLog(/session\/new ->/g)}`)

  // 4. nothing may surface the internal "no session" trap
  record('no turn fails with an internal bookkeeping error',
    !failures.some((message) => /tool results arrived without/i.test(message)),
    `failures=${JSON.stringify(failures.map((m) => m.slice(0, 40)))}`)
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  for (const item of failed) console.log(` - ${item.name}: ${item.detail}`)
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
