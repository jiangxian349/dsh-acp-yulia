/**
 * Combined regression tests for v5.8.0 (Option 1 + Option 3):
 * 1. agy 1.6.0 tool_call classification & live native tool progress in reasoning stream
 * 2. Intra-turn, inter-turn, and replay <system-reminder> / context snapshot deduplication
 * 3. Live MCP `notifications/tools/list_changed` hot-reload over SSE
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  classifySnapshotMessage,
  classifyToolUpdate,
  compactTranscriptMessages,
  formatNativeToolProgress,
  nativeToolPhase,
} from '../tools-policy.js'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-v580.log')
const PLUGIN_STORE = joinPath(tmpdir(), 'plugin-store-v580.json')
for (const file of [MOCK_LOG, PLUGIN_STORE]) { try { rmSync(file) } catch { /* fresh */ } }
writeFileSync(MOCK_LOG, '')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-v580-none.json'),
  DSH_AGY_MCP_PORT: '19986',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_MAX_SESSIONS: '16',
  DSH_AGY_MAX_SESSIONS_HARD: '32',
  DSH_AGY_IDLE_MS: '600000',
  DSH_AGY_SWEEP_MS: '600000',
  MOCK_LOG,
  DSH_AGY_SESSION_STORE: PLUGIN_STORE,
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
const user = (id, text) => ({ role: 'user', id, content: [{ type: 'text', text }] })
const logText = () => { try { return readFileSync(MOCK_LOG, 'utf8') } catch { return '' } }
const promptLinesFrom = (offset) => logText().slice(offset).split('\n').filter((l) => l.includes('prompt-text')).join('\n')

async function runTurn(sessionId, messages, { tools = [], system = '' } = {}) {
  const out = { text: '', reasoning: '', toolCalls: [], finish: undefined, failure: undefined }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  try {
    const stream = adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      system,
      messages,
      tools,
      sessionId,
      reasoningEffort: 'medium',
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'reasoning-delta') out.reasoning += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.toolCalls.push(chunk.block)
      else if (chunk.type === 'finish') out.finish = chunk.reason
    }
  } catch (error) {
    out.failure = { message: error.message }
  } finally {
    clearTimeout(timer)
  }
  return out
}

async function runToolRoundtrip(sessionId, history, tools, toolResultText = 'ok-tool') {
  const first = await runTurn(sessionId, history, { tools })
  const call = first.toolCalls[0]
  if (!call) return { first, second: null }
  const nextHistory = [
    ...history,
    { role: 'assistant', content: [] },
    { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: toolResultText }] },
  ]
  const second = await runTurn(sessionId, nextHistory, { tools })
  return { first, second, nextHistory }
}

// -------------------------------- 1. classifyToolUpdate & formatNativeToolProgress unit tests
{
  const mcp160 = classifyToolUpdate({ name: 'mcp_dsh_run_code', title: 'Run mcp_dsh_run_code' })
  const search160 = classifyToolUpdate({ name: 'search_web', title: '"Node" on Web' })
  const read160 = classifyToolUpdate({ name: 'read_file', title: 'File demo.pdf' })
  const img160 = classifyToolUpdate({ name: 'generate_image', title: 'Generate image' })
  const blocked160 = classifyToolUpdate({ name: 'run_command', title: 'Run read_file script' })
  record(
    'classifyToolUpdate accurately distinguishes agy 1.6.0 MCP, whitelisted native, and blocked tools',
    mcp160.isMcp && !mcp160.isAllowedBuiltin &&
    !search160.isMcp && search160.isAllowedBuiltin && search160.canonicalName === 'search_web' &&
    !read160.isMcp && read160.isAllowedBuiltin && read160.canonicalName === 'read_file' &&
    !img160.isMcp && img160.isAllowedBuiltin && img160.canonicalName === 'generate_image' &&
    !blocked160.isMcp && !blocked160.isAllowedBuiltin,
    JSON.stringify({ mcp160, search160, blocked160 }),
  )

  const pPdf = formatNativeToolProgress({ args: { Path: 'C:/docs/report.pdf' } }, { canonicalName: 'read_file', phase: 'start' })
  const pAud = formatNativeToolProgress({ args: { Path: '/tmp/voice.mp3' } }, { canonicalName: 'read_file', phase: 'done' })
  const pImgErr = formatNativeToolProgress({ args: { ImageName: 'poster' } }, { canonicalName: 'generate_image', phase: 'error' })
  record(
    'formatNativeToolProgress produces concise localized progress lines per media type and phase',
    pPdf.includes('正在原生读取PDF：report.pdf') &&
    pAud.includes('音频读取完成（voice.mp3）') &&
    pImgErr.includes('图片生成失败（poster）') &&
    nativeToolPhase('in_progress', 'tool_call') === 'start' &&
    nativeToolPhase('completed', 'tool_call_update') === 'done' &&
    nativeToolPhase('failed', 'tool_call_update') === 'error',
    `${pPdf} | ${pAud} | ${pImgErr}`,
  )
}

// -------------------------------- 2. End-to-end live native tool progress in reasoning stream
{
  const rSearch = await runTurn('v580-search', [user('u1', 'KW_NATIVE_TOOL:search_web test search')])
  const searchStarts = (rSearch.reasoning.match(/正在 Google 搜索/g) || []).length
  const searchDones = (rSearch.reasoning.match(/Google 搜索完成/g) || []).length
  record(
    'search_web emits deduplicated start & completion progress in reasoning without polluting answer text',
    searchStarts === 1 && searchDones === 1 && rSearch.reasoning.includes('Gemini multimodal') &&
    rSearch.text.includes('NATIVE_OK:search_web') && !rSearch.text.includes('[原生工具]'),
    `starts=${searchStarts} dones=${searchDones} reasoning=${JSON.stringify(rSearch.reasoning)} text=${JSON.stringify(rSearch.text)}`,
  )

  const rRead = await runTurn('v580-read', [user('u1', 'KW_NATIVE_TOOL:read_file test video')])
  record(
    'read_file on mp4 emits localized video-reading progress in reasoning stream',
    rRead.reasoning.includes('[原生工具] 正在原生读取视频：clip.mp4…') &&
    rRead.reasoning.includes('[原生工具] 视频读取完成（clip.mp4）') &&
    rRead.text.includes('NATIVE_OK:read_file'),
    `reasoning=${JSON.stringify(rRead.reasoning)}`,
  )

  const rImg = await runTurn('v580-img', [user('u1', 'KW_NATIVE_TOOL:generate_image test draw')])
  record(
    'generate_image emits image-generation progress in reasoning stream',
    rImg.reasoning.includes('[原生工具] 正在生成图片：sunset_cat…') &&
    rImg.reasoning.includes('[原生工具] 图片生成完成（sunset_cat）') &&
    rImg.text.includes('NATIVE_OK:generate_image'),
    `reasoning=${JSON.stringify(rImg.reasoning)}`,
  )

  const rMcp = await runTurn('v580-mcp-upd', [user('u1', 'KW_NATIVE_TOOL:mcp_dsh_run_code test mcp')])
  record(
    'mcp_dsh_* tool_call updates do NOT emit fake native-tool progress lines',
    !rMcp.reasoning.includes('[原生工具]') && rMcp.text.includes('NATIVE_OK:mcp_dsh_run_code'),
    `reasoning=${JSON.stringify(rMcp.reasoning)}`,
  )
}

// -------------------------------- 3. Snapshot & <system-reminder> deduplication (intra-turn, inter-turn, replay)
{
  const sessCtxV1 = '<system-reminder>\nThe following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.\n\nCurrent working directory: "D:/proj/V1".\n</system-reminder>'
  const sessCtxV2 = '<system-reminder>\nThe following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.\n\nCurrent working directory: "D:/proj/V2".\n</system-reminder>'
  const skillCatV1 = '<system-reminder>\nThe available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:\n<available_skills>- pdf_v1</available_skills>\n</system-reminder>'
  const skillCatV2 = '<system-reminder>\nThe available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:\n<available_skills>- pdf_v2</available_skills>\n</system-reminder>'
  const runtimeV1 = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\nOS: win32'
  const customRem = '<system-reminder>Custom one-off reminder ALPHA_99</system-reminder>'

  record(
    'classifySnapshotMessage identifies session-context, skill-catalog, runtime-context only',
    classifySnapshotMessage(sessCtxV1) === 'session-context' &&
    classifySnapshotMessage(skillCatV1) === 'skill-catalog' &&
    classifySnapshotMessage(runtimeV1) === 'runtime-context' &&
    classifySnapshotMessage(customRem) === null &&
    classifySnapshotMessage('Hello world') === null,
    'categories matched',
  )

  // Turn 1: includes duplicated session-context AND duplicated custom reminder in the SAME turn
  const t1 = [
    user('q1', 'QUESTION_ONE'),
    user('c1a', sessCtxV1),
    user('c1b', sessCtxV1),
    user('c1c', skillCatV1),
    user('c1d', runtimeV1),
    user('c1e', customRem),
    user('c1f', customRem),
  ]
  const off1 = logText().length
  await runTurn('v580-dedupe', t1)
  const p1 = promptLinesFrom(off1)
  const sessCount1 = (p1.match(/D:\/proj\/V1/g) || []).length
  const customCount1 = (p1.match(/ALPHA_99/g) || []).length
  record(
    'Turn 1 collapses duplicate <system-reminder> blocks within the same turn to 1 copy each',
    sessCount1 === 1 && customCount1 === 1 && p1.includes('pdf_v1') && p1.includes('QUESTION_ONE'),
    `sessCount1=${sessCount1} customCount1=${customCount1}`,
  )

  // Turn 2: DSH re-sends identical session-context, skill-catalog, runtime-context
  const t2 = [
    ...t1,
    { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'ans1' }] },
    user('q2', 'QUESTION_TWO'),
    user('c2a', sessCtxV1),
    user('c2b', skillCatV1),
    user('c2c', runtimeV1),
  ]
  const off2 = logText().length
  await runTurn('v580-dedupe', t2)
  const p2 = promptLinesFrom(off2)
  record(
    'Turn 2 suppresses unchanged session-context, skill-catalog, and runtime-context snapshots completely',
    p2.includes('QUESTION_TWO') && !p2.includes('D:/proj/V1') && !p2.includes('pdf_v1') && !p2.includes('Current runtime context'),
    `p2=${JSON.stringify(p2.slice(0, 180))}`,
  )

  // Turn 3: session-context changes to V2, skill-catalog stays V1, and custom reminder is sent twice
  const t3 = [
    ...t2,
    { role: 'assistant', id: 'a2', content: [{ type: 'text', text: 'ans2' }] },
    user('q3', 'QUESTION_THREE'),
    user('c3a', sessCtxV2),
    user('c3b', skillCatV1),
    user('c3c', customRem),
    user('c3d', customRem),
  ]
  const off3 = logText().length
  await runTurn('v580-dedupe', t3)
  const p3 = promptLinesFrom(off3)
  const customCount3 = (p3.match(/ALPHA_99/g) || []).length
  record(
    'Turn 3 immediately forwards changed session-context V2, suppresses unchanged skill-catalog, and dedupes intra-turn custom reminder',
    p3.includes('QUESTION_THREE') && p3.includes('D:/proj/V2') && !p3.includes('pdf_v1') && customCount3 === 1,
    `customCount3=${customCount3} p3=${JSON.stringify(p3.slice(0, 220))}`,
  )

  // Cold replay compaction: 3 turns of history with V1 & V2 snapshots -> only latest snapshot of each survives
  const coldHistory = [
    user('r1', 'REPLAY_Q1'),
    user('rs1', sessCtxV1),
    user('rk1', skillCatV1),
    { role: 'assistant', id: 'ra1', content: [{ type: 'text', text: 'REPLAY_A1' }] },
    user('r2', 'REPLAY_Q2'),
    user('rs2', sessCtxV2),
    user('rk2', skillCatV2),
    { role: 'assistant', id: 'ra2', content: [{ type: 'text', text: 'REPLAY_A2' }] },
    user('r3', 'REPLAY_Q3'),
  ]
  const offCold = logText().length
  await runTurn('v580-cold-replay', coldHistory)
  const pCold = promptLinesFrom(offCold)
  record(
    'Cold replay compacts superseded snapshots (keeps V2 only) while preserving all real conversation turns',
    !pCold.includes('D:/proj/V1') && pCold.includes('D:/proj/V2') &&
    !pCold.includes('pdf_v1') && pCold.includes('pdf_v2') &&
    pCold.includes('REPLAY_Q1') && pCold.includes('REPLAY_A1') && pCold.includes('REPLAY_Q3'),
    `hasV1=${pCold.includes('D:/proj/V1')} hasV2=${pCold.includes('D:/proj/V2')}`,
  )

  // Follow-up live delta after cold replay: repeating V2 must be suppressed because replay seeded lastSnapshots
  const afterCold = [
    ...coldHistory,
    { role: 'assistant', id: 'ra3', content: [{ type: 'text', text: 'REPLAY_A3' }] },
    user('r4', 'REPLAY_Q4'),
    user('rs4', sessCtxV2),
    user('rk4', skillCatV2),
  ]
  const offAfterCold = logText().length
  await runTurn('v580-cold-replay', afterCold)
  const pAfterCold = promptLinesFrom(offAfterCold)
  record(
    'Live turn after cold replay suppresses unchanged snapshots already seeded during replay',
    pAfterCold.includes('REPLAY_Q4') && !pAfterCold.includes('D:/proj/V2') && !pAfterCold.includes('pdf_v2'),
    `pAfterCold=${JSON.stringify(pAfterCold.slice(0, 180))}`,
  )
}

// -------------------------------- 4. Live MCP notifications/tools/list_changed hot-reload
{
  const ALPHA = { name: 'alpha_tool', description: 'Alpha v1', parameters: { type: 'object', properties: {} } }
  const BETA_V1 = { name: 'beta_hot', description: 'Beta v1', parameters: { type: 'object', properties: { q: { type: 'string' } } } }
  const BETA_V2 = { name: 'beta_hot', description: 'Beta v2 updated schema', parameters: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'integer' } } } }

  // Turn 1: initial tools/list syncs [alpha_tool]
  const h1 = [user('m1', 'KW_TOOL:alpha_tool step one')]
  const r1 = await runToolRoundtrip('v580-hot', h1, [ALPHA], 'alpha-1')
  // Also probe initialize directly via HTTP to confirm capabilities.tools.listChanged === true & mcp-session-id
  const sessionLine = logText().split('\n').find((l) => l.includes('session/new') && l.includes('mcpServers='))
  const mcpMatch = sessionLine ? /"url":"([^"]+)"[\s\S]*?"value":"(Bearer [^"]+)"/.exec(sessionLine) : null
  let initCaps = null
  let mcpSessionHeader = ''
  if (mcpMatch) {
    const resp = await fetch(mcpMatch[1], {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpMatch[2] },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'init-check', method: 'initialize', params: {} }),
    })
    mcpSessionHeader = resp.headers.get('mcp-session-id') || ''
    initCaps = (await resp.json())?.result?.capabilities
  }
  record(
    'MCP initialize advertises capabilities.tools.listChanged=true and sets mcp-session-id header',
    initCaps?.tools?.listChanged === true && mcpSessionHeader.length > 0,
    `caps=${JSON.stringify(initCaps)} header=${mcpSessionHeader}`,
  )

  // Turn 2: add beta_hot mid-session and call alpha_tool WITHOUT pre-listing -> SSE emits list_changed -> hot-reload!
  const offHot = logText().length
  const h2 = [
    ...r1.nextHistory,
    { role: 'assistant', content: [{ type: 'text', text: r1.second?.text || 'ok' }] },
    user('m2', 'KW_TOOL:alpha_tool KW_NO_PRELIST step two'),
  ]
  const r2 = await runToolRoundtrip('v580-hot', h2, [ALPHA, BETA_V1], 'alpha-2')
  const hotLog = logText().slice(offHot)
  record(
    'Adding beta_hot mid-session emits inline notifications/tools/list_changed and hot-reloads tools/list with beta_hot',
    hotLog.includes('mcp notification') &&
    hotLog.includes('notifications/tools/list_changed') &&
    hotLog.includes('mcp tools/list (hot-reload)') &&
    hotLog.includes('beta_hot') &&
    Boolean(r2.second?.text?.includes('alpha-2')),
    hotLog.split('\n').filter((l) => l.includes('mcp ')).join(' | '),
  )

  // Turn 3: unchanged tools -> NO redundant notifications/tools/list_changed
  const offSteady = logText().length
  const h3 = [
    ...r2.nextHistory,
    { role: 'assistant', content: [{ type: 'text', text: r2.second?.text || 'ok' }] },
    user('m3', 'KW_TOOL:alpha_tool KW_NO_PRELIST step three'),
  ]
  const r3 = await runToolRoundtrip('v580-hot', h3, [ALPHA, BETA_V1], 'alpha-3')
  const steadyLog = logText().slice(offSteady)
  record(
    'Steady turn with unchanged tools emits ZERO redundant list_changed notifications',
    !steadyLog.includes('notifications/tools/list_changed') && Boolean(r3.second?.text?.includes('alpha-3')),
    steadyLog.split('\n').filter((l) => l.includes('mcp ')).join(' | '),
  )

  // Turn 4: update ONLY beta_hot description/schema (same tool names!) -> hot-reload triggers automatically
  const offSchema = logText().length
  const h4 = [
    ...r3.nextHistory,
    { role: 'assistant', content: [{ type: 'text', text: r3.second?.text || 'ok' }] },
    user('m4', 'KW_TOOL:alpha_tool KW_NO_PRELIST step four'),
  ]
  const r4 = await runToolRoundtrip('v580-hot', h4, [ALPHA, BETA_V2], 'alpha-4')
  const schemaLog = logText().slice(offSchema)
  record(
    'Updating a tool description/schema (same name) also triggers MCP list_changed hot-reload',
    schemaLog.includes('notifications/tools/list_changed') &&
    schemaLog.includes('mcp tools/list (hot-reload)') &&
    Boolean(r4.second?.text?.includes('alpha-4')),
    schemaLog.split('\n').filter((l) => l.includes('mcp ')).join(' | '),
  )
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
