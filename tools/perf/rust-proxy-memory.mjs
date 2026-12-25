// node tools/perf/rust-proxy-memory.mjs <baseline-root> [pairs]
// Fresh child processes read prebuilt bytes, with no model or network access.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const plugin = 'antigravity-acp'
const root = fileURLToPath(new URL('../../', import.meta.url))
const size = 6000, depth = 10, passes = 24
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

async function worker(path, file, engine) {
  const { IsolatedMihomoSidecar } = await import(pathToFileURL(join(path, plugin, 'proxy/mihomo-sidecar.js')))
  const raw = readFileSync(file)
  let nativeReads = 0
  const server = new IsolatedMihomoSidecar({ isolatedDir: 'mock', deps: {
    mihomoRequest: async (_, route, options) => {
      assert.equal(route, '/proxies')
      if (options.rawResponse) {
        nativeReads++
        return { status: 200, raw }
      }
      const text = raw.toString('utf8')
      return { status: 200, text, json: JSON.parse(text) }
    },
  } })
  Object.assign(server, { port: 12345, controller: { available: true, transport: 'mock' }, child: { exitCode: null } })
  global.gc()
  global.gc()
  const initial = process.memoryUsage()
  const start = performance.now()
  let sampledRss = 0, sampledHeap = 0
  for (let n = 0; n < passes; n++) {
    const state = await server.getClashState()
    assert.equal(state.available, true)
    assert.equal(state.nodes.length, size)
    assert.equal(state.nodes[size - 1].delay, depth + 19)
    const usage = process.memoryUsage()
    sampledRss = Math.max(sampledRss, usage.rss)
    sampledHeap = Math.max(sampledHeap, usage.heapUsed)
  }
  const elapsedMs = performance.now() - start
  assert.equal(nativeReads, engine === 'rust' ? passes : 0)
  global.gc()
  global.gc()
  const final = process.memoryUsage()
  // Absolute process RSS includes V8, native code and the same input Buffer.
  console.log(JSON.stringify({
    elapsedMs, initialRss: initial.rss, initialHeap: initial.heapUsed, sampledRss, sampledHeap,
    maxRss: process.resourceUsage().maxRSS * 1024, finalRss: final.rss, finalHeap: final.heapUsed,
  }))
}

function fixture() {
  const all = Array.from({ length: size }, (_, i) => '日本-' + i + ' 🗻')
  const history = Array.from({ length: depth }, (_, i) => ({ time: '2026-01-01T12:34:56.999+08:00', delay: 20 + i }))
  const proxies = { GLOBAL: { name: 'GLOBAL', now: all[0], all } }
  for (const name of all) proxies[name] = { name, type: 'Shadowsocks', alive: true, history, udp: true }
  return Buffer.from(JSON.stringify({ proxies }))
}

function measure() {
  const baseline = resolve(process.argv[2] || join(root, '../../..'))
  const pairs = Number(process.argv[3] ?? 7)
  assert.ok(Number.isInteger(pairs) && pairs > 0)
  assert.notEqual(resolve(root), baseline)
  mkdirSync(join(root, 'dist'), { recursive: true })
  const scratch = mkdtempSync(join(root, 'dist', 'proxy-memory-'))
  const file = join(scratch, 'proxies.json')
  try {
    const raw = fixture()
    writeFileSync(file, raw)
    const observations = { js: [], rust: [] }
    for (let i = 0; i < pairs; i++) for (const engine of (i % 2 ? ['rust', 'js'] : ['js', 'rust'])) {
      const source = engine === 'rust' ? root : baseline
      const run = spawnSync(process.execPath, [
        '--expose-gc', fileURLToPath(import.meta.url), '--worker', source, file, engine,
      ], {
        windowsHide: true, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, DSH_YULIA_ENGINE: engine, NODE_DISABLE_COMPILE_CACHE: '1' },
      })
      assert.equal(run.status, 0, run.stderr || run.error?.message)
      observations[engine].push(JSON.parse(run.stdout))
    }
    const medians = {}
    for (const key of Object.keys(observations.js[0])) {
      const js = median(observations.js.map(obs => obs[key]))
      const rust = median(observations.rust.map(obs => obs[key]))
      medians[key] = { js, rust, changePct: js ? (rust / js - 1) * 100 : null }
    }
    const result = { plugin, node: process.version, size, depth, passes, pairs,
      bytes: raw.length, medians, observations, created: new Date().toISOString() }
    writeFileSync(join(root, 'dist', 'rust-proxy-memory.json'), JSON.stringify(result, null, 2))
    console.log(plugin, medians)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--worker') await worker(...process.argv.slice(3))
else measure()
