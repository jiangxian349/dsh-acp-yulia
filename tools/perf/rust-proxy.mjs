// Run from the repository root after building the native addon.
// node --expose-gc tools/perf/rust-proxy.mjs <baseline-root> [samples] [output]
// Everything here is local. Both engines operate on identical bytes. No real
// controller, sidecar, shell command, device, or user file is used. The only
// HTTP server is an ephemeral loopback fixture for main-controller timings.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const plugin = 'antigravity-acp'
const acp = plugin === 'antigravity-acp'
const root = fileURLToPath(new URL('../../', import.meta.url))
const baseline = resolve(process.argv[2] || join(root, '../../..'))
const samples = Number(process.argv[3] ?? 21)
assert.ok(Number.isInteger(samples) && samples > 0)
assert.notEqual(resolve(root), baseline)
const output = join(root, 'dist', process.argv[4] || 'rust-proxy.json')
assert.ok(resolve(output).startsWith(resolve(root, 'dist') + (process.platform === 'win32' ? '\\' : '/')))
process.env.DSH_YULIA_ENGINE = 'rust'
const source = path => import(pathToFileURL(join(path, plugin, 'proxy/mihomo-sidecar.js')))
const [before, after] = await Promise.all([source(baseline), source(root)])
const mains = await Promise.all([baseline, root].map(path => import(pathToFileURL(join(path, plugin,
  acp ? 'doctor/clash.js' : 'proxy/clash.js')))))
const { native } = await import(pathToFileURL(join(root, plugin, 'native.js')))
assert.ok(native.prepareProxyYaml && native.proxySnapshot)
const result = {
  plugin, engine: native.engineId(), node: process.version, platform: process.platform,
  samples, gc: Boolean(global.gc), created: new Date().toISOString(), cases: [],
}
const quantile = (values, ratio) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * ratio) - 1]
const stats = values => ({ median: quantile(values, 0.5), p95: quantile(values, 0.95), values })
let sink = null
async function compare(metric, size, bytes, loops, run) {
  const a = await run[0](), b = await run[1]()
  assert.deepEqual(b, a, metric)
  const series = [[], []]
  const heap = [[], []]
  for (let j = 0; j < 3; j++) for (const op of run) await op()
  for (let j = 0; j < samples; j++) {
    for (const i of (j % 2 ? [1, 0] : [0, 1])) {
      sink = null
      global.gc?.()
      const startHeap = process.memoryUsage().heapUsed
      const begin = performance.now()
      for (let k = 0; k < loops; ++k) sink = await run[i]()
      series[i].push((performance.now() - begin) / loops)
      heap[i].push((process.memoryUsage().heapUsed - startHeap) / loops)
    }
  }
  assert.ok(sink)
  const js = stats(series[0]), rust = stats(series[1])
  const changePct = (rust.median / js.median - 1) * 100
  const wins = series[0].filter((value, i) => series[1][i] < value).length
  result.cases.push({ metric, size, bytes, loops, js, rust, changePct, wins,
    // V8 heap before forced collection. Not total process or native heap.
    v8HeapDeltaPerOp: { js: stats(heap[0]), rust: stats(heap[1]) },
  })
  console.log(metric, size, bytes, js.median.toFixed(3), rust.median.toFixed(3),
    changePct.toFixed(1) + '%', wins + '/' + samples)
}

function fixture(size, depth, provider = false) {
  const names = Array.from({ length: size }, (_, i) => '香港-' + i + ' 🌿')
  const history = Array.from({ length: depth }, (_, i) => ({ time: '2026-01-01T00:00:00.123+08:00', delay: 42 + i }))
  const group = 'DSH-GPT-Providers'
  const proxies = {
    GLOBAL: { name: 'GLOBAL', type: 'Selector', now: provider ? group : names[0], all: ['DIRECT', 'Auto', ...(provider ? [group] : names)] },
    Auto: { name: 'Auto', type: 'URLTest', now: names[0], all: names },
    DIRECT: { type: 'Direct', alive: true, history: [] },
  }
  const rows = names.map((name, i) => ({
    name, type: i % 2 ? 'Vmess' : 'Shadowsocks', alive: i % 5 !== 0, history,
    udp: true, xudp: false, tfo: false, mptcp: false, smux: false, extra: {},
    id: 'mock-' + i, interface: '', 'routing-mark': 0,
  }))
  if (provider) proxies[group] = { type: 'Selector', now: names[0], all: names }
  else for (const row of rows) proxies[row.name] = row
  const proxyBytes = Buffer.from(JSON.stringify({ proxies }))
  const providerBytes = provider ? Buffer.from(JSON.stringify({
    providers: { Sub: { vehicleType: 'File', proxies: rows } },
  })) : null
  const yaml = [
    'port: 9876', 'mode: rule', 'tun:', '  enable: true', 'proxies:',
    ...names.map(n => '  - {name: "' + n + '", type: http, server: 127.0.0.1, port: 12345}'),
    'proxy-groups:', '  - {name: Auto, type: select, proxies: ' + JSON.stringify(names) + '}',
    'rules:', ...Array.from({ length: size * 10 }, (_, i) => '  - DOMAIN-SUFFIX,host-' + i + '.invalid,Auto'), '',
  ].join('\r\n')
  return { names, proxyBytes, providerBytes, yaml, group, bytes: proxyBytes.length + (providerBytes?.length || 0) }
}

async function mainController(data, metric, size) {
  const raw = data.proxyBytes
  assert.ok(native.proxyCatalog(raw))
  const server = createServer((req, res) => {
    if (req.url === '/proxies') res.end(raw)
    else if (req.url === '/configs') res.end('{"mode":"rule","mixed-port":12345}')
    else { res.writeHead(404); res.end() }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const controller = { transport: 'http', available: true, hostname: '127.0.0.1', port: server.address().port }
  try {
    const ops = mains.map(lib => () => lib.getClashState({ group: 'Auto' }, { controller }))
    for (const op of ops) assert.equal((await op()).nodes.length, size)
    await compare(metric, size, raw.length, 1, ops)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

function createMock(lib, data, folder) {
  const { names, proxyBytes, providerBytes, group } = data
  mkdirSync(folder, { recursive: true })
  const sidecar = new lib.IsolatedMihomoSidecar({ isolatedDir: folder, deps: {
    portReady: async () => true,
    validateConfigFn: async () => ({ ok: true }),
    mihomoRequest: async (_, path, options) => {
      if (path === '/configs?force=true') return { status: 204 }
      const raw = path === '/proxies' ? proxyBytes : path === '/providers/proxies' ? providerBytes : null
      if (!raw) throw new Error('Unexpected local route ' + path)
      if (options.rawResponse) return { status: 200, raw }
      const text = raw.toString('utf8')
      return { status: 200, text, json: JSON.parse(text) }
    },
  } })
  return Object.assign(sidecar, {
    controller: { transport: 'mock', available: true }, child: { exitCode: null }, port: 12345,
    activeNode: names[0], providerGroup: providerBytes ? group : null,
  })
}

mkdirSync(join(root, 'dist'), { recursive: true })
const scratch = mkdtempSync(join(root, 'dist', 'proxy-bench-'))
try {
  for (const size of [12, 600, 6000]) {
    const data = fixture(size, 10)
    const bytes = Buffer.byteLength(data.yaml)
    const libs = [before, after]
    const mocks = data => libs.map((lib, i) => createMock(lib, data, join(scratch, String(i))))
    const loops = size === 12 ? 50 : size === 600 ? 3 : 1
    const src = join(scratch, 'source.yaml')
    writeFileSync(src, data.yaml)
    await compare('sanitizeText', size, bytes, loops, libs.map(lib => () =>
      lib.sanitizeClashYamlForSidecar(data.yaml, { mixedPort: 12345 })))
    if (acp) await compare('hasNodesFromFile', size, bytes, loops, [
      () => before.yamlHasProxiesOrProviders(readFileSync(src, 'utf8')),
      () => after.yamlHasProxiesOrProviders(readFileSync(src)),
    ])
    for (const item of [fixture(size, 0), data, ...(!acp && size === 600 ? [fixture(size, 10, true)] : [])]) {
      if (!item.providerBytes) await mainController(item, item === data ? 'mainHttpDepth10' : 'mainHttpDepth0', size)
      const servers = mocks(item)
      const encoded = native.proxySnapshot(item.proxyBytes, acp, item.providerBytes ? item.group : null, item.providerBytes)
      assert.equal(JSON.parse(encoded).names.length, size + 1)
      assert.equal((await servers[1].getClashState()).available, true)
      await compare(item.providerBytes ? 'providerDepth10' : item === data ? 'stateDepth10' : 'stateDepth0',
        size, item.bytes, loops, servers.map(server => () => server.getClashState()))
    }
    const servers = mocks(data)
    const sync = servers.map(server => () => server.syncConfig({ force: true, clashConfigPath: src,
      nodePriority: [data.names[0]], disabledNodes: ['DIRECT', 'REJECT'] }))
    for (const op of sync) assert.equal((await op()).ok, true)
    assert.deepEqual(readFileSync(servers[0].runtimeYamlPath), readFileSync(servers[1].runtimeYamlPath))
    await compare('mockSync', size, bytes + (acp ? 1 : 2) * data.bytes, 1, sync)
  }
  writeFileSync(output, JSON.stringify(result, null, 2))
  console.log(output)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
