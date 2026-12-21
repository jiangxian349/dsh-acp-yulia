import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { routes } from '../deployment.js'
import { checkAgyAuth, resolveAgyBinary as resolveAuthAgyBinary } from '../doctor/auth.js'
import { filterMainClashPipeNames, parseControllerFromYaml } from '../doctor/clash.js'
import {
  buildExecSpec,
  buildLocalAgySpawnSpec,
  detectLoopbackProxyProtocol,
  isWindowsBatchFile,
  probeCommonProxyPort,
  resolveAgyBinary,
} from '../doctor/env.js'
import { Doctor } from '../doctor/index.js'
import { ProxyManager } from '../proxy/manager.js'
import {
  discoverClashSourceYaml,
  discoverRunningMihomoBinaryWindows,
  IsolatedMihomoSidecar,
  sanitizeClashYamlForSidecar,
} from '../proxy/mihomo-sidecar.js'
import { buildBridgeAgentMarkdown, isManagedBridgeAgentFile, MANAGED_AGENT_MARKER } from '../tools-policy.js'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))

test('Windows .cmd wrapper runs cleanly via buildExecSpec, checkAgyAuth, and buildLocalAgySpawnSpec without EINVAL', async () => {
  assert.equal(isWindowsBatchFile('C:\\tools\\agy.cmd', 'win32'), true)
  assert.equal(isWindowsBatchFile('C:\\tools\\agy.exe', 'win32'), false)
  assert.equal(isWindowsBatchFile('/usr/local/bin/agy.cmd', 'linux'), false)

  const cmdSpec = buildExecSpec('C:\\Program Files\\Antigravity\\agy.cmd', ['--gemini-dir', 'C:\\Users\\测试用户\\agy'], { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } })
  assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe')
  assert.equal(cmdSpec.windowsVerbatimArguments, true)
  assert.deepEqual(cmdSpec.args.slice(0, 3), ['/d', '/s', '/c'])

  const exeSpec = buildExecSpec('C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.exe', ['acp'], { platform: 'win32' })
  assert.equal(exeSpec.command, 'C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.exe')
  assert.equal(exeSpec.windowsVerbatimArguments, false)

  if (process.platform !== 'win32') return
  const root = mkdtempSync(join(tmpdir(), 'dsh-win-cmd-'))
  try {
    const binDir = join(root, '自定义 目录')
    mkdirSync(binDir, { recursive: true })
    const agyCmd = join(binDir, 'agy.cmd')
    writeFileSync(agyCmd, '@echo off\r\necho Signed in as portable@example.com\r\nexit /b 0\r\n', 'utf8')

    const resolved = resolveAgyBinary({
      env: {
        PATH: binDir,
        USERPROFILE: join(root, 'empty-home'),
        LOCALAPPDATA: join(root, 'empty'),
        APPDATA: join(root, 'empty'),
      },
    })
    assert.equal(resolved, agyCmd)
    assert.equal(resolveAgyBinary({ acpCommand: `"${agyCmd}" acp` }), agyCmd)

    const auth = await checkAgyAuth({ agyBinary: agyCmd })
    assert.equal(auth.status, 'signed_in')
    assert.equal(auth.email, 'portable@example.com')

    const spawnSpec = buildLocalAgySpawnSpec({
      route: { agyBinary: agyCmd, agyHome: join(root, '测试用户 Space', 'agy-home') },
      acpCommand: '',
      ensureAgent: false,
    })
    assert.equal(spawnSpec.windowsVerbatimArguments, true)
    const spawnCode = await new Promise((resolve, reject) => {
      const ch = spawn(spawnSpec.command, spawnSpec.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
      })
      ch.once('error', reject)
      ch.once('exit', (code) => resolve(code))
    })
    assert.equal(spawnCode, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('detectLoopbackProxyProtocol & probeCommonProxyPort reject local web servers and accurately classify HTTP vs SOCKS5 proxies', async () => {
  const webSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body>Vite Dev Server</body></html>')
  })
  const httpProxy = http.createServer((_req, res) => { res.writeHead(400); res.end('Proxy only') })
  httpProxy.on('connect', (_req, sock) => { sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') })
  const socks5Only = net.createServer((sock) => {
    sock.once('data', (d) => {
      if (d[0] === 0x05) sock.write(Buffer.from([0x05, 0x00]))
      else sock.destroy()
    })
  })
  const mixedProxy = net.createServer((sock) => {
    sock.once('data', (d) => {
      if (d[0] === 0x05) sock.write(Buffer.from([0x05, 0x00]))
      else if (d.toString('latin1').startsWith('CONNECT ')) sock.end('HTTP/1.1 200 Connection established\r\n\r\n')
      else sock.destroy()
    })
  })

  await Promise.all([
    new Promise((r) => webSrv.listen(0, '127.0.0.1', r)),
    new Promise((r) => httpProxy.listen(0, '127.0.0.1', r)),
    new Promise((r) => socks5Only.listen(0, '127.0.0.1', r)),
    new Promise((r) => mixedProxy.listen(0, '127.0.0.1', r)),
  ])
  try {
    const webPort = webSrv.address().port
    const hpPort = httpProxy.address().port
    const s5Port = socks5Only.address().port
    const mixPort = mixedProxy.address().port

    assert.equal(await detectLoopbackProxyProtocol(webPort), '')
    assert.equal(await detectLoopbackProxyProtocol(hpPort), 'http')
    assert.equal(await detectLoopbackProxyProtocol(s5Port), 'socks5')
    assert.equal(await detectLoopbackProxyProtocol(mixPort), 'http')

    // Web server alone must NOT be hijacked as a proxy
    assert.equal(await probeCommonProxyPort([webPort]), '')
    // Pure SOCKS5 port returns socks5:// (not http://)
    assert.equal(await probeCommonProxyPort([webPort, s5Port]), `socks5://127.0.0.1:${s5Port}`)
    // HTTP proxy returns http://
    assert.equal(await probeCommonProxyPort([webPort, hpPort]), `http://127.0.0.1:${hpPort}`)
  } finally {
    await Promise.all([
      new Promise((r) => webSrv.close(r)),
      new Promise((r) => httpProxy.close(r)),
      new Promise((r) => socks5Only.close(r)),
      new Promise((r) => mixedProxy.close(r)),
    ])
  }
})

test('custom agyBinary and DSH_AGY_BINARY are honored across routes[] and Doctor L3 auth check', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-agy-bin-'))
  const prevLocal = process.env.DSH_AGY_LOCAL_FILE
  const prevBin = process.env.DSH_AGY_BINARY
  try {
    const localFile = join(root, 'local.json')
    const fakeBin = join(root, 'custom-agy.exe')
    writeFileSync(fakeBin, 'stub', 'utf8')
    writeFileSync(localFile, JSON.stringify({ routes: [{ id: 'primary', provider: 'antigravity', mode: 'local' }] }), 'utf8')
    process.env.DSH_AGY_LOCAL_FILE = localFile
    process.env.DSH_AGY_BINARY = fakeBin

    const r0 = routes()[0]
    assert.equal(r0.agyBinary, fakeBin)
    assert.equal(resolveAuthAgyBinary({ configured: r0.agyBinary }), fakeBin)

    let seenBinary = ''
    const fakeRuntime = {
      route: { id: 'primary', provider: 'antigravity', mode: 'local', agyBinary: fakeBin },
      statusSnapshot: () => ({ mode: 'local', mcpPort: 12345, linkAlive: true, agentVersion: '1.6.1', streamingConversations: 0 }),
    }
    const doc = new Doctor({ logger: { info() {} } }, [fakeRuntime], {
      getConfig: () => ({ enabled: true, stallTimeoutSec: 45, proxyUrl: 'http://127.0.0.1:7897', clash: { enabled: false, group: 'PROXY', nodePriority: [], disabledNodes: [], controllerUrl: '', secret: '' } }),
      getClashState: async () => ({ available: false, mixedPort: 0, tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY' }),
      checkLocalPortListening: async () => ({ ok: true }),
      probeGoogleViaProxy: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 50 }, oauth2: { ok: true, elapsedMs: 60 } }),
      checkAgyAuth: async ({ agyBinary }) => { seenBinary = agyBinary; return { status: 'signed_in', ok: true, email: 'user@example.com', message: 'ok' } },
    })
    const report = await doc.diagnose({ repair: false })
    assert.equal(report.ok, true)
    assert.equal(seenBinary, fakeBin)
  } finally {
    if (prevLocal === undefined) delete process.env.DSH_AGY_LOCAL_FILE
    else process.env.DSH_AGY_LOCAL_FILE = prevLocal
    if (prevBin === undefined) delete process.env.DSH_AGY_BINARY
    else process.env.DSH_AGY_BINARY = prevBin
    rmSync(root, { recursive: true, force: true })
  }
})

test('filterMainClashPipeNames excludes plugin-owned dsh-agy-mihomo pipes while preserving real Clash clients', () => {
  const filtered = filterMainClashPipeNames([
    'dsh-agy-mihomo-12345-abcd1234',
    'clash-nyanpasu',
    'flclash',
    'verge-mihomo-sidecar-release-abc',
    'mihomo-party',
    'unrelated-pipe',
  ])
  assert.deepEqual(filtered, [
    'verge-mihomo-sidecar-release-abc',
    'mihomo-party',
    'clash-nyanpasu',
    'flclash',
  ])
})

test('UTF-8 BOM is stripped in Clash YAML controller parsing and isolated sidecar sanitization', () => {
  const bomCtrl = parseControllerFromYaml('\uFEFFexternal-controller: 127.0.0.1:9097\nsecret: mysec\n')
  assert.ok(Array.isArray(bomCtrl) && bomCtrl.length === 1)
  assert.equal(bomCtrl[0].port, 9097)
  assert.equal(bomCtrl[0].secret, 'mysec')

  const bomYaml = '\uFEFFmixed-port: 7897\nexternal-controller: 127.0.0.1:9097\nproxies:\n  - name: Node-A\n    type: socks5\n    server: 127.0.0.1\n    port: 1080\n'
  const sanitized = sanitizeClashYamlForSidecar(bomYaml, { mixedPort: 45678 })
  assert.equal(sanitized.hasProxiesOrProviders, true)
  assert.equal((sanitized.yaml.match(/^mixed-port:/gm) || []).length, 1)
  assert.match(sanitized.yaml, /^mixed-port: 45678$/m)
  assert.doesNotMatch(sanitized.yaml, /mixed-port: 7897/)
})

test('isolated sidecar supports portable Clash YAML fallback, running-process binary fallback, syncIsolatedNodes custom paths, and explicit empty disabledNodes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-iso-portable-'))
  try {
    const portableDir = join(root, 'D-Drive', 'Clash Verge')
    mkdirSync(join(portableDir, '.config'), { recursive: true })
    const portableBin = join(portableDir, 'verge-mihomo.exe')
    const portableYaml = join(portableDir, '.config', 'clash-verge.yaml')
    writeFileSync(portableBin, 'stub', 'utf8')
    writeFileSync(portableYaml, 'proxies:\n  - name: N1\n', 'utf8')

    const foundYaml = discoverClashSourceYaml({
      platform: 'win32',
      env: { APPDATA: join(root, 'empty-roaming') },
      binaryPath: portableBin,
    })
    assert.equal(foundYaml, portableYaml)

    const foundRunning = await discoverRunningMihomoBinaryWindows({
      platform: 'win32',
      execFn: async () => portableBin,
    })
    assert.equal(foundRunning, portableBin)

    let capturedSync = null
    const fakeSidecar = {
      isRunning: () => false,
      getStatus: () => ({ running: false }),
      async stop() {},
      async syncConfig(opts) { capturedSync = opts; return { ok: true, reloaded: true, activeNode: 'N1' } },
    }
    const pm = new ProxyManager({
      getProxyConfig: () => ({
        mode: 'clash_isolated',
        customUrl: '',
        isolated: { node: 'N1', nodePriority: ['N1'], disabledNodes: [], mihomoBinary: portableBin, clashConfigPath: portableYaml },
      }),
      deps: { sidecar: fakeSidecar },
    })
    await pm.syncIsolatedNodes({ force: true })
    await pm.close()
    assert.equal(capturedSync.mihomoBinary, portableBin)
    assert.equal(capturedSync.clashConfigPath, portableYaml)
    assert.deepEqual(capturedSync.disabledNodes, [])

    // IsolatedMihomoSidecar.syncConfig forwards mihomoBinary & clashConfigPath to ensureStarted when stopped
    let ensureArgs = null
    const sidecar = new IsolatedMihomoSidecar({ isolatedDir: join(root, 'sidecar') })
    sidecar.ensureStarted = async (opts) => { ensureArgs = opts; return { ok: false, error: 'stub' } }
    await sidecar.syncConfig({ mihomoBinary: portableBin, clashConfigPath: portableYaml, preferredNode: 'N1', disabledNodes: [] })
    assert.equal(ensureArgs.mihomoBinary, portableBin)
    assert.equal(ensureArgs.clashConfigPath, portableYaml)
    assert.deepEqual(ensureArgs.disabledNodes, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Doctor L1 reports direct mode accurately on clean no-proxy PC and L2 preserves credentials on authenticated auto HTTP proxy', async () => {
  const pmDirect = new ProxyManager({
    getProxyConfig: () => ({ mode: 'auto', customUrl: '', isolated: { node: '', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], mihomoBinary: '', clashConfigPath: '' } }),
    deps: {
      getClashState: async () => ({ available: false, mixedPort: 0, tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY' }),
      readSystemProxy: async () => '',
      discoverActiveProxy: async () => ({ url: '', host: '', port: 0, protocol: '', source: 'none', tunDirect: false, warnings: [] }),
    },
  })
  const docDirect = new Doctor({ logger: { info() {} } }, [], {
    proxyManager: pmDirect,
    getClashState: async () => ({ available: false, mixedPort: 0, tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY' }),
    probeGoogleDirect: async () => ({ ok: true, cloudcode: { ok: true, elapsedMs: 80 }, oauth2: { ok: true, elapsedMs: 90 } }),
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'direct@example.com', message: 'ok' }),
  })
  const repDirect = await docDirect.diagnose({ repair: false })
  await pmDirect.close()
  assert.equal(repDirect.ok, true)
  assert.match(repDirect.layers.l1_infra.detail, /直连模式（未检测到本地代理）/)
  assert.doesNotMatch(repDirect.layers.l1_infra.detail, /Clash TUN/)

  // Authenticated HTTP proxy in auto mode must probe via probeGoogleViaProxyUrl with credentials intact
  let probedUrl = ''
  const pmAuth = new ProxyManager({
    getProxyConfig: () => ({ mode: 'auto', customUrl: '', isolated: { node: '', nodePriority: [], disabledNodes: [], mihomoBinary: '', clashConfigPath: '' } }),
    deps: {
      getClashState: async () => ({ available: false, mixedPort: 0, tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY' }),
      readSystemProxy: async () => '',
      discoverActiveProxy: async () => ({ url: 'http://corpuser:corppass@127.0.0.1:8888', host: '127.0.0.1', port: 8888, protocol: 'http', source: 'env', tunDirect: false, warnings: [] }),
    },
  })
  const docAuth = new Doctor({ logger: { info() {} } }, [], {
    proxyManager: pmAuth,
    getClashState: async () => ({ available: false, mixedPort: 0, tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY' }),
    checkLocalPortListening: async () => ({ ok: true }),
    probeGoogleViaProxyUrl: async (url) => { probedUrl = url; return { ok: true, cloudcode: { ok: true, elapsedMs: 40 }, oauth2: { ok: true, elapsedMs: 45 } } },
    checkAgyAuth: async () => ({ status: 'signed_in', ok: true, email: 'corp@example.com', message: 'ok' }),
  })
  const repAuth = await docAuth.diagnose({ repair: false })
  await pmAuth.close()
  assert.equal(repAuth.ok, true)
  assert.equal(probedUrl, 'http://corpuser:corppass@127.0.0.1:8888')
})

test('package manifests, cordis patch, client.js module id, and managed bridge marker stay consistent for dsh-acp-yulia', () => {
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const subPkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'))
  const cordisYml = readFileSync(join(PKG_DIR, 'cordis.patch.yml'), 'utf8')
  const clientSrc = readFileSync(join(PKG_DIR, 'client.js'), 'utf8')

  assert.equal(rootPkg.name, 'dsh-acp-yulia')
  assert.equal(subPkg.name, 'dsh-acp-yulia')
  assert.equal(rootPkg.version, subPkg.version)
  assert.ok(rootPkg.engines?.node && subPkg.engines?.node)
  assert.match(cordisYml, /name:\s*dsh-acp-yulia/)
  assert.match(clientSrc, /id:\s*'dsh-acp-yulia'/)
  for (const rel of rootPkg.files) {
    assert.equal(existsSync(join(REPO_ROOT, rel)), true, `missing file in root package.json files: ${rel}`)
  }

  // Upgrade compatibility: both new dsh-acp-yulia and legacy dsh-antigravity-acp markers are recognized
  assert.equal(isManagedBridgeAgentFile(buildBridgeAgentMarkdown()), true)
  assert.match(MANAGED_AGENT_MARKER, /dsh-acp-yulia:managed/)
  assert.equal(isManagedBridgeAgentFile('<!-- dsh-antigravity-acp:managed v2 -->\nlegacy'), true)
})
