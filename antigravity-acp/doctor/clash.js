/**
 * Clash / Mihomo controller adapter and proxy reachability prober.
 *
 * Uses zero third-party dependencies:
 * - Windows Clash Verge IPC named pipe (\\.\pipe\verge-mihomo-*) via Node native fs + http
 * - Standard Mihomo / Clash HTTP external-controller fallback (or configured URL + secret)
 * - Direct HTTP CONNECT + TLS probes through the local proxy port against Google AI endpoints
 */
import { readdirSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'

export const GOOGLE_PROBE_URLS = {
  cloudcode: 'https://daily-cloudcode-pa.googleapis.com',
  oauth2: 'https://oauth2.googleapis.com',
}

const GOOGLE_HOST_PATTERN = /(?:^|\.)(?:googleapis\.com|google\.com|gstatic\.com|antigravity\.google)$/i
const SPECIAL_NON_PROXY_TYPES = new Set(['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass'])

/** Perform an HTTP request over either a Windows named pipe / Unix socket or TCP host:port. */
export function mihomoRequest(conn, reqPath, { method = 'GET', body = undefined, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {}
    let payload
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(payload)
    }
    if (conn.secret) headers.authorization = `Bearer ${conn.secret}`

    const options = conn.transport === 'pipe'
      ? { socketPath: conn.target, path: reqPath, method, headers }
      : { hostname: conn.hostname, port: conn.port, path: reqPath, method, headers }

    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }

    const req = http.request(options, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
        finish(null, { status: res.statusCode ?? 0, text, json })
      })
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`mihomo request timed out (${reqPath})`))
    })
    req.on('error', (err) => finish(err))
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function parseHttpController(urlString, secret = '') {
  try {
    const parsed = new URL(urlString.includes('://') ? urlString : `http://${urlString}`)
    return {
      transport: 'http',
      target: parsed.origin,
      hostname: parsed.hostname,
      port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
      secret,
    }
  } catch {
    return null
  }
}

/** Verify that a candidate Mihomo endpoint actually speaks the Mihomo /version API. */
async function verifyEndpoint(candidate, timeoutMs = 1500) {
  try {
    const res = await mihomoRequest(candidate, '/version', { timeoutMs })
    if (res.status === 200 && res.json && typeof res.json.version === 'string') {
      return { ...candidate, available: true, version: res.json.version, meta: Boolean(res.json.meta) }
    }
    if (res.status === 401) {
      return { ...candidate, available: false, error: 'Clash 控制器认证失败（secret 不匹配）' }
    }
  } catch { /* try next candidate */ }
  return null
}

/** Discover a reachable Clash / Mihomo controller (configured URL/pipe, Verge named pipe, or local HTTP). */
export async function discoverController(clashCfg = {}) {
  const secret = String(clashCfg.secret || process.env.DSH_AGY_CLASH_SECRET || '').trim()
  const configured = String(clashCfg.controllerUrl || process.env.DSH_AGY_CLASH_API || '').trim()

  if (configured) {
    const candidate = configured.startsWith('\\\\.\\pipe\\') || configured.startsWith('/')
      ? { transport: 'pipe', target: configured, secret }
      : parseHttpController(configured, secret)
    if (candidate) {
      const verified = await verifyEndpoint(candidate, 2000)
      if (verified) return verified
    }
    return { available: false, error: `无法连接配置的 Clash 控制器: ${configured}` }
  }

  // 1. Windows Clash Verge Mihomo IPC named pipes (fast native fs enumeration)
  if (process.platform === 'win32') {
    let pipeNames = []
    try {
      pipeNames = readdirSync('\\\\.\\pipe\\').filter((name) => /mihomo/i.test(name))
    } catch { pipeNames = [] }
    // Prefer verge-mihomo-production-* over any other mihomo pipe
    pipeNames.sort((a, b) => {
      const aScore = /^verge-mihomo/i.test(a) ? 0 : 1
      const bScore = /^verge-mihomo/i.test(b) ? 0 : 1
      return aScore - bScore || a.localeCompare(b)
    })
    for (const name of pipeNames) {
      const verified = await verifyEndpoint({ transport: 'pipe', target: `\\\\.\\pipe\\${name}`, secret }, 1500)
      if (verified) return verified
    }
  }

  // 2. Standard local HTTP external-controller fallback
  for (const fallbackUrl of ['http://127.0.0.1:9097', 'http://127.0.0.1:9090']) {
    const candidate = parseHttpController(fallbackUrl, secret)
    if (!candidate) continue
    const verified = await verifyEndpoint(candidate, 800)
    if (verified) return verified
  }

  return { available: false, error: '未检测到运行中的 Clash / Mihomo 控制器' }
}

/** Read Clash configs, proxy groups, active node, and node metadata. */
export async function getClashState(clashCfg = {}, { controller } = {}) {
  const conn = controller ?? await discoverController(clashCfg)
  if (!conn?.available) {
    return {
      available: false,
      error: conn?.error || 'Clash 不可用',
      groups: [],
      group: clashCfg.group || 'PROXY',
      activeNode: null,
      nodes: [],
      mixedPort: 0,
    }
  }

  try {
    const [cfgRes, proxiesRes] = await Promise.all([
      mihomoRequest(conn, '/configs', { timeoutMs: 3000 }),
      mihomoRequest(conn, '/proxies', { timeoutMs: 3000 }),
    ])
    const cfg = cfgRes.json ?? {}
    const proxiesMap = proxiesRes.json?.proxies ?? {}
    const mixedPort = Number(cfg['mixed-port'] || cfg.port || cfg['socks-port'] || 0) || 0
    const groups = Object.values(proxiesMap)
      .filter((entry) => entry && Array.isArray(entry.all) && entry.all.length > 0)
      .map((entry) => ({
        name: String(entry.name),
        type: String(entry.type || ''),
        now: entry.now ? String(entry.now) : null,
        all: entry.all.map(String),
      }))
      .sort((a, b) => {
        if (a.name === 'PROXY') return -1
        if (b.name === 'PROXY') return 1
        if (a.name === 'GLOBAL') return 1
        if (b.name === 'GLOBAL') return -1
        return a.name.localeCompare(b.name)
      })

    const desiredGroup = String(clashCfg.group || 'PROXY')
    const chosenGroup = groups.find((g) => g.name === desiredGroup)
      ?? groups.find((g) => g.type === 'Selector' && g.name !== 'GLOBAL')
      ?? groups[0]

    const nodes = (chosenGroup?.all ?? []).map((name) => {
      const info = proxiesMap[name] ?? {}
      const last = Array.isArray(info.history) && info.history.length > 0
        ? info.history[info.history.length - 1]
        : undefined
      const delay = typeof last?.delay === 'number' ? last.delay : 0
      return {
        name,
        type: String(info.type || 'Unknown'),
        alive: Boolean(info.alive),
        delay,
        isSpecial: SPECIAL_NON_PROXY_TYPES.has(String(info.type || '')) || name === 'DIRECT' || name === 'REJECT',
      }
    })

    return {
      available: true,
      controller: conn,
      transport: conn.transport,
      version: conn.version,
      mixedPort,
      mode: String(cfg.mode || ''),
      tunEnabled: Boolean(cfg.tun?.enable),
      groups,
      group: chosenGroup?.name ?? desiredGroup,
      groupType: chosenGroup?.type ?? '',
      activeNode: chosenGroup?.now ?? null,
      nodes,
    }
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message : String(error),
      groups: [],
      group: clashCfg.group || 'PROXY',
      activeNode: null,
      nodes: [],
      mixedPort: 0,
    }
  }
}

/** Test a single node via Mihomo /proxies/{name}/delay against one URL. */
async function mihomoDelayUrl(conn, nodeName, url, timeoutMs = 5000) {
  const path = `/proxies/${encodeURIComponent(nodeName)}/delay?timeout=${Math.max(1000, timeoutMs)}&url=${encodeURIComponent(url)}`
  const start = Date.now()
  try {
    const res = await mihomoRequest(conn, path, { timeoutMs: timeoutMs + 1500 })
    if (res.status === 200 && typeof res.json?.delay === 'number' && res.json.delay > 0) {
      return { ok: true, delayMs: res.json.delay }
    }
    return { ok: false, delayMs: 0, error: res.json?.message || `HTTP ${res.status}`, elapsedMs: Date.now() - start }
  } catch (error) {
    return { ok: false, delayMs: 0, error: error instanceof Error ? error.message : String(error), elapsedMs: Date.now() - start }
  }
}

/**
 * Test a Clash node against BOTH Google Antigravity endpoints (cloudcode + oauth2)
 * without changing the active global group selection.
 */
export async function testClashNode(conn, nodeName, { timeoutMs = 5000 } = {}) {
  const [cloudcode, oauth2] = await Promise.all([
    mihomoDelayUrl(conn, nodeName, GOOGLE_PROBE_URLS.cloudcode, timeoutMs),
    mihomoDelayUrl(conn, nodeName, GOOGLE_PROBE_URLS.oauth2, timeoutMs),
  ])
  const ok = cloudcode.ok && oauth2.ok
  const delayMs = ok
    ? Math.max(cloudcode.delayMs, oauth2.delayMs)
    : (cloudcode.ok ? cloudcode.delayMs : oauth2.ok ? oauth2.delayMs : 0)
  const errors = []
  if (!cloudcode.ok) errors.push(`cloudcode: ${cloudcode.error || 'timeout'}`)
  if (!oauth2.ok) errors.push(`oauth2: ${oauth2.error || 'timeout'}`)
  return {
    node: nodeName,
    ok,
    delayMs,
    cloudcode,
    oauth2,
    error: errors.length > 0 ? errors.join('; ') : undefined,
  }
}

/** Switch the active node in a Clash Selector group. */
export async function selectClashNode(conn, groupName, nodeName) {
  const res = await mihomoRequest(conn, `/proxies/${encodeURIComponent(groupName)}`, {
    method: 'PUT',
    body: { name: nodeName },
    timeoutMs: 3000,
  })
  if (res.status >= 200 && res.status < 300) {
    return { ok: true, group: groupName, node: nodeName }
  }
  return { ok: false, group: groupName, node: nodeName, error: res.json?.message || `HTTP ${res.status}` }
}

/**
 * Close stale Google/Antigravity connections in Mihomo after switching nodes so agy's
 * pooled HTTP/2 sockets reconnect immediately over the new healthy node.
 */
export async function closeGoogleConnections(conn, { oldNode = '' } = {}) {
  try {
    const res = await mihomoRequest(conn, '/connections', { timeoutMs: 3000 })
    const list = Array.isArray(res.json?.connections) ? res.json.connections : []
    const targets = list.filter((item) => {
      const host = String(item?.metadata?.host || '')
      return GOOGLE_HOST_PATTERN.test(host)
    })
    let closedCount = 0
    const closedHosts = new Set()
    await Promise.all(targets.map(async (item) => {
      try {
        const del = await mihomoRequest(conn, `/connections/${encodeURIComponent(item.id)}`, { method: 'DELETE', timeoutMs: 2000 })
        if (del.status >= 200 && del.status < 300) {
          closedCount += 1
          if (item?.metadata?.host) closedHosts.add(String(item.metadata.host))
        }
      } catch { /* already closed */ }
    }))
    return { ok: true, closedCount, closedHosts: [...closedHosts] }
  } catch (error) {
    return { ok: false, closedCount: 0, closedHosts: [], error: error instanceof Error ? error.message : String(error) }
  }
}

/** Verify that a local TCP port (such as Clash mixed-port) accepts connections. */
export function checkLocalPortListening(port, host = '127.0.0.1', timeoutMs = 1500) {
  if (!port || port <= 0) return Promise.resolve({ ok: false, error: '未配置代理端口' })
  return new Promise((resolve) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const socket = net.createConnection({ host, port })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      socket.destroy()
      done({ ok: true, host, port })
    })
    socket.once('timeout', () => {
      socket.destroy()
      done({ ok: false, host, port, error: `本地端口 ${host}:${port} 连接超时` })
    })
    socket.once('error', (err) => {
      socket.destroy()
      done({ ok: false, host, port, error: err.code || err.message })
    })
  })
}

/** Probe an HTTPS host end-to-end through a local HTTP CONNECT proxy. */
export function probeHostViaProxy(proxyPort, targetHost, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const start = Date.now()
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve({ host: targetHost, ...result, elapsedMs: Date.now() - start })
    }

    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:443`,
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      done({ ok: false, error: 'proxy CONNECT timeout' })
    })
    req.on('error', (err) => done({ ok: false, error: err.code || err.message }))
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        done({ ok: false, httpStatus: res.statusCode, error: `CONNECT HTTP ${res.statusCode}` })
        return
      }
      const tlsSock = tls.connect({ socket, servername: targetHost, timeout: timeoutMs }, () => {
        tlsSock.write(
          `GET / HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: antigravity-acp-doctor/1.0\r\nConnection: close\r\n\r\n`,
        )
      })
      let buf = ''
      tlsSock.setTimeout(timeoutMs, () => {
        tlsSock.destroy()
        done({ ok: false, error: 'TLS/HTTP response timeout' })
      })
      tlsSock.on('error', (err) => {
        tlsSock.destroy()
        done({ ok: false, error: `TLS: ${err.code || err.message}` })
      })
      tlsSock.on('data', (chunk) => {
        buf += chunk.toString('latin1')
        const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(buf)
        if (match) {
          const status = Number(match[1])
          tlsSock.destroy()
          if (status >= 500) done({ ok: false, httpStatus: status, error: `HTTP ${status}` })
          else done({ ok: true, httpStatus: status })
        }
      })
      tlsSock.on('end', () => {
        const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(buf)
        if (match) {
          const status = Number(match[1])
          done(status >= 500 ? { ok: false, httpStatus: status, error: `HTTP ${status}` } : { ok: true, httpStatus: status })
        } else {
          done({ ok: false, error: 'EOF (empty response)' })
        }
      })
    })
    req.end()
  })
}

/** Probe both daily-cloudcode-pa.googleapis.com and oauth2.googleapis.com via the local proxy. */
export async function probeGoogleViaProxy(proxyPort, timeoutMs = 6000) {
  const [cloudcode, oauth2] = await Promise.all([
    probeHostViaProxy(proxyPort, 'daily-cloudcode-pa.googleapis.com', timeoutMs),
    probeHostViaProxy(proxyPort, 'oauth2.googleapis.com', timeoutMs),
  ])
  const ok = cloudcode.ok && oauth2.ok
  const issues = []
  if (!cloudcode.ok) issues.push(`cloudcode(${cloudcode.error})`)
  if (!oauth2.ok) issues.push(`oauth2(${oauth2.error})`)
  return {
    ok,
    proxyPort,
    cloudcode,
    oauth2,
    error: issues.length > 0 ? issues.join(', ') : undefined,
  }
}

/**
 * Build deterministic failover order honoring the user's priority sorting & disabled list.
 *
 * - Disabled nodes (e.g. DIRECT / REJECT) are never returned in `candidates`.
 * - User's `nodePriority` order is respected strictly first; newly added group nodes not
 *   yet in `nodePriority` follow in their group order.
 * - `currentNode` (which just failed) is omitted from retry candidates.
 * - Quarantined nodes are tried only after fresh untried candidates to prevent flapping.
 */
export function buildFailoverOrder({
  allNodes = [],
  nodePriority = [],
  disabledNodes = ['DIRECT', 'REJECT'],
  currentNode = '',
  quarantinedMap = new Map(),
  now = Date.now(),
} = {}) {
  const disabled = new Set(disabledNodes)
  const available = new Set(allNodes)
  const orderedEnabled = []
  const seen = new Set()

  for (const name of nodePriority) {
    if (!available.has(name) || disabled.has(name) || seen.has(name)) continue
    seen.add(name)
    orderedEnabled.push(name)
  }
  for (const name of allNodes) {
    if (disabled.has(name) || seen.has(name)) continue
    seen.add(name)
    orderedEnabled.push(name)
  }

  const withoutCurrent = orderedEnabled.filter((name) => name !== currentNode)
  const fresh = []
  const quarantined = []
  for (const name of withoutCurrent) {
    const until = quarantinedMap.get(name) ?? 0
    if (until > now) quarantined.push(name)
    else fresh.push(name)
  }
  return {
    orderedEnabled,
    candidates: [...fresh, ...quarantined],
  }
}

/**
 * Walk user-prioritized Clash nodes in order until one passes both Google endpoint probes,
 * switch the group to it, clear stale Google connections, and verify through the proxy port.
 */
export async function failoverClashNode({
  clashCfg = {},
  state = null,
  currentNode = '',
  quarantinedMap = new Map(),
  timeoutMs = 5000,
  deps = {},
} = {}) {
  const readState = deps.getClashState ?? getClashState
  const runNodeTest = deps.testClashNode ?? testClashNode
  const runSelect = deps.selectClashNode ?? selectClashNode
  const runCloseConns = deps.closeGoogleConnections ?? closeGoogleConnections
  const runProxyProbe = deps.probeGoogleViaProxy ?? probeGoogleViaProxy

  const clash = state ?? await readState(clashCfg)
  if (!clash?.available || !clash.controller) {
    return { switched: false, reason: 'clash_unavailable', error: clash?.error || 'Clash 不可用', tried: [] }
  }
  const active = currentNode || clash.activeNode || ''
  const allNames = clash.nodes.map((n) => n.name)
  const { candidates } = buildFailoverOrder({
    allNodes: allNames,
    nodePriority: clashCfg.nodePriority ?? [],
    disabledNodes: clashCfg.disabledNodes ?? ['DIRECT', 'REJECT'],
    currentNode: active,
    quarantinedMap,
  })

  if (candidates.length === 0) {
    return { switched: false, reason: 'no_candidates', from: active, error: '优先级列表中没有可切换的备用节点', tried: [] }
  }

  const tried = []
  for (const candidate of candidates) {
    const test = await runNodeTest(clash.controller, candidate, { timeoutMs })
    if (!test.ok) {
      tried.push({ node: candidate, ok: false, stage: 'delay_probe', error: test.error || '不可达' })
      continue
    }
    const sel = await runSelect(clash.controller, clash.group, candidate)
    if (!sel.ok) {
      tried.push({ node: candidate, ok: false, stage: 'select', error: sel.error || '切换失败' })
      continue
    }
    const closed = await runCloseConns(clash.controller, { oldNode: active })
    // Verify the live proxy port actually routes Google endpoints through the newly selected node.
    if (clash.mixedPort > 0) {
      const verified = await runProxyProbe(clash.mixedPort, timeoutMs)
      if (!verified.ok) {
        tried.push({ node: candidate, ok: false, stage: 'proxy_verify', error: verified.error || '代理验证失败' })
        continue
      }
    }
    tried.push({ node: candidate, ok: true, delayMs: test.delayMs })
    return {
      switched: true,
      group: clash.group,
      from: active,
      to: candidate,
      delayMs: test.delayMs,
      closedConnections: closed.closedCount ?? 0,
      tried,
    }
  }

  return {
    switched: false,
    reason: 'all_nodes_failed',
    group: clash.group,
    from: active,
    error: `所有备用节点均不可达（已依次尝试 ${tried.length} 个节点）`,
    tried,
  }
}
