import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeProxyConfig, proxyConfig, saveProxyConfig } from '../deployment.js'
import { Doctor } from '../doctor/index.js'
import { ProxyManager } from '../proxy/manager.js'

test('deployment.js normalizeProxyConfig / saveProxyConfig persists isolated proxy config safely', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-proxy-cfg-'))
  const prev = process.env.DSH_AGY_LOCAL_FILE
  process.env.DSH_AGY_LOCAL_FILE = join(root, 'local.json')
  try {
    const def = proxyConfig()
    assert.equal(def.mode, 'auto')
    assert.equal(def.customUrl, '')
    assert.deepEqual(def.isolated.disabledNodes, ['DIRECT', 'REJECT'])

    const saved = saveProxyConfig({
      mode: 'clash_isolated',
      customUrl: 'socks5://127.0.0.1:10808',
      isolated: { node: 'AWS-Sydney-Reality', nodePriority: ['AWS-Sydney-Reality', 'Aliyun-HK-Reality'] },
    })
    assert.equal(saved.mode, 'clash_isolated')
    assert.equal(saved.isolated.node, 'AWS-Sydney-Reality')
    assert.deepEqual(saved.isolated.nodePriority, ['AWS-Sydney-Reality', 'Aliyun-HK-Reality'])
    assert.equal(proxyConfig().isolated.node, 'AWS-Sydney-Reality')

    // Unknown mode normalizes back to auto
    assert.equal(normalizeProxyConfig({ mode: 'bogus' }).mode, 'auto')
  } finally {
    if (prev === undefined) delete process.env.DSH_AGY_LOCAL_FILE
    else process.env.DSH_AGY_LOCAL_FILE = prev
    rmSync(root, { recursive: true, force: true })
  }
})

test('Doctor + ProxyManager in clash_isolated mode switches and fails over ONLY on isolated sidecar without touching main Clash', async () => {
  let proxyCfg = {
    mode: 'clash_isolated',
    customUrl: '',
    isolated: { node: 'Node-A', nodePriority: ['Node-A', 'Node-B'], disabledNodes: ['DIRECT', 'REJECT'], mihomoBinary: '', clashConfigPath: '' },
  }
  let doctorCfg = {
    enabled: true,
    proxyUrl: '',
    clash: { enabled: true, group: 'PROXY', nodePriority: ['Main-Only'], disabledNodes: ['DIRECT', 'REJECT'], controllerUrl: '', secret: '' },
  }
  let mainClashSelectCalls = 0
  let sidecarActiveNode = 'Node-A'
  const sidecarCtl = { available: true, transport: 'pipe', target: '\\.\\pipe\\dsh-test-sidecar', version: 'v1.19.35' }

  const fakeSidecar = {
    running: true,
    port: 18555,
    async ensureStarted() { return { ok: true, port: 18555, activeNode: sidecarActiveNode, version: 'v1.19.35' } },
    async stop() { this.running = false },
    getStatus() { return { running: this.running, port: 18555, activeNode: sidecarActiveNode, version: 'v1.19.35', error: '' } },
    getController() { return sidecarCtl },
    async selectNode(node) { sidecarActiveNode = node; return { ok: true, node } },
    async getClashState() {
      return {
        available: true,
        isolated: true,
        controller: sidecarCtl,
        transport: 'pipe',
        version: 'v1.19.35',
        mixedPort: 18555,
        mode: 'global',
        tunEnabled: false,
        groups: [{ name: 'GLOBAL', type: 'Selector', now: sidecarActiveNode, all: ['Node-A', 'Node-B', 'DIRECT'] }],
        group: 'GLOBAL',
        activeNode: sidecarActiveNode,
        nodes: [
          { name: 'Node-A', type: 'Vless', alive: true, delay: 120, isSpecial: false },
          { name: 'Node-B', type: 'Hysteria2', alive: true, delay: 90, isSpecial: false },
          { name: 'DIRECT', type: 'Direct', alive: false, delay: 0, isSpecial: true },
        ],
      }
    },
    async syncConfig() { return { ok: true, reloaded: true, activeNode: sidecarActiveNode } },
  }

  const pm = new ProxyManager({
    getProxyConfig: () => proxyCfg,
    getDoctorConfig: () => doctorCfg,
    deps: {
      sidecar: fakeSidecar,
      // Main Clash is COMPLETELY OFFLINE!
      getClashState: async () => ({ available: false, error: '主 Clash 已关闭', groups: [], nodes: [], mixedPort: 0, tunEnabled: false }),
      readSystemProxy: async () => '',
    },
  })

  const rt = {
    route: { id: 'primary', provider: 'antigravity', providerName: 'Gemini (AI Pro)' },
    statusSnapshot: () => ({ mode: 'local', mcpPort: 17891, linkAlive: true, agentVersion: '1.8.0', streamingConversations: 0 }),
    restartLink: async () => {},
  }

  const doctor = new Doctor({}, [rt], {
    proxyManager: pm,
    getConfig: () => doctorCfg,
    saveConfig: (patch) => { doctorCfg = { ...doctorCfg, ...patch, clash: { ...doctorCfg.clash, ...(patch.clash || {}) } }; return doctorCfg },
    getProxyConfig: () => proxyCfg,
    saveProxyConfig: (patch) => { proxyCfg = { ...proxyCfg, ...patch, isolated: { ...proxyCfg.isolated, ...(patch.isolated || {}) } }; return proxyCfg },
    checkLocalPortListening: async () => ({ ok: true }),
    selectClashNode: async (ctl, _grp, node) => {
      if (ctl === sidecarCtl) { sidecarActiveNode = node; return { ok: true, node } }
      mainClashSelectCalls += 1
      return { ok: true, node }
    },
    closeGoogleConnections: async () => ({ ok: true, closedCount: 1 }),
    probeGoogleViaProxy: async () => sidecarActiveNode === 'Node-B'
      ? { ok: true, cloudcode: { ok: true, elapsedMs: 80 }, oauth2: { ok: true, elapsedMs: 90 } }
      : { ok: false, error: 'cloudcode(连接超时)' },
    testClashNode: async (_ctl, node) => ({ node, ok: node === 'Node-B', delayMs: node === 'Node-B' ? 85 : 0 }),
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'u@example.com' }),
  })

  try {
    // 1. Status shows isolated mode active even with main Clash closed and system proxy OFF
    const st = await doctor.getStatus()
    assert.equal(st.proxySettings.mode, 'clash_isolated')
    assert.equal(st.proxySettings.systemProxy.enabled, false)
    assert.equal(st.clash.isolated, true)
    assert.equal(st.clash.activeNode, 'Node-A')

    // 2. Repair fails over Node-A -> Node-B strictly on sidecar, NEVER touches main Clash
    const rep = await doctor.diagnose({ repair: true })
    assert.equal(rep.ok, true)
    assert.equal(rep.repaired, true)
    assert.equal(sidecarActiveNode, 'Node-B')
    assert.equal(proxyCfg.isolated.node, 'Node-B')
    assert.equal(mainClashSelectCalls, 0)

    // 3. Manual node switch updates sidecar and persists proxyCfg.isolated.node
    const sw = await doctor.selectClashNodeManually({ node: 'Node-A' })
    assert.equal(sw.ok, true)
    assert.equal(sidecarActiveNode, 'Node-A')
    assert.equal(proxyCfg.isolated.node, 'Node-A')
    assert.equal(mainClashSelectCalls, 0)
  } finally {
    await pm.close()
  }
})

test('Doctor generates proxy-prefixed agy login command when system proxy is OFF and detects custom SOCKS5 mismatch', async () => {
  // Spin up a tiny SOCKS5 server so http:// mismatch is caught live
  const socksSrv = net.createServer((sock) => {
    sock.once('data', (d) => {
      if (d[0] === 0x05) sock.write(Buffer.from([0x05, 0x00]))
      else sock.destroy()
    })
  })
  await new Promise((r) => socksSrv.listen(0, '127.0.0.1', r))
  const socksPort = socksSrv.address().port

  let proxyCfg = { mode: 'clash_shared', customUrl: '', isolated: { node: '', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], mihomoBinary: '', clashConfigPath: '' } }
  const pm = new ProxyManager({
    getProxyConfig: () => proxyCfg,
    getDoctorConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'] } }),
    deps: {
      getClashState: async () => ({ available: true, mixedPort: 7897, activeNode: 'HK', mode: 'rule', tunEnabled: false, controller: { available: true }, group: 'PROXY', groups: [], nodes: [] }),
      readSystemProxy: async () => '',
    },
  })

  const rt = {
    route: { id: 'primary', provider: 'antigravity', providerName: 'Gemini' },
    statusSnapshot: () => ({ mode: 'local', mcpPort: 17891, linkAlive: true, agentVersion: '1.8.0' }),
  }
  const doctor = new Doctor({}, [rt], {
    proxyManager: pm,
    getConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'] } }),
    getProxyConfig: () => proxyCfg,
    saveProxyConfig: (patch) => { proxyCfg = { ...proxyCfg, ...patch }; return proxyCfg },
    checkLocalPortListening: async () => ({ ok: true }),
    probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 50 }, oauth2: { ok: true, elapsedMs: 60 } }),
    checkAgyAuth: async () => ({ status: 'logged_out', ok: false, loginCommand: 'agy login' }),
  })

  try {
    // 1. Auth required with system proxy OFF -> loginCommand includes plugin proxy env!
    const rep = await doctor.diagnose({ repair: false })
    assert.equal(rep.rootCause, 'auth_required')
    assert.match(rep.layers.l3_auth.loginCommand, /127\.0\.0\.1:7897/)
    assert.match(rep.layers.l3_auth.loginCommand, /agy login/)

    // 2. Test custom proxy mismatch (http:// pointing at SOCKS5 port)
    const testRes = await doctor.testProxySettings({ url: `http://127.0.0.1:${socksPort}` })
    assert.equal(testRes.ok, false)
    assert.equal(testRes.mismatch, true)
    assert.match(testRes.error, /SOCKS5/i)
  } finally {
    await pm.close()
    socksSrv.close()
  }
})
