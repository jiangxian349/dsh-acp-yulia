import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
/**
 * Mock Antigravity ACP server over stdio, for testing the DSH adapter without
 * touching the real host.
 *
 * Keywords in the prompt steer the behaviour:
 *   KW_SLOW:<ms>        wait before answering (lets a test abort/timeout a turn)
 *   KW_THINKONLY        emit thought chunks only, then end with no answer
 *   KW_ALWAYS_THINK     same, and every later turn of that session too
 *   KW_BUILTIN          ask permission for a built-in tool, then end with no text
 *   KW_TOOL:<name>      perform an MCP tools/call against the bridge, then answer
 *   KW_REPORT_BLOCKS    answer with the prompt's block composition
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const STATE = process.env.MOCK_STATE || joinPath(tmpdir(), 'mock-acp-state.json')
function loadState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return { sessions: {} } }
}
function saveState(state) {
  try { writeFileSync(STATE, JSON.stringify(state)) } catch { /* ignore */ }
}

const started = Date.now()
const scripts = []          // sessionId -> session/new params (+ __quiet)
const cancelled = new Set()
let nextSession = 0
/** 1-based prompt calls that answer `Session not found` ("2,4" loses the 2nd and 4th). */
const LOST_AT = new Set(String(process.env.MOCK_PROMPT_LOST_AT ?? '')
  .split(',')
  .map((part) => Number.parseInt(part.trim(), 10))
  .filter((n) => Number.isFinite(n) && n > 0))
/** Sessions the host has thrown away; every later prompt on them fails too. */
const lostIds = new Set()
let promptSeq = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function log(...parts) {
  const line = `[mock-acp pid=${process.pid}] ${parts.join(' ')}`
  console.error(line)
  if (process.env.MOCK_LOG) {
    try { appendFileSync(process.env.MOCK_LOG, line + '\n') } catch { /* ignore */ }
  }
}

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n')
}

function notify(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

const NO_MESSAGE_ID = process.env.MOCK_NO_MESSAGE_ID === '1'

function chunkText(sessionId, kind, text, size = 24, messageId = undefined) {
  const stamp = NO_MESSAGE_ID ? undefined : messageId
  for (let index = 0; index < text.length; index += size) {
    notify(sessionId, {
      sessionUpdate: kind,
      ...(stamp === undefined ? {} : { messageId: stamp }),
      content: { type: 'text', text: text.slice(index, index + size) },
    })
  }
}

let mcpSeq = 0
/** Minimal SSE-aware JSON-RPC POST to the loopback MCP bridge (supports inline notifications). */
async function mcpCall(url, headers, method, params, { onNotification } = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: `r${++mcpSeq}`, method, params }),
  })
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}`)
  const type = response.headers.get('content-type') ?? ''
  if (!type.includes('event-stream')) return response.json()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const parsed = JSON.parse(line.slice(6))
      if (parsed.id === undefined) {
        if (onNotification) await onNotification(parsed)
        continue
      }
      reader.cancel().catch(() => {})
      return parsed
    }
  }
  throw new Error('MCP SSE ended without a result')
}

async function handlePrompt(id, params) {
  // A host can lose a session between two prompts (worker killed, front restarted).
  // That prompt then fails exactly the way `agy acp` does, and the id stays gone
  // until a NEW session is opened, so recovery is testable without killing anything.
  promptSeq += 1
  if (LOST_AT.has(promptSeq) || lostIds.has(params?.sessionId)) {
    // agy's wording changed across releases (1.5.15: -32002; 1.5.20 mentions
    // "trajectory not found"); MOCK_LOST_MESSAGE exercises the matcher.
    const lost = new Error(process.env.MOCK_LOST_MESSAGE ?? `Session not found: ${params?.sessionId}`)
    lost.code = -32002
    lostIds.add(params?.sessionId)
    const state = loadState()
    if (state.sessions) delete state.sessions[params?.sessionId]
    saveState(state)
    throw lost
  }
  const sessionId = params.sessionId
  const prompt = params.prompt ?? []
  const text = prompt.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
  const images = prompt.filter((b) => b?.type === 'image')
  log(`prompt session=${sessionId} blocks=${prompt.length} images=${images.length} age=${Date.now() - started}ms`)
  log(`prompt-text session=${sessionId}: ${text.replace(/\n/g, ' | ').slice(0, 2400)}`)

  // agy 1.5.21 sends live context occupancy before the answer. MOCK_USAGE_UPDATE
  // drives the plugin's adoption of the reported window size.
  if (process.env.MOCK_USAGE_UPDATE) {
    const [used, size] = process.env.MOCK_USAGE_UPDATE.split(':').map(Number)
    notify(sessionId, { sessionUpdate: 'usage_update', used, size })
  }

  const config = scripts[sessionId] ?? {}
  config.__turns = (config.__turns ?? 0) + 1

  if (text.includes('KW_ALWAYS_THINK')) {
    config.__quiet = true
  }

  const slow = /KW_SLOW:(\d+)/.exec(text)
  if (slow) {
    notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working on the slow task' } })
    const deadline = Date.now() + Number(slow[1])
    while (Date.now() < deadline) {
      if (cancelled.has(sessionId)) {
        log(`cancelled during slow wait, session=${sessionId}`)
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
        return
      }
      await sleep(50)
    }
  }

  if (text.includes('KW_MAXTOKENS') && config.__turns === 1) {
    chunkText(sessionId, 'agent_message_chunk', 'PART-ONE-TRUNCATED')
    send({ jsonrpc: '2.0', id, result: { stopReason: 'max_tokens', usage: { inputTokens: 5, outputTokens: 6 } } })
    return
  }
  if (text.includes('Continue exactly where your previous output stopped')) {
    chunkText(sessionId, 'agent_message_chunk', 'PART-TWO-AFTER-CONTINUE')
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 6 } } })
    return
  }

  if (text.includes('KW_DIE')) {
    log(`dying on request, session=${sessionId}`)
    await sleep(100)
    process.exit(1)
  }

  if (text.includes('KW_THINKONLY') || config.__quiet === true) {
    chunkText(sessionId, 'agent_thought_chunk', 'I considered the question internally and reached no answer.')
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 7 } } })
    return
  }

  if (text.includes('KW_BUILTIN')) {
    send({
      jsonrpc: '2.0', id: `perm-${sessionId}`, method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { title: 'run_command', kind: 'execute', toolName: 'run_command' },
        options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }],
      },
    })
    await sleep(150)
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  const nativeMatch = /KW_NATIVE_TOOL:([A-Za-z0-9_]+)/.exec(text)
  if (nativeMatch) {
    const nativeName = nativeMatch[1]
    const callId = `call_native_${Date.now()}`
    const payload = nativeName === 'search_web'
      ? { name: 'search_web', kind: 'search', title: '"Gemini multimodal" on Web', args: { query: 'Gemini multimodal' }, rawInput: { query: 'Gemini multimodal' } }
      : nativeName === 'read_file'
        ? { name: 'read_file', kind: 'read', title: 'File clip.mp4', args: { Path: 'D:/media/clip.mp4' }, rawInput: { Path: 'D:/media/clip.mp4' }, locations: [{ path: 'D:/media/clip.mp4' }] }
        : nativeName === 'generate_image'
          ? { name: 'generate_image', kind: 'other', title: 'Generate image', args: { ImageName: 'sunset_cat', Prompt: 'A cat at sunset' }, rawInput: { ImageName: 'sunset_cat', Prompt: 'A cat at sunset' } }
          : { name: nativeName, kind: 'other', title: `Run ${nativeName}`, args: {} }
    notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: callId, status: 'in_progress', ...payload })
    // Emit a duplicate in_progress frame to verify progress deduplication
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'in_progress', ...payload })
    await sleep(30)
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'completed', ...payload })
    notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'completed', ...payload })
    chunkText(sessionId, 'agent_message_chunk', `NATIVE_OK:${nativeName}`)
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  const handleMcpNotification = async (server, headers, note) => {
    log(`mcp notification session=${sessionId} method=${note.method}`)
    if (note.method === 'notifications/tools/list_changed') {
      const refreshed = await mcpCall(server.url, headers, 'tools/list', {})
      const refreshedNames = (refreshed?.result?.tools ?? []).map((t) => t.name)
      log(`mcp tools/list (hot-reload) session=${sessionId} -> ${JSON.stringify(refreshedNames)}`)
    }
  }

  if (text.includes('KW_VIA_CALL')) {
    const server = (scripts[sessionId] ?? {}).mcpServers?.[0]
    if (!server) throw new Error('no mcp server configured for session')
    const headers = Object.fromEntries((server.headers ?? []).map((h) => [h.name, h.value]))
    const call = await mcpCall(server.url, headers, 'tools/call', {
      name: 'mcp_dsh_dsh_call_tool',
      arguments: { name: 'echo', arguments: { probe: true } },
    }, { onNotification: (note) => handleMcpNotification(server, headers, note) })
    const body = (call?.result?.content ?? []).map((b) => b.text).join(' ')
    log(`mcp call_tool unwrapped -> ${body}`)
    chunkText(sessionId, 'agent_message_chunk', `VIACALL_RESULT: ${body}`)
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  const tool = /KW_TOOL:([A-Za-z0-9_.-]+)/.exec(text)
  if (tool) {
    const server = config.mcpServers?.[0]
    if (!server) throw new Error('no mcp server configured for session')
    const headers = Object.fromEntries((server.headers ?? []).map((h) => [h.name, h.value]))
    const skipList = text.includes('KW_NO_PRELIST')
    if (!skipList) {
      const list = await mcpCall(server.url, headers, 'tools/list', {})
      const names = (list?.result?.tools ?? []).map((t) => t.name)
      log(`mcp tools/list session=${sessionId} -> ${JSON.stringify(names)}`)
    }
    const call = await mcpCall(
      server.url,
      headers,
      'tools/call',
      { name: tool[1], arguments: { probe: true } },
      { onNotification: (note) => handleMcpNotification(server, headers, note) },
    )
    const body = (call?.result?.content ?? []).map((b) => b.text).join(' ')
    log(`mcp tools/call session=${sessionId} name=${tool[1]} -> ${body}`)
    chunkText(sessionId, 'agent_message_chunk', `TOOL_RESULT: ${body}`)
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } } })
    return
  }

  if (text.includes('KW_REPORT_BLOCKS')) {
    chunkText(sessionId, 'agent_message_chunk', `blocks=${prompt.length} images=${images.length} mimes=${images.map((i) => i.mimeType).join(',')}`)
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  const answerId = `msg-${sessionId}-${Date.now()}`
  chunkText(sessionId, 'agent_thought_chunk', 'Let me think about that briefly.', 24, `thought-${answerId}`)
  chunkText(sessionId, 'agent_message_chunk', `mock answer for session ${sessionId}`, 24, answerId)
  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11 } } })

  // Real agents keep dribbling text after the prompt response, still tagged with the
  // message they belong to. A client without turn fencing shows it as the next answer.
  if (text.includes('KW_TRAILING')) {
    for (let index = 0; index < 3; index += 1) {
      await sleep(150)
      chunkText(sessionId, 'agent_message_chunk', ' TRAILING-LEAK-SHOULD-NOT-APPEAR', 24, answerId)
    }
  }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let message
  try { message = JSON.parse(trimmed) } catch { return }

  if (message.method === 'session/cancel') {
    cancelled.add(message.params?.sessionId)
    log(`session/cancel ${message.params?.sessionId}`)
    return
  }
  if (message.method === undefined && message.result !== undefined) {
    log(`client answer to our request: ${JSON.stringify(message.result)}`)
    return
  }

  const { id, method, params } = message
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { agentInfo: { name: 'Mock Antigravity ACP', version: 'test-1' }, protocolVersion: 1 } })
    return
  }
  if (method === 'session/new') {
    const sessionId = `mock-${++nextSession}-${Math.random().toString(16).slice(2, 8)}`
    scripts[sessionId] = { ...params }
    const state = loadState()
    state.sessions = state.sessions ?? {}
    state.sessions[sessionId] = { cwd: params?.cwd }
    saveState(state)
    log(`session/new -> ${sessionId} mcpServers=${JSON.stringify(params?.mcpServers ?? [])}`)
    send({ jsonrpc: '2.0', id, result: { sessionId } })
    return
  }
  if (method === 'session/resume') {
    const state = loadState()
    const resumedId = params?.sessionId
    if (state.sessions?.[resumedId] === undefined) {
      log(`session/resume REJECTED (unknown) ${resumedId}`)
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'unknown session' } })
      return
    }
    log(`session/resume OK ${resumedId} (no replay)`)
    send({ jsonrpc: '2.0', id, result: { sessionId: resumedId } })
    return
  }
  if (method === 'session/close') {
    log(`session/close ${params?.sessionId}`)
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'session/set_config_option') {
    // agy auto-updated on disk: an effort change restarts the session worker and
    // the old front forks a binary that no longer exists. MOCK_STALE_EFFORT drives
    // the adapter's stale-front recovery.
    const staleEffort = process.env.MOCK_STALE_EFFORT
    const values = params ?? {}
    // One-shot across processes: a front restart spawns a NEW mock, so the flag
    // cannot live in the process.
    const marker = process.env.MOCK_STALE_MARKER ?? joinPath(tmpdir(), 'mock-stale-fired')
    if (staleEffort && values.configId === 'thought_level' && values.value === staleEffort && !existsSync(marker)) {
      try { writeFileSync(marker, '1') } catch { /* ignore */ }
      send({ jsonrpc: '2.0', id, error: {
        code: -32603,
        message: 'Failed to start a Antigravity process for the session: starting worker: fork/exec /home/admin/.local/bin/agy.1796195268336667574.old: no such file or directory',
      } })
      return
    }
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'session/prompt') {
    handlePrompt(id, params).catch((error) => {
      log(`prompt failed: ${error.message}`)
      send({ jsonrpc: '2.0', id, error: { code: error.code ?? -32000, message: error.message } })
    })
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported ${method}` } })
})

log(`started`)
