import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BridgeLog, logRoute } from '../diagnostics.js'
import { engine } from '../native.js'

const secret = 'PRIVATE-SENTINEL-7821'
const secrets = {
  email: secret + '@example.test', command: secret, url: 'https://user:' + secret + '@example.test',
  token: secret, account: secret, summary: secret, stderr: secret, args: secret, error: secret,
  path: secret, sessionId: secret, name: secret, text: secret, proxyUrl: secret,
}
const manager = {
  getStatus() { throw Error(secret) }, resolveUpstream() { throw Error(secret) },
  gateway: { getMetrics: () => ({ ...secrets, totalRequests: 13, failedRequests: 2, lastError: secret }) },
  sidecar: { getStatus: () => ({ ...secrets, running: true, activeNode: secret, version: secret }) },
  lastResolved: { activeNode: secret, ...secrets },
}
const session = { ...secrets, calls: new Map([[secret, secrets]]), openCalls: new Map([[secret, secrets]]) }

function fixture() {
  const events = new BridgeLog()
  const t = events.turn({ ...secrets, purpose: secret, messages: [secrets], tools: [secrets] })
  t.step('tool.results', { count: 1, ...secrets })
  t.finish('error', 'TRANSPORT')
  t.finish('closed')
  events.note(secret, secrets)
  events.note('settings.error', { ...secrets, code: secret, action: secret, elapsedMs: secret })
  const config = { ...secrets, proxy: { ...secrets, mode: 'clash_isolated' }, firstTimeout: 45000 }
  const report = { ...secrets, ok: false, at: Date.now(), actions: [secret], trigger: secret, rootCause: secret }
  return { ...secrets, events, history: [report], lastReport: { ...report, layers: { l1_infra: { status: secret } } },
    proxyManager: manager, getConfig: () => config, getProxyConfig: () => config.proxy,
    getStatus() { throw Error(secret) }, quarantined: new Map(), switchTimestamps: [],
    runtimes: [{ ...secrets, events, catalog: { list: () => [secrets] },
      conversations: new Map([[secret, session]]), link: { ...secrets, agentVersion: secret, alive: true } }] }
}

test('one-click logs contain bridge state and bounded metadata even with a pending tool', async () => {
  const source = fixture()
  const route = logRoute(source)
  assert.equal(route.path, '/api/agy-doctor/logs')
  assert.deepEqual(route.methods, ['POST'])
  const bad = await route.fetch(new Request('http://localhost' + route.path, { method: 'POST', body: secret }))
  assert.equal(bad.status, 415)
  const res = await route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify(secrets),
  }))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const text = await res.text()
  assert.ok(!text.includes(secret))
  const { ok, report } = JSON.parse(text)
  assert.equal(ok, true)
  assert.equal(report.schema, 1)
  assert.equal(report.plugin, 'dsh-acp-yulia')
  assert.equal(report.version, JSON.parse(readFileSync(new URL('../../package.json', import.meta.url))).version)
  assert.equal(report.engine, engine)
  assert.equal(report.network.requests, 13)
  assert.equal(report.network.failed, 2)
  assert.equal(report.network.nodeSelected, true)
  const bridge = report.bridge ?? report.bridges[0]
  assert.equal(bridge.pendingTools, 1)
  const events = bridge.events ?? report.events
  assert.deepEqual(events.map(e => e.event), ['turn.start', 'tool.results', 'turn.error', 'settings.error'])
  assert.equal(events[0].purpose, 'other')
  assert.equal(events[1].turn, events[0].turn)
  assert.equal(events[2].code, 'TRANSPORT')
  assert.equal(events[3].code, 'UNKNOWN')
  assert.equal(events[3].action, undefined)
  assert.equal(source.events.snapshot().events.length, 4)
})

test('broken proxy status cannot suppress event history or disclose an exception', async () => {
  const source = fixture()
  source.proxyManager = {
    gateway: { getMetrics() { throw Error(secret) } },
    sidecar: { getStatus() { throw Error(secret) } },
  }
  const route = logRoute(source)
  const response = await route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }))
  const log = await response.json()
  assert.equal(log.report.network.incomplete, true)
  assert.equal(log.report.events.length, 4)
  assert.equal(log.report.history.length, 1)
  assert.ok(!JSON.stringify(log).includes(secret))
})

test('the event history has a fixed bound, ordered snapshots and isolated instances', () => {
  const events = new BridgeLog()
  for (let i = 0; i < 10000; i++) events.note('tool.results', { count: i, ...secrets })
  const first = events.snapshot()
  assert.equal(first.events.length, 256)
  assert.equal(first.omitted, 9744)
  assert.equal(first.events[0].count, 9744)
  assert.equal(first.events.at(-1).count, 9999)
  assert.ok(!JSON.stringify(first).includes(secret))
  events.note('turn.start')
  first.events[1].count = -1
  assert.equal(events.snapshot().events[0].count, 9745)
  assert.equal(new BridgeLog().snapshot().events.length, 0)
})
