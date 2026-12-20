import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  IsolatedMihomoSidecar,
  buildIsolatedControllerAddress,
  discoverClashSourceYaml,
  discoverMihomoBinary,
  reapStaleSidecar,
  sanitizeClashYamlForSidecar,
} from '../proxy/mihomo-sidecar.js'
import { ProxyManager } from '../proxy/manager.js'

test('sanitizeClashYamlForSidecar strips conflicting runtime keys, preserves proxies/anchors/hosts, and isolates proxy-providers', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-yaml-'))
  try {
    const srcDir = join(root, 'clash-src')
    const isoDir = join(root, 'isolated')
    mkdirSync(join(srcDir, 'providers'), { recursive: true })
    writeFileSync(join(srcDir, 'providers', 'airport.yaml'), 'proxies:\n  - { name: P1, type: ss, server: 1.2.3.4, port: 443 }\n', 'utf8')

    const sampleYaml = [
      'mode: direct',
      'mixed-port: 7897',
      'port: 7890',
      'socks-port: 7891',
      'allow-lan: true',
      'external-controller: 127.0.0.1:9097',
      'external-controller-pipe: \\\\.\\pipe\\verge-mihomo',
      'secret: topsecret',
      'tun:',
      '  enable: true',
      '  stack: system',
      'dns:',
      '  enable: true',
      '  enhanced-mode: fake-ip',
      'listeners:',
      '  - name: old-in',
      '    type: mixed',
      '    port: 9999',
      'profile:',
      '  store-selected: true',
      'p: &common_provider',
      '  type: http',
      '  interval: 300',
      'hosts:',
      '  my-node.internal: 10.0.0.5',
      'proxy-providers:',
      '  AirportSub:',
      '    <<: *common_provider',
      '    url: https://example.com/sub',
      '    path: ./providers/airport.yaml',
      '    interval: 600',
      'proxies:',
      '  - name: Node-US',
      '    type: vless',
      '    server: 1.1.1.1',
      '    port: 443',
      'proxy-groups:',
      '  - name: PROXY',
      '    type: select',
      '    proxies:',
      '      - Node-US',
      'rules:',
      '  - GEOIP,CN,DIRECT',
      '  - MATCH,PROXY',
    ].join('\n')

    const res = sanitizeClashYamlForSidecar(sampleYaml, {
      mixedPort: 18999,
      sourceDir: srcDir,
      isolatedDir: isoDir,
    })

    assert.equal(res.hasProxiesOrProviders, true)
    assert.match(res.yaml, /^mode: global$/m)
    assert.match(res.yaml, /^mixed-port: 18999$/m)
    assert.match(res.yaml, /^bind-address: 127\.0\.0\.1$/m)
    assert.match(res.yaml, /^allow-lan: false$/m)
    assert.match(res.yaml, /enable: false/)
    // Conflicting keys stripped
    assert.ok(!/^mixed-port: 7897$/m.test(res.yaml))
    assert.ok(!/^external-controller: 127/m.test(res.yaml))
    assert.ok(!/^listeners:/m.test(res.yaml))
    assert.ok(!/^rules:/m.test(res.yaml))
    assert.ok(!/GEOIP,CN,DIRECT/.test(res.yaml))
    assert.ok(!/verge-mihomo/.test(res.yaml))
    // Preserved blocks
    assert.match(res.yaml, /^p: &common_provider/m)
    assert.match(res.yaml, /^hosts:/m)
    assert.match(res.yaml, /my-node\.internal: 10\.0\.0\.5/)
    assert.match(res.yaml, /name: Node-US/)
    assert.match(res.yaml, /^proxy-groups:/m)
    // Provider file copied into isolatedDir/providers to prevent write lock conflict with main Clash
    assert.equal(res.copiedProviders.length, 1)
    assert.equal(existsSync(res.copiedProviders[0].dest), true)
    assert.ok(readFileSync(res.copiedProviders[0].dest, 'utf8').includes('P1'))
    assert.ok(!res.yaml.includes('./providers/airport.yaml'))
    assert.match(res.yaml, /interval: 0/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reapStaleSidecar only kills orphan PID whose command line matches our isolatedDir marker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-reap-'))
  try {
    const isoDir = join(root, 'mihomo-sidecar')
    mkdirSync(isoDir, { recursive: true })
    const pidFile = join(isoDir, 'sidecar.pid.json')

    // Case 1: PID reused by unrelated process (e.g. main Clash Verge) -> MUST NOT kill
    writeFileSync(pidFile, JSON.stringify({ pid: 4242, isolatedDir: isoDir }), 'utf8')
    const killed1 = []
    const r1 = await reapStaleSidecar({
      pidFile,
      isolatedDir: isoDir,
      inspectCmdlineFn: async () => 'C:\\Program Files\\Clash Verge\\verge-mihomo.exe -d C:\\AppData\\clash-verge',
      killFn: (pid) => killed1.push(pid),
    })
    assert.equal(r1.killed, false)
    assert.deepEqual(killed1, [])
    assert.equal(existsSync(pidFile), false)

    // Case 2: PID belongs to our isolated sidecar -> MUST kill cleanly
    writeFileSync(pidFile, JSON.stringify({ pid: 5252, isolatedDir: isoDir }), 'utf8')
    const killed2 = []
    const r2 = await reapStaleSidecar({
      pidFile,
      isolatedDir: isoDir,
      inspectCmdlineFn: async () => `verge-mihomo.exe -d "${isoDir}" -f "${join(isoDir, 'runtime.yaml')}"`,
      killFn: (pid) => killed2.push(pid),
    })
    assert.equal(r2.killed, true)
    assert.deepEqual(killed2, [5252])
    assert.equal(existsSync(pidFile), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('discoverMihomoBinary, discoverClashSourceYaml, and buildIsolatedControllerAddress resolve platform targets cleanly', () => {
  const winBin = discoverMihomoBinary({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', PATH: '' },
    existsFn: (p) => p.endsWith('verge-mihomo.exe'),
  })
  assert.ok(winBin.endsWith('verge-mihomo.exe'))

  const winCtl = buildIsolatedControllerAddress({ isolatedDir: 'C:\\tmp\\iso', pid: 100, platform: 'win32', rand: 'abc123' })
  assert.equal(winCtl.transport, 'pipe')
  assert.equal(winCtl.flag, '-ext-ctl-pipe')
  assert.equal(winCtl.target, '\\\\.\\pipe\\dsh-agy-mihomo-100-abc123')

  const unixCtl = buildIsolatedControllerAddress({ isolatedDir: '/tmp/iso', pid: 100, platform: 'darwin', rand: 'abc123' })
  assert.equal(unixCtl.flag, '-ext-ctl-unix')
  assert.ok(unixCtl.target.endsWith('ctl-100-abc123.sock'))

  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-src-'))
  try {
    const f = join(root, 'custom.yaml')
    writeFileSync(f, 'proxies:\n  - name: N1\n', 'utf8')
    assert.equal(discoverClashSourceYaml({ configured: f }), f)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('IsolatedMihomoSidecar fails gracefully when -t preflight fails without spawning orphan child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-fail-'))
  try {
    const srcYaml = join(root, 'clash-verge.yaml')
    writeFileSync(srcYaml, 'proxies:\n  - name: NodeA\n    type: vless\n', 'utf8')
    let spawned = false
    const sidecar = new IsolatedMihomoSidecar({
      isolatedDir: join(root, 'iso'),
      deps: {
        discoverMihomoBinary: () => '/fake/mihomo',
        discoverClashSourceYaml: () => srcYaml,
        pickFreePort: async () => 18123,
        validateConfigFn: async () => ({ ok: false, error: 'invalid yaml syntax' }),
        spawnFn: () => { spawned = true; throw new Error('should not spawn') },
        reapStaleFn: async () => ({ killed: false }),
      },
    })
    const res = await sidecar.ensureStarted()
    assert.equal(res.ok, false)
    assert.match(res.error, /invalid yaml syntax/)
    assert.equal(spawned, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ProxyManager orchestrates all 4 modes, stops sidecar when leaving clash_isolated, and falls back cleanly on sidecar failure', async () => {
  let sidecarStopped = 0
  let sidecarStarted = 0
  let sidecarShouldFail = false
  let currentCfg = { mode: 'clash_isolated', customUrl: '', isolated: { node: 'Node-JP', nodePriority: ['Node-JP'], disabledNodes: ['DIRECT'] } }

  const fakeSidecar = {
    running: false,
    port: 0,
    activeNode: null,
    async ensureStarted({ preferredNode } = {}) {
      sidecarStarted += 1
      if (sidecarShouldFail) return { ok: false, error: '未找到本机 mihomo 内核' }
      this.running = true
      this.port = 18444
      this.activeNode = preferredNode || 'Node-JP'
      return { ok: true, port: this.port, activeNode: this.activeNode }
    },
    async stop() {
      if (this.running) sidecarStopped += 1
      this.running = false
      this.port = 0
    },
    getStatus() {
      return { running: this.running, port: this.port, activeNode: this.activeNode, version: 'v1.19.35', error: '' }
    },
    getController() { return this.running ? { available: true, transport: 'pipe', target: '\\.\\pipe\\fake' } : null },
  }

  const manager = new ProxyManager({
    getProxyConfig: () => currentCfg,
    getDoctorConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'] } }),
    deps: {
      sidecar: fakeSidecar,
      getClashState: async () => ({ available: true, mixedPort: 7897, activeNode: 'Main-HK', mode: 'rule', tunEnabled: false }),
      readSystemProxy: async () => '',
    },
  })

  try {
    const gwUrl = await manager.getGatewayUrl()
    assert.match(gwUrl, /^http:\/\/dsh:[a-f0-9]+@127\.0\.0\.1:\d+$/)

    // 1. clash_isolated resolves to sidecar port
    const up1 = await manager.resolveUpstream()
    assert.equal(up1.mode, 'http')
    assert.equal(up1.upstreamUrl, 'http://127.0.0.1:18444')
    assert.equal(sidecarStarted, 1)

    // 2. Switch to direct -> sidecar stops immediately
    currentCfg = { ...currentCfg, mode: 'direct' }
    await manager.applyConfig(currentCfg)
    assert.equal(sidecarStopped, 1)
    const up2 = await manager.resolveUpstream()
    assert.equal(up2.mode, 'direct')

    // 3. Switch to custom SOCKS5
    currentCfg = { ...currentCfg, mode: 'custom', customUrl: 'socks5://127.0.0.1:10808' }
    await manager.applyConfig(currentCfg)
    const up3 = await manager.resolveUpstream()
    assert.equal(up3.mode, 'socks5')
    assert.equal(up3.upstreamUrl, 'socks5://127.0.0.1:10808')

    // 4. Switch back to clash_isolated when sidecar fails -> graceful fallback to clash_shared 7897!
    sidecarShouldFail = true
    currentCfg = { ...currentCfg, mode: 'clash_isolated' }
    await manager.applyConfig(currentCfg)
    const up4 = await manager.resolveUpstream()
    assert.equal(up4.mode, 'http')
    assert.equal(up4.upstreamUrl, 'http://127.0.0.1:7897')
    assert.equal(up4.fallbackUsed, true)
  } finally {
    await manager.close()
  }
})
