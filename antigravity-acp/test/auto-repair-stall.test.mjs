/**
 * End-to-end & unit regression suite for proactive stall detection and automatic
 * one-shot diagnosis + repair + transparent retry:
 *  1. Broadened classifyRepairableError (403, 500/INTERNAL/UNAVAILABLE/-32603, DEADLINE_EXCEEDED, stall, unknown).
 *  2. deployment.js stallTimeoutSec normalization, clamping, and persistence.
 *  3. Doctor pipeline enhancements: 403 failover, repeat-stall & slow-probe failover, stale connection flush, sidecar rebuild.
 *  4. Real mock-agy-acp E2E streaming:
 *     - First-response silent stall -> live reasoning notice -> doctor repair once -> transparent retry -> answer (unique block indices)
 *     - Upstream RPC error (-32603 INTERNAL) -> live notice -> doctor repair once -> transparent retry -> answer
 *     - Persistent stall (retry also stalls) -> doctor runs strictly ONCE -> error card preserves priorDiagnosis
 *     - Stall caused by real logged_out -> doctor detects auth_required -> no blind retry -> agy login guidance
 *     - Mid-stream error after partial text -> closes text block cleanly -> runs doctor once -> no duplicate replay
 *     - Long local MCP tool call (> stallTimeoutMs) -> never falsely times out during tool run or right after deliverResults
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-auto-repair-test-'))
const localFile = join(tmpDir, 'antigravity-acp.local.json')
const mockLog = join(tmpDir, 'mock-acp.log')
const stallMarker = join(tmpDir, 'stall.fired')
const errMarker = join(tmpDir, 'err.fired')
const pluginStore = join(tmpDir, 'sessions.json')

writeFileSync(localFile, JSON.stringify({
  routes: [{ id: 'primary', provider: 'antigravity', modelId: 'gemini-4-neon', modelName: 'Gemini 4 Neon' }],
  clientName: 'dsh',
}, null, 2))
writeFileSync(mockLog, '')

Object.assign(process.env, {
  DSH_AGY_LOCAL_FILE: localFile,
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_MCP_PORT: '19978',
  DSH_AGY_DOCTOR: '1',
  DSH_AGY_STALL_TIMEOUT_MS: '1000',
  DSH_AGY_IDLE_TIMEOUT_MS: '8000',
  DSH_AGY_WATCHDOG_TICK_MS: '150',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_SESSION_STORE: pluginStore,
  MOCK_LOG: mockLog,
  MOCK_STALL_MARKER: stallMarker,
  MOCK_ERR_MARKER: errMarker,
})

const { DEFAULT_STALL_TIMEOUT_SEC, doctorConfig, normalizeStallTimeoutSec, saveDoctorConfig } = await import('../deployment.js')
const { classifyRepairableError, Doctor } = await import('../doctor/index.js')
const { apply } = await import('../index.js')

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

// ======================================================== 1. classifyRepairableError
{
  const stallErr = Object.assign(new Error('ACP turn produced no activity for 45s (first-response stall)'), { stall: true, firstResponse: true })
  const cStall = classifyRepairableError(stallErr)
  const c403 = classifyRepairableError(new Error('PERMISSION_DENIED: location is not supported (HTTP 403)'))
  const cDeadline = classifyRepairableError(new Error('rpc error: code = DeadlineExceeded DEADLINE_EXCEEDED'))
  const cInternal = classifyRepairableError(Object.assign(new Error('INTERNAL upstream gateway failure'), { rpcCode: -32603 }))
  const cDns = classifyRepairableError(new Error('getaddrinfo ENOTFOUND daily-cloudcode-pa.googleapis.com'))
  const cUnknown = classifyRepairableError(new Error('weird unexpected channel glitch'))
  record(
    'classifyRepairableError triggers on stall, 403, DEADLINE_EXCEEDED, -32603/INTERNAL, ENOTFOUND, and unknown errors',
    cStall.repairable && cStall.category === 'timeout' && cStall.stall === true
      && c403.repairable && c403.category === 'region_blocked'
      && cDeadline.repairable && cDeadline.category === 'timeout'
      && cInternal.repairable && cInternal.category === 'upstream'
      && cDns.repairable && cDns.category === 'transport'
      && cUnknown.repairable && cUnknown.category === 'unknown',
    `stall=${cStall.category} 403=${c403.category} deadline=${cDeadline.category} internal=${cInternal.category} dns=${cDns.category} unknown=${cUnknown.category}`,
  )

  record(
    'classifyRepairableError skips non-repairable buckets (abort, quota/429, context_window, content_refused, unknown_model, invalid_params, session_lost, front_stale)',
    !classifyRepairableError(new Error('aborted')).repairable
      && !classifyRepairableError(new Error('HTTP 429 Too Many Requests')).repairable
      && !classifyRepairableError(new Error('context_length_exceeded (HTTP 413)')).repairable
      && !classifyRepairableError(new Error('blocked by safety filter: PROHIBITED_CONTENT')).repairable
      && !classifyRepairableError(new Error('unknown model: gemini-99')).repairable
      && !classifyRepairableError(Object.assign(new Error('Invalid params'), { rpcCode: -32602 })).repairable
      && !classifyRepairableError(Object.assign(new Error('trajectory not found'), { rpcCode: -32002 })).repairable
      && !classifyRepairableError(new Error('starting worker: fork/exec /bin/agy.1.old')).repairable,
  )
}

// ======================================================== 2. stallTimeoutSec persistence
{
  const initial = doctorConfig()
  const saved30 = saveDoctorConfig({ stallTimeoutSec: 30 })
  const savedOff = saveDoctorConfig({ stallTimeoutSec: 0 })
  const clampedLow = normalizeStallTimeoutSec(3)
  const clampedHigh = normalizeStallTimeoutSec(9999)
  saveDoctorConfig({ stallTimeoutSec: DEFAULT_STALL_TIMEOUT_SEC })
  record(
    'deployment.js persists and clamps doctor.stallTimeoutSec safely',
    initial.stallTimeoutSec === 45 && saved30.stallTimeoutSec === 30 && savedOff.stallTimeoutSec === 0 && clampedLow === 10 && clampedHigh === 600,
    `init=${initial.stallTimeoutSec} s30=${saved30.stallTimeoutSec} off=${savedOff.stallTimeoutSec} low=${clampedLow} high=${clampedHigh}`,
  )
}

// ======================================================== 3. Doctor enhanced L1/L2/L4 recovery
{
  // 3a. 403 region_blocked proactively fails over Clash node + restarts ACP
  let failovers403 = 0
  let restarts403 = 0
  const rt403 = {
    statusSnapshot: () => ({ mode: 'local', acpCommand: 'agy acp', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.1', streamingConversations: 1 }),
    restartFront: async () => { restarts403 += 1 },
  }
  const doc403 = new Doctor(null, [rt403], {
    getConfig: () => ({ enabled: true, stallTimeoutSec: 45, clash: { enabled: true, group: 'PROXY', nodePriority: ['US-01'], disabledNodes: [] } }),
    getClashState: async () => ({ available: true, version: 'v1.19', group: 'PROXY', activeNode: 'HK-01', mixedPort: 7897, controller: { transport: 'http' }, nodes: [{ name: 'HK-01' }, { name: 'US-01' }] }),
    checkLocalPortListening: async () => ({ ok: true, port: 7897 }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 60 }, oauth2: { ok: true, elapsedMs: 70 } }),
    failoverClashNode: async () => { failovers403 += 1; return { switched: true, group: 'PROXY', from: 'HK-01', to: 'US-01', delayMs: 110, closedConnections: 2, tried: [] } },
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'u@example.com' }),
  })
  const rep403 = await doc403.onTurnFailure(new Error('PERMISSION_DENIED: location is not supported (HTTP 403)'), rt403)
  record(
    'Doctor proactively switches Clash node on HTTP 403 / region_blocked and recommends retry',
    rep403?.ok === true && rep403.repaired === true && rep403.retryRecommended === true && failovers403 === 1 && restarts403 === 1 && rep403.clash.activeNode === 'US-01',
    `failovers=${failovers403} restarts=${restarts403} active=${rep403?.clash?.activeNode}`,
  )

  // 3b. Repeat stall on same fast node: 1st stall flushes sockets + restarts ACP without flapping; 2nd stall switches node
  let failoversRepeat = 0
  let closedRepeat = 0
  let restartsRepeat = 0
  const rtRep = {
    statusSnapshot: () => ({ mode: 'local', acpCommand: 'agy acp', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.1', streamingConversations: 1 }),
    restartFront: async () => { restartsRepeat += 1 },
  }
  const docRep = new Doctor(null, [rtRep], {
    getConfig: () => ({ enabled: true, stallTimeoutSec: 45, clash: { enabled: true, group: 'PROXY', nodePriority: ['NodeB'], disabledNodes: [] } }),
    getClashState: async () => ({ available: true, version: 'v1.19', group: 'PROXY', activeNode: 'NodeA', mixedPort: 7897, controller: { transport: 'http' }, nodes: [{ name: 'NodeA' }, { name: 'NodeB' }] }),
    checkLocalPortListening: async () => ({ ok: true, port: 7897 }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 85 }, oauth2: { ok: true, elapsedMs: 90 } }),
    closeGoogleConnections: async () => { closedRepeat += 1; return { ok: true, closedCount: 3 } },
    failoverClashNode: async () => { failoversRepeat += 1; return { switched: true, group: 'PROXY', from: 'NodeA', to: 'NodeB', delayMs: 120, closedConnections: 2, tried: [] } },
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'u@example.com' }),
  })
  const stall1 = await docRep.onTurnFailure(Object.assign(new Error('ACP turn produced no activity for 45s (first-response stall)'), { stall: true }), rtRep)
  const stall2 = await docRep.onTurnFailure(Object.assign(new Error('ACP turn produced no activity for 45s (first-response stall)'), { stall: true }), rtRep)
  record(
    'Doctor flushes connections on 1st fast-node stall and fails over Clash node on repeat stall of same node',
    stall1?.retryRecommended === true && failoversRepeat === 1 && closedRepeat === 1 && restartsRepeat === 2 && stall2?.clash?.activeNode === 'NodeB',
    `failovers=${failoversRepeat} closed=${closedRepeat} restarts=${restartsRepeat} active2=${stall2?.clash?.activeNode}`,
  )

  // 3c. Dead isolated sidecar gets rebuilt during repair
  let sidecarPortAlive = false
  let syncCalls = 0
  const mockPm = {
    gateway: { resetActiveTunnels() {}, getMaskedUrl: () => 'http://127.0.0.1:19000' },
    async getActiveClashState() {
      return { available: sidecarPortAlive, isolated: true, version: 'v1.19', group: 'PROXY', activeNode: 'JP-01', mixedPort: sidecarPortAlive ? 17899 : 0, controller: { transport: 'http' }, nodes: [{ name: 'JP-01' }] }
    },
    async resolveUpstream() {
      return sidecarPortAlive
        ? { mode: 'http', upstreamUrl: 'http://127.0.0.1:17899', maskedUrl: 'http://127.0.0.1:17899', host: '127.0.0.1', port: 17899, source: 'clash_isolated', tunDirect: false }
        : { mode: 'http', upstreamUrl: 'http://127.0.0.1:17899', maskedUrl: 'http://127.0.0.1:17899', host: '127.0.0.1', port: 17899, source: 'clash_isolated', tunDirect: false }
    },
    async syncIsolatedNodes({ force } = {}) {
      syncCalls += 1
      if (force) sidecarPortAlive = true
      return { ok: true, reloaded: true, activeNode: 'JP-01' }
    },
    async getGatewayUrl() { return 'http://127.0.0.1:19000' },
  }
  const rtIso = {
    statusSnapshot: () => ({ mode: 'local', acpCommand: 'agy acp', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.1', streamingConversations: 1 }),
    restartFront: async () => {},
  }
  const docIso = new Doctor(null, [rtIso], {
    proxyManager: mockPm,
    getConfig: () => ({ enabled: true, stallTimeoutSec: 45, clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: [] } }),
    getProxyConfig: () => ({ mode: 'clash_isolated', customUrl: '', isolated: { node: 'JP-01', nodePriority: [], disabledNodes: [] } }),
    checkLocalPortListening: async () => (sidecarPortAlive ? { ok: true, port: 17899 } : { ok: false, error: '连接被拒绝' }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 60 }, oauth2: { ok: true, elapsedMs: 70 } }),
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'u@example.com' }),
  })
  const repIso = await docIso.onTurnFailure(new Error('ECONNREFUSED 127.0.0.1:17899'), rtIso)
  record(
    'Doctor automatically rebuilds dead isolated Mihomo sidecar during L1 repair',
    syncCalls === 1 && repIso?.ok === true && repIso.repaired === true && repIso.retryRecommended === true && repIso.actions.some((a) => a.includes('独享代理内核')),
    `syncCalls=${syncCalls} ok=${repIso?.ok} actions=${repIso?.actions?.join(' | ')}`,
  )
}

// ======================================================== 4. Real mock-agy-acp E2E streaming tests
const diagState = {
  mode: 'recover-node', // 'recover-node' | 'always-recover' | 'auth-out'
  probeCalls: 0,
  failoverCalls: 0,
  authCalls: 0,
  activeNode: 'NodeA',
}
function resetDiagState(mode) {
  diagState.mode = mode
  diagState.probeCalls = 0
  diagState.failoverCalls = 0
  diagState.authCalls = 0
  diagState.activeNode = 'NodeA'
}

let adapter
apply({
  effect: (fn) => fn(),
  get: () => undefined,
  logger: { info() {} },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
  __doctorDeps: {
    proxyManager: null,
    getConfig: () => ({ enabled: true, stallTimeoutSec: 45, clash: { enabled: true, group: 'PROXY', nodePriority: ['NodeB'], disabledNodes: ['DIRECT'] } }),
    getProxyConfig: () => ({ mode: 'clash_shared', customUrl: '', isolated: {} }),
    getClashState: async () => ({
      available: true, version: 'v1.19', group: 'PROXY', activeNode: diagState.activeNode, mixedPort: 7897,
      controller: { transport: 'http' }, nodes: [{ name: 'NodeA' }, { name: 'NodeB' }],
    }),
    checkLocalPortListening: async () => ({ ok: true, port: 7897 }),
    probeGoogleViaProxy: async () => {
      diagState.probeCalls += 1
      if (diagState.mode === 'recover-node') return { ok: false, error: 'cloudcode(timeout)' }
      return { ok: true, cloudcode: { ok: true, elapsedMs: 60 }, oauth2: { ok: true, elapsedMs: 70 } }
    },
    failoverClashNode: async () => {
      diagState.failoverCalls += 1
      diagState.activeNode = 'NodeB'
      return { switched: true, group: 'PROXY', from: 'NodeA', to: 'NodeB', delayMs: 95, closedConnections: 2, tried: [] }
    },
    closeGoogleConnections: async () => ({ ok: true, closedCount: 1 }),
    checkAgyAuth: async () => {
      diagState.authCalls += 1
      if (diagState.mode === 'auth-out') return { status: 'logged_out', ok: false, loginCommand: 'agy login', message: 'Not signed in' }
      return { status: 'signed_in', ok: true, email: 'tester@example.com' }
    },
  },
})

const userMsg = (text) => ({ role: 'user', id: `u-${Math.random().toString(16).slice(2, 8)}`, content: [{ type: 'text', text }] })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function runTurn(sessionId, messages, { tools = [], signal = undefined } = {}) {
  const out = { text: '', reasoning: '', chunks: [], startedIndices: [], endedIndices: [], toolCalls: [], finish: undefined, failure: undefined }
  const stream = adapter.stream({
    provider: 'antigravity', model: 'gemini-4-neon', messages, tools, sessionId, reasoningEffort: 'medium', signal,
  })
  for await (const chunk of stream) {
    out.chunks.push(chunk)
    if (chunk.type === 'block-start') out.startedIndices.push(chunk.index)
    else if (chunk.type === 'block-end') {
      out.endedIndices.push(chunk.index)
      if (chunk.block?.type === 'tool-call') out.toolCalls.push(chunk.block)
    }
    else if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.reasoning += chunk.text
    else if (chunk.type === 'finish') {
      out.finish = chunk.reason
      if (chunk.reason?.failure) out.failure = chunk.reason.failure
    }
  }
  return out
}

// E2E 1: First-response silence stall -> auto-diagnose & repair once -> live reasoning notice -> transparent retry -> real answer
{
  try { rmSync(stallMarker) } catch { /* fresh */ }
  resetDiagState('recover-node')
  const t0 = Date.now()
  const res = await runTurn('e2e-stall-recover', [userMsg('KW_SILENT_STALL_ONCE:15000 help me')])
  const elapsed = Date.now() - t0
  const uniqueStartIndices = new Set(res.startedIndices).size === res.startedIndices.length
  const balancedBlocks = res.startedIndices.length === res.endedIndices.length && res.startedIndices.length >= 2
  record(
    'E2E first-response stall auto-diagnoses, shows live reasoning notice, repairs, and retries transparently without index collision',
    elapsed < 6000
      && diagState.probeCalls === 1
      && diagState.failoverCalls === 1
      && res.finish?.kind === 'stop'
      && res.text.includes('RECOVERED_AFTER_STALL')
      && res.reasoning.includes('未收到模型响应，正在自动运行一次诊断与修复')
      && res.reasoning.includes('自动修复完成')
      && uniqueStartIndices && balancedBlocks,
    `elapsed=${elapsed}ms probes=${diagState.probeCalls} starts=${JSON.stringify(res.startedIndices)} ends=${JSON.stringify(res.endedIndices)} text=${JSON.stringify(res.text.slice(0, 40))}`,
  )
}

// E2E 2: Upstream RPC error (-32603 INTERNAL) -> auto-diagnose & repair once -> transparent retry -> real answer
{
  try { rmSync(errMarker) } catch { /* fresh */ }
  resetDiagState('always-recover')
  const res = await runTurn('e2e-err-recover', [userMsg('KW_ERR_ONCE:INTERNAL upstream gateway failure')])
  const uniqueStartIndices = new Set(res.startedIndices).size === res.startedIndices.length
  record(
    'E2E upstream RPC error triggers one auto-repair and retries transparently',
    diagState.probeCalls === 1
      && res.finish?.kind === 'stop'
      && res.text.includes('RECOVERED_AFTER_ERR')
      && res.reasoning.includes('请求出现异常，正在自动运行一次诊断与修复')
      && res.reasoning.includes('自动修复完成')
      && uniqueStartIndices,
    `probes=${diagState.probeCalls} text=${JSON.stringify(res.text.slice(0, 40))} starts=${JSON.stringify(res.startedIndices)}`,
  )
}

// E2E 3: Persistent stall (both attempts stall) -> strictly runs doctor ONCE and reports retriedAfterRepair in Chinese error card
{
  resetDiagState('always-recover')
  const res = await runTurn('e2e-stall-persist', [userMsg('KW_SILENT_STALL:15000 stuck forever')])
  const msg = res.failure?.message ?? ''
  record(
    'E2E persistent stall runs doctor strictly once and preserves repair summary after retry fails',
    diagState.probeCalls === 1
      && res.failure?.code === 'TIMEOUT'
      && msg.includes('模型长时间无响应')
      && msg.includes('已自动执行一次诊断修复')
      && msg.includes('并重试一次，但仍未成功'),
    `probes=${diagState.probeCalls} code=${res.failure?.code} msg=${JSON.stringify(msg.slice(0, 120))}`,
  )
}

// E2E 4: Stall caused by real logged_out -> doctor catches auth_required immediately, does NOT blindly retry
{
  resetDiagState('auth-out')
  const res = await runTurn('e2e-stall-auth', [userMsg('KW_SILENT_STALL:15000 auth expired')])
  const msg = res.failure?.message ?? ''
  record(
    'E2E stall with expired agy login reports auth_required and agy login without useless retry',
    diagState.probeCalls === 1
      && diagState.failoverCalls === 0
      && res.failure?.code === 'INVALID_CREDENTIAL'
      && msg.includes('agy login')
      && res.reasoning.includes('自动诊断完成'),
    `probes=${diagState.probeCalls} code=${res.failure?.code} msg=${JSON.stringify(msg.slice(0, 90))}`,
  )
}

// E2E 5: Mid-stream error after partial text -> closes text block cleanly, runs doctor once, never duplicates text
{
  resetDiagState('always-recover')
  const res = await runTurn('e2e-mid-err', [userMsg('KW_MID_ERR:ECONNRESET stream dropped')])
  const partialMatches = (res.text.match(/PARTIAL_STREAM_TEXT/g) ?? []).length
  const balancedBlocks = res.startedIndices.length === res.endedIndices.length
  const msg = res.failure?.message ?? ''
  record(
    'E2E mid-stream error closes partial block, runs doctor once without replaying text, and notes auto-repair completion',
    partialMatches === 1
      && balancedBlocks
      && diagState.probeCalls === 1
      && res.reasoning.includes('生成中途出现异常，正在自动运行一次诊断与修复')
      && res.reasoning.includes('请重新发送消息继续')
      && msg.includes('已自动执行一次诊断修复'),
    `partials=${partialMatches} balanced=${balancedBlocks} probes=${diagState.probeCalls} msg=${JSON.stringify(msg.slice(0, 100))}`,
  )
}

// E2E 6: Long local MCP tool call (> stallTimeoutMs=1000ms) never falsely triggers stall timeout
{
  resetDiagState('always-recover')
  const ECHO_TOOL = { name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } }
  const baseMsgs = [userMsg('KW_TOOL:mcp_dsh_echo run slow tool')]
  const step1 = await runTurn('e2e-long-tool', baseMsgs, { tools: [ECHO_TOOL] })
  const call = step1.toolCalls[0]
  // Wait LONGER than stallTimeoutMs (1000ms) while DSH executes the tool locally
  await sleep(1400)
  const step2 = await runTurn('e2e-long-tool', [
    ...baseMsgs,
    { role: 'assistant', content: [] },
    { role: 'tool', toolCallId: call?.id, content: [{ type: 'text', text: 'delayed-ok' }] },
  ], { tools: [ECHO_TOOL] })
  record(
    'E2E long local MCP tool (> stallTimeoutMs) never falsely trips stall watchdog during or after tool execution',
    Boolean(call) && step2.finish?.kind === 'stop' && step2.text.includes('TOOL_RESULT: delayed-ok') && diagState.probeCalls === 0,
    `probes=${diagState.probeCalls} text=${JSON.stringify(step2.text.slice(0, 60))}`,
  )
}

try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 300)