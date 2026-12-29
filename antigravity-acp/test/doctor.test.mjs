/**
 * Unit & integration tests for the auto-diagnosis, Clash priority failover,
 * hint-only auth check, single-flight deduplication, config persistence, and
 * HTTP/tool parity.
 */
import assert from 'node:assert/strict'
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

const { doctorConfig, normalizeConfiguredModels, readLocalConfig, routes, saveDoctorConfig, saveProxyConfig } = await import('../deployment.js')
const { classifyAuthOutput } = await import('../doctor/auth.js')
const { buildFailoverOrder, failoverClashNode } = await import('../doctor/clash.js')
const { applyDoctor, classifyRepairableError, Doctor } = await import('../doctor/index.js')

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

{
  const before = readFileSync(localFile, 'utf8')
  const runtimes = ['primary', 'other'].map(provider => ({
    route: { provider }, catalog: { list: () => [{ id: 'same' }, { id: 'other' }] },
  }))
  const doctor = new Doctor({}, runtimes)
  assert.ok(doctor.visibility.update({ action: 'set', provider: 'primary', id: 'same', visible: false }).ok)
  saveProxyConfig({ mode: 'direct' })
  saveDoctorConfig({ enabled: false })
  doctor.dispose()
  const next = new Doctor({}, runtimes)
  assert.equal(next.visibility.allows('primary', 'same'), false)
  assert.equal(next.visibility.allows('other', 'same'), true)
  assert.ok(next.visibility.update({ action: 'all' }).ok)
  const restored = readLocalConfig()
  assert.equal(restored.visibleModels, undefined)
  assert.equal(restored.proxy.mode, 'direct')
  assert.equal(restored.doctor.enabled, false)
  assert.equal(restored.clientName, 'dsh')
  next.dispose()
  writeFileSync(localFile, before)
  record('per-provider model choices survive proxy, policy edits and reload', true)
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
      nodePriority: ['Node-US-1', 'Node-JP-1'],
      disabledNodes: ['DIRECT', 'REJECT'],
    },
  })
  const reloaded = doctorConfig()
  const fullFile = readLocalConfig()
  record(
    'saveDoctorConfig persists nodePriority atomically without touching existing routes',
    JSON.stringify(reloaded.clash.nodePriority) === JSON.stringify(['Node-US-1', 'Node-JP-1'])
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
    getClashState: async () => ({ available: true, version: 'v1.19.35', group: 'PROXY', activeNode: 'Node-US-1', mixedPort: 7897, groups: [], nodes: [{ name: 'Node-US-1' }] }),
  })
  applyDoctor(mockCtx, doctor)
  const cfgResp = await httpRoutes.get('/api/agy-doctor/config').fetch(new Request('http://local/api/agy-doctor/config', {
    method: 'POST',
    body: JSON.stringify({ clash: { nodePriority: ['NodeX', 'NodeY'] } }),
  }))
  const cfgJson = await cfgResp.json()
  const logs = await (await httpRoutes.get('/api/agy-doctor/logs').fetch(
    new Request('http://local/api/agy-doctor/logs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  )).json()
  record('log export records a settings change without the actual node list',
    logs.ok && logs.report.events.some(e => e.action === 'config' && e.ok) &&
      !JSON.stringify(logs).includes('NodeX'))
  const providers = await (await httpRoutes.get('/api/agy-doctor/providers').fetch(
    new Request('http://local/api/agy-doctor/providers', { method: 'POST' }),
  )).json()
  record('provider discovery exposes only route IDs for custom badges',
    providers.ok && Object.keys(providers).sort().join(',') === 'ok,providers'
      && providers.providers.length > 0 && providers.providers.every(id => typeof id === 'string' && id))
  const toolRes = await registeredTool.execute({ action: 'status' })
  const toolJson = JSON.parse(toolRes.text)
  record(
    'HTTP API and antigravity_doctor tool share the same Doctor state & persisted config',
    httpRoutes.size === 13 && httpRoutes.has('/api/agy-doctor/models/visibility') && httpRoutes.has('/api/agy-doctor/logs') && httpRoutes.has('/api/agy-doctor/models/refresh') && httpRoutes.has('/api/agy-doctor/proxy') && httpRoutes.has('/api/agy-doctor/proxy/test') && httpRoutes.has('/api/agy-doctor/proxy/sync') && cfgJson.ok === true && JSON.stringify(toolJson.config.clash.nodePriority) === JSON.stringify(['NodeX', 'NodeY']),
    `routes=${httpRoutes.size} priority=${JSON.stringify(toolJson.config.clash.nodePriority)}`,
  )
}

// 12. Zero-hardcoding proxy auto-discovery priority & Windows system proxy parsing
{
  const {
    buildLocalAgySpawnSpec,
    discoverActiveProxy,
    ensureLocalBridgeAgent,
    isLocalRoute,
    parseWindowsProxyServer,
  } = await import('../doctor/env.js')
  const { parseControllerFromYaml, selectDefaultGroup } = await import('../doctor/clash.js')
  const { collectLocalRoute, parseLocalUsageOutput } = await import('../quota.js')
  const { sanitizeToolText } = await import('../index.js')
  const { existsSync } = await import('node:fs')

  // 12a. Live Clash mixed-port overrides stale hardcoded DSH_AGY_ACP_COMMAND port with warning
  const p1 = await discoverActiveProxy({
    clashState: { available: true, mixedPort: 17890, tunEnabled: false },
    acpCommand: 'HTTPS_PROXY=http://127.0.0.1:7897 exec agy acp',
    env: {},
    probeFallbackPorts: false,
    readSystemProxyFn: async () => 'http://127.0.0.1:10809',
  })
  record(
    'discoverActiveProxy prefers live Clash mixed-port over stale hardcoded env/command port',
    p1.port === 17890 && p1.source === 'clash' && p1.warnings.length === 1,
    `port=${p1.port} source=${p1.source} warnings=${p1.warnings.length}`,
  )

  // 12b. Falls back to OS system proxy when Clash & env are absent
  const p2 = await discoverActiveProxy({
    clashState: { available: false, mixedPort: 0, tunEnabled: false },
    acpCommand: '',
    env: {},
    probeFallbackPorts: false,
    readSystemProxyFn: async () => 'http://127.0.0.1:10809',
  })
  record(
    'discoverActiveProxy falls back cleanly to OS system proxy (e.g. v2rayN 10809)',
    p2.port === 10809 && p2.source === 'system' && p2.url === 'http://127.0.0.1:10809',
    `url=${p2.url} source=${p2.source}`,
  )

  // 12c. Windows Registry multi-protocol ProxyServer parsing
  const winP1 = parseWindowsProxyServer('http=127.0.0.1:10809;https=127.0.0.1:10810;socks=127.0.0.1:10808')
  const winP2 = parseWindowsProxyServer('127.0.0.1:7897')
  record(
    'parseWindowsProxyServer handles both bare host:port and per-protocol strings',
    winP1 === 'http://127.0.0.1:10810' && winP2 === 'http://127.0.0.1:7897',
    `winP1=${winP1} winP2=${winP2}`,
  )

  // 12d. Clash TUN mode without HTTP mixed-port is recognized as tunDirect
  const pTun = await discoverActiveProxy({
    clashState: { available: true, mixedPort: 0, tunEnabled: true },
    acpCommand: '',
    env: {},
    probeFallbackPorts: false,
    readSystemProxyFn: async () => '',
  })
  record(
    'discoverActiveProxy detects Clash TUN direct mode when mixed-port is 0',
    pTun.tunDirect === true && pTun.source === 'clash_tun',
    `source=${pTun.source} tunDirect=${pTun.tunDirect}`,
  )

  // 12e. Zero-config local mode & CJK username Unicode path preservation + auto dsh-bridge.md
  const cjkHome = join(tmpDir, '测试用户', 'agy-home')
  const agentFile = ensureLocalBridgeAgent({ agyHome: cjkHome, agentName: 'dsh-bridge' })
  const spawnSpec = buildLocalAgySpawnSpec({
    route: { agyHome: cjkHome, agent: 'dsh-bridge' },
    acpCommand: '',
    proxyUrl: 'http://127.0.0.1:7890',
    env: { PATH: '' },
    ensureAgent: true,
  })
  record(
    'zero-config local mode spawns native agy directly with CJK Unicode path, dynamic proxy, and auto dsh-bridge.md',
    isLocalRoute({}, {}) === true
      && spawnSpec.launchKind === 'native-local'
      && spawnSpec.args.includes(cjkHome)
      && spawnSpec.env.HTTPS_PROXY === 'http://127.0.0.1:7890'
      && existsSync(agentFile),
    `kind=${spawnSpec.launchKind} proxy=${spawnSpec.env.HTTPS_PROXY} agentExists=${existsSync(agentFile)}`,
  )

  // 12f. Clash YAML controller + secret auto-parser & non-PROXY default group selector
  const yamlParsed = parseControllerFromYaml('mixed-port: 7890\nexternal-controller: 0.0.0.0:19090\nsecret: "my-sec-123"\n')
  const pickedGrp = selectDefaultGroup([
    { name: 'GLOBAL', type: 'Selector' },
    { name: '🚀 节点选择', type: 'Selector' },
    { name: 'Fallback', type: 'Fallback' },
  ], 'PROXY')
  record(
    'Clash YAML parses external-controller/secret and selects non-PROXY Chinese primary Selector group',
    yamlParsed?.[0]?.port === 19090 && yamlParsed?.[0]?.secret === 'my-sec-123' && pickedGrp?.name === '🚀 节点选择',
    `port=${yamlParsed?.[0]?.port} group=${pickedGrp?.name}`,
  )

  // 12g. Local quota.js parses agy -p "/usage" --output-format json for both Gemini and Claude groups
  const sampleUsageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.27, reset_time: '2026-12-22T02:35:01Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.44, reset_time: '2026-12-18T05:02:08Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-24T07:17:15Z' },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: null },
            ],
          },
        ],
      },
    },
  })
  const parsedUsage = parseLocalUsageOutput({ code: 0, stdout: sampleUsageJson })
  const localQuota = await collectLocalRoute(
    { id: 'primary', provider: 'antigravity', providerName: 'Gemini (AI Pro)', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    {
      getClashState: async () => ({ available: true, mixedPort: 7897 }),
      discoverActiveProxy: async () => ({ url: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897, source: 'clash' }),
      execUsage: async () => ({ code: 0, stdout: sampleUsageJson }),
      checkAuth: async () => ({ status: 'signed_in', ok: true, email: 'user@example.com' }),
    },
  )
  record(
    'local quota collects both Gemini and Claude/GPT windows and signed-in email without remote bridge',
    parsedUsage.ok === true
      && localQuota.ok === true
      && localQuota.account?.email === 'user@example.com'
      && localQuota.groups.length === 2
      && localQuota.gemini?.fiveHour?.remaining === 0.44
      && localQuota.claude?.weekly?.remaining === 0.5,
    `groups=${localQuota.groups?.length} email=${localQuota.account?.email} gemini5h=${localQuota.gemini?.fiveHour?.remaining}`,
  )

  // 12h. sanitizeToolText strips embedded base64 data URI while keeping surrounding useful text
  const mixedText = 'Window title: session1\nElements: 16\n' + 'data:image/png;base64,' + 'A'.repeat(3000) + '\nFooter: complete'
  const cleaned = sanitizeToolText(mixedText)
  record(
    'sanitizeToolText strips inline base64 blobs without destroying surrounding text',
    cleaned.includes('Window title: session1') && cleaned.includes('Footer: complete') && cleaned.includes('[binary payload withheld') && !cleaned.includes('A'.repeat(200)),
    `len=${cleaned.length}`,
  )

  // 12i. Doctor repair automatically evacuates Clash off an explicitly disabled active node (e.g. blacklisted flaky Hy2)
  {
    let active = 'Flaky-Hy2'
    const doc = new Doctor(null, [{
      statusSnapshot: () => ({ mode: 'local', mcpPort: 17891, linkAlive: true, agentVersion: '1.6.0', streamingConversations: 0 }),
      restartFront: async () => {},
    }], {
      getConfig: () => ({
        enabled: true,
        clash: { enabled: true, group: 'PROXY', nodePriority: ['Good-Reality', 'Backup-Reality'], disabledNodes: ['DIRECT', 'REJECT', 'Flaky-Hy2'] },
      }),
      getClashState: async () => ({
        available: true, version: 'v1.19.35', group: 'PROXY', activeNode: active, mixedPort: 7897,
        nodes: [{ name: 'Flaky-Hy2' }, { name: 'Good-Reality' }],
        controller: { kind: 'http', baseUrl: 'http://127.0.0.1:9097' },
      }),
      checkLocalPortListening: async () => ({ ok: true }),
      probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { elapsedMs: 90 }, oauth2: { elapsedMs: 90 } }),
      failoverClashNode: async () => {
        active = 'Good-Reality'
        return { switched: true, group: 'PROXY', from: 'Flaky-Hy2', to: 'Good-Reality', delayMs: 80, closedConnections: 1, tried: [] }
      },
      checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'user@example.com' }),
    })
    const checkOnly = await doc.diagnose({ repair: false })
    const repaired = await doc.diagnose({ repair: true })
    record(
      'Doctor warns on check and automatically evacuates disabled active Clash node on repair',
      checkOnly.ok && checkOnly.warnings.some((w) => w.includes('已屏蔽列表'))
        && repaired.ok && repaired.repaired && repaired.clash?.activeNode === 'Good-Reality' && active === 'Good-Reality',
      `checkWarn=${checkOnly.warnings.length} repairedTo=${active}`,
    )
  }

  // 12j. Zero hardcoded DEFAULT_MODELS in deployment.js; configured routes default to dynamic discovery
  {
    const loadedRoutes = routes()
    const r0 = loadedRoutes[0]
    const emptyNorm = normalizeConfiguredModels(undefined)
    const customNorm = normalizeConfiguredModels([{ id: 'future-x', name: 'Future X' }])
    record(
      'deployment.js has no hardcoded model list and leaves dynamic discovery enabled by default',
      r0?.staticModels === false && Array.isArray(r0?.configuredModels) && r0.configuredModels.length === 0
        && emptyNorm.length === 0 && customNorm.length === 1 && customNorm[0].efforts === undefined,
      `static=${r0?.staticModels} configured=${r0?.configuredModels?.length} customEfforts=${String(customNorm[0]?.efforts)}`,
    )
  }
}

try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* cleanup */ }

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exit(1)
}
