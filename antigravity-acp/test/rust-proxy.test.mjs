// Run with DSH_YULIA_ENGINE=rust and js. Set DSH_PROXY_BASELINE to a frozen
// checkout root to also compare with that version's unmodified sidecar.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { native } from '../native.js'
import * as current from '../proxy/mihomo-sidecar.js'

const plugin = 'antigravity-acp'
const acp = plugin === 'antigravity-acp'
const { mihomoRequest, getClashState } = await import(acp ? '../doctor/clash.js' : '../proxy/clash.js')
const oldMain = process.env.DSH_PROXY_BASELINE
  ? await import(pathToFileURL(join(process.env.DSH_PROXY_BASELINE, plugin, acp ? 'doctor/clash.js' : 'proxy/clash.js')))
  : null
const baseline = process.env.DSH_PROXY_BASELINE
  ? await import(pathToFileURL(join(process.env.DSH_PROXY_BASELINE, plugin, 'proxy/mihomo-sidecar.js')))
  : null
const options = {
  mixedPort: 16421,
  isolatedDir: 'fake/isolated',
  sourceDir: 'fake/source',
  existsFn: () => true, copyFileFn() {}, mkdirFn() {},
}
const asBytes = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))
const selector = 'DSH-GPT-Providers'

function sidecar(lib = current) {
  return Object.assign(new lib.IsolatedMihomoSidecar({ isolatedDir: 'mock' }), {
    port: 16421, child: { exitCode: null }, controller: { available: true, transport: 'mock' },
    activeNode: 'last', providerGroup: acp ? null : selector,
  })
}

async function collect(proxies, providers, { lib = current, jsonOnly = false, selection, status = 200 } = {}) {
  const instance = sidecar(lib)
  const requests = []
  const state = await instance.getClashState({ selection, reqFn: async (_, path, opts) => {
    requests.push(path)
    const raw = path === '/proxies' ? asBytes(proxies) : asBytes(providers ?? { providers: {} })
    if (!jsonOnly && opts.rawResponse) return { status, raw }
    const text = raw.toString('utf8')
    let json
    try { json = JSON.parse(text) } catch {}
    return { status, text, json }
  } })
  return { state, requests, providers: instance.nodeProviders }
}

async function compare(proxies, providers, extra) {
  const actual = await collect(proxies, providers, extra)
  const expected = await collect(proxies, providers, { ...extra, lib: baseline || current, jsonOnly: true })
  assert.deepEqual(actual, expected)
  return actual
}

test('the requested raw bindings are present when running with Rust', () => {
  if (process.env.DSH_YULIA_ENGINE === 'rust') {
    for (const fn of ['prepareProxyYaml', 'prepareProxyText', 'proxyYamlHasNodes', 'proxySnapshot', 'proxyCatalog']) {
      assert.equal(typeof native?.[fn], 'function')
    }
  }
})

test('block and flow providers, collisions, isolated runtime settings and mixed line endings', () => {
  const cases = [
    '\uFEFF---\r\nport: 1234\r\n"external-controller": nope\r\nrules:\r\n  - MATCH,REJECT\r\nproxies:\r\n  - {name: 节点, port: 99}\r\n...\r\n',
    'proxy-groups:\n # Existing\n    - {name: DSH-GPT-Providers--, type: select}\nproxy-providers:\n  source:\n    path: ./a.yaml\n    interval: 3\n    health-check:\n      interval: 5\n',
    'proxy-providers: {source: {path: "cache,a.yaml", interval: 7}}\nproxy-groups: [] # removed? []\n',
    'proxy-providers:\n  local: { path: ./one.yaml, interval: 8 }\nproxies: []\nproxy-providers:\n  other: { path: ./two.yaml }\n',
    'proxy-groups: # list [ ]\n- name: A\nproxy-providers:\n  p: { type: file, path: ./p.yaml }\n',
    'proxy-providers:\n  p: { type: file, path: ./p.yaml }\n"proxy-groups": [ { name: 🌿 } ]\n',
    'port: 1234\n"external-controller": host\nsecret: never-copy\nrules:\n  - old',
    'proxies:\n  - name: 日本\n    port: 1234\nrule-providers:\n  port: 9999\nsub-rules:\n  - test\r',
    'proxy-providers: {}\n---\n...',
    '\n', '', 'proxies: []\r', 'proxies:\n  - name: \ud800',
  ]
  for (const source of cases) {
    const value = current.sanitizeClashYamlForSidecar(source, options)
    assert.equal(typeof value.yaml, 'string')
    assert.match(value.yaml, /\nmixed-port: 16421\nallow-lan: false\nbind-address: 127\.0\.0\.1\n/)
    assert.doesNotMatch(value.yaml, /^(?:rules|secret|port|sub-rules):/m)
    if (source.isWellFormed()) {
      assert.deepEqual(current.sanitizeClashYamlForSidecar(Buffer.from(source), options), value)
    }
    if (baseline) assert.deepEqual(value, baseline.sanitizeClashYamlForSidecar(source, options))
  }
  const file = Buffer.from([112, 114, 111, 120, 105, 101, 115, 58, 32, 255])
  assert.deepEqual(current.sanitizeClashYamlForSidecar(file, options),
    current.sanitizeClashYamlForSidecar(file.toString('utf8'), options))
  if (!acp) {
    assert.equal(current.sanitizeClashYamlForSidecar(cases[1], options).providerGroup, selector + '---')
    assert.throws(() => current.sanitizeClashYamlForSidecar(cases[1], { ...options, existsFn: () => false }), /缓存/)
  }
})

test('empty declarations and later nested fields do not count as available nodes', { skip: !acp }, () => {
  for (const [source, expected] of [
    ['proxies: [] # empty\nproxy-providers: {}\n', false],
    ['proxies:\n # empty\nhosts:\n  something: value\n', false],
    ['"PROXIES": # comment\n- { name: C }', true],
    ['proxy-providers: ~\nproxies: null', false],
    ['proxy-providers:\n  subscription:\n    type: file', true],
  ]) {
    assert.equal(current.yamlHasProxiesOrProviders(source), expected)
    assert.equal(current.yamlHasProxiesOrProviders(Buffer.from(source)), expected)
  }
})

test('controller extraction preserves distinct GPT and ACP selection and deduplication policies', async () => {
  const proxies = {
    GLOBAL: { now: 'A', all: ['DIRECT', 'B', 'A', 'Missing', 'B', 'Auto', 'REJECT', 'Pass', 'Unknown'] },
    DIRECT: { type: 'Direct' }, REJECT: { type: 'Reject' }, Pass: { type: 'PassRule' },
    Auto: { type: 'URLTest', all: ['B'] }, Unknown: { type: 'Unknown' },
    B: { type: 'Vmess', history: [{ delay: 9 }, { delay: 41 }] }, A: { type: 'Http', alive: true },
  }
  const { state } = await compare({ proxies })
  assert.equal(state.nodes[0].delay, 41)
  assert.equal(state.activeNode, 'A')
  assert.deepEqual(state.groups[0].all, acp
    ? ['B', 'A', 'Missing', 'B', 'Unknown', 'DIRECT']
    : ['B', 'A', 'DIRECT', 'Missing', 'Unknown'])
  if (native) {
    const selection = { preferredNode: 'DIRECT', nodePriority: ['B', 'A'], disabledNodes: ['B'] }
    const selected = await collect({ proxies }, null, { selection })
    assert.equal(selected.state.chosen, acp ? 'DIRECT' : 'A')
    const blocked = [...proxies.GLOBAL.all]
    const none = await collect({ proxies }, null, { selection: { ...selection, disabledNodes: blocked } })
    assert.equal(none.state.chosen, null)
  }
})

test('provider members follow JS provider order and only recognized members can be active', { skip: acp }, async () => {
  const proxies = {
    GLOBAL: { now: selector, all: [selector, 'A'] },
    [selector]: { now: 'B', type: 'Selector', all: ['A', 'B', 'C', 'B'] },
    A: { type: 'Socks5' },
  }
  const providers = '{"providers":{"z":{"proxies":[{"name":"B","type":"Vmess"}]},"2":{"proxies":[{"name":"B","type":"Http","history":[{"delay":22}]}]},"1":{"vehicleType":"Compatible","proxies":[{"name":"B","type":"Direct"}]}}}'
  const result = await compare({ proxies }, providers)
  assert.deepEqual(result.requests, ['/proxies', '/providers/proxies'])
  assert.equal(result.providers.get('B'), '2')
  assert.equal(result.state.activeNode, 'B')
  assert.equal(result.state.nodes[1].delay, 22)
  proxies[selector].now = 'C'
  assert.equal((await compare({ proxies }, providers)).state.activeNode, null)
  const duplicate = '{"providers":{"p":{"proxies":[{"name":"C","type":"Http"}]},"p":{"proxies":[]}}}'
  assert.equal((await compare({ proxies }, duplicate)).state.activeNode, null)
  delete proxies[selector]
  assert.deepEqual((await compare({ proxies }, providers)).requests, ['/proxies'])
})

test('duplicate fields and invalid controller data reuse the original response without retries', async () => {
  for (const input of [
    '{"proxies":{"GLOBAL":{"all":["bad"],"all":["ok"]},"ok":{"type":"Http"}}}',
    '{"proxies":{"GLOBAL":{"all":["A"]},"A":{"type":"Http","type":"Reject"}}}',
    '{"proxies":{"GLOBAL":{"all":["A"]},"A":{"type":"Http"},"A":{"type":"Reject"}}}',
    '{"proxies":{"GLOBAL":{"all":[1,2,true]},"1":{"type":"Http","history":[{"delay":"3"}]}}}',
    '{"proxies":{"GLOBAL":{"all":["A"]},"A":{"name":"\\ud800","type":"Http"}}}',
    '{"proxies":{"GLOBAL":{"all":["A"]},"A":["A","Http",null,null,true,[]]}}',
    '{"proxies":{"GLOBAL":{"all":["A"]},"A":{"type":"Http","history":[[5]]}}}',
  ]) {
    const result = await compare(input)
    assert.deepEqual(result.requests, ['/proxies'])
  }
  for (const input of [
    '[{"GLOBAL":{"all":["A"]},"A":{"type":"Http"}}]',
    '{"proxies":null}', '{"proxies":{}}', '{"proxies":{"GLOBAL":{"now":"A"}}}',
    '{}', '{', 'null', '[]', 'not JSON',
  ]) {
    const { state, requests } = await collect(input)
    assert.equal(state.available, false)
    assert.deepEqual(state.nodes, [])
    assert.deepEqual(requests, ['/proxies'])
  }
  const failed = await compare('{}', null, { status: 503 })
  assert.equal(failed.state.available, false)
})

test('real loopback HTTP parsing handles split UTF-8, legacy JSON, raw bytes and interrupted bodies', { timeout: 5000 }, async t => {
  const item = '🌿 节点'
  const raw = asBytes({ proxies: { GLOBAL: { now: item, all: [item] }, [item]: { type: 'Http' } } })
  const split = raw.indexOf(Buffer.from(item)) + 1
  const server = createServer((req, res) => {
    if (req.url === '/truncated') {
      res.writeHead(200, { 'content-length': raw.length + 100 })
      res.write(raw)
      setImmediate(() => res.destroy())
      return
    }
    res.write(raw.subarray(0, split))
    setImmediate(() => res.end(raw.subarray(split)))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const controller = { available: true, transport: 'http', hostname: '127.0.0.1', port: server.address().port }
  const instance = sidecar()
  instance.controller = controller
  const result = await instance.getClashState()
  assert.equal(result.available, true)
  assert.equal(result.activeNode, item)
  assert.deepEqual((await mihomoRequest(controller, '/proxies', { rawResponse: true })).raw, raw)
  assert.deepEqual((await mihomoRequest(controller, '/proxies')).json, JSON.parse(raw))
  await assert.rejects(mihomoRequest(controller, '/truncated', { timeoutMs: 1500, rawResponse: true }))
})

test('deterministic differential fixtures for section boundaries and unusual node names', async () => {
  let seed = 0x9e3779b9
  function pick(items) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return items[seed % items.length]
  }
  const lines = [
    'proxy-providers:', 'proxy-providers: {}', '  sub: { type: http, interval: 70, path: cache }',
    '  interval: 12', '  # comment', 'proxy-groups: # list', 'proxy-groups: []',
    '    - { name: Test }', '- { name: A }', 'proxies:', 'proxies: []',
    '  - name: A', '    port: 8', 'hosts:', 'rules:', '  - GEOIP,CN,X',
    '---', '...', '  ...  ', ' # DSH-GPT-Providers--', 'external-controller: private',
    'TuN:', '  enable: true', '"port": 90', "'tls': true", 'x.key: {}',
    'interface-name: iface', 'socks-port: 123', 'authentication: []', 'secret: x', '',
    '🍀:', '\u3000# c', 'rule-providers:', 'profile:', "'custom settings': 1",
    'proxy-groups:\t[ ]', 'allow-lan\u00a0: false', '\t- { name: 香港 }',
  ]
  const names = ['A', 'B', '🌐', '✦ 北 京', 'node:"escaped"', 'a\\b', '__proto__', 'constructor', '1', 'DIRECT']
  const types = ['Http', 'Direct', 'Reject', 'Unknown', 'Vmess', 'Selector', 'PassRule', 'URLTest', 'Socks5']
  for (let round = 0; round < 100; round++) {
    const input = Array.from({ length: 28 }, () => pick(lines)).join(pick(['\n', '\r\n']))
    const result = current.sanitizeClashYamlForSidecar(input, options)
    assert.deepEqual(current.sanitizeClashYamlForSidecar(Buffer.from(input), options), result)
    if (baseline) {
      assert.deepEqual(result, baseline.sanitizeClashYamlForSidecar(input, options))
      if (acp) assert.equal(current.yamlHasProxiesOrProviders(Buffer.from(input)), baseline.yamlHasProxiesOrProviders(input))
    }
    const proxies = Object.fromEntries(names.map(name => [name, {
      name, type: pick(types), alive: pick([true, false]), history: pick([[], [{ delay: round }], [null], [{ delay: 1.5 }]]),
    }]))
    proxies.GLOBAL = { all: Array.from({ length: 21 }, () => pick(names)), now: pick(names) }
    await compare({ proxies })
  }
})

test('main controller keeps route decisions, group order and public JSON responses', { timeout: 6000 }, async t => {
  const table = {
    GLOBAL: { name: 'GLOBAL', now: 'PROXY', type: 'Selector', all: ['PROXY', 'DIRECT'] },
    PROXY: { name: 'PROXY', now: '香港', type: 'Selector', all: ['香港', 'DIRECT', 'constructor', '__proto__', 'Unknown'] },
    Other: { name: 'Other', now: 'DIRECT', type: 'Fallback', all: ['DIRECT'] },
    DIRECT: { name: 'DIRECT', type: 'Direct' },
    香港: { type: 'Vmess', alive: true, history: [{ delay: 7 }, { delay: 26 }], unused: 'kept on legacy requests' },
    constructor: { type: 'Http', alive: true },
    ['__proto__']: { type: 'Http', alive: false },
    Unknown: { type: 'Unknown' },
  }
  let bytes = asBytes({ proxies: table })
  let mode = 'rule'
  const server = createServer((req, res) => {
    if (req.url === '/proxies') res.end(bytes)
    else if (req.url === '/configs') res.end(JSON.stringify({ mode, 'mixed-port': 5432 }))
    else if (req.url === '/providers/proxies') res.end('{"providers":{"local":{"proxies":[{"name":"Paid","type":"Http"}]}}}')
    else { res.writeHead(404); res.end() }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const controller = { available: true, transport: 'http', hostname: '127.0.0.1', port: server.address().port }
  assert.deepEqual((await mihomoRequest(controller, '/proxies')).json, { proxies: table })
  if (native) {
    const catalog = native.proxyCatalog(bytes)
    assert.ok(catalog && !catalog.includes('unused'))
    assert.deepEqual(JSON.parse(catalog).keys, Object.keys(table))
  }
  const read = async () => {
    const actual = await getClashState({ group: 'PROXY' }, { controller })
    if (oldMain) assert.deepEqual(actual, await oldMain.getClashState({ group: 'PROXY' }, { controller }))
    return actual
  }
  const initial = await read()
  assert.equal(initial.available, true)
  assert.equal(initial.nodes[0].delay, 26)
  assert.equal(initial.activeNode, '香港')
  for (mode of ['global', 'rule', 'direct']) {
    for (const target of ['DIRECT', 'PROXY', '香港', 'Paid', 'constructor', '__proto__', 'Unknown', 'missing']) {
      table.PROXY.now = target
      bytes = asBytes({ proxies: table })
      const result = await read()
      if (!acp && (mode === 'direct' || ['DIRECT', 'PROXY', 'Unknown', 'missing'].includes(target))) {
        assert.equal(result.fallbackAllowed, false)
      }
    }
  }
  mode = 'rule'
  bytes = asBytes('{"proxies":{"A":{"name":"A","type":"Selector","all":["A"]},"A":{"name":"A","type":"Direct"}}}')
  assert.deepEqual((await read()).groups, [])
  bytes = asBytes('{"proxies":{"GLOBAL":{"name":"GLOBAL","all":["A"]},"A":{"type":"Http","type":"Direct"}}}')
  assert.equal((await read()).nodes[0].type, 'Direct')
  for (const invalid of ['{}', 'bad', '{"proxies":[]}']) {
    bytes = asBytes(invalid)
    const failed = await getClashState({}, { controller })
    assert.equal(failed.available, false)
  }
})

test('an old response cannot replace the node after a controller restart', async () => {
  const instance = sidecar()
  const stale = { proxies: { GLOBAL: { all: ['old'], now: 'old' }, old: { type: 'Http' } } }
  const result = await instance.getClashState({ reqFn: async (_, path, opts) => {
    assert.equal(path, '/proxies')
    instance.controller = { available: true, transport: 'replacement' }
    instance.activeNode = 'new'
    return opts.rawResponse ? { status: 200, raw: asBytes(stale) } : { status: 200, json: stale }
  } })
  assert.equal(result.available, false)
  assert.equal(instance.activeNode, 'new')
})

test('controller rejects oversized, reset and trickling replies and recovers on the next call', { timeout: 6000 }, async t => {
  const server = createServer((req, res) => {
    if (req.url === '/huge') {
      res.writeHead(200, { 'content-length': 64 * 1024 * 1024 + 1 })
      res.flushHeaders()
    } else if (req.url === '/chunked') {
      res.write('12345678')
      setImmediate(() => res.end('9'))
    } else if (req.url === '/reset') {
      res.destroy()
    } else if (req.url === '/drip') {
      const timer = setInterval(() => res.write(' '), 5)
      res.once('close', () => clearInterval(timer))
    } else {
      res.end('{"ok":1}')
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const controller = { available: true, transport: 'http', hostname: '127.0.0.1', port: server.address().port }
  for (const rawResponse of [false, true]) {
    const get = (path, opts) => mihomoRequest(controller, path, { rawResponse, timeoutMs: 500, ...opts })
    await assert.rejects(get('/huge'), /大小限制/)
    await assert.rejects(get('/chunked', { maxResponseBytes: 8 }), /大小限制/)
    await assert.rejects(get('/reset'))
    await assert.rejects(get('/drip', { timeoutMs: 70 }), /超时/)
    const aborted = new AbortController()
    const pending = get('/drip', { signal: aborted.signal })
    aborted.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    const reply = await get('/ok', { maxResponseBytes: 8 })
    assert.equal(reply.status, 200)
    assert.deepEqual(rawResponse ? JSON.parse(reply.raw) : reply.json, { ok: 1 })
  }
})

test('switch failures leave the previous node in place and a later switch can still succeed', async () => {
  const instance = sidecar()
  instance.providerGroup = null
  instance.activeNode = 'old'
  let selected = 'old', mode = 'reject'
  const changes = []
  const reqFn = async (_, path, opts) => {
    if (path === '/proxies') {
      const json = mode === 'missing' ? {} : { proxies: {
        GLOBAL: { all: ['old', 'new'], now: selected },
        old: { type: 'Http' }, new: { type: 'Vmess' },
      } }
      return opts.rawResponse ? { status: 200, raw: asBytes(json) } : { status: 200, json }
    }
    assert.equal(path, '/proxies/GLOBAL')
    assert.equal(opts.method, 'PUT')
    changes.push(opts.body.name)
    if (mode === 'reject') return { status: 503 }
    if (mode === 'reset') throw Error('connection reset')
    if (mode === 'accept') selected = opts.body.name
    return { status: 204 }
  }
  for (mode of ['reject', 'reset', ...(!acp ? ['no-change'] : [])]) {
    assert.equal((await instance.selectNode('new', { reqFn })).ok, false)
    assert.equal(instance.activeNode, 'old')
  }
  mode = 'accept'
  assert.equal((await instance.selectNode('new', { reqFn })).ok, true)
  assert.equal(instance.activeNode, 'new')
  if (!acp) {
    mode = 'missing'
    const count = changes.length
    assert.equal((await instance.selectNode('old', { reqFn })).ok, false)
    assert.equal(changes.length, count)
    assert.equal(instance.activeNode, 'new')
  }
})

test('a stale switch acknowledgement cannot overwrite the replacement controller', async () => {
  const instance = sidecar()
  const changes = []
  const state = { nodes: [{ name: 'old', isSpecial: false, provider: acp ? undefined : 'Sub' }] }
  const reply = await instance.selectNode('old', { state, reqFn: async (_, path) => {
    changes.push(path)
    instance.controller = { available: true, transport: 'replacement' }
    instance.activeNode = 'new'
    return { status: 204 }
  } })
  assert.equal(reply.ok, false)
  assert.deepEqual(changes, ['/proxies/' + (acp ? 'GLOBAL' : selector)])
  assert.equal(instance.activeNode, 'new')
})
