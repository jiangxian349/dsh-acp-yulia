import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * Real-route soak + chaos test. Opt-in: it talks to the configured VPS, spends
 * Gemini quota, and takes minutes. `npm run test:real:soak`.
 *
 * It exists because the mock cannot reproduce what actually breaks: a long,
 * tool-heavy turn that spans guard ticks, several concurrent sessions, and a host
 * that loses the ACP session underneath a live conversation.
 *
 * What it asserts:
 *   1. a long turn (several MCP tool hops, > 2 minutes) finishes without a failure
 *   2. two sessions run concurrently on one front without either being disturbed
 *   3. the host guard takes no action while they run
 *   4. when the session worker is killed mid-conversation, DSH's retry policy
 *      rebuilds the session and the request still completes (the 2026-11-16 bug)
 *   5. the research-shaped request (web fetches, file writes, long prose) completes
 *
 * DSH's retry policy is reproduced here on purpose: the original incident was five
 * retries of the same dead session, so a harness that never retries would miss it.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOSTS_FILE = join(homedir(), '.dsh', 'antigravity-acp.local.json')
const STORE = joinPath(tmpdir(), 'real-soak-store.json')
const WORKDIR = joinPath(tmpdir(), 'soak-workspace')
try { rmSync(STORE) } catch { /* fresh */ }
try { rmSync(WORKDIR, { recursive: true, force: true }) } catch { /* fresh */ }
// The tools run with this as cwd; without it every call fails ENOENT and the model
// spends the turn retrying instead of finishing.
mkdirSync(WORKDIR, { recursive: true })

const PYTHON = process.env.SOAK_PYTHON ?? '/Users/agg/.local/bin/python3'
const ROUNDS = Number(process.env.SOAK_ROUNDS ?? 1)
const SLEEP_S = Number(process.env.SOAK_SLEEP_S ?? 25)
const SKIP_RESEARCH = process.env.SOAK_SKIP_RESEARCH === '1'
const LONG_TIMEOUT_MS = Number(process.env.SOAK_TURN_TIMEOUT_MS ?? 600_000)

Object.assign(process.env, {
  // A fresh port per run: a killed earlier run can leave an sshd-held forward
  // behind, and reusing its port burns the plugin's tunnel-attempt budget.
  DSH_AGY_MCP_PORT: process.env.SOAK_MCP_PORT ?? String(19000 + (process.pid % 4000)),
  DSH_AGY_PROMPT_TIMEOUT_MS: '0',
  DSH_AGY_MAX_SESSIONS: '8',
  DSH_AGY_MAX_SESSIONS_HARD: '16',
  DSH_AGY_SESSION_STORE: STORE,
})
delete process.env.DSH_AGY_ACP_COMMAND
delete process.env.DSH_AGY_NO_TUNNEL

const local = JSON.parse(readFileSync(HOSTS_FILE, 'utf8'))
// SOAK_ROUTE=1 targets the second configured route (the other host); the guard
// regression test needs an idle host it may deliberately disturb.
const routeIndex = Number(process.env.SOAK_ROUTE ?? 0)
const route = (local.routes ?? [])[routeIndex] ?? {}
if (!route.sshHost || !route.sshKey) {
  console.error('no sshHost/sshKey in ~/.dsh/antigravity-acp.local.json')
  process.exit(1)
}

const ssh = (command) => execFileSync('ssh', [
  '-i', route.sshKey,
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'ServerAliveInterval=10',
  '-o', 'ServerAliveCountMax=6',
  '-T', route.sshHost, '--', command,
], { encoding: 'utf8' }).trim()

const BUILD_SCRIPT = [
  'from docx import Document',
  'from docx.shared import Inches, Pt',
  'import matplotlib',
  "matplotlib.use('Agg')",
  'import matplotlib.pyplot as plt',
  'import os',
  '',
  'out = "/tmp/soak-workspace"',
  'os.makedirs(out, exist_ok=True)',
  '',
  'fig, ax = plt.subplots(figsize=(6, 3.2), dpi=150)',
  'years = ["2023", "2024", "2025E"]',
  'rev = [70.1, 76.4, 82.0]',
  'ax.bar(years, rev, color="#1f3a93")',
  'ax.set_title("China Literature revenue (RMB bn, illustrative)")',
  'ax.set_ylabel("RMB bn")',
  'fig.tight_layout()',
  'fig.savefig(f"{out}/chart.png")',
  '',
  'doc = Document()',
  'doc.add_heading("阅文集团 (0772.HK) 研究报告（链路测试）", level=0)',
  'for section, body in [',
  '    ("一、投资摘要", "在线阅读提供现金流底盘，版权运营决定弹性；两者叠加决定估值中枢。"),',
  '    ("二、业务结构", "在线业务与版权运营的收入结构决定毛利率与经营杠杆的方向。"),',
  '    ("三、估值框架", "以分部估值与市盈率交叉验证，目标价由加权结果给出。"),',
  ']:',
  '    doc.add_heading(section, level=1)',
  '    for _ in range(2):',
  '        doc.add_paragraph(body)',
  'table = doc.add_table(rows=4, cols=3)',
  'table.style = "Light Grid Accent 1"',
  'rows = [["指标", "2024A", "2025E"], ["营业收入", "76.4", "82.0"], ["毛利率", "51.0%", "52.0%"], ["调整后净利", "12.1", "13.0"]]',
  'for r, row in enumerate(rows):',
  '    for c, value in enumerate(row):',
  '        table.cell(r, c).text = value',
  'doc.add_picture(f"{out}/chart.png", width=Inches(5.4))',
  'doc.save(f"{out}/report.docx")',
  'print("built", os.path.getsize(f"{out}/report.docx"), "bytes;",',
  '      len(doc.paragraphs), "paragraphs;", len(doc.tables), "tables")',
].join('\n')

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const T0 = Date.now()
const at = () => `${((Date.now() - T0) / 1000).toFixed(0)}s`

// ---------------------------------------------------------------- preflight
const liveBefore = Number(ssh('pgrep -fc "[a]gy acp" || echo 0'))
if (liveBefore > 0) {
  console.error(`refusing to start: ${liveBefore} agy process(es) already on ${route.sshHost}.`)
  console.error('Another client (the DSH app) owns the route; AGY_MAX=1 means the guard ends the older front.')
  process.exit(2)
}

const { apply } = await import('../index.js')

// A killed run leaves its ssh children holding remote forwards, which costs the
// next run its tunnel budget. Tear every route down on the way out: apply()
// registers one effect per route, and keeping only the last one leaves the others
// running (which is how earlier runs orphaned ssh forwards).
const disposers = []
const shutdown = async () => {
  await Promise.allSettled(disposers.map((disposer) => disposer?.()))
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { shutdown(); setTimeout(() => process.exit(130), 1500) })

const logLines = []
const adapters = new Map()
apply({
  effect(fn) { const disposer = fn(); disposers.push(disposer); return disposer ?? (() => {}) },
  get: () => undefined,
  logger: { info: (message) => { logLines.push(message); console.log(`   ${at()}  ${message}`) } },
  llm: { registerAdapter(names, instance) { adapters.set(names[0], instance); return () => {} } },
})

const adapter = adapters.get(route.provider ?? 'antigravity')

// ---------------------------------------------------------------- tools
const TOOLS = [
  {
    name: 'bash',
    description: 'Run a shell command on the local machine and return its combined output.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
  {
    name: 'write',
    description: 'Write text to a file, creating parent directories.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  {
    name: 'read',
    description: 'Read a text file and return its content.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
]

function runTool(call) {
  // The adapter ships tool arguments as a JSON string on the block, not an object.
  const raw = call.args ?? call.arguments ?? {}
  let args = raw
  if (typeof raw === 'string') { try { args = JSON.parse(raw) } catch { args = {} } }
  try {
    if (call.name === 'bash') {
      return execFileSync('bash', ['-lc', String(args.command ?? 'true')], {
        encoding: 'utf8', timeout: 90_000, cwd: WORKDIR, maxBuffer: 4 * 1024 * 1024,
      }).slice(0, 20_000) || '(no output)'
    }
    if (call.name === 'write') {
      const target = String(args.path ?? '')
      execFileSync('bash', ['-lc', `mkdir -p "$(dirname ${JSON.stringify(target)})"`], { cwd: WORKDIR })
      writeFileSync(target, String(args.content ?? ''))
      return `wrote ${Buffer.byteLength(String(args.content ?? ''))} bytes to ${target}`
    }
    if (call.name === 'read') {
      return readFileSync(String(args.path ?? ''), 'utf8').slice(0, 20_000)
    }
    return `Unknown tool: ${call.name}`
  } catch (error) {
    return `tool failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

// ------------------------------------------------- DSH retry policy, reproduced
const RETRYABLE = new Set(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
const MAX_RETRIES = 5
const attemptLog = []

async function streamOnce(messages, sessionId, budgetMs) {
  const out = { text: '', reasoning: '', toolCalls: [], finish: undefined, failure: undefined }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budgetMs)
  // Gemini can spend minutes reasoning before the first token; without a heartbeat
  // a healthy turn is indistinguishable from a hung one.
  const startedAt = Date.now()
  const beat = setInterval(() => {
    console.log(`   ${at()}  ... ${sessionId} reasoning=${out.reasoning.length}c text=${out.text.length}c ${((Date.now() - startedAt) / 1000).toFixed(0)}s`)
  }, 20_000)
  try {
    const stream = adapter.stream({
      provider: route.provider ?? 'antigravity',
      model: route.modelId ?? 'gemini-4-hydrogen',
      messages, tools: TOOLS, sessionId, reasoningEffort: 'medium', signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'reasoning-delta') out.reasoning += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.toolCalls.push(chunk.block)
      else if (chunk.type === 'finish') {
        out.finish = chunk.reason
        if (chunk.reason?.failure) out.failure = chunk.reason.failure
      }
    }
  } catch (error) {
    out.failure = { message: error.message, code: 'HARNESS' }
  } finally {
    clearTimeout(timer)
    clearInterval(beat)
  }
  return out
}

/** Same shape as the harness retry layer: 5 retries, 500ms..10s, retryable codes only. */
async function streamWithRetry(messages, sessionId, budgetMs) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const result = await streamOnce(messages, sessionId, budgetMs)
    // DSH classifies a completion with no text and no tool call as EMPTY_RESPONSE
    // and retries it; without this the harness would call an empty turn a success and
    // then misread the next turn's behaviour.
    if (!result.failure && !result.text.trim() && result.toolCalls.length === 0 && result.finish?.kind === 'stop') {
      result.failure = { message: 'empty response (no text, no tool call)', code: 'EMPTY_RESPONSE' }
    }
    attemptLog.push({ sessionId, attempt, ok: !result.failure, failure: result.failure?.message })
    if (!result.failure) return result
    const code = result.failure.code ?? 'SERVER'
    if (!RETRYABLE.has(code) || attempt === MAX_RETRIES) return result
    const delay = Math.min(500 * 2 ** attempt, 10_000)
    console.log(`   ${at()}  retry ${attempt + 1}/${MAX_RETRIES} after ${delay}ms: ${String(result.failure.message).slice(0, 90)}`)
    await sleep(delay)
  }
  return { text: '', toolCalls: [], finish: undefined, failure: { message: 'retry loop exhausted', code: 'HARNESS' } }
}

/** One user request, tool hops included. `messages` is the full transcript, as DSH sends it. */
async function runRequest({ sessionId, messages: seed, prompt, maxSteps = 14, budgetMs = LONG_TIMEOUT_MS }) {
  let messages = seed ?? [{ role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: prompt }] }]
  const transcript = { text: '', tools: [], steps: 0, failure: undefined, finish: undefined }
  const started = Date.now()
  for (let step = 0; step < maxSteps; step += 1) {
    const result = await streamWithRetry(messages, sessionId, budgetMs)
    transcript.steps += 1
    transcript.text += result.text
    if (result.failure) { transcript.failure = result.failure; break }
    transcript.finish = result.finish
    if (!result.toolCalls.length) break
    messages = [...messages, { role: 'assistant', content: [] }]
    for (const call of result.toolCalls) {
      transcript.tools.push(call.name)
      const startedTool = Date.now()
      const rawArgs = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.args ?? {})
      console.log(`   ${at()}  ${sessionId} call ${call.name} ${String(rawArgs).slice(0, 110)}`)
      const output = runTool(call)
      console.log(`   ${at()}  ${sessionId} tool ${call.name} -> ${String(output).length}c in ${Date.now() - startedTool}ms: ${String(output).replace(/\s+/g, ' ').slice(0, 100)}`)
      messages = [...messages, { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: output }] }]
    }
  }
  transcript.ms = Date.now() - started
  transcript.failureAt = transcript.failure ? transcript.ms : undefined
  return transcript
}

const storeShape = () => {
  try { return JSON.parse(readFileSync(STORE, 'utf8')) } catch { return {} }
}
// Route 'primary' stores the bare conversation key ('soak-chaos:main'); other
// routes prefix it with their own id.
const sessionIdFor = (conversation) => Object.entries(storeShape())
  .filter(([k]) => k === conversation || k.startsWith(`${conversation}:`) || k.endsWith(`:${conversation}:main`))
  .map(([, v]) => v?.sessionId)
  .filter(Boolean)
// ssh() returns text; comparing counts as strings made "14" > "8" false.
const guardActions = () => Number(ssh('grep -h "action=" /var/log/antigravity-guard.log 2>/dev/null | wc -l').trim())
const frontPid = () => ssh('ps -eo pid=,args= | grep "agy acp" | grep -v -- "--worker" | grep -v grep | awk "{print \\$1}" | head -1')
const guardActionLines = () => ssh('grep -h "action=" /var/log/antigravity-guard.log 2>/dev/null | tail -5')
const frontLog = () => ssh('cat ~/.dsh-antigravity/agy/log/acp-front-*.log 2>/dev/null | tail -40')

/** Kill the worker that serves one ACP session — what the old guard did. */
function killSessionWorker(acpSessionId) {
  const script = [
    'set -e',
    'LOG=$(ls -t ~/.dsh-antigravity/agy/log/acp-front-*.log | head -1)',
    `SID=${acpSessionId}`,
    'N=$(grep "session $SID served by worker" "$LOG" | tail -1 | sed -E "s/.*worker ([0-9]+).*/\\1/")',
    '[ -z "$N" ] && { echo "no-worker-mapping"; exit 0; }',
    'PID=$(grep "started worker $N (pid" "$LOG" | tail -1 | sed -E "s/.*pid ([0-9]+).*/\\1/")',
    'echo "worker=$N pid=$PID"',
    'kill -TERM "$PID" && echo killed',
  ].join('; ')
  return ssh(script)
}

try {
  // ------------------------------------------------ 1 + 2 + 3: soak round
  const ROUND_LIMIT = process.env.SOAK_SKIP_ROUNDS === '1' ? 0 : ROUNDS
  for (let round = 1; round <= ROUND_LIMIT; round += 1) {
    const actionsBefore = guardActions()
    const longPrompt = [
      'This is a link soak test for the harness bridge. Work through these steps with the tools you have, one at a time:',
      `1. bash: create the working directory ${WORKDIR} and print the kernel and uptime.`,
      `2. write: put a short note about the link under test into ${WORKDIR}/round${round}.md.`,
      `3. bash: sleep ${SLEEP_S}, then print a timestamp.`,
      '4. read: read the file you just wrote and quote its first line.',
      `5. bash: sleep ${SLEEP_S} and print "phase-2 done".`,
      `6. Finish with a single line exactly "SOAK-ROUND-${round}-DONE" followed by a 120-word summary of what you observed.`,
      'Do not call dsh_call_tool. Use the tools directly.',
    ].join('\n')

    const started = Date.now()
    const [main, side] = await Promise.all([
      runRequest({ sessionId: `soak-r${round}-main`, prompt: longPrompt }),
      runRequest({
        sessionId: `soak-r${round}-side`,
        prompt: 'Answer in one short paragraph: what does ACP stand for, and why does a session id matter when a worker restarts? Do not call any tool.',
        maxSteps: 2,
        budgetMs: 240_000,
      }),
    ])
    const actionsAfter = guardActions()

    record(`round ${round}: long turn completed with tool hops`,
      !main.failure && main.steps >= 2 && main.tools.length >= 3,
      `steps=${main.steps} tools=[${main.tools.join(',')}] ${(main.ms / 1000).toFixed(0)}s failure=${JSON.stringify((main.failure?.message ?? '').slice(0, 80))}`)
    record(`round ${round}: final marker present`,
      new RegExp(`SOAK-ROUND-${round}-DONE`).test(main.text),
      `tail=${JSON.stringify(main.text.slice(-90))}`)
    record(`round ${round}: concurrent second session undisturbed`,
      !side.failure && side.text.length > 40,
      `chars=${side.text.length} failure=${JSON.stringify((side.failure?.message ?? '').slice(0, 60))}`)
    record(`round ${round}: turn outlived a guard tick (>= 90s)`,
      Date.now() - started >= 90_000,
      `${((Date.now() - started) / 1000).toFixed(0)}s`)
    // SOAK_EXPECT_GUARD_KILLS=1 is the guard-regression test: the host is supposed to
    // kill the workers here, so the point is that the request still completes.
    const expectKills = process.env.SOAK_EXPECT_GUARD_KILLS === '1'
    record(`round ${round}: host guard ${expectKills ? 'did act (expected)' : 'took no action'}`,
      expectKills ? actionsAfter > actionsBefore : actionsAfter === actionsBefore,
      `actions ${actionsBefore} -> ${actionsAfter}`)
  }

  // ------------------------------------------------------- 4: chaos / recovery
  if (process.env.SOAK_CHAOS !== '0') {
    const actionsBefore = guardActions()
    const warmMessage = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Say one short greeting. Do not call any tool.' }] }
    const warm = await runRequest({
      sessionId: 'soak-chaos',
      messages: [warmMessage],
      maxSteps: 2,
      budgetMs: 240_000,
    })
    const sid = sessionIdFor('soak-chaos')[0]
    // The greeting can legitimately come back empty (the model sometimes returns no
    // text); what matters here is that an ACP session exists to kill.
    record('chaos: session established before the kill',
      Boolean(sid) && !warm.failure,
      `session=${String(sid).slice(0, 8)} text=${JSON.stringify(warm.text.slice(0, 30))}`)

    const killed = sid ? killSessionWorker(sid) : 'no-session-id'
    record('chaos: the session worker was killed on the host',
      /killed/.test(killed),
      killed.replace(/\n/g, ' | '))

    const before = attemptLog.length
    // Append to the same transcript: a fresh array would look like divergent
    // history, and the plugin would rebuild for that reason instead of because the
    // session died — a false positive that hides the bug this test exists for.
    const recovered = await runRequest({
      sessionId: 'soak-chaos',
      messages: [
        warmMessage,
        { role: 'assistant', content: [{ type: 'text', text: warm.text || '(greeting)' }] },
        { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'In one short paragraph, confirm the conversation survived a session restart. Do not call any tool.' }] },
      ],
      maxSteps: 2,
      budgetMs: 240_000,
    })
    const attempts = attemptLog.slice(before)
    const failures = attempts.filter((entry) => !entry.ok)
    record('chaos: the lost session is detected and rebuilt',
      Boolean(recovered.text) && !recovered.failure,
      `text=${JSON.stringify(recovered.text.slice(0, 40))} failures=${JSON.stringify(failures.map((f) => String(f.failure).slice(0, 50)))}`)
    record('chaos: recovery needed at most one retry',
      failures.length <= 1,
      `attempts=${attempts.length} failures=${failures.length}`)
    record('chaos: a new ACP session id replaced the dead one',
      sessionIdFor('soak-chaos')[0] !== sid,
      `old=${String(sid).slice(0, 8)} new=${String(sessionIdFor('soak-chaos')[0]).slice(0, 8)}`)
    record('chaos: host guard still took no action',
      guardActions() === actionsBefore,
      'guard log unchanged')
  }

  // --------------------- 4b: idle reclaim, then resume (the two-minute pause)
  if (process.env.SOAK_LIFECYCLE !== '0') {
    const firstMessage = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Remember the number 41. Reply with just OK.' }] }
    const warm = await runRequest({ sessionId: 'soak-idle', messages: [firstMessage], maxSteps: 2, budgetMs: 240_000 })
    const sid = sessionIdFor('soak-idle')[0]
    record('idle: session established',
      Boolean(warm.text) && Boolean(sid),
      `session=${String(sid).slice(0, 8)} text=${JSON.stringify((warm.text || '').slice(0, 30))}`)

    // IDLE_MS is 120s and the sweep runs every 60s, so give it 3 minutes.
    console.log(`   ${at()}  waiting 175s for the idle sweep to reclaim the ACP session`)
    await sleep(175_000)
    const released = logLines.some((line) => /released idle ACP session soak-idle:main/.test(line))
    record('idle: the ACP session was reclaimed while idle',
      released,
      released ? 'released idle ACP session soak-idle:main' : 'no release line seen')

    const resumed = await runRequest({
      sessionId: 'soak-idle',
      messages: [
        firstMessage,
        { role: 'assistant', content: [{ type: 'text', text: warm.text || 'OK' }] },
        { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'What number did you remember? Answer with the digits only.' }] },
      ],
      maxSteps: 2,
      budgetMs: 240_000,
    })
    const resumedWithoutReplay = logLines.some((line) => /resumed session .*soak-idle:main/.test(line))
    record('idle: the next turn answers after the reclaim',
      Boolean(resumed.text) && !resumed.failure,
      `text=${JSON.stringify((resumed.text || '').slice(0, 40))} failure=${JSON.stringify((resumed.failure?.message ?? '').slice(0, 60))}`)
    record('idle: reclaim used resume, not a full replay',
      resumedWithoutReplay,
      resumedWithoutReplay ? 'session/resume accepted' : 'resume not used — rebuilt instead (still correct, but slower)')
    record('idle: the recalled number survived the reclaim',
      /41/.test(resumed.text || ''),
      `text=${JSON.stringify((resumed.text || '').slice(0, 60))}`)
  }

  // -------------------------- 4c: the front dies; every session must come back
  if (process.env.SOAK_LIFECYCLE !== '0') {
    const before = await runRequest({
      sessionId: 'soak-front',
      messages: [{ role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Reply with just OK.' }] }],
      maxSteps: 2,
      budgetMs: 240_000,
    })
    const oldFront = frontPid()
    record('front-crash: session established',
      Boolean(before.text) && Boolean(oldFront),
      `front pid=${oldFront} text=${JSON.stringify((before.text || '').slice(0, 20))}`)

    const actionsBeforeFrontKill = guardActions()
    ssh(`kill -TERM ${oldFront} 2>/dev/null; echo killed ${oldFront}`)
    await sleep(3000)
    const after = await runRequest({
      sessionId: 'soak-front',
      messages: [
        { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Reply with just OK.' }] },
        { role: 'assistant', content: [{ type: 'text', text: before.text || 'OK' }] },
        { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Still there? Reply with one short sentence.' }] },
      ],
      maxSteps: 2,
      budgetMs: 180_000,
    })
    const newFront = frontPid()
    record('front-crash: a new front was spawned',
      Boolean(newFront) && newFront !== oldFront,
      `old=${oldFront} new=${newFront}`)
    record('front-crash: the request still completes',
      Boolean(after.text) && !after.failure,
      `text=${JSON.stringify((after.text || '').slice(0, 40))} failure=${JSON.stringify((after.failure?.message ?? '').slice(0, 60))}`)
    // Only actions logged after the kill count: the log still holds last night's
    // capped-worker lines, and reading them as "this run" is how a green test lies.
    const actionsAfterFrontKill = guardActions()
    const newActions = actionsAfterFrontKill > actionsBeforeFrontKill
      ? ssh(`grep -h "action=" /var/log/antigravity-guard.log | tail -n +${actionsBeforeFrontKill + 1}`)
      : ''
    record('front-crash: guard only reaped orphaned workers',
      !/capped|freed-memory/.test(newActions),
      newActions || '(no new actions)')
  }

  // ------------------ 4d: the document workflow (research -> gap -> docx + chart)
  if (process.env.SOAK_DOC === '1') {
    const docFirst = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: [
      'Link test: research step. Use the bash tool.',
      '1. curl -sS -m 20 -o /tmp/soak-workspace/hkex.html -w "%{http_code}" "https://www.hkex.com.hk/"',
      '2. curl -sS -m 20 -o /tmp/soak-workspace/cninfo.html -w "%{http_code}" "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh"',
      '3. write /tmp/soak-workspace/notes.md with 10 factual bullets about 阅文集团 (0772.HK): two segments (online reading vs IP licensing), Tencent relationship, revenue structure, MAU/付费, regulation. Mark anything you cannot verify as 未核验.',
      '4. Print exactly "NOTES <n> bullets" where n is the bullet count.',
    ].join('\n') }] }
    const researchTurn = await runRequest({ sessionId: 'soak-doc', messages: [docFirst], maxSteps: 8, budgetMs: 420_000 })
    const notesPath = `${WORKDIR}/notes.md`
    const notesBytes = existsSync(notesPath) ? statSync(notesPath).size : 0
    record('doc: research turn completed with web + file hops',
      !researchTurn.failure && researchTurn.tools.length >= 2 && notesBytes > 300,
      `steps=${researchTurn.steps} tools=[${researchTurn.tools.join(',')}] notes=${notesBytes}B ${(researchTurn.ms / 1000).toFixed(0)}s`)

    // Sit idle past IDLE_MS so the next step of the workflow runs on a resumed session.
    console.log(`   ${at()}  waiting 175s mid-workflow so the session is reclaimed and resumed`)
    await sleep(175_000)

    const docSecond = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: [
      'Continue the workflow. Use the bash tool only; do not explain, execute and reply with the last output.',
      '1. Write this exact Python program to /tmp/soak-workspace/build_report.py using a heredoc:',
      '```python',
      BUILD_SCRIPT,
      '```',
      '2. Run: python3 /tmp/soak-workspace/build_report.py',
      '3. Run: ls -l /tmp/soak-workspace/report.docx /tmp/soak-workspace/chart.png',
    ].join('\n') }] }
    const buildTurn = await runRequest({
      sessionId: 'soak-doc',
      messages: [
        docFirst,
        { role: 'assistant', content: [{ type: 'text', text: researchTurn.text || 'notes ready' }] },
        docSecond,
      ],
      maxSteps: 10,
      budgetMs: 480_000,
    })
    const docxPath = `${WORKDIR}/report.docx`
    const chartPath = `${WORKDIR}/chart.png`
    const docxBytes = existsSync(docxPath) ? statSync(docxPath).size : 0
    const chartBytes = existsSync(chartPath) ? statSync(chartPath).size : 0
    record('doc: the resumable workflow produced a real .docx',
      !buildTurn.failure && docxBytes > 8_000,
      `docx=${docxBytes}B chart=${chartBytes}B steps=${buildTurn.steps} failure=${JSON.stringify((buildTurn.failure?.message ?? '').slice(0, 70))}`)
    record('doc: a matplotlib chart was embedded',
      chartBytes > 2_000,
      `chart.png=${chartBytes}B`)

    // Structural check with the document toolchain itself, not the model's word.
    let shape = { paragraphs: 0, tables: 0, images: 0 }
    try {
      const out = execFileSync(PYTHON, ['-c', [
        'import sys, re, zipfile',
        'from docx import Document',
        `d = Document(${JSON.stringify(docxPath)})`,
        'z = zipfile.ZipFile(' + JSON.stringify(docxPath) + ')',
        'media = [n for n in z.namelist() if n.startswith("word/media/")]',
        'print(sum(1 for p in d.paragraphs if p.text.strip()), len(d.tables), len(media))',
      ].join('\n')], { encoding: 'utf8' })
      const [paragraphs, tables, images] = out.trim().split(/\s+/).map(Number)
      shape = { paragraphs, tables, images }
    } catch (error) {
      shape.error = error.message
    }
    record('doc: the .docx is structurally complete',
      shape.paragraphs >= 10 && shape.tables >= 1 && shape.images >= 1,
      `paragraphs=${shape.paragraphs} tables=${shape.tables} images=${shape.images}`)

    record('doc: the workflow used a resumed session, not a rebuild',
      logLines.some((line) => /resumed session .*soak-doc:main/.test(line)),
      logLines.filter((line) => /resumed session .*soak-doc:main|resume failed for soak-doc/.test(line)).slice(-1)[0] ?? 'no resume line')
  }

  // ------------- 4e: artifact build (large tool payload -> docx + chart on disk)
  if (process.env.SOAK_ARTIFACT === '1') {
    const script = BUILD_SCRIPT
    const prompt = [
      'Use the bash tool only. Do not explain or summarize; execute these steps and reply with the last command output.',
      `1. Write this exact Python program to /tmp/soak-workspace/build.py using a heredoc:`,
      '```python',
      script,
      '```',
      '2. Run: python3 /tmp/soak-workspace/build.py',
      '3. Run: ls -l /tmp/soak-workspace/report.docx /tmp/soak-workspace/chart.png',
      '4. Reply with the output of steps 2 and 3 on two lines.',
    ].join('\n')

    const turn = await runRequest({
      sessionId: 'soak-artifact',
      messages: [{ role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: prompt }] }],
      maxSteps: 8,
      budgetMs: 420_000,
    })
    const docxPath = `${WORKDIR}/report.docx`
    const chartPath = `${WORKDIR}/chart.png`
    const docxBytes = existsSync(docxPath) ? statSync(docxPath).size : 0
    const chartBytes = existsSync(chartPath) ? statSync(chartPath).size : 0
    record('artifact: the route delivered a >2KB tool payload and built the .docx',
      !turn.failure && docxBytes > 8_000,
      `steps=${turn.steps} tools=[${turn.tools.join(',')}] docx=${docxBytes}B chart=${chartBytes}B failure=${JSON.stringify((turn.failure?.message ?? '').slice(0, 60))}`)
    let shape = { paragraphs: 0, tables: 0, images: 0 }
    if (docxBytes > 0) {
      try {
        const out = execFileSync(PYTHON, ['-c', [
          'import zipfile',
          'from docx import Document',
          `d = Document(${JSON.stringify(docxPath)})`,
          `z = zipfile.ZipFile(${JSON.stringify(docxPath)})`,
          'media = [n for n in z.namelist() if n.startswith("word/media/")]',
          'print(sum(1 for p in d.paragraphs if p.text.strip()), len(d.tables), len(media))',
        ].join('\n')], { encoding: 'utf8' })
        const [paragraphs, tables, images] = out.trim().split(/\s+/).map(Number)
        shape = { paragraphs, tables, images }
      } catch (error) {
        shape.error = error.message.slice(0, 120)
      }
    }
    record('artifact: the .docx has text, a table and an embedded chart',
      shape.paragraphs >= 10 && shape.tables >= 1 && shape.images >= 1,
      `paragraphs=${shape.paragraphs} tables=${shape.tables} images=${shape.images}${shape.error ? ` error=${shape.error}` : ''}`)
  }

  // ------- 4f: repeated loss — a rebuild must not leave the conversation fragile
  if (process.env.SOAK_REPEAT_LOSS === '1') {
    const m1 = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Reply with just OK. Do not call any tool.' }] }
    const m2 = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Still fine? Reply with one short sentence. Do not call any tool.' }] }
    const m3 = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'One more time: reply with one short sentence. Do not call any tool.' }] }

    const base = await runRequest({ sessionId: 'soak-repeat', messages: [m1], maxSteps: 2, budgetMs: 240_000 })
    let sid = sessionIdFor('soak-repeat')[0]
    const firstKill = sid ? killSessionWorker(sid) : 'no-session'
    const afterFirst = await runRequest({
      sessionId: 'soak-repeat',
      messages: [m1, { role: 'assistant', content: [{ type: 'text', text: base.text || 'OK' }] }, m2],
      maxSteps: 2,
      budgetMs: 180_000,
    })
    const rebuiltSid = sessionIdFor('soak-repeat')[0]
    record('repeat-loss: first loss recovered',
      !afterFirst.failure && Boolean(afterFirst.text) && rebuiltSid !== sid,
      `kill=${firstKill.replace(/\n/g, ' ')} old=${String(sid).slice(0, 8)} new=${String(rebuiltSid).slice(0, 8)}`)

    // Kill the session that was just rebuilt: recovery must work again, on a
    // conversation that has already been through one rebuild.
    const secondKill = rebuiltSid ? killSessionWorker(rebuiltSid) : 'no-session'
    const afterSecond = await runRequest({
      sessionId: 'soak-repeat',
      messages: [
        m1,
        { role: 'assistant', content: [{ type: 'text', text: base.text || 'OK' }] },
        m2,
        { role: 'assistant', content: [{ type: 'text', text: afterFirst.text || 'yes' }] },
        m3,
      ],
      maxSteps: 2,
      budgetMs: 180_000,
    })
    const secondSid = sessionIdFor('soak-repeat')[0]
    record('repeat-loss: a second loss on the rebuilt session also recovers',
      !afterSecond.failure && Boolean(afterSecond.text) && secondSid !== rebuiltSid,
      `kill=${secondKill.replace(/\n/g, ' ')} old=${String(rebuiltSid).slice(0, 8)} new=${String(secondSid).slice(0, 8)} failure=${JSON.stringify((afterSecond.failure?.message ?? '').slice(0, 60))}`)
    record('repeat-loss: the conversation is still healthy afterwards',
      Boolean(afterSecond.text) && !afterSecond.failure,
      `text=${JSON.stringify((afterSecond.text || '').slice(0, 40))}`)
  }

  // ---------------- 4g: the user presses Stop mid-turn, then keeps working
  if (process.env.SOAK_ABORT === '1') {
    const m1 = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Use the bash tool: sleep 45, then print "slow-done". Do not do anything else.' }] }
    const controller = new AbortController()
    const startedAt = Date.now()
    let sawPartial = ''
    let abortError = ''
    setTimeout(() => controller.abort(), 8_000)
    try {
      for await (const chunk of adapter.stream({
        provider: route.provider ?? 'antigravity',
        model: route.modelId ?? 'gemini-4-hydrogen',
        messages: [m1], tools: TOOLS, sessionId: 'soak-abort',
        reasoningEffort: 'medium', signal: controller.signal,
      })) {
        if (chunk.type === 'text-delta') sawPartial += chunk.text
      }
    } catch (error) {
      abortError = error instanceof Error ? error.message : String(error)
    }
    const abortedMs = Date.now() - startedAt
    record('abort: the in-flight turn stops promptly when cancelled',
      abortedMs < 25_000,
      `${(abortedMs / 1000).toFixed(1)}s error=${JSON.stringify(abortError.slice(0, 60))}`)

    // The session must survive the cancel: two normal turns afterwards.
    const afterOne = await runRequest({
      sessionId: 'soak-abort',
      messages: [m1, { role: 'assistant', content: [{ type: 'text', text: sawPartial || '(cancelled)' }] },
        { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Ignore the cancelled task. Reply with exactly OK.' }] }],
      maxSteps: 2,
      budgetMs: 240_000,
    })
    record('abort: the conversation answers after the cancel',
      Boolean(afterOne.text) && !afterOne.failure,
      `text=${JSON.stringify((afterOne.text || '').slice(0, 40))} failure=${JSON.stringify((afterOne.failure?.message ?? '').slice(0, 50))}`)

    const afterTwo = await runRequest({
      sessionId: 'soak-abort',
      messages: [
        m1,
        { role: 'assistant', content: [{ type: 'text', text: sawPartial || '(cancelled)' }] },
        { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Ignore the cancelled task. Reply with exactly OK.' }] },
        { role: 'assistant', content: [{ type: 'text', text: afterOne.text || 'OK' }] },
        { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'One more: reply with exactly OK.' }] },
      ],
      maxSteps: 2,
      budgetMs: 240_000,
    })
    record('abort: no stale tool call leaks into the next turns',
      Boolean(afterTwo.text) && !afterTwo.failure && !/slow-done/.test(afterTwo.text),
      `text=${JSON.stringify((afterTwo.text || '').slice(0, 40))}`)
  }

  // ------- 4h: a large transcript must survive a rebuild (report-sized context)
  if (process.env.SOAK_LARGE === '1') {
    const SIZE = Number(process.env.SOAK_LARGE_CHARS ?? 40_000)
    const filler = '阅文集团在线业务与版权运营的收入拆分需要持续跟踪；行业监管与内容成本是主要变量。'.repeat(120).slice(0, 2_600)
    const transcript = [
      { role: 'user', content: [{ type: 'text', text: '长上下文测试。请记住：本次研究的内部代号是 ZEBRA-77，稍后我会问你。只用一句话确认。' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已记录，代号 ZEBRA-77。' }] },
    ]
    let chars = transcript.reduce((sum, m) => sum + m.content[0].text.length, 0)
    let i = 0
    while (chars < SIZE) {
      transcript.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `${filler}#${i}` }] })
      chars += filler.length + String(i).length + 1
      i += 1
    }
    // Count only this scenario's failures: a combined run has earlier scenarios'
    // retries in the same log, and comparing against them is how a green run reads red.
    const failuresBeforeLarge = attemptLog.length
    const ask1 = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: '这是第 1 问：代号是什么？只回答代号本身。' }] }
    const t1 = await runRequest({ sessionId: 'soak-large', messages: [...transcript, ask1], maxSteps: 2, budgetMs: 420_000 })
    record(`large: a ${SIZE}-char context answers its first question`,
      !t1.failure && /ZEBRA-77/i.test(t1.text),
      `chars=${chars} steps=${t1.steps} ${(t1.ms / 1000).toFixed(0)}s text=${JSON.stringify((t1.text || '').slice(0, 30))}`)

    const sid = sessionIdFor('soak-large')[0]
    const killed = sid ? killSessionWorker(sid) : 'no-session'
    record('large: the session holding that context was killed',
      /killed/.test(killed),
      killed.replace(/\n/g, ' | '))

    const ask2 = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: '这是第 2 问：把内部代号再重复一次。只回答代号本身。' }] }
    const t2 = await runRequest({
      sessionId: 'soak-large',
      messages: [...transcript, ask1, { role: 'assistant', content: [{ type: 'text', text: t1.text || 'ZEBRA-77' }] }, ask2],
      maxSteps: 2,
      budgetMs: 480_000,
    })
    record('large: the rebuild replays the transcript and the fact survives',
      !t2.failure && /ZEBRA-77/i.test(t2.text),
      `steps=${t2.steps} ${(t2.ms / 1000).toFixed(0)}s text=${JSON.stringify((t2.text || '').slice(0, 40))} failure=${JSON.stringify((t2.failure?.message ?? '').slice(0, 60))}`)
    const largeFailures = attemptLog.slice(failuresBeforeLarge).filter((e) => !e.ok)
    record('large: the rebuild stayed inside one retry',
      largeFailures.length <= 1,
      `failures=${largeFailures.length}`)
  }

  // ---- 4i: the compaction call, with a report-sized transcript (~100k chars)
  if (process.env.SOAK_COMPACT === '1') {
    const SIZE = Number(process.env.SOAK_COMPACT_CHARS ?? 100_000)
    const mainMsg = { role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text: 'Reply with just OK. Do not call any tool.' }] }
    const warm = await runRequest({ sessionId: 'soak-compact', messages: [mainMsg], maxSteps: 2, budgetMs: 240_000 })
    record('compact: a main session is live before compaction',
      !warm.failure,
      `text=${JSON.stringify((warm.text || '').slice(0, 20))}`)

    // DSH asks the provider to summarize a long transcript through a separate
    // conversation ('compaction'); that prompt is the whole history, not a chat turn.
    const filler = '阅文集团在线业务收入与版权运营收入的拆分、毛利率结构与腾讯渠道分成比例需要持续跟踪。'.repeat(80)
    let transcript = ''
    while (transcript.length < SIZE) transcript += `
[user] 第${transcript.length}字附近的问题：${filler}
[assistant] 记录：${filler}`
    const prompt = { role: 'user', content: [{ type: 'text', text: `${transcript}\n\n[compaction] 请把以上对话压缩成 120 字以内的要点，保留业务结构与数字。` }] }

    const started = Date.now()
    const out = { text: '', failure: undefined }
    try {
      for await (const chunk of adapter.stream({
        provider: route.provider ?? 'antigravity',
        model: route.modelId ?? 'gemini-4-hydrogen',
        messages: [prompt], tools: [], sessionId: 'soak-compact', purpose: 'compaction',
        reasoningEffort: 'low',
      })) {
        if (chunk.type === 'text-delta') out.text += chunk.text
        else if (chunk.type === 'finish' && chunk.reason?.failure) out.failure = chunk.reason.failure
      }
    } catch (error) { out.failure = { message: error.message } }
    const ms = Date.now() - started
    record(`compact: a ${Math.round(SIZE / 1000)}k-char compaction prompt completes`,
      !out.failure && out.text.trim().length > 20,
      `chars=${transcript.length} ${(ms / 1000).toFixed(0)}s summary=${out.text.trim().length}c failure=${JSON.stringify((out.failure?.message ?? '').slice(0, 70))}`)
    record('compact: the summary looks like a summary, not an echo',
      out.text.trim().length > 20 && out.text.trim().length < 2_000,
      `${out.text.trim().length} characters`)
  }

  // --------------------------------------- 5: the research-shaped request
  if (!SKIP_RESEARCH) {
    const prompt = [
      'You are doing a compressed link test for an equity-research request. Do this with tools, sequentially:',
      '1. bash: curl -sS -m 20 -o /dev/null -w "%{http_code}" https://www.hkex.com.hk/ and print the status code.',
      `2. bash: curl -sS -m 25 "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=en" -o ${WORKDIR}/hkex.html -w "%{size_download}" || echo curl-failed`,
      `3. write: draft ${WORKDIR}/notes.md with at least 8 bullet observations about 阅文集团 (China Literature, 0772.HK) — business segments, online reading vs IP licensing, MAU, revenue mix, Tencent relationship, regulatory backdrop. Mark anything you cannot verify as 未核验.`,
      `4. read: read ${WORKDIR}/notes.md back and count its bullets.`,
      '5. Answer in 350-450 words with an investment-identity summary of 阅文集团: what demand it serves, how it makes money, what determines upside, and what would break the thesis. No Next Steps section. Chinese main text.',
    ].join('\n')
    const turn = await runRequest({ sessionId: 'soak-research', prompt, maxSteps: 10 })
    record('research request completes with web + file tool hops',
      !turn.failure && turn.tools.length >= 3 && turn.text.length > 400,
      `steps=${turn.steps} tools=[${turn.tools.join(',')}] chars=${turn.text.length} ${(turn.ms / 1000).toFixed(0)}s failure=${JSON.stringify((turn.failure?.message ?? '').slice(0, 70))}`)
    record('research answer is substantial prose',
      turn.text.length > 400,
      `${turn.text.length} characters`)
  }
} finally {
  // stop() closes sessions for up to SHUTDOWN_GRACE_MS and only then kills the
  // reverse tunnel. Exiting before it finishes leaks that ssh forward on the host,
  // and the next run then inherits an occupied port (this cost one run its tunnel
  // budget). Await it, then give the kills a moment to land.
  await Promise.allSettled(disposers.map((disposer) => disposer?.()))
  await sleep(2000)
  const tail = frontLog().split('\n').slice(-8).join(' | ')
  console.log(`\nfront log tail: ${tail}`)
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed in ${at()}`)
if (failed.length > 0) {
  for (const item of failed) console.log(` - ${item.name}: ${item.detail}`)
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 500)
