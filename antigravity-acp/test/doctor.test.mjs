/**
 * Unit & integration tests for the auto-diagnosis, Clash priority failover,
 * hint-only auth check, single-flight deduplication, config persistence, and
 * HTTP/tool parity.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-doctor-test-'))
const localFile = join(tmpDir, 'antigravity-acp.local.json')
writeFileSync(localFile, JSON.stringify({
  routes: [{ id: 'primary', provider: 'antigravity', modelId: 'gemini-4-neon', modelName: 'Gemini 4 Neon' }],
  clientName: 'dsh',
}, null, 2))
process.env.DSH_AGY_LOCAL_FILE = localFile
process.env.DSH_AGY_DOCTOR = '1'

const { doctorConfig, readLocalConfig, saveDoctorConfig } = await import('../deployment.js')
const { classifyAuthOutput } = await import('../doctor/auth.js')
const { buildFailoverOrder, failoverClashNode } = await import('../doctor/clash.js')
const { applyDoctor, classifyRepairableError, Doctor } = await import('../doctor/index.js')

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

// 1. Failover priority ordering & quarantine
{
  const q = new Map([['NodeB', Date.now() + 60_000]])
  const { candidates } = buildFailoverOrder({
    allNodes: ['NodeA', 'NodeB', 'NodeC', 'NodeD', 'DIRECT', 'REJECT'],
    nodePriority: ['NodeC', 'NodeB', 'NodeA'],
    disabledNodes: ['DIRECT', 'REJECT'],
    currentNode: 'NodeA',
    quarantinedMap: q,
  })
  // NodeC (fresh priority #1) -> NodeD (fresh remaining enabled) -> NodeB (quarantined priority #2); NodeA/DIRECT/REJECT excluded
  record(
    'buildFailoverOrder honors user priority, excludes current & disabled, defers quarantined',
    JSON.stringify(candidates) === JSON.stringify(['NodeC', 'NodeD', 'NodeB']),
    JSON.stringify(candidates),
  )
}

// 2. Sequential Clash failover strictly follows priority order
{
  const attempts = []
  let active = 'NodeA'
  let closedCalled = 0
  const mockState = {
    available: true,
    controller: { transport: 'http', target: 'http://mock' },
    group: 'PROXY',
    activeNode: active,
    mixedPort: 7897,
    nodes: [
      { name: 'NodeA', type: 'Vless' },
      { name: 'NodeB', type: 'Hysteria2' },
      { name: 'NodeC', type: 'Vless' },
      { name: 'NodeD', type: 'Hysteria2' },
      { name: 'DIRECT', type: 'Direct' },
    ],
  }
  const res = await failoverClashNode({
    clashCfg: { group: 'PROXY', nodePriority: ['NodeB', 'NodeC', 'NodeD'], disabledNodes: ['DIRECT'] },
    state: mockState,
    currentNode: 'NodeA',
    deps: {
      testClashNode: async (_conn, node) => {
        attempts.push(node)
        if (node === 'NodeB') return { node, ok: false, delayMs: 0, error: 'timeout' }
        return { node, ok: true, delayMs: node === 'NodeC' ? 120 : 180 }
      },
      selectClashNode: async (_conn, _group, node) => {
        active = node
        return { ok: true, node }
      },
      closeGoogleConnections: async () => {
        closedCalled += 1
        return { ok: true, closedCount: 4 }
      },
      probeGoogleViaProxy: async () => (
        active === 'NodeC'
          ? { ok: false, error: 'oauth2(EOF)' }
          : { ok: true, cloudcode: { ok: true, elapsedMs: 90 }, oauth2: { ok: true, elapsedMs: 110 } }
      ),
    },
  })
  record(
    'failoverClashNode walks priority list sequentially (NodeB -> NodeC -> NodeD) and lands on first verified healthy node',
    res.switched === true && res.to === 'NodeD' && JSON.stringify(attempts) === JSON.stringify(['NodeB', 'NodeC', 'NodeD']) && closedCalled === 2,
    `to=${res.to} attempts=${attempts.join('->')} closedCalls=${closedCalled}`,
  )
}

// 3. All nodes dead returns all_nodes_failed
{
  const res = await failoverClashNode({
    clashCfg: { group: 'PROXY', nodePriority: ['NodeB', 'NodeC'], disabledNodes: ['DIRECT'] },
    state: {
      available: true,
      controller: {},
      group: 'PROXY',
      activeNode: 'NodeA',
      mixedPort: 7897,
      nodes: [{ name: 'NodeA' }, { name: 'NodeB' }, { name: 'NodeC' }, { name: 'DIRECT' }],
    },
    currentNode: 'NodeA',
    deps: {
      testClashNode: async (_c, node) => ({ node, ok: false, delayMs: 0, error: 'Timeout' }),
    },
  })
  record(
    'failoverClashNode reports all_nodes_failed when every candidate fails',
    res.switched === false && res.reason === 'all_nodes_failed' && res.tried.length === 2,
    `reason=${res.reason} tried=${res.tried.length}`,
  )
}

// 4. Auth classification: EOF is network_error, NOT logged_out
{
  const ok = classifyAuthOutput({ code: 0, stdout: 'Signed in as alice@example.com (Google OAuth).' })
  const eof = classifyAuthOutput({ code: 1, stderr: 'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF' })
  const out = classifyAuthOutput({ code: 1, stderr: 'Not signed in. Please run agy login.' })
  record('classifyAuthOutput parses signed-in email', ok.status === 'signed_in' && ok.email === 'alice@example.com', ok.email || '')
  record('classifyAuthOutput treats oauth2 EOF as network_error (not fake logout)', eof.status === 'network_error', eof.status)
  record('classifyAuthOutput detects real logged_out with agy login hint', out.status === 'logged_out' && out.loginCommand === 'agy login', out.hint || '')
}

// 5. Error classification skips non-repairable / already-handled errors
{
  record('skips ABORTED', !classifyRepairableError(new Error('aborted')).repairable)
  record('skips QUOTA', !classifyRepairableError(new Error('RESOURCE_EXHAUSTED: quota exceeded')).repairable)
  record('skips SESSION_LOST (-32002)', !classifyRepairableError(Object.assign(new Error('trajectory not found'), { rpcCode: -32002 })).repairable)
  record('skips FRONT_STALE', !classifyRepairableError(new Error('starting worker: fork/exec /bin/agy.123.old')).repairable)
  record('triggers on TIMEOUT', classifyRepairableError(new Error('ACP turn produced no activity for 180s')).repairable)
  record('triggers on AUTH (-32000)', classifyRepairableError(Object.assign(new Error('Authentication required'), { rpcCode: -32000 })).repairable)
  record('triggers on TRANSPORT', classifyRepairableError(new Error('agy acp exited (1); ECONNRESET')).repairable)
}

// 6. Doctor pipeline Scenario A: Dead node -> switches in priority order -> restarts ACP -> retryRecommended=true
{
  let restarts = 0
  const fakeRuntime = {
    statusSnapshot: () => ({ mode: 'local', acpCommand: 'agy acp', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.0', streamingConversations: 1 }),
    restartFront: async () => { restarts += 1 },
  }
  const doctor = new Doctor(null, [fakeRuntime], {
    getConfig: () => ({ enabled: true, clash: { enabled: true, group: 'PROXY', nodePriority: ['NodeB', 'NodeC'], disabledNodes: ['DIRECT'] } }),
    getClashState: async () => ({ available: true, version: 'v1.19.35', group: 'PROXY', activeNode: 'NodeA', mixedPort: 7897, controller: {}, nodes: [{ name: 'NodeA' }, { name: 'NodeB' }] }),
    checkLocalPortListening: async () => ({ ok: true, port: 7897 }),
    probeGoogleViaProxy: async () => ({ ok: false, error: 'cloudcode(timeout)' }),
    failoverClashNode: async () => ({ switched: true, group: 'PROXY', from: 'NodeA', to: 'NodeB', delayMs: 110, closedConnections: 3, tried: [{ node: 'NodeB', ok: true }] }),
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'alice@example.com' }),
  })
  const report = await doctor.onTurnFailure(new Error('ACP turn produced no activity for 180s'), fakeRuntime)
  record(
    'Doctor recovers dead proxy node via Clash priority switch + ACP restart and recommends transparent retry',
    report?.ok === true && report.repaired === true && report.retryRecommended === true && restarts === 1 && report.clash.activeNode === 'NodeB',
    `cause=${report?.rootCause} restarts=${restarts}`,
  )
}

// 7. Doctor pipeline Scenario B: cloudcode ok, agy login --status hits oauth2 EOF -> failover recovers auth!
{
  let authChecks = 0
  const fakeRuntime = {
    statusSnapshot: () => ({ mode: 'local', acpCommand: 'agy acp', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.0', streamingConversations: 1 }),
    restartFront: async () => {},
  }
  const doctor = new Doctor(null, [fakeRuntime], {
    getConfig: () => ({ enabled: true, clash: { enabled: true, group: 'PROXY', nodePriority: ['NodeB'], disabledNodes: [] } }),
    getClashState: async () => ({ available: true, version: 'v1.19.35', group: 'PROXY', activeNode: 'NodeA', mixedPort: 7897, controller: {}, nodes: [{ name: 'NodeA' }, { name: 'NodeB' }] }),
    checkLocalPortListening: async () => ({ ok: true, port: 7897 }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 70 }, oauth2: { ok: true, elapsedMs: 90 } }),
    failoverClashNode: async () => ({ switched: true, group: 'PROXY', from: 'NodeA', to: 'NodeB', delayMs: 160, closedConnections: 2, tried: [] }),
    checkAgyAuth: async () => {
      authChecks += 1
      return authChecks === 1
        ? { status: 'network_error', ok: false, message: 'Post "https://oauth2.googleapis.com/token": EOF' }
        : { status: 'signed_in', ok: true, email: 'alice@example.com' }
    },
  })
  const report = await doctor.onTurnFailure(new Error('Authentication required'), fakeRuntime)
  record(
    'Doctor turns oauth2 EOF during auth check into Clash failover and re-verifies auth cleanly',
    report?.ok === true && report.repaired === true && authChecks === 2 && report.clash.activeNode === 'NodeB',
    `authChecks=${authChecks} active=${report?.clash?.activeNode}`,
  )
}

// 8. Doctor pipeline Scenario C: Genuine logged_out -> hint-only, no Clash switch, no retry
{
  let failoverCalls = 0
  let restarts = 0
  const fakeRuntime = {
    statusSnapshot: () => ({ mode: 'local', acpCommand: 'agy acp', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.0', streamingConversations: 1 }),
    restartFront: async () => { restarts += 1 },
  }
  const doctor = new Doctor(null, [fakeRuntime], {
    getConfig: () => ({ enabled: true, clash: { enabled: true, group: 'PROXY', nodePriority: ['NodeB'], disabledNodes: [] } }),
    getClashState: async () => ({ available: true, version: 'v1.19.35', group: 'PROXY', activeNode: 'NodeA', mixedPort: 7897, controller: {}, nodes: [{ name: 'NodeA' }, { name: 'NodeB' }] }),
    checkLocalPortListening: async () => ({ ok: true, port: 7897 }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 60 }, oauth2: { ok: true, elapsedMs: 80 } }),
    failoverClashNode: async () => { failoverCalls += 1; return { switched: false } },
    checkAgyAuth: async () => ({ status: 'logged_out', ok: false, loginCommand: 'agy login', message: 'Not signed in' }),
  })
  const report = await doctor.onTurnFailure(Object.assign(new Error('Authentication required'), { rpcCode: -32000 }), fakeRuntime)
  record(
    'Doctor reports real auth logout with agy login hint, without switching Clash or restarting ACP',
    report?.rootCause === 'auth_required' && report.retryRecommended === false && failoverCalls === 0 && restarts === 0 && report.userHint.includes('agy login'),
    `cause=${report?.rootCause} hint=${report?.userHint?.slice(0, 60)}`,
  )
}

// 9. Single-flight deduplication across concurrent failures
{
  let probeCount = 0
  const fakeRuntime = {
    statusSnapshot: () => ({ mode: 'local', acpCommand: 'agy acp', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.0', streamingConversations: 1 }),
    restartFront: async () => {},
  }
  const doctor = new Doctor(null, [fakeRuntime], {
    getConfig: () => ({ enabled: true, clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: [] } }),
    getClashState: async () => ({ available: true, version: 'v1.19.35', group: 'PROXY', activeNode: 'NodeA', mixedPort: 7897, controller: {}, nodes: [{ name: 'NodeA' }] }),
    checkLocalPortListening: async () => ({ ok: true, port: 7897 }),
    probeGoogleViaProxy: async () => {
      probeCount += 1
      await new Promise((r) => setTimeout(r, 80))
      return { ok: true, cloudcode: { ok: true, elapsedMs: 50 }, oauth2: { ok: true, elapsedMs: 50 } }
    },
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'alice@example.com' }),
  })
  const [r1, r2, r3] = await Promise.all([
    doctor.onTurnFailure(new Error('ECONNRESET'), fakeRuntime),
    doctor.onTurnFailure(new Error('ECONNRESET'), fakeRuntime),
    doctor.onTurnFailure(new Error('ECONNRESET'), fakeRuntime),
  ])
  record(
    'Single-flight deduplicates 3 concurrent turn failures into 1 diagnostic run',
    probeCount === 1 && r1 === r2 && r2 === r3,
    `probeCount=${probeCount}`,
  )
}

// 10. Config persistence preserves routes while saving Clash node priority
{
  const saved = saveDoctorConfig({
    enabled: true,
    clash: {
      enabled: true,
      group: 'PROXY',
      nodePriority: ['AWS-Sydney-Hy2', 'Aliyun-HK-Reality'],
      disabledNodes: ['DIRECT', 'REJECT'],
    },
  })
  const reloaded = doctorConfig()
  const fullFile = readLocalConfig()
  record(
    'saveDoctorConfig persists nodePriority atomically without touching existing routes',
    JSON.stringify(reloaded.clash.nodePriority) === JSON.stringify(['AWS-Sydney-Hy2', 'Aliyun-HK-Reality'])
      && Array.isArray(fullFile.routes) && fullFile.routes[0]?.modelId === 'gemini-4-neon'
      && saved.clash.group === 'PROXY',
    JSON.stringify(reloaded.clash.nodePriority),
  )
}

// 11. HTTP API & antigravity_doctor tool registration parity
{
  const httpRoutes = new Map()
  let registeredTool = null
  const mockCtx = {
    inject(_deps, fn) {
      fn({
        connection: { fetch: { register(def) { httpRoutes.set(def.path, def); return () => {} } } },
        effect(f) { return f() },
      })
    },
    effect(f) { return f() },
    tools: { register(def) { registeredTool = def; return () => {} } },
  }
  const doctor = new Doctor(mockCtx, [], {
    getClashState: async () => ({ available: true, version: 'v1.19.35', group: 'PROXY', activeNode: 'AWS-Sydney-Hy2', mixedPort: 7897, groups: [], nodes: [{ name: 'AWS-Sydney-Hy2' }] }),
  })
  applyDoctor(mockCtx, doctor)
  const cfgResp = await httpRoutes.get('/api/agy-doctor/config').fetch(new Request('http://local/api/agy-doctor/config', {
    method: 'POST',
    body: JSON.stringify({ clash: { nodePriority: ['NodeX', 'NodeY'] } }),
  }))
  const cfgJson = await cfgResp.json()
  const toolRes = await registeredTool.execute({ action: 'status' })
  const toolJson = JSON.parse(toolRes.text)
  record(
    'HTTP API and antigravity_doctor tool share the same Doctor state & persisted config',
    httpRoutes.size === 6 && cfgJson.ok === true && JSON.stringify(toolJson.config.clash.nodePriority) === JSON.stringify(['NodeX', 'NodeY']),
    `routes=${httpRoutes.size} priority=${JSON.stringify(toolJson.config.clash.nodePriority)}`,
  )
}

try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* cleanup */ }

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exit(1)
}
