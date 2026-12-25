/**
 * Clash / Mihomo controller adapter and proxy reachability prober.
 *
 * Uses zero third-party dependencies:
 * - Windows Clash Verge / Mihomo Party / Nyanpasu IPC named pipes via Node native fs + http
 * - macOS / Linux Unix socket discovery for Clash Verge / Mihomo Party / Nyanpasu
 * - Auto-discovery of `external-controller` & `secret` from local Clash / Mihomo config files
 * - Standard local HTTP external-controller fallback (or user-configured URL + secret)
 * - Direct HTTP/HTTPS/SOCKS5 CONNECT + TLS probes (and TUN direct TLS probes) against Google AI endpoints
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { connectViaSocks5, parseUpstreamUrl } from '../proxy/gateway.js'

const require = createRequire(import.meta.url)

export const GOOGLE_PROBE_URLS = {
  cloudcode: 'https://daily-cloudcode-pa.googleapis.com',
  oauth2: 'https://oauth2.googleapis.com',
}

const GOOGLE_HOST_PATTERN = /(?:^|\.)(?:googleapis\.com|google\.com|gstatic\.com|antigravity\.google)$/i
const SPECIAL_NON_PROXY_TYPES = new Set(['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass'])
const PREFERRED_GROUP_PATTERN = /^(?:proxy|proxies|节点选择|🚀\s*节点选择|🔰\s*节点选择|手动切换|select|main)$/i
const OWN_SIDECAR_PIPE_PATTERN = /^dsh-agy-mihomo-/i
const INFO_PLACEHOLDER_NODE_PATTERN = /剩余流量|流量剩余|套餐到期|到期时间|过期时间|有效日期|距离下次重置|下次重置|套餐剩余|官网|最新地址|网址|更新订阅|联系客服|订阅地址|traffic\s*[:：]|expire\s*[:：]|remaining\s*[:：]|reset\s*day/i
const DEFAULT_FAILOVER_CONCURRENCY = 4
const DEFAULT_FAILOVER_BUDGET_MS = 20_000

/** Return true when a node name is a subscription metadata banner (traffic/expiry/website info). */
export function isInfoPlaceholderNode(name = '') {
  return INFO_PLACEHOLDER_NODE_PATTERN.test(String(name || ''))
}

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

    const req = require('node:http').request(options, (res) => {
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

function extractTopLevelYamlScalar(text, keyRegexSrc) {
  const re = new RegExp(
    `^(?:${keyRegexSrc})\\s*:\\s*(?:"((?:\\\\.|[^"\\\\\\r\\n])*)"|'([^'\\r\\n]*)'|([^#\\r\\n]*))`,
    'm',
  )
  const m = re.exec(text)
  if (!m) return null
  if (m[1] !== undefined) {
    return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
  }
  if (m[2] !== undefined) return m[2].trim()
  return String(m[3] || '').trim()
}

/**
 * Extract top-level `external-controller` (TCP or pipe/unix) and `secret` from a Clash/Mihomo YAML config
 * without requiring a third-party YAML parser.
 */
export function parseControllerFromYaml(yamlText) {
  const cleaned = String(yamlText || '').replace(/^\uFEFF/, '')
  if (!cleaned) return null
  const secret = extractTopLevelYamlScalar(cleaned, 'secret') ?? ''
  const pipeTarget = extractTopLevelYamlScalar(cleaned, 'external-controller-(?:pipe|unix)') || ''
  const ctrlTarget = extractTopLevelYamlScalar(cleaned, 'external-controller') || ''
  const out = []

  if (pipeTarget) {
    out.push({ transport: 'pipe', target: pipeTarget, secret })
  }
  if (ctrlTarget) {
    let raw = ctrlTarget
    if (raw.startsWith(':')) raw = `127.0.0.1${raw}`
    raw = raw.replace(/^0\.0\.0\.0(?=:)/, '127.0.0.1').replace(/^\[::\](?=:)/, '127.0.0.1')
    const parsed = parseHttpController(raw, secret)
    if (parsed) out.push(parsed)
  }
  return out.length > 0 ? out : null
}

function readYamlHeadAndTail(filePath, readFn = readFileSync) {
  const raw = readFn(filePath, 'utf8')
  if (raw.length <= 512 * 1024) return raw
  return `${raw.slice(0, 64 * 1024)}\n${raw.slice(-64 * 1024)}`
}

/** Enumerate candidate Clash / Mihomo config YAML files across common desktop clients. */
function candidateClashConfigFiles() {
  const home = homedir()
  const files = []
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    files.push(
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'),
      join(appData, 'clash-verge', 'clash-verge.yaml'),
      join(appData, 'mihomo-party', 'work', 'config.yaml'),
      join(appData, 'mihomo-party', 'mihomo.yaml'),
      join(appData, 'mihomo-party', 'config.yaml'),
      join(appData, 'clash-nyanpasu', 'clash-config.yaml'),
      join(appData, 'flclash', 'config.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
    )
  } else if (process.platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    files.push(
      join(appSupport, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appSupport, 'clash-verge', 'clash-verge.yaml'),
      join(appSupport, 'mihomo-party', 'mihomo.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
    )
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config')
    files.push(
      join(xdg, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(xdg, 'clash-verge', 'clash-verge.yaml'),
      join(xdg, 'mihomo-party', 'mihomo.yaml'),
      join(xdg, 'clash', 'config.yaml'),
      join(xdg, 'mihomo', 'config.yaml'),
    )
  }
  return files
}

/** Filter Windows named pipe entries to real user Clash/Mihomo clients, excluding our own isolated sidecar. */
export function filterMainClashPipeNames(pipeNames = []) {
  return [...pipeNames]
    .filter((name) => /mihomo|clash|nyanpasu|flclash/i.test(name) && !OWN_SIDECAR_PIPE_PATTERN.test(name))
    .sort((a, b) => {
      const aScore = /^verge-mihomo/i.test(a) ? 0 : /mihomo/i.test(a) ? 1 : 2
      const bScore = /^verge-mihomo/i.test(b) ? 0 : /mihomo/i.test(b) ? 1 : 2
      return aScore - bScore || a.localeCompare(b)
    })
}

/** Verify that a candidate Mihomo endpoint actually speaks the Mihomo /version API. */
async function verifyEndpoint(candidate, timeoutMs = 1500, reqFn = mihomoRequest) {
  try {
    const res = await reqFn(candidate, '/version', { timeoutMs })
    if (res.status === 200 && res.json && typeof res.json.version === 'string') {
      return { ...candidate, available: true, version: res.json.version, meta: Boolean(res.json.meta) }
    }
    if (res.status === 401) {
      return { ...candidate, available: false, authFailed: true, error: 'Clash 控制器认证失败（secret 不匹配）' }
    }
  } catch { /* try next candidate */ }
  return null
}

/** Discover a reachable Clash / Mihomo controller (configured, IPC pipe/socket, local YAML configs, or local HTTP). */
export async function discoverController(clashCfg = {}, deps = {}) {
  const secret = String(clashCfg.secret || process.env.DSH_AGY_CLASH_SECRET || '').trim()
  const configured = String(clashCfg.controllerUrl || process.env.DSH_AGY_CLASH_API || '').trim()
  const reqFn = deps.mihomoRequest ?? mihomoRequest
  const verifyFn = deps.verifyEndpoint ?? ((cand, ms) => verifyEndpoint(cand, ms, reqFn))
  const readFn = deps.readFileSync ?? readFileSync
  const existsFn = deps.existsSync ?? existsSync
  const platform = deps.platform ?? process.platform

  if (configured) {
    const candidate = configured.startsWith('\\\\.\\pipe\\') || configured.startsWith('/')
      ? { transport: 'pipe', target: configured, secret }
      : parseHttpController(configured, secret)
    if (candidate) {
      const verified = await verifyFn(candidate, 2000)
      if (verified) return verified
    }
    return { available: false, error: `无法连接配置的 Clash 控制器: ${configured}` }
  }

  const seenTargets = new Set()
  let firstAuthError = null
  const tryCandidate = async (candidate, timeoutMs = 1200) => {
    if (!candidate) return null
    const key = `${candidate.transport}:${candidate.target}:${candidate.secret || ''}`
    if (seenTargets.has(key)) return null
    seenTargets.add(key)
    const verified = await verifyFn(candidate, timeoutMs)
    if (verified?.available) return verified
    if (verified?.authFailed && !firstAuthError) {
      firstAuthError = verified
    }
    return null
  }

  // 1. Windows IPC named pipes (Clash Verge / Mihomo Party / Nyanpasu / FlClash)
  if (platform === 'win32') {
    let pipeNames = []
    if (Array.isArray(deps.pipeNames)) {
      pipeNames = filterMainClashPipeNames(deps.pipeNames)
    } else {
      try {
        pipeNames = filterMainClashPipeNames(readdirSync('\\\\.\\pipe\\'))
      } catch { pipeNames = [] }
    }
    for (const name of pipeNames) {
      const verified = await tryCandidate({ transport: 'pipe', target: `\\\\.\\pipe\\${name}`, secret }, 1500)
      if (verified) return verified
    }
  } else {
    // 1b. macOS / Linux Unix sockets
    const unixSockets = Array.isArray(deps.unixSockets) ? deps.unixSockets : [
      '/tmp/verge/verge-mihomo.sock',
      '/tmp/mihomo-party.sock',
      '/tmp/clash-nyanpasu.sock',
      ...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, 'verge-mihomo.sock')] : []),
    ]
    for (const sockPath of unixSockets) {
      if (!existsFn(sockPath)) continue
      const verified = await tryCandidate({ transport: 'pipe', target: sockPath, secret }, 1200)
      if (verified) return verified
    }
  }

  // 2. Local Clash / Mihomo client YAML configs (reads custom external-controller & secret automatically)
  const cfgFiles = Array.isArray(deps.configFiles) ? deps.configFiles : candidateClashConfigFiles()
  for (const cfgFile of cfgFiles) {
    try {
      if (!existsFn(cfgFile)) continue
      const text = readYamlHeadAndTail(cfgFile, readFn)
      const parsedList = parseControllerFromYaml(text)
      if (!parsedList) continue
      for (const cand of parsedList) {
        const merged = { ...cand, secret: secret || cand.secret }
        const verified = await tryCandidate(merged, 1000)
        if (verified) return verified
      }
    } catch { /* ignore unreadable config */ }
  }

  // 3. Standard local HTTP external-controller fallback
  const fallbackUrls = Array.isArray(deps.fallbackUrls) ? deps.fallbackUrls : ['http://127.0.0.1:9097', 'http://127.0.0.1:9090', 'http://127.0.0.1:9091']
  for (const fallbackUrl of fallbackUrls) {
    const candidate = parseHttpController(fallbackUrl, secret)
    const verified = await tryCandidate(candidate, 800)
    if (verified) return verified
  }

  if (firstAuthError) {
    return firstAuthError
  }
  return { available: false, error: '未检测到运行中的 Clash / Mihomo 控制器' }
}

/** Pick the best primary Selector proxy group when the user has not pinned a valid group name. */
export function selectDefaultGroup(groups = [], desiredGroup = '') {
  if (!Array.isArray(groups) || groups.length === 0) return null
  if (desiredGroup) {
    const exact = groups.find((g) => g.name === desiredGroup)
    if (exact) return exact
  }
  const preferredSelector = groups.find((g) => g.type === 'Selector' && g.name !== 'GLOBAL' && PREFERRED_GROUP_PATTERN.test(g.name))
  if (preferredSelector) return preferredSelector
  const anySelector = groups.find((g) => g.type === 'Selector' && g.name !== 'GLOBAL')
  if (anySelector) return anySelector
  return groups.find((g) => g.name !== 'GLOBAL') ?? groups[0]
}

/** Read Clash configs, proxy groups, active node, and node metadata. */
export async function getClashState(clashCfg = {}, { controller, reqFn, mihomoRequest: mihomoReqOpt, discoverController: discoverOpt } = {}) {
  const req = reqFn ?? mihomoReqOpt ?? mihomoRequest
  const discover = discoverOpt ?? discoverController
  const conn = controller ?? await discover(clashCfg)
  if (!conn?.available) {
    return {
      available: false,
      error: conn?.error || 'Clash 不可用',
      groups: [],
      group: clashCfg.group || 'PROXY',
      activeNode: null,
      nodes: [],
      mixedPort: 0,
      socksPort: 0,
      proxyProtocol: '',
      tunEnabled: false,
    }
  }

  try {
    const [cfgRes, proxiesRes] = await Promise.all([
      req(conn, '/configs', { timeoutMs: 3000 }),
      req(conn, '/proxies', { timeoutMs: 3000 }),
    ])
    if (cfgRes.status !== 200 || proxiesRes.status !== 200) {
      const authErr = cfgRes.status === 401 || proxiesRes.status === 401
      const statusDetail = cfgRes.status !== 200 ? `/configs HTTP ${cfgRes.status}` : `/proxies HTTP ${proxiesRes.status}`
      return {
        available: false,
        error: authErr ? 'Clash 控制器认证失败（secret 不匹配）' : `读取 Clash 状态失败（${statusDetail}）`,
        groups: [],
        group: clashCfg.group || 'PROXY',
        activeNode: null,
        nodes: [],
        mixedPort: 0,
        socksPort: 0,
        proxyProtocol: '',
        tunEnabled: false,
      }
    }
    const cfg = cfgRes.json ?? {}
    const proxiesMap = proxiesRes.json?.proxies ?? {}
    const mixedPort = Number(cfg['mixed-port'] || cfg.port || 0) || 0
    const socksPort = Number(cfg['socks-port'] || 0) || 0
    const proxyProtocol = mixedPort > 0 ? 'http' : (socksPort > 0 ? 'socks5' : '')
    const groups = Object.values(proxiesMap)
      .filter((entry) => entry && Array.isArray(entry.all) && entry.all.length > 0)
      .map((entry) => ({
        name: String(entry.name),
        type: String(entry.type || ''),
        now: entry.now ? String(entry.now) : null,
        all: entry.all.map(String),
      }))
      .sort((a, b) => {
        const aPref = PREFERRED_GROUP_PATTERN.test(a.name) ? 0 : a.name === 'GLOBAL' ? 2 : 1
        const bPref = PREFERRED_GROUP_PATTERN.test(b.name) ? 0 : b.name === 'GLOBAL' ? 2 : 1
        if (aPref !== bPref) return aPref - bPref
        return a.name.localeCompare(b.name)
      })

    const desiredGroup = String(clashCfg.group || '').trim()
    const chosenGroup = selectDefaultGroup(groups, desiredGroup)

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
      socksPort,
      proxyProtocol,
      mode: String(cfg.mode || ''),
      tunEnabled: Boolean(cfg.tun?.enable),
      groups,
      group: chosenGroup?.name ?? (desiredGroup || 'PROXY'),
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
      socksPort: 0,
      proxyProtocol: '',
      tunEnabled: false,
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
 * When `oldNode` is supplied, preferentially filters by `chains.includes(oldNode)` to avoid
 * terminating unrelated browser connections traversing other nodes.
 */
export async function closeGoogleConnections(conn, { oldNode = '', reqFn, mihomoRequest: mihomoReqOpt } = {}) {
  const req = reqFn ?? mihomoReqOpt ?? mihomoRequest
  try {
    const res = await req(conn, '/connections', { timeoutMs: 3000 })
    if (res.status !== 200) {
      return { ok: false, closedCount: 0, closedHosts: [], error: `HTTP ${res.status}` }
    }
    const list = Array.isArray(res.json?.connections) ? res.json.connections : []
    const targets = list.filter((item) => {
      const host = String(item?.metadata?.host || '')
      if (!GOOGLE_HOST_PATTERN.test(host)) return false
      if (oldNode) {
        const chains = Array.isArray(item?.chains) ? item.chains.map(String) : []
        if (chains.length > 0 && !chains.includes(oldNode)) return false
      }
      return true
    })
    let closedCount = 0
    const closedHosts = new Set()
    await Promise.all(targets.map(async (item) => {
      try {
        const del = await req(conn, `/connections/${encodeURIComponent(item.id)}`, { method: 'DELETE', timeoutMs: 2000 })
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
function translateSocketError(err) {
  const code = String(err?.code || '').toUpperCase()
  const map = {
    ECONNREFUSED: '连接被拒绝（目标端口未监听）',
    ECONNRESET: '连接被对端重置',
    ETIMEDOUT: '网络连接超时',
    ENOTFOUND: '域名解析失败',
    EHOSTUNREACH: '目标主机不可达',
    ENETUNREACH: '网络路由不可达',
    EPIPE: '连接管道意外中断',
  }
  return map[code] || err?.code || err?.message || '网络连接异常'
}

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
      done({ ok: false, host, port, error: translateSocketError(err) })
    })
  })
}

function probeTlsHttpOverSocket(socket, targetHost, timeoutMs, done) {
  const tlsSock = require('node:tls').connect(
    socket ? { socket, servername: targetHost, timeout: timeoutMs } : { host: targetHost, port: 443, servername: targetHost, timeout: timeoutMs },
    () => {
      tlsSock.write(
        `GET / HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: antigravity-acp-doctor/1.0\r\nConnection: close\r\n\r\n`,
      )
    },
  )
  let buf = ''
  const settleFromBuffer = (emptyErr) => {
    const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(buf)
    if (match) {
      const status = Number(match[1])
      done(status >= 500 ? { ok: false, httpStatus: status, error: `HTTP ${status}` } : { ok: true, httpStatus: status })
    } else {
      done({ ok: false, error: emptyErr })
    }
  }
  tlsSock.setTimeout(timeoutMs, () => {
    tlsSock.destroy()
    done({ ok: false, error: 'TLS/HTTP 响应超时' })
  })
  tlsSock.on('error', (err) => {
    tlsSock.destroy()
    done({ ok: false, error: `TLS 握手失败（${translateSocketError(err)}）` })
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
  tlsSock.on('end', () => settleFromBuffer('连接意外中断（空响应 EOF）'))
  tlsSock.on('close', () => settleFromBuffer('连接提前关闭（未收到完整响应）'))
}

/** Probe an HTTPS host end-to-end through an HTTP CONNECT proxy. */
export function probeHostViaProxy(proxyPort, targetHost, timeoutMs = 6000, proxyHost = '127.0.0.1') {
  return new Promise((resolve) => {
    const start = Date.now()
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve({ host: targetHost, ...result, elapsedMs: Date.now() - start })
    }

    const req = require('node:http').request({
      host: proxyHost || '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:443`,
      headers: { Host: `${targetHost}:443` },
      agent: false,
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      done({ ok: false, error: '代理隧道建立超时' })
    })
    req.on('error', (err) => done({ ok: false, error: translateSocketError(err) }))
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        done({ ok: false, httpStatus: res.statusCode, error: `代理握手失败（HTTP ${res.statusCode}）` })
        return
      }
      probeTlsHttpOverSocket(socket, targetHost, timeoutMs, done)
    })
    req.end()
  })
}

/** Probe an HTTPS host directly (used in Clash TUN mode when no HTTP proxy port is needed). */
export function probeHostDirect(targetHost, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const start = Date.now()
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve({ host: targetHost, ...result, elapsedMs: Date.now() - start })
    }
    probeTlsHttpOverSocket(null, targetHost, timeoutMs, done)
  })
}

/** Probe both daily-cloudcode-pa.googleapis.com and oauth2.googleapis.com via proxy. */
export async function probeGoogleViaProxy(proxyPort, timeoutMs = 6000, proxyHost = '127.0.0.1') {
  const [cloudcode, oauth2] = await Promise.all([
    probeHostViaProxy(proxyPort, 'daily-cloudcode-pa.googleapis.com', timeoutMs, proxyHost),
    probeHostViaProxy(proxyPort, 'oauth2.googleapis.com', timeoutMs, proxyHost),
  ])
  const ok = cloudcode.ok && oauth2.ok
  const issues = []
  if (!cloudcode.ok) issues.push(`cloudcode(${cloudcode.error})`)
  if (!oauth2.ok) issues.push(`oauth2(${oauth2.error})`)
  return {
    ok,
    proxyHost,
    proxyPort,
    cloudcode,
    oauth2,
    error: issues.length > 0 ? issues.join(', ') : undefined,
  }
}

/** Probe an HTTPS host through any HTTP/HTTPS/SOCKS5 proxy URL (including optional credentials). */
export function probeHostViaProxyUrl(rawProxyUrl, targetHost, timeoutMs = 6000) {
  const parsed = parseUpstreamUrl(rawProxyUrl)
  if (!parsed.ok) {
    return Promise.resolve({ host: targetHost, ok: false, error: parsed.error, elapsedMs: 0 })
  }
  return new Promise((resolve) => {
    const start = Date.now()
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve({ host: targetHost, ...result, elapsedMs: Date.now() - start })
    }
    if (parsed.protocol === 'socks5') {
      connectViaSocks5({
        proxyHost: parsed.host,
        proxyPort: parsed.port,
        username: parsed.username,
        password: parsed.password,
        targetHost,
        targetPort: 443,
        timeoutMs,
      }).then((socket) => {
        probeTlsHttpOverSocket(socket, targetHost, timeoutMs, done)
      }, (err) => {
        done({ ok: false, error: err instanceof Error ? err.message : translateSocketError(err) })
      })
      return
    }
    const headers = { Host: `${targetHost}:443` }
    if (parsed.hasAuth) {
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64')}`
    }
    const transport = require(parsed.protocol === 'https' ? 'node:https' : 'node:http')
    const reqOpts = {
      host: parsed.host,
      port: parsed.port,
      method: 'CONNECT',
      path: `${targetHost}:443`,
      headers,
      agent: false,
    }
    if (parsed.protocol === 'https') {
      reqOpts.servername = net.isIP(parsed.host) ? '' : parsed.host
    }
    const req = transport.request(reqOpts)
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      done({ ok: false, error: '代理隧道建立超时' })
    })
    req.on('error', (err) => done({ ok: false, error: translateSocketError(err) }))
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        done({ ok: false, httpStatus: res.statusCode, error: `代理握手失败（HTTP ${res.statusCode}）` })
        return
      }
      probeTlsHttpOverSocket(socket, targetHost, timeoutMs, done)
    })
    req.end()
  })
}

/** Probe both Google AI endpoints through any HTTP / HTTPS / SOCKS5 proxy URL. */
export async function probeGoogleViaProxyUrl(rawProxyUrl, timeoutMs = 6000) {
  const parsed = parseUpstreamUrl(rawProxyUrl)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const [cloudcode, oauth2] = await Promise.all([
    probeHostViaProxyUrl(rawProxyUrl, 'daily-cloudcode-pa.googleapis.com', timeoutMs),
    probeHostViaProxyUrl(rawProxyUrl, 'oauth2.googleapis.com', timeoutMs),
  ])
  const ok = cloudcode.ok && oauth2.ok
  const issues = []
  if (!cloudcode.ok) issues.push(`cloudcode(${cloudcode.error})`)
  if (!oauth2.ok) issues.push(`oauth2(${oauth2.error})`)
  return {
    ok,
    proxyHost: parsed.host,
    proxyPort: parsed.port,
    protocol: parsed.protocol,
    cloudcode,
    oauth2,
    error: issues.length > 0 ? issues.join(', ') : undefined,
  }
}

/** Probe both Google endpoints directly (for TUN mode). */
export async function probeGoogleDirect(timeoutMs = 6000) {
  const [cloudcode, oauth2] = await Promise.all([
    probeHostDirect('daily-cloudcode-pa.googleapis.com', timeoutMs),
    probeHostDirect('oauth2.googleapis.com', timeoutMs),
  ])
  const ok = cloudcode.ok && oauth2.ok
  const issues = []
  if (!cloudcode.ok) issues.push(`cloudcode(${cloudcode.error})`)
  if (!oauth2.ok) issues.push(`oauth2(${oauth2.error})`)
  return {
    ok,
    direct: true,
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

function waitWithBudget(promise, remainingMs) {
  if (remainingMs <= 0) return Promise.resolve({ __budgetTimeout: true })
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ __budgetTimeout: true }), remainingMs)
    timer.unref?.()
    promise.then(
      (val) => { clearTimeout(timer); resolve(val) },
      (err) => { clearTimeout(timer); resolve({ ok: false, delayMs: 0, error: err instanceof Error ? err.message : String(err) }) },
    )
  })
}

/**
 * Walk user-prioritized Clash nodes in order (with bounded-concurrency pre-probing and a total time budget)
 * until one passes both Google endpoint probes, switch the group to it, clear stale Google connections,
 * and verify end-to-end through the proxy/TUN. Rolls back automatically when all selected candidates fail proxy verification.
 */
export async function failoverClashNode({
  clashCfg = {},
  state = null,
  currentNode = '',
  quarantinedMap = new Map(),
  timeoutMs = 5000,
  budgetMs = DEFAULT_FAILOVER_BUDGET_MS,
  probeConcurrency = DEFAULT_FAILOVER_CONCURRENCY,
  deps = {},
} = {}) {
  const readState = deps.getClashState ?? getClashState
  const runNodeTest = deps.testClashNode ?? testClashNode
  const runSelect = deps.selectClashNode ?? selectClashNode
  const runCloseConns = deps.closeGoogleConnections ?? closeGoogleConnections
  const runProxyProbe = deps.probeGoogleViaProxy ?? probeGoogleViaProxy
  const runProxyUrlProbe = deps.probeGoogleViaProxyUrl ?? probeGoogleViaProxyUrl
  const runDirectProbe = deps.probeGoogleDirect ?? probeGoogleDirect

  const clash = state ?? await readState(clashCfg)
  if (!clash?.available || !clash.controller) {
    return { switched: false, reason: 'clash_unavailable', error: clash?.error || 'Clash 不可用', tried: [] }
  }
  const active = currentNode || clash.activeNode || ''

  if (String(clash.mode || '').toLowerCase() === 'direct') {
    return {
      switched: false,
      reason: 'clash_direct_mode',
      group: clash.group,
      from: active,
      error: '后台 Clash 当前处于直连（direct）模式，切换节点不会生效，请先切换为规则（rule）或全局（global）模式',
      tried: [],
    }
  }

  const resolvedGroupType = clash.groupType || clash.groups?.find((g) => g.name === clash.group)?.type || ''
  if (resolvedGroupType && resolvedGroupType !== 'Selector') {
    return {
      switched: false,
      reason: 'non_selector_group',
      group: clash.group,
      from: active,
      error: `代理组「${clash.group}」类型为 ${resolvedGroupType}，不支持手动切换节点（请选择 Selector 类型策略组）`,
      tried: [],
    }
  }

  const eligibleNodes = (clash.nodes || []).filter((n) => !n.isSpecial && !isInfoPlaceholderNode(n.name))
  const allNames = eligibleNodes.map((n) => n.name)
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

  const concurrency = Math.max(1, Number(deps.probeConcurrency ?? probeConcurrency) || DEFAULT_FAILOVER_CONCURRENCY)
  const effectiveBudgetMs = Math.max(100, Number(deps.budgetMs ?? budgetMs) || DEFAULT_FAILOVER_BUDGET_MS)
  const deadline = Date.now() + effectiveBudgetMs
  const probePromises = new Map()
  let nextLaunchIdx = 0

  const launchUpToWindow = (currentIdx) => {
    while (nextLaunchIdx < candidates.length && nextLaunchIdx < currentIdx + concurrency) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const idx = nextLaunchIdx
      nextLaunchIdx += 1
      const perNodeTimeout = Math.max(200, Math.min(timeoutMs, remaining))
      const cand = candidates[idx]
      let p
      try {
        p = Promise.resolve(runNodeTest(clash.controller, cand, { timeoutMs: perNodeTimeout }))
      } catch (err) {
        p = Promise.resolve({ node: cand, ok: false, delayMs: 0, error: err instanceof Error ? err.message : String(err) })
      }
      probePromises.set(idx, p.catch((err) => ({
        node: cand,
        ok: false,
        delayMs: 0,
        error: err instanceof Error ? err.message : String(err),
      })))
    }
  }

  const tried = []
  let lastSelectedNode = ''
  let anyProxyVerifyFailed = false
  let budgetExhausted = false

  launchUpToWindow(0)
  for (let i = 0; i < candidates.length; i += 1) {
    launchUpToWindow(i)
    const candidate = candidates[i]
    const remaining = deadline - Date.now()
    const probePromise = probePromises.get(i)
    if (!probePromise || remaining <= 0) {
      budgetExhausted = true
      break
    }
    const test = await waitWithBudget(probePromise, remaining)
    if (test?.__budgetTimeout) {
      budgetExhausted = true
      tried.push({ node: candidate, ok: false, stage: 'delay_probe', error: '测速预算超时' })
      break
    }
    if (!test.ok) {
      tried.push({ node: candidate, ok: false, stage: 'delay_probe', error: test.error || '不可达' })
      launchUpToWindow(i + 1)
      continue
    }
    const sel = await runSelect(clash.controller, clash.group, candidate)
    if (!sel.ok) {
      tried.push({ node: candidate, ok: false, stage: 'select', error: sel.error || '切换失败' })
      launchUpToWindow(i + 1)
      continue
    }
    lastSelectedNode = candidate
    const closed = await runCloseConns(clash.controller, { oldNode: active })
    // Verify the live proxy port (HTTP/SOCKS5) or TUN direct path actually routes Google endpoints through the new node.
    if (clash.mixedPort > 0) {
      const verified = await runProxyProbe(clash.mixedPort, timeoutMs)
      if (!verified.ok) {
        anyProxyVerifyFailed = true
        tried.push({ node: candidate, ok: false, stage: 'proxy_verify', error: verified.error || '代理验证失败' })
        launchUpToWindow(i + 1)
        continue
      }
    } else if (clash.socksPort > 0) {
      const verified = await runProxyUrlProbe(`socks5://127.0.0.1:${clash.socksPort}`, timeoutMs)
      if (!verified.ok) {
        anyProxyVerifyFailed = true
        tried.push({ node: candidate, ok: false, stage: 'proxy_verify', error: verified.error || 'SOCKS5 代理验证失败' })
        launchUpToWindow(i + 1)
        continue
      }
    } else if (clash.tunEnabled) {
      const verified = await runDirectProbe(timeoutMs)
      if (!verified.ok) {
        anyProxyVerifyFailed = true
        tried.push({ node: candidate, ok: false, stage: 'tun_verify', error: verified.error || 'TUN 验证失败' })
        launchUpToWindow(i + 1)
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

  // Auto-rollback to original active node if every selected candidate failed proxy verification
  let rolledBackTo = null
  if (lastSelectedNode && active && lastSelectedNode !== active) {
    try {
      const rb = await runSelect(clash.controller, clash.group, active)
      if (rb?.ok) {
        rolledBackTo = active
        await runCloseConns(clash.controller, { oldNode: lastSelectedNode }).catch(() => {})
      }
    } catch { /* best effort rollback */ }
  }

  const rollbackNote = rolledBackTo ? `，已自动回滚至原节点「${rolledBackTo}」` : ''
  const baseError = anyProxyVerifyFailed
    ? `备用节点测速正常但代理实测验证全部失败（已尝试 ${tried.length} 个节点${rollbackNote}；可能存在 Clash 分流规则组冲突将 Google 流量导向了其他策略组）`
    : budgetExhausted
      ? `备用节点测速超出总预算时间（已尝试 ${tried.length}/${candidates.length} 个节点，均不可达）`
      : `所有备用节点均不可达（已依次尝试 ${tried.length} 个节点）`

  return {
    switched: false,
    reason: 'all_nodes_failed',
    group: clash.group,
    from: active,
    rolledBackTo,
    ruleConflictSuspected: anyProxyVerifyFailed,
    budgetExhausted,
    error: baseError,
    tried,
  }
}
