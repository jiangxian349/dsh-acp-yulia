import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { classifyAuthOutput } from '../doctor/auth.js'
import {
  closeGoogleConnections,
  discoverController,
  failoverClashNode,
  getClashState,
  parseControllerFromYaml,
  probeHostViaProxyUrl,
} from '../doctor/clash.js'
import {
  buildProxyEnv,
  buildProxyLoginCommand,
  parseMacOsScutilProxy,
  parseProxyUrl,
  rewriteStaleProxyInCommand,
} from '../doctor/env.js'
import { Doctor, sanitizeDoctorToolOutput } from '../doctor/index.js'
import { LocalProxyGateway, probeProxyProtocol } from '../proxy/gateway.js'
import { ProxyManager } from '../proxy/manager.js'
import {
  discoverClashSourceYaml,
  IsolatedMihomoSidecar,
  reapStaleSidecar,
  sanitizeClashYamlForSidecar,
} from '../proxy/mihomo-sidecar.js'

function listenServer(server) {
  const sockets = new Set()
  server.__testSockets = sockets
  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('error', () => {})
    sock.on('close', () => sockets.delete(sock))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(server.address().port)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.() } catch { /* ignore */ }
    if (server.__testSockets) {
      for (const s of [...server.__testSockets]) {
        try { s.destroy() } catch { /* ignore */ }
      }
    }
    try { server.close(() => resolve()) } catch { resolve() }
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function makeFakeChild(pid = 99999) {
  const child = new EventEmitter()
  child.pid = pid
  child.exitCode = null
  child.killed = false
  child.stderr = new EventEmitter()
  child.kill = () => {
    if (child.killed) return
    child.killed = true
    child.exitCode = 0
    queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'))
  }
  return child
}

// ==================== P0 Tests ====================

test('[NET-P0-1] Gateway handles CONNECT client early RST without crashing and aborts upstream connect', async () => {
  let upstreamResolved = false
  const gw = new LocalProxyGateway({
    requireAuth: false,
    connectTimeoutMs: 2000,
    resolveUpstream: async () => {
      await sleep(80)
      upstreamResolved = true
      return { mode: 'direct', label: 'direct' }
    },
  })
  const info = await gw.start()
  try {
    const client = net.connect({ host: '127.0.0.1', port: info.port })
    await new Promise((r) => client.once('connect', r))
    client.write('CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n')
    await sleep(20)
    // Abruptly destroy client socket before resolveUpstream finishes
    client.destroy()
    await sleep(140)
    assert.equal(upstreamResolved, true)
    assert.equal(gw.getMetrics().activeTunnels, 0)
  } finally {
    await gw.close()
  }
})

test('[NET-P0-2] Gateway reaps idle tunnels and separates loopback vs external tunnel counts', async () => {
  const echo = net.createServer((sock) => {
    sock.on('data', (d) => sock.write(d))
  })
  const echoPort = await listenServer(echo)
  const gw = new LocalProxyGateway({
    requireAuth: false,
    idleTunnelTimeoutMs: 140,
    halfClosedTunnelTimeoutMs: 100,
    resolveUpstream: () => ({ mode: 'direct', label: 'direct' }),
  })
  const info = await gw.start()
  try {
    // Open a loopback CONNECT tunnel
    const sock = net.connect({ host: '127.0.0.1', port: info.port })
    await new Promise((r) => sock.once('connect', r))
    sock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`)
    const header = await new Promise((r) => sock.once('data', (d) => r(d.toString('utf8'))))
    assert.match(header, /200 Connection Established/)
    await sleep(20)
    const m1 = gw.getMetrics()
    assert.equal(m1.activeTunnels, 1)
    assert.equal(m1.activeLoopbackTunnels, 1)
    assert.equal(m1.activeExternalTunnels, 0)
    // resetActiveTunnels must preserve loopback tunnels
    assert.equal(gw.resetActiveTunnels('test'), 0)
    assert.equal(gw.getMetrics().activeLoopbackTunnels, 1)
    // Wait for idle timeout to auto-close the silent tunnel
    await new Promise((r) => sock.once('close', r))
    await sleep(30)
    assert.equal(gw.getMetrics().activeTunnels, 0)
  } finally {
    await gw.close()
    await closeServer(echo)
  }
})

test('[NET-P0-3] IsolatedMihomoSidecar handles async spawn error without crashing and stop() aborts startup', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-net-p03-'))
  const yamlPath = join(tmp, 'clash-verge.yaml')
  writeFileSync(yamlPath, 'proxies:\n  - { name: HK-1, type: ss, server: 1.1.1.1, port: 443 }\n', 'utf8')
  try {
    // 1. Spawn emits async error -> ensureStarted returns ok:false cleanly
    const scErr = new IsolatedMihomoSidecar({
      isolatedDir: join(tmp, 'iso1'),
      deps: {
        discoverMihomoBinary: () => '/fake/mihomo',
        discoverClashSourceYaml: () => yamlPath,
        reapStaleFn: async () => ({ killed: false }),
        validateConfigFn: async () => ({ ok: true }),
        pickFreePort: async () => 18801,
        spawnFn: () => {
          const c = makeFakeChild(51001)
          setTimeout(() => c.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })), 15)
          return c
        },
        mihomoRequest: async () => { throw new Error('not ready') },
      },
    })
    const rErr = await scErr.ensureStarted()
    assert.equal(rErr.ok, false)
    assert.match(rErr.error, /ENOENT|启动独立代理内核/)

    // 2. stop() called mid-startup cancels start and kills spawned child
    let spawnedChild = null
    const scAbort = new IsolatedMihomoSidecar({
      isolatedDir: join(tmp, 'iso2'),
      deps: {
        discoverMihomoBinary: () => '/fake/mihomo',
        discoverClashSourceYaml: () => yamlPath,
        reapStaleFn: async () => ({ killed: false }),
        validateConfigFn: async () => ({ ok: true }),
        pickFreePort: async () => 18802,
        spawnFn: () => {
          spawnedChild = makeFakeChild(51002)
          return spawnedChild
        },
        mihomoRequest: async () => {
          await sleep(40)
          throw new Error('still booting')
        },
      },
    })
    const startP = scAbort.ensureStarted()
    await sleep(30)
    await scAbort.stop()
    const rAbort = await startP
    assert.equal(rAbort.ok, false)
    assert.equal(rAbort.aborted, true)
    assert.equal(spawnedChild?.killed, true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('[NET-P0-4] discoverClashSourceYaml prefers older clash-verge.yaml with nodes over newer node-less config.yaml', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-net-p04-'))
  const vergeDir = join(tmp, 'io.github.clash-verge-rev.clash-verge-rev')
  mkdirSync(vergeDir, { recursive: true })
  const runtimeYaml = join(vergeDir, 'clash-verge.yaml')
  const bareConfigYaml = join(vergeDir, 'config.yaml')
  writeFileSync(runtimeYaml, 'mixed-port: 7897\nproxies:\n  - { name: JP-1, type: ss, server: 1.1.1.1, port: 443 }\n', 'utf8')
  writeFileSync(bareConfigYaml, 'mixed-port: 7897\nexternal-controller: 127.0.0.1:9097\n', 'utf8')
  // Make bare config.yaml strictly newer than clash-verge.yaml
  const older = new Date(Date.now() - 60_000)
  const newer = new Date(Date.now())
  utimesSync(runtimeYaml, older, older)
  utimesSync(bareConfigYaml, newer, newer)
  try {
    const chosen = discoverClashSourceYaml({ platform: 'win32', env: { APPDATA: tmp } })
    assert.equal(chosen, runtimeYaml)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('[NET-P0-5] probeProxyProtocol rejects silent blackhole timeout & non-HTTP banner, accepts chunk-split HTTP', async () => {
  const silentSrv = net.createServer((_sock) => { /* intentionally silent */ })
  const sshSrv = net.createServer((sock) => {
    sock.once('data', () => { sock.end('SSH-2.0-OpenSSH_9.6\r\n') })
  })
  const chunkedHttpSrv = net.createServer((sock) => {
    sock.once('data', async () => {
      const reply = 'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n'
      for (let i = 0; i < 12; i += 1) {
        sock.write(reply[i])
        await sleep(5)
      }
      sock.end(reply.slice(12))
    })
  })
  const [silentPort, sshPort, chunkedPort] = await Promise.all([
    listenServer(silentSrv),
    listenServer(sshSrv),
    listenServer(chunkedHttpSrv),
  ])
  try {
    const rSilent = await probeProxyProtocol(`http://127.0.0.1:${silentPort}`, { timeoutMs: 180 })
    assert.equal(rSilent.ok, false)

    const rSsh = await probeProxyProtocol(`http://127.0.0.1:${sshPort}`, { timeoutMs: 400 })
    assert.equal(rSsh.ok, false)
    assert.match(rSsh.error, /SSH-2\.0|非 HTTP/)

    const rChunked = await probeProxyProtocol(`http://127.0.0.1:${chunkedPort}`, { timeoutMs: 1000 })
    assert.equal(rChunked.ok, true)
    assert.equal(rChunked.protocol, 'http')
  } finally {
    await Promise.all([closeServer(silentSrv), closeServer(sshSrv), closeServer(chunkedHttpSrv)])
  }
})

test('[NET-P0-6] Status API & AI tool redact proxy credentials and clash.secret while preserving them across UI saves', async () => {
  let proxyCfg = {
    mode: 'custom',
    customUrl: 'socks5://alice:superSecretPw@127.0.0.1:10808',
    isolated: { node: '', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], mihomoBinary: '', clashConfigPath: '' },
  }
  let doctorCfg = {
    enabled: true,
    proxyUrl: 'http://bob:docPass99@127.0.0.1:8080',
    clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], controllerUrl: '', secret: 'top-clash-sec' },
  }
  const pm = new ProxyManager({
    getProxyConfig: () => proxyCfg,
    getDoctorConfig: () => doctorCfg,
    deps: {
      getClashState: async () => ({ available: false, groups: [], nodes: [], mixedPort: 0, tunEnabled: false }),
      readSystemProxy: async () => 'http://sysu:syspw@127.0.0.1:7890',
    },
  })
  const rt = {
    route: { id: 'primary', provider: 'antigravity', providerName: 'Gemini' },
    statusSnapshot: () => ({
      mode: 'local',
      mcpPort: 17891,
      linkAlive: true,
      models: [{ id: 'gemini-4', name: 'Gemini 4', efforts: ['low', 'high'], effortLabels: { low: 'Low' }, defaultEffort: 'high' }],
    }),
  }
  const doctor = new Doctor({}, [rt], {
    proxyManager: pm,
    getConfig: () => doctorCfg,
    saveConfig: (patch) => {
      doctorCfg = { ...doctorCfg, ...patch, clash: { ...doctorCfg.clash, ...(patch.clash || {}) } }
      return doctorCfg
    },
    getProxyConfig: () => proxyCfg,
    saveProxyConfig: (patch) => {
      proxyCfg = { ...proxyCfg, ...patch }
      return proxyCfg
    },
  })
  try {
    const snap = await pm.getStatusSnapshot()
    const snapStr = JSON.stringify(snap)
    assert.equal(snapStr.includes('superSecretPw'), false)
    assert.equal(snapStr.includes('syspw'), false)
    assert.equal(snap.customUrl, 'socks5://***@127.0.0.1:10808')
    assert.equal(snap.hasCustomAuth, true)

    const st = await doctor.getStatus()
    const stStr = JSON.stringify(st)
    assert.equal(stStr.includes('superSecretPw'), false)
    assert.equal(stStr.includes('docPass99'), false)
    assert.equal(stStr.includes('top-clash-sec'), false)
    assert.equal(st.config.clash.secret, '<redacted>')
    assert.equal(st.config.clash.hasSecret, true)
    assert.equal(st.proxyConfig.customUrl, 'socks5://***@127.0.0.1:10808')

    // UI round-trip echoing masked URL and <redacted> secret must preserve real stored credentials
    const savedProxyRes = await doctor.saveProxySettings({ mode: 'custom', customUrl: 'socks5://***@127.0.0.1:10808' })
    assert.equal(proxyCfg.customUrl, 'socks5://alice:superSecretPw@127.0.0.1:10808')
    assert.equal(JSON.stringify(savedProxyRes).includes('superSecretPw'), false)

    // One-click protocol rewrite on same host:port preserves stored credentials
    await doctor.saveProxySettings({ mode: 'custom', customUrl: 'http://***@127.0.0.1:10808' })
    assert.equal(proxyCfg.customUrl, 'http://alice:superSecretPw@127.0.0.1:10808')

    // Changing to a different host:port must NEVER copy stored credentials
    await doctor.saveProxySettings({ mode: 'custom', customUrl: 'http://***@127.0.0.1:19999' })
    assert.equal(proxyCfg.customUrl, 'http://***@127.0.0.1:19999')
    // Restore for subsequent checks
    proxyCfg.customUrl = 'socks5://alice:superSecretPw@127.0.0.1:10808'

    doctor.saveConfig({ proxyUrl: 'http://***@127.0.0.1:8080', clash: { secret: '<redacted>', group: 'PROXY' } })
    assert.equal(doctorCfg.proxyUrl, 'http://bob:docPass99@127.0.0.1:8080')
    assert.equal(doctorCfg.clash.secret, 'top-clash-sec')

    // AI tool output sanitizer also compacts models & strips secrets
    const toolOut = sanitizeDoctorToolOutput(st)
    assert.equal(toolOut.runtime.models, undefined)
    assert.equal(toolOut.runtime.modelsCount, 1)
    assert.equal(toolOut.models[0].effortCount, 2)
    assert.equal(toolOut.models[0].effortLabels, undefined)

    // Authenticated HTTP upstream login command routes via local gateway (no upstream password in terminal cmd)
    proxyCfg = { ...proxyCfg, mode: 'custom', customUrl: 'http://alice:superSecretPw@127.0.0.1:8888' }
    pm.invalidateCache()
    const loginCmd = await pm.getLoginCommand({ platform: 'win32' })
    assert.equal(loginCmd.includes('superSecretPw'), false)
    assert.match(loginCmd, /\$env:ALL_PROXY=''/)
  } finally {
    await pm.close()
  }
})

test('[NET-P0-7] Doctor diagnose() single-flight deduplicates direct calls, isolates abort, and skips L4 restart when streamingConversations > 1', async () => {
  let probeCalls = 0
  let restartCalls = 0
  let resetTunnelCalls = 0
  const fakePm = {
    gateway: { resetActiveTunnels: () => { resetTunnelCalls += 1 } },
    resolveUpstream: async () => ({ mode: 'direct', source: 'direct', label: 'direct' }),
    getActiveClashState: async () => ({ available: false, groups: [], nodes: [], mixedPort: 0, tunEnabled: false }),
    getStatusSnapshot: async () => ({ mode: 'direct', effective: { mode: 'direct', source: 'direct' } }),
  }
  const rt = {
    route: { id: 'primary', provider: 'antigravity', providerName: 'Gemini' },
    statusSnapshot: () => ({ mode: 'local', mcpPort: 17891, linkAlive: true, streamingConversations: 2, agentVersion: '1.8.0' }),
    restartFront: async () => { restartCalls += 1 },
  }
  const doctor = new Doctor({}, [rt], {
    proxyManager: fakePm,
    getConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: false, group: 'PROXY', nodePriority: [], disabledNodes: [] } }),
    getProxyConfig: () => ({ mode: 'direct', customUrl: '', isolated: {} }),
    checkLocalPortListening: async () => ({ ok: true }),
    probeGoogleDirect: async () => {
      probeCalls += 1
      await sleep(80)
      return { ok: true, cloudcode: { ok: true, elapsedMs: 30 }, oauth2: { ok: true, elapsedMs: 40 } }
    },
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'a@b.com' }),
  })

  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const p1 = doctor.diagnose({ repair: true, triggerCategory: 'timeout', signal: ac1.signal })
  const p2 = doctor.diagnose({ repair: true, triggerCategory: 'timeout', signal: ac2.signal })
  await sleep(15)
  // Abort only caller 1; caller 2 must still finish normally
  ac1.abort()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.aborted, true)
  assert.equal(r2.ok, true)
  assert.equal(probeCalls, 1)
  assert.equal(restartCalls, 0)
  assert.equal(resetTunnelCalls, 0)
  assert.ok(r2.warnings.some((w) => w.includes('并行会话')))
})

test('[NET-P0-8] Pure socks-port Clash resolves as socks5 AND https:// proxy uses TLS without leaking target SNI', async () => {
  // 1. Pure socks-port Clash (mixedPort=0, socksPort=7891) -> socks5://
  const pm = new ProxyManager({
    getProxyConfig: () => ({ mode: 'clash_shared', customUrl: '', isolated: {} }),
    getDoctorConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY' } }),
    deps: {
      getClashState: async () => ({
        available: true,
        mixedPort: 0,
        socksPort: 7891,
        proxyProtocol: 'socks5',
        activeNode: 'JP-1',
        mode: 'rule',
        tunEnabled: false,
        groups: [],
        nodes: [],
      }),
      readSystemProxy: async () => '',
    },
  })
  try {
    const resolved = await pm.resolveUpstream({ bypassCache: true })
    assert.equal(resolved.mode, 'socks5')
    assert.equal(resolved.upstreamUrl, 'socks5://127.0.0.1:7891')
  } finally {
    await pm.close()
  }

  // 2. probeHostViaProxyUrl & LocalProxyGateway use TLS (0x16) for https:// proxy and NEVER leak target host into proxy SNI
  const captured = []
  const tlsInspectorSrv = net.createServer((sock) => {
    sock.once('data', (buf) => {
      captured.push(buf)
      sock.destroy()
    })
  })
  const port = await listenServer(tlsInspectorSrv)
  const gw = new LocalProxyGateway({
    requireAuth: false,
    resolveUpstream: () => ({ mode: 'https', upstreamUrl: `https://127.0.0.1:${port}`, label: 'https-up' }),
  })
  const gwInfo = await gw.start()
  try {
    await probeHostViaProxyUrl(`https://127.0.0.1:${port}`, 'daily-cloudcode-pa.googleapis.com', 1000)
    assert.equal(captured.length, 1)
    assert.equal(captured[0][0], 0x16, 'probeHostViaProxyUrl must send TLS ClientHello to https:// proxy')
    assert.equal(captured[0].includes(Buffer.from('daily-cloudcode-pa.googleapis.com')), false, 'must not leak target host as proxy SNI')

    const cli = net.connect({ host: '127.0.0.1', port: gwInfo.port })
    await new Promise((r) => cli.once('connect', r))
    let cliReply = ''
    cli.on('data', (d) => { cliReply += d.toString('utf8') })
    cli.write('CONNECT oauth2.googleapis.com:443 HTTP/1.1\r\nHost: oauth2.googleapis.com:443\r\n\r\n')
    await new Promise((r) => cli.once('end', r))
    cli.destroy()
    assert.match(cliReply, /502 Bad Gateway/)
    assert.equal(captured.length, 2)
    assert.equal(captured[1][0], 0x16, 'gateway must send TLS ClientHello to https:// proxy')
    assert.equal(captured[1].includes(Buffer.from('oauth2.googleapis.com')), false, 'gateway must not leak target host as proxy SNI')
  } finally {
    await gw.close()
    await closeServer(tlsInspectorSrv)
  }
})

// ==================== P1 Tests ====================

test('[NET-P1-1 & NET-P1-2] ProxyManager applyConfig hot-applies isolated node/config/binary changes & coalesces resolveUpstream with sidecar cooldown', async () => {
  let proxyCfg = {
    mode: 'clash_isolated',
    customUrl: '',
    isolated: { node: 'Node-A', nodePriority: [], disabledNodes: [], mihomoBinary: '/bin/v1', clashConfigPath: '/cfg/v1.yaml' },
  }
  const events = []
  let running = true
  let activeNode = 'Node-A'
  let ensureCalls = 0
  let failSidecar = false
  const fakeSidecar = {
    isRunning: () => running,
    getStatus: () => ({ running, port: running ? 18999 : 0, activeNode, binaryPath: proxyCfg.isolated.mihomoBinary, sourceYamlPath: proxyCfg.isolated.clashConfigPath }),
    ensureStarted: async () => {
      ensureCalls += 1
      await sleep(25)
      if (failSidecar) return { ok: false, error: 'sidecar down' }
      running = true
      return { ok: true, port: 18999, activeNode, version: 'v1.19' }
    },
    selectNode: async (n) => { events.push(`select:${n}`); activeNode = n; return { ok: true, node: n } },
    syncConfig: async (opts) => { events.push(`sync:${opts.clashConfigPath}`); return { ok: true, reloaded: true, activeNode } },
    stop: async () => { events.push('stop'); running = false },
  }
  const pm = new ProxyManager({
    getProxyConfig: () => proxyCfg,
    getDoctorConfig: () => ({ enabled: true, clash: { enabled: true } }),
    deps: {
      sidecar: fakeSidecar,
      getClashState: async () => ({ available: false, groups: [], nodes: [], mixedPort: 0, tunEnabled: false }),
      readSystemProxy: async () => '',
    },
  })
  try {
    // Initial apply to establish baseline
    await pm.applyConfig(proxyCfg)
    // 1. Change isolated.node -> calls selectNode
    proxyCfg = { ...proxyCfg, isolated: { ...proxyCfg.isolated, node: 'Node-B' } }
    await pm.applyConfig(proxyCfg)
    assert.ok(events.includes('select:Node-B'))
    // 2. Change clashConfigPath -> calls syncConfig
    proxyCfg = { ...proxyCfg, isolated: { ...proxyCfg.isolated, clashConfigPath: '/cfg/v2.yaml' } }
    await pm.applyConfig(proxyCfg)
    assert.ok(events.includes('sync:/cfg/v2.yaml'))
    // 3. Change mihomoBinary -> stops old sidecar before restarting
    proxyCfg = { ...proxyCfg, isolated: { ...proxyCfg.isolated, mihomoBinary: '/bin/v2' } }
    await pm.applyConfig(proxyCfg)
    assert.ok(events.includes('stop'))

    // 4. Single-flight resolveUpstream + sidecar failure cooldown
    failSidecar = true
    running = false
    ensureCalls = 0
    pm.invalidateCache()
    pm.clearSidecarCooldown()
    const batch = await Promise.all([
      pm.resolveUpstream({ bypassCache: true }),
      pm.resolveUpstream({ bypassCache: true }),
      pm.resolveUpstream({ bypassCache: true }),
    ])
    assert.equal(ensureCalls, 1)
    assert.equal(batch[0].mode, 'error')
    // Immediate follow-up hits cooldown instead of hammering ensureStarted
    await pm.resolveUpstream({ bypassCache: true })
    assert.equal(ensureCalls, 1)

    // 5. clashInFlight clears after settling (no permanently stuck promise identity bug)
    let clashReads = 0
    const pmAuto = new ProxyManager({
      getProxyConfig: () => ({ mode: 'clash_shared', customUrl: '', isolated: {} }),
      getDoctorConfig: () => ({ enabled: true, clash: { enabled: true } }),
      deps: {
        sidecar: fakeSidecar,
        getClashState: async () => {
          clashReads += 1
          await sleep(10)
          return { available: true, mixedPort: 7890 + clashReads, socksPort: 0, proxyProtocol: 'http', activeNode: `N${clashReads}`, groups: [], nodes: [], tunEnabled: false }
        },
      },
    })
    try {
      const [rA, rB] = await Promise.all([pmAuto.resolveUpstream(), pmAuto.resolveUpstream()])
      assert.equal(clashReads, 1)
      assert.equal(rA.port, 7891)
      assert.equal(rB.port, 7891)
      assert.equal(pmAuto.clashInFlight, null)
      pmAuto.invalidateCache()
      const rC = await pmAuto.resolveUpstream()
      assert.equal(clashReads, 2)
      assert.equal(rC.port, 7892)
    } finally {
      await pmAuto.close()
    }
  } finally {
    await pm.close()
  }
})

test('[NET-P1-3] failoverClashNode filters info nodes, rejects non-Selector groups, and rolls back on proxy verify failure', async () => {
  const ctl = { transport: 'http', target: 'http://127.0.0.1:9090', available: true }
  // 1. Non-Selector group rejected cleanly
  const nonSel = await failoverClashNode({
    clashCfg: { group: 'Auto', nodePriority: [], disabledNodes: [] },
    state: {
      available: true,
      controller: ctl,
      group: 'Auto',
      groupType: 'URLTest',
      activeNode: 'NodeA',
      mixedPort: 7890,
      nodes: [{ name: 'NodeA', type: 'Vless' }, { name: 'NodeB', type: 'Vless' }],
    },
    currentNode: 'NodeA',
  })
  assert.equal(nonSel.switched, false)
  assert.equal(nonSel.reason, 'non_selector_group')

  // 2. Info banner nodes skipped & failed proxy verification rolls back to NodeA
  const selected = []
  const tested = []
  const res = await failoverClashNode({
    clashCfg: { group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'] },
    state: {
      available: true,
      controller: ctl,
      group: 'PROXY',
      groupType: 'Selector',
      activeNode: 'NodeA',
      mixedPort: 7890,
      nodes: [
        { name: 'NodeA', type: 'Vless', isSpecial: false },
        { name: '剩余流量：98GB', type: 'Vless', isSpecial: false },
        { name: '套餐到期：2027-01-01', type: 'Vless', isSpecial: false },
        { name: 'NodeB', type: 'Vless', isSpecial: false },
      ],
    },
    currentNode: 'NodeA',
    deps: {
      testClashNode: async (_c, name) => { tested.push(name); return { ok: true, delayMs: 80 } },
      selectClashNode: async (_c, _g, name) => { selected.push(name); return { ok: true, node: name } },
      closeGoogleConnections: async () => ({ closedCount: 1 }),
      probeGoogleViaProxy: async () => ({ ok: false, error: 'rule conflict' }),
    },
  })
  assert.deepEqual(tested, ['NodeB'])
  assert.equal(res.switched, false)
  assert.equal(res.rolledBackTo, 'NodeA')
  assert.equal(res.ruleConflictSuspected, true)
  assert.deepEqual(selected, ['NodeB', 'NodeA'])
})

test('[NET-P1-4] classifyAuthOutput classifies timeout kills & Winsock/407/502/x509 as network_error and silent exit 1 as unknown', () => {
  assert.equal(classifyAuthOutput({ code: 1, stderr: '', spawnError: { killed: true } }).status, 'network_error')
  assert.equal(classifyAuthOutput({ code: 1, stderr: 'read tcp: wsarecv: An existing connection was forcibly closed' }).status, 'network_error')
  assert.equal(classifyAuthOutput({ code: 1, stderr: 'proxyconnect tcp: 407 Proxy Authentication Required' }).status, 'network_error')
  assert.equal(classifyAuthOutput({ code: 1, stderr: 'HTTP 502 Bad Gateway' }).status, 'network_error')
  assert.equal(classifyAuthOutput({ code: 1, stderr: 'x509: certificate signed by unknown authority' }).status, 'network_error')
  assert.equal(classifyAuthOutput({ code: 1, stdout: '', stderr: '' }).status, 'unknown')
})

test('[NET-P1-5 & NET-P1-6] Doctor bypasses Clash in custom/direct modes, preserves 403 error on failover failure, and switches slow nodes on manual repair', async () => {
  let clashReads = 0
  let clashCloses = 0
  const rt = {
    route: { id: 'primary', provider: 'antigravity', providerName: 'Gemini' },
    statusSnapshot: () => ({ mode: 'local', mcpPort: 17891, linkAlive: true, streamingConversations: 0 }),
    restartFront: async () => {},
  }
  // 1. Direct mode never reads Clash or closes Clash connections
  const docDirect = new Doctor({}, [rt], {
    proxyManager: {
      resolveUpstream: async () => ({ mode: 'direct', source: 'direct', label: 'direct' }),
      getActiveClashState: async () => { clashReads += 1; return { available: true, activeNode: 'BG-Node', mixedPort: 7897, nodes: [], groups: [] } },
      gateway: { resetActiveTunnels: () => {} },
    },
    getConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: [] } }),
    getProxyConfig: () => ({ mode: 'direct', customUrl: '', isolated: {} }),
    closeGoogleConnections: async () => { clashCloses += 1; return { closedCount: 5 } },
    probeGoogleDirect: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 50 }, oauth2: { ok: true, elapsedMs: 60 } }),
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'u@e.com' }),
  })
  const repDirect = await docDirect.diagnose({ repair: true, triggerCategory: 'timeout' })
  assert.equal(clashReads, 0)
  assert.equal(clashCloses, 0)
  assert.equal(repDirect.clash.bypassedByMode, 'direct')
  assert.equal(repDirect.clash.activeNode, null)

  // 2. 403 region_blocked when failover fails MUST stay ok:false & rootCause:region_blocked (never masked by L2 GET /)
  const doc403 = new Doctor({}, [rt], {
    getConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: ['US-1'], disabledNodes: [] } }),
    getProxyConfig: () => ({ mode: 'clash_shared', customUrl: '', isolated: {} }),
    getClashState: async () => ({
      available: true,
      controller: { available: true, transport: 'http' },
      group: 'PROXY',
      activeNode: 'HK-Blocked',
      mixedPort: 7897,
      nodes: [{ name: 'HK-Blocked' }, { name: 'US-1' }],
      groups: [],
    }),
    checkLocalPortListening: async () => ({ ok: true }),
    failoverClashNode: async () => ({ switched: false, reason: 'all_nodes_failed', error: 'US-1 timeout' }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 40 }, oauth2: { ok: true, elapsedMs: 40 } }),
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true }),
  })
  const rep403 = await doc403.diagnose({ repair: true, triggerCategory: 'region_blocked' })
  assert.equal(rep403.ok, false)
  assert.equal(rep403.rootCause, 'region_blocked')
  assert.equal(rep403.actions.length, 0)

  // 3. Manual repair switches slow high-latency node (>= 3000ms)
  let switchedTo = null
  const docSlow = new Doctor({}, [rt], {
    getConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: ['Fast-JP'], disabledNodes: [] } }),
    getProxyConfig: () => ({ mode: 'clash_shared', customUrl: '', isolated: {} }),
    getClashState: async () => ({
      available: true,
      controller: { available: true, transport: 'http' },
      group: 'PROXY',
      activeNode: 'Slow-US',
      mixedPort: 7897,
      nodes: [{ name: 'Slow-US' }, { name: 'Fast-JP' }],
      groups: [],
    }),
    checkLocalPortListening: async () => ({ ok: true }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 4200 }, oauth2: { ok: true, elapsedMs: 120 } }),
    failoverClashNode: async () => {
      switchedTo = 'Fast-JP'
      return { switched: true, from: 'Slow-US', to: 'Fast-JP', delayMs: 85, closedConnections: 2 }
    },
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true }),
  })
  const repSlow = await docSlow.diagnose({ repair: true })
  assert.equal(switchedTo, 'Fast-JP')
  assert.equal(repSlow.repaired, true)
  assert.equal(repSlow.clash.activeNode, 'Fast-JP')
})

test('[NET-P1-7, P1-8, P1-9 & P2-6] Sidecar ownerPid protection, quoted keys/flow providers sanitization, disabled preferredNode skip, port retry, and exit listener cleanup', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-net-sc-'))
  try {
    // 1. NET-P1-7: live ownerPid prevents reapStaleSidecar AND unowned stop() from killing/unlinking
    const isoDir = join(tmp, 'iso-owner')
    mkdirSync(isoDir, { recursive: true })
    const pidFile = join(isoDir, 'sidecar.pid.json')
    writeFileSync(pidFile, JSON.stringify({ pid: 44444, ownerPid: 77777, isolatedDir: isoDir }), 'utf8')
    let killCalled = false
    const reapLive = await reapStaleSidecar({
      pidFile,
      isolatedDir: isoDir,
      isPidAliveFn: () => true,
      inspectCmdlineFn: async () => `mihomo -d ${isoDir}`,
      killFn: () => { killCalled = true },
    })
    assert.equal(reapLive.killed, false)
    assert.equal(reapLive.ownerAlive, true)
    assert.equal(killCalled, false)
    assert.equal(existsSync(pidFile), true)
    const bystanderSidecar = new IsolatedMihomoSidecar({ isolatedDir: isoDir })
    await bystanderSidecar.stop()
    assert.equal(existsSync(pidFile), true, 'unowned sidecar stop() must not delete another live instance pidFile')

    // 2. NET-P1-8: quoted top-level keys, tunnels stripped, flow-style proxy-providers & missing cache isolated
    const srcDir = join(tmp, 'src-clash')
    mkdirSync(srcDir, { recursive: true })
    const sanitized = sanitizeClashYamlForSidecar([
      '"external-controller": 127.0.0.1:9090',
      "'tunnels':",
      '  - tcp/127.0.0.1:1234/8.8.8.8:53',
      'proxies:',
      '  - { name: Node1, type: ss, server: 1.1.1.1, port: 443 }',
      'proxy-providers:',
      '  SubFlow: { type: http, url: "https://ex.test/sub", path: ./providers/missing.yaml, interval: 3600 }',
    ].join('\n'), { mixedPort: 19001, sourceDir: srcDir, isolatedDir: join(tmp, 'iso-san') })
    assert.equal(sanitized.yaml.includes('9090'), false)
    assert.equal(sanitized.yaml.includes('8.8.8.8:53'), false)
    assert.match(sanitized.yaml, /interval:\s*0/)
    assert.equal(sanitized.yaml.includes('./providers/missing.yaml'), false)
    assert.equal(sanitized.yaml.includes('iso-san/providers/1-missing.yaml'), true)

    // 3. NET-P1-9 + NET-P2-6: port conflict retry, preferredNode in disabledNodes skipped, and exit hook cleaned up
    const yaml1 = join(tmp, 'v1.yaml')
    const yaml2 = join(tmp, 'v2.yaml')
    writeFileSync(yaml1, 'proxies:\n  - { name: Bad, type: ss, server: 1.1.1.1, port: 443 }\n  - { name: Good, type: ss, server: 2.2.2.2, port: 443 }\n', 'utf8')
    writeFileSync(yaml2, 'proxies:\n  - { name: Good, type: ss, server: 2.2.2.2, port: 443 }\n', 'utf8')
    let spawnCount = 0
    let selectedNodes = []
    let liveChild = null
    const ports = [19101, 19102]
    const exitBefore = process.listenerCount('exit')
    const sc = new IsolatedMihomoSidecar({
      isolatedDir: join(tmp, 'iso-retry'),
      deps: {
        discoverMihomoBinary: () => '/fake/mihomo',
        discoverClashSourceYaml: ({ configured }) => configured || yaml1,
        reapStaleFn: async () => ({ killed: false }),
        validateConfigFn: async () => ({ ok: true }),
        pickFreePort: async () => ports.shift() || 19103,
        spawnFn: () => {
          spawnCount += 1
          const c = makeFakeChild(61000 + spawnCount)
          if (spawnCount === 1) {
            setTimeout(() => {
              c.stderr.emit('data', Buffer.from('Start Mixed server error: listen tcp 127.0.0.1:19101: bind: address already in use'))
              c.exitCode = 1
              c.emit('exit', 1, null)
            }, 15)
          } else {
            liveChild = c
          }
          return c
        },
        mihomoRequest: async (_ctl, path, opts) => {
          if (path === '/version') {
            if (spawnCount === 1) throw new Error('ENOENT')
            return { status: 200, json: { version: 'v1.19.99' } }
          }
          if (path === '/configs') return { status: 200, json: { 'mixed-port': 19102, mode: 'global' } }
          if (path === '/proxies') {
            return {
              status: 200,
              json: {
                proxies: {
                  GLOBAL: { name: 'GLOBAL', type: 'Selector', now: 'DIRECT', all: ['DIRECT', 'Bad', 'Good'] },
                  DIRECT: { name: 'DIRECT', type: 'Direct' },
                  Bad: { name: 'Bad', type: 'Shadowsocks', alive: true },
                  Good: { name: 'Good', type: 'Shadowsocks', alive: true },
                },
              },
            }
          }
          if (path === '/proxies/GLOBAL' && opts?.method === 'PUT') {
            selectedNodes.push(opts.body.name)
            return { status: 204 }
          }
          if (path === '/configs?force=true' && opts?.method === 'PUT') {
            return { status: 204 }
          }
          return { status: 404 }
        },
      },
    })
    const started = await sc.ensureStarted({ preferredNode: 'Bad', disabledNodes: ['DIRECT', 'Bad'] })
    assert.equal(started.ok, true)
    assert.equal(spawnCount, 2, 'must retry once on port bind conflict')
    assert.equal(started.port, 19102)
    assert.equal(started.activeNode, 'Good', 'must skip disabled preferredNode')
    assert.deepEqual(selectedNodes, ['Good'])

    // syncConfig updates sourceYamlPath
    const synced = await sc.syncConfig({ force: true, clashConfigPath: yaml2, disabledNodes: ['DIRECT'] })
    assert.equal(synced.ok, true)
    assert.equal(sc.sourceYamlPath, yaml2)

    // Natural child exit cleans up process exit listener
    liveChild.exitCode = 0
    liveChild.emit('exit', 0, null)
    assert.equal(process.listenerCount('exit'), exitBefore)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('[NET-P1-10] buildProxyEnv clears mixed-case Windows proxy vars on direct/TUN and avoids duplicates', () => {
  const base = { Http_Proxy: 'http://old:1', Https_Proxy: 'http://old:2', All_Proxy: 'socks5://old:3', No_Proxy: 'corp.local', PATH: '/bin' }
  const cleared = buildProxyEnv('', base, { clearOnEmpty: true })
  for (const k of Object.keys(cleared)) {
    assert.equal(/^(?:http|https|all)_proxy$/i.test(k), false)
  }
  assert.equal(cleared.PATH, '/bin')

  const injected = buildProxyEnv('http://127.0.0.1:18000', base)
  assert.equal(injected.Http_Proxy, undefined)
  assert.equal(injected.All_Proxy, undefined)
  assert.equal(injected.HTTPS_PROXY, 'http://127.0.0.1:18000')
  assert.match(injected.NO_PROXY, /corp\.local/)
  assert.match(injected.NO_PROXY, /127\.0\.0\.1/)
})

test('[NET-P1-11 & NET-P1-12] parseControllerFromYaml ignores indented secret & >16KB files; discoverController surfaces 401; getClashState rejects HTTP 500', async () => {
  const filler = '  - { name: P, type: ss, server: 1.1.1.1, port: 443, secret: nested-wrong }\n'.repeat(300)
  const bigYaml = `proxies:\n${filler}external-controller: 127.0.0.1:19099\nsecret: "real-top-secret"\n`
  assert.ok(bigYaml.length > 16 * 1024)
  const parsed = parseControllerFromYaml(bigYaml)
  assert.equal(parsed?.[0]?.port, 19099)
  assert.equal(parsed?.[0]?.secret, 'real-top-secret')

  // discoverController distinguishes same target with different secrets and reports 401 when only auth fails
  const triedSecrets = []
  const authFailCtl = await discoverController({}, {
    platform: 'linux',
    unixSockets: [],
    configFiles: [],
    mihomoRequest: async (cand) => {
      triedSecrets.push(cand.secret)
      return { status: 401, json: { message: 'Unauthorized' } }
    },
  })
  assert.equal(authFailCtl.available, false)
  assert.equal(authFailCtl.authFailed, true)
  assert.match(authFailCtl.error, /secret|认证失败/)

  // getClashState must return available:false when /proxies returns 500
  const badState = await getClashState({}, {
    discoverController: async () => ({ available: true, transport: 'http', hostname: '127.0.0.1', port: 9090, version: 'v1.19' }),
    mihomoRequest: async (_c, path) => (path === '/configs' ? { status: 200, json: { 'mixed-port': 7897 } } : { status: 500, json: {} }),
  })
  assert.equal(badState.available, false)
  assert.match(badState.error, /HTTP 500/)
})

test('[NET-P1-13 & NET-P1-14] Doctor warns on missing local MCP port, recovers degraded clash_isolated, and bounds testClashNodes concurrency', async () => {
  let syncCalls = 0
  let degraded = true
  const rt = {
    route: { id: 'primary', provider: 'antigravity', providerName: 'Gemini' },
    statusSnapshot: () => ({ mode: 'local', mcpPort: 0, linkAlive: true, streamingConversations: 0 }),
    restartFront: async () => {},
  }
  const pm = {
    gateway: { resetActiveTunnels: () => {} },
    invalidateCache: () => {},
    resolveUpstream: async () => (degraded
      ? { mode: 'http', source: 'clash_shared_fallback', upstreamUrl: 'http://127.0.0.1:7897', maskedUrl: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897, fallbackUsed: true, warning: '降级' }
      : { mode: 'http', source: 'clash_isolated', upstreamUrl: 'http://127.0.0.1:18555', maskedUrl: 'http://127.0.0.1:18555', host: '127.0.0.1', port: 18555, fallbackUsed: false }),
    syncIsolatedNodes: async () => { syncCalls += 1; degraded = false; return { ok: true, reloaded: true, activeNode: 'ISO-JP' } },
    getActiveClashState: async () => ({
      available: true,
      isolated: !degraded,
      controller: { available: true, transport: 'pipe' },
      group: 'GLOBAL',
      activeNode: 'ISO-JP',
      mixedPort: degraded ? 7897 : 18555,
      nodes: Array.from({ length: 12 }, (_, i) => ({ name: `N-${i}`, type: 'Vless', isSpecial: false })),
      groups: [],
    }),
  }
  let inFlightTests = 0
  let peakConcurrency = 0
  const doctor = new Doctor({}, [rt], {
    proxyManager: pm,
    getConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'GLOBAL', nodePriority: [], disabledNodes: [] } }),
    getProxyConfig: () => ({ mode: 'clash_isolated', customUrl: '', isolated: { node: 'ISO-JP', nodePriority: [], disabledNodes: [] } }),
    checkLocalPortListening: async () => ({ ok: true }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 50 }, oauth2: { ok: true, elapsedMs: 50 } }),
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true }),
    testClashNode: async (_ctl, name) => {
      inFlightTests += 1
      peakConcurrency = Math.max(peakConcurrency, inFlightTests)
      await sleep(25)
      inFlightTests -= 1
      return { ok: true, node: name, delayMs: 42 }
    },
  })
  const rep = await doctor.diagnose({ repair: true })
  assert.equal(syncCalls, 1)
  assert.equal(rep.layers.l1_infra.status, 'warn')
  assert.ok(rep.warnings.some((w) => w.includes('MCP')))

  const testRes = await doctor.testClashNodes({ concurrency: 3 })
  assert.equal(testRes.ok, true)
  assert.equal(testRes.results.length, 12)
  assert.ok(peakConcurrency <= 3, `expected peak concurrency <= 3, got ${peakConcurrency}`)
})

// ==================== P2 Tests ====================

test('[NET-P2-1] Gateway start() coalesces concurrent calls and aborts upstream HTTP request on client abort', async () => {
  let upstreamAborted = false
  const slowTarget = http.createServer((_req, res) => {
    res.on('close', () => { if (!res.writableEnded) upstreamAborted = true })
  })
  const targetPort = await listenServer(slowTarget)
  const gw = new LocalProxyGateway({
    requireAuth: false,
    connectTimeoutMs: 5000,
    resolveUpstream: () => ({ mode: 'direct', label: 'direct' }),
  })
  try {
    const [a, b, c] = await Promise.all([gw.start(), gw.start(), gw.start()])
    assert.equal(a.port, b.port)
    assert.equal(b.port, c.port)

    const req = http.request({ host: '127.0.0.1', port: a.port, method: 'GET', path: `http://127.0.0.1:${targetPort}/slow` })
    req.on('error', () => {})
    req.end()
    await sleep(40)
    req.destroy()
    await sleep(80)
    assert.equal(upstreamAborted, true)
  } finally {
    await gw.close()
    await closeServer(slowTarget)
  }
})

test('[NET-P2-2 & NET-P2-3] env.js handles socks5h default port, macOS SOCKS, safe $1 rewrite, PowerShell ALL_PROXY & userHint label', async () => {
  assert.equal(parseProxyUrl('socks5h://127.0.0.1').port, 1080)
  assert.equal(parseMacOsScutilProxy('SOCKSEnable : 1\nSOCKSProxy : 127.0.0.1\nSOCKSPort : 10808\n'), 'socks5://127.0.0.1:10808')
  const rewritten = rewriteStaleProxyInCommand(
    'ALL_PROXY="http://127.0.0.1:7890" agy acp',
    'http://user:a$1b$&c@127.0.0.1:17890',
  )
  assert.equal(rewritten, 'ALL_PROXY="http://user:a$1b$&c@127.0.0.1:17890" agy acp')

  const winCmd = buildProxyLoginCommand('http://127.0.0.1:7897', { platform: 'win32' })
  assert.match(winCmd, /\$env:ALL_PROXY=''/)

  const doctor = new Doctor({}, [{
    route: { id: 'p', provider: 'antigravity' },
    statusSnapshot: () => ({ mode: 'local', mcpPort: 17891, linkAlive: true }),
  }], {
    proxyManager: {
      resolveUpstream: async () => ({ mode: 'http', source: 'clash', upstreamUrl: 'http://127.0.0.1:7897', maskedUrl: 'http://127.0.0.1:7897', host: '127.0.0.1', port: 7897 }),
      getActiveClashState: async () => ({ available: true, mixedPort: 7897, activeNode: 'HK', nodes: [], groups: [] }),
      getLoginCommand: async () => winCmd,
      gateway: { resetActiveTunnels: () => {} },
    },
    getConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: [] } }),
    getProxyConfig: () => ({ mode: 'clash_shared', customUrl: '', isolated: {} }),
    checkLocalPortListening: async () => ({ ok: true }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 30 }, oauth2: { ok: true, elapsedMs: 30 } }),
    checkAgyAuth: async () => ({ status: 'logged_out', ok: false, loginCommand: 'agy login' }),
  })
  const rep = await doctor.diagnose({ repair: false })
  assert.match(rep.userHint, /PowerShell 终端/)
})

test('[NET-P2-4 & NET-P2-5] closeGoogleConnections filters by oldNode & Doctor.saveConfig invalidates ProxyManager cache', async () => {
  const deletedIds = []
  const ctl = { transport: 'http', hostname: '127.0.0.1', port: 9090 }
  const closeRes = await closeGoogleConnections(ctl, {
    oldNode: 'Node-Old',
    mihomoRequest: async (_c, path, opts) => {
      if (path === '/connections' && !opts?.method) {
        return {
          status: 200,
          json: {
            connections: [
              { id: 'c1', chains: ['Node-Old', 'PROXY'], metadata: { host: 'daily-cloudcode-pa.googleapis.com' } },
              { id: 'c2', chains: ['Node-New', 'PROXY'], metadata: { host: 'oauth2.googleapis.com' } },
              { id: 'c3', chains: ['Node-Old', 'PROXY'], metadata: { host: 'github.com' } },
            ],
          },
        }
      }
      if (opts?.method === 'DELETE') {
        deletedIds.push(path.split('/').pop())
        return { status: 204 }
      }
      return { status: 404 }
    },
  })
  assert.equal(closeRes.closedCount, 1)
  assert.deepEqual(deletedIds, ['c1'])

  let invalidated = 0
  const doc = new Doctor({}, [], {
    proxyManager: { invalidateCache: () => { invalidated += 1 } },
    getConfig: () => ({ enabled: true, clash: { enabled: true, group: 'PROXY' } }),
    saveConfig: (p) => p,
    getProxyConfig: () => ({ mode: 'auto', customUrl: '', isolated: {} }),
  })
  doc.saveConfig({ clash: { group: 'PROXY' } })
  assert.equal(invalidated, 1)
})
