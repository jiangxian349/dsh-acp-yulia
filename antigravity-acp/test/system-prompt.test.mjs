/**
 * Safe in-band system prompt delivery tests.
 *
 * Regression: promoting DSH's 114–210 KB main system prompt into
 * `_meta.antigravity.systemPrompt.append` made real agy 1.6.1 calls end in
 * EOF / HTTP 429 while small `_meta` values still worked. The plugin must keep
 * the main prompt in the ordinary in-band budget, bounded below the historically
 * safe 160 KB envelope, while preserving Timeline/memory at the head.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-sysprompt-'))
const mockLog = join(tmpDir, 'mock-acp.log')
const mockState = join(tmpDir, 'mock-state.json')
const sysCapture = join(tmpDir, 'sys-capture.jsonl')
const promptCapture = join(tmpDir, 'prompt-capture.jsonl')
const pluginStore = join(tmpDir, 'plugin-store.json')
writeFileSync(mockLog, '')
writeFileSync(sysCapture, '')
writeFileSync(promptCapture, '')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: join(tmpDir, 'none.json'),
  DSH_AGY_SESSION_STORE: pluginStore,
  DSH_AGY_MCP_PORT: '19990',
  DSH_AGY_IDLE_MS: '500',
  DSH_AGY_SWEEP_MS: '100',
  DSH_AGY_WARMUP: '0',
  MOCK_LOG: mockLog,
  MOCK_STATE: mockState,
  MOCK_SYSTEM_CAPTURE: sysCapture,
  MOCK_PROMPT_CAPTURE: promptCapture,
})

const { apply, extractSessionSystemPrompt, fitInbandSystemPrompt } = await import('../index.js')
const results = []
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readCaptures = () => readFileSync(sysCapture, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
const readPrompts = (file = promptCapture) => readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l).text)
const metaLeakedMain = (caps) => caps.some((c) => (c.append ?? '').includes('USER_MEMORY_CANARY') || Buffer.byteLength(c.append ?? '') > 10_000)

const TIMELINE_HEADING = '## Task planning with Timeline\nBefore substantive multi-step work, start one with timeline_tree.'
const MEMORY_MARKER = '<memory_context>USER_MEMORY_CANARY_8842</memory_context>'
const SDK_TAIL_MARKER = 'SDK_TAIL_CANARY_9911'
const fillerChunk = '  /** cua-driver tool schema filler 0123456789abcdef */\n  "mcp__cua-driver__op": { arg?: string };\n'
const bigSdkBlock = '## Writing code for run_code\n' + fillerChunk.repeat(2150) + '\n// ' + SDK_TAIL_MARKER
const BIG_SYSTEM_MSG = {
  role: 'system',
  content: [
    { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
    { type: 'text', text: TIMELINE_HEADING },
    { type: 'text', text: MEMORY_MARKER },
    { type: 'text', text: bigSdkBlock },
    { type: 'text', text: 'Prefer showing the primary results within your final response.' },
  ],
}
const userMsg = (id, text) => ({ role: 'user', id, content: [{ type: 'text', text }] })
const assistantMsg = (text, provider) => ({ role: 'assistant', content: [{ type: 'text', text }], ...(provider ? { source: { provider } } : {}) })
const OMISSION = 'middle section omitted'

// 1. Pure extraction still separates leading system blocks from history.
{
  const res = extractSessionSystemPrompt('ONE_SHOT_PREFIX', [BIG_SYSTEM_MSG, userMsg('u1', 'hi'), { role: 'system', content: [{ type: 'text', text: 'MID' }] }])
  record('extractSessionSystemPrompt preserves leading blocks and leaves later system updates in history',
    res.leadingCount === 1 && res.system.startsWith('ONE_SHOT_PREFIX') && res.system.includes(TIMELINE_HEADING) && res.restMessages.length === 2 && res.restMessages[1].role === 'system',
    `systemBytes=${Buffer.byteLength(res.system)} rest=${res.restMessages.length}`)
}

// 2. The fitter stays under budget and keeps both ends.
{
  const full = extractSessionSystemPrompt('', [BIG_SYSTEM_MSG]).system
  const fitted = fitInbandSystemPrompt(full)
  const bytes = Buffer.byteLength(fitted)
  record('210 KB system prompt is bounded to <=120 KB with Timeline/memory head, tail marker, and omission notice',
    Buffer.byteLength(full) > 200_000 && bytes <= 120_000 && bytes > 110_000 && fitted.includes('## Task planning with Timeline') && fitted.includes(MEMORY_MARKER) && fitted.includes(SDK_TAIL_MARKER) && fitted.includes(OMISSION),
    `full=${Buffer.byteLength(full)} fitted=${bytes}`)
}

let adapter
const cleanups = []
apply({
  effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d); return () => {} },
  get: () => undefined,
  logger: { info() {} },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
})

async function runTurn(sessionId, messages, system = undefined) {
  let text = ''
  for await (const chunk of adapter.stream({
    provider: 'antigravity', model: 'gemini-4-neon', messages, ...(system !== undefined ? { system } : {}),
    tools: [], sessionId, reasoningEffort: 'medium',
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text
}

// 3–5. Turn 1, steady incremental, and cold replay of huge foreign history.
{
  const m1 = [BIG_SYSTEM_MSG, userMsg('u1', 'TURN1_MULTI_STEP_TASK')]
  const out1 = await runTurn('sys-A', m1)
  const caps1 = readCaptures()
  const p1 = readPrompts().at(-1) ?? ''
  const p1Bytes = Buffer.byteLength(p1)
  record('Turn 1 main system prompt is delivered in-band, NOT via _meta.systemPrompt.append',
    out1.includes('mock answer') && !metaLeakedMain(caps1) && p1.includes('[system]\n') && p1.includes('TURN1_MULTI_STEP_TASK'),
    `maxMetaAppendBytes=${Math.max(0, ...caps1.map((c) => Buffer.byteLength(c.append ?? '')))} (small fallback preamble only)`)
  record('Turn 1 keeps Timeline, memory, SDK tail marker, and omission notice under the 160 KB in-band envelope',
    p1.includes('## Task planning with Timeline') && p1.includes(MEMORY_MARKER) && p1.includes(SDK_TAIL_MARKER) && p1.includes(OMISSION) && p1Bytes <= 164_000,
    `promptBytes=${p1Bytes}`)

  const capsBefore = readCaptures().length
  const midSys = { role: 'system', content: [{ type: 'text', text: 'IN_HISTORY_DELTA_RULE_7721' }] }
  const m2 = [...m1, assistantMsg('ok turn 1', 'antigravity'), midSys, userMsg('u2', 'TURN2_FOLLOWUP')]
  await runTurn('sys-A', m2)
  const p2 = readPrompts().at(-1) ?? ''
  record('steady incremental turn reuses session, does not resend the 210 KB prompt, and forwards the mid-session update',
    readCaptures().length === capsBefore && p2.includes('IN_HISTORY_DELTA_RULE_7721') && p2.includes('TURN2_FOLLOWUP') && !p2.includes(MEMORY_MARKER),
    `sessions=${capsBefore}->${readCaptures().length} p2Bytes=${Buffer.byteLength(p2)}`)

  const bigHistMsg = 'HISTORICAL_CHAT_LINE_'.repeat(9_000)
  const m3 = [
    ...m2,
    assistantMsg('FOREIGN_MODEL_REPLY ' + bigHistMsg, 'deepseek-account'),
    userMsg('u3', 'TURN3_AFTER_HUGE_HISTORY'),
  ]
  const out3 = await runTurn('sys-A', m3)
  const cap3 = readCaptures().at(-1)
  const p3 = readPrompts().at(-1) ?? ''
  const p3Bytes = Buffer.byteLength(p3)
  record('cold replay after >180 KB foreign history keeps bounded in-band Timeline/memory and the newest request',
    cap3?.method === 'session/new' && out3.includes('mock answer') && !metaLeakedMain([cap3]) && p3.includes('## Task planning with Timeline') && p3.includes(MEMORY_MARKER) && p3.includes(SDK_TAIL_MARKER) && p3.includes('TURN3_AFTER_HUGE_HISTORY') && p3Bytes <= 164_000,
    `promptBytes=${p3Bytes}`)
}

// 6. Idle reclaim: matching stored hash resumes without resending the system prompt.
// 7. A stale hash from the broken _meta era triggers a clean in-band re-handshake.
{
  const mBase = [BIG_SYSTEM_MSG, userMsg('r1', 'RESUME_TURN_1')]
  await runTurn('sys-B', mBase)
  await sleep(750)
  const capsBeforeResume = readCaptures().length
  await runTurn('sys-B', [...mBase, assistantMsg('ok', 'antigravity'), userMsg('r2', 'RESUME_TURN_2')])
  const afterResumeCaps = readCaptures().slice(capsBeforeResume)
  const pResume = readPrompts().at(-1) ?? ''
  record('idle reclaim resumes cleanly with matching hash and does not replay the system prompt',
    afterResumeCaps.some((c) => c.method === 'session/resume') && !afterResumeCaps.some((c) => c.method === 'session/new') && pResume.includes('RESUME_TURN_2') && !pResume.includes(MEMORY_MARKER),
    `methods=${afterResumeCaps.map((c) => c.method).join(',')}`)

  await sleep(750)
  const storeJson = JSON.parse(readFileSync(pluginStore, 'utf8'))
  if (storeJson['sys-B:main']) {
    storeJson['sys-B:main'].systemHash = 'deadbeefdeadbeef' // old build stored hash of the huge _meta system prompt
    writeFileSync(pluginStore, JSON.stringify(storeJson, null, 2))
  }
  const upgradeCapFile = join(tmpDir, 'sys-capture-upgrade.jsonl')
  const upgradePromptFile = join(tmpDir, 'prompt-capture-upgrade.jsonl')
  writeFileSync(upgradeCapFile, '')
  writeFileSync(upgradePromptFile, '')
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    Object.assign(process.env, {
      DSH_AGY_ACP_COMMAND: ${JSON.stringify(process.env.DSH_AGY_ACP_COMMAND)},
      DSH_AGY_NO_TUNNEL: '1',
      DSH_AGY_LOCAL_FILE: ${JSON.stringify(join(tmpDir, 'none.json'))},
      DSH_AGY_SESSION_STORE: ${JSON.stringify(pluginStore)},
      DSH_AGY_MCP_PORT: '19988',
      DSH_AGY_WARMUP: '0',
      MOCK_LOG: ${JSON.stringify(join(tmpDir, 'mock-upgrade.log'))},
      MOCK_STATE: ${JSON.stringify(mockState)},
      MOCK_SYSTEM_CAPTURE: ${JSON.stringify(upgradeCapFile)},
      MOCK_PROMPT_CAPTURE: ${JSON.stringify(upgradePromptFile)},
    });
    const { apply } = await import('./index.js');
    let adapter; const cleanups = [];
    apply({ effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d); return () => {}; }, get: () => undefined, logger: { info() {} }, llm: { registerAdapter(_p, a) { adapter = a; return () => {}; } } });
    const bigSys = { role: 'system', content: [{ type: 'text', text: '## Task planning with Timeline\\n' + 'z'.repeat(205000) }] };
    for await (const _ of adapter.stream({
      provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'sys-B', tools: [], reasoningEffort: 'medium',
      messages: [bigSys, { role: 'user', id: 'r1', content: [{ type: 'text', text: 'RESUME_TURN_1' }] }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { provider: 'antigravity' } }, { role: 'user', id: 'r3', content: [{ type: 'text', text: 'RESUME_TURN_3_UPGRADED' }] }],
    })) {}
    for (const fn of cleanups) { try { await fn(); } catch {} }
    process.exit(0);
  `], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' })
  const upgradeCaps = readFileSync(upgradeCapFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  const upgradeCap = upgradeCaps.find((c) => c.method === 'session/new')
  const pUpgrade = readPrompts(upgradePromptFile).at(-1) ?? ''
  record('stale hash from the failed _meta era triggers a new session whose prompt is bounded in-band',
    Boolean(upgradeCap) && !upgradeCaps.some((c) => c.method === 'session/resume') && !metaLeakedMain([upgradeCap]) && pUpgrade.includes('## Task planning with Timeline') && pUpgrade.includes(OMISSION) && Buffer.byteLength(pUpgrade) <= 164_000,
    `methods=${upgradeCaps.map((c) => c.method).join(',')} promptBytes=${Buffer.byteLength(pUpgrade)}`)
}

// 8. One-shot helper calls with small options.system still use _meta and are not duplicated in-band.
{
  const pBefore = readPrompts().length
  await runTurn('helper-meta', [BIG_SYSTEM_MSG, userMsg('h1', 'HELPER_TASK')], 'HELPER_ONLY_RULES')
  const cap = readCaptures().at(-1)
  const prompt = readPrompts().at(-1) ?? ''
  record('small one-shot options.system still uses _meta without duplicating into the main prompt',
    cap?.append === 'HELPER_ONLY_RULES' && prompt.includes(MEMORY_MARKER) && !prompt.includes('HELPER_ONLY_RULES') && readPrompts().length === pBefore + 1,
    `appendBytes=${Buffer.byteLength(cap?.append ?? '')}`)
}

for (const fn of cleanups) { try { await fn() } catch {} }
try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
