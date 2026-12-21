/**
 * Clash / Mihomo controller adapter and proxy reachability prober.
 *
 * Uses zero third-party dependencies:
 * - Windows Clash Verge / Mihomo Party / Nyanpasu IPC named pipes via Node native fs + http
 * - macOS / Linux Unix socket discovery for Clash Verge / Mihomo Party / Nyanpasu
 * - Auto-discovery of `external-controller` & `secret` from local Clash / Mihomo config files
 * - Standard local HTTP external-controller fallback (or user-configured URL + secret)
 * - Direct HTTP CONNECT + TLS probes (and TUN direct TLS probes) against Google AI endpoints
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { connectViaSocks5, parseUpstreamUrl } from '../proxy/gateway.js'

export const GOOGLE_PROBE_URLS = {
  cloudcode: 'https://daily-cloudcode-pa.googleapis.com',
  oauth2: 'https://oauth2.googleapis.com',
}

const GOOGLE_HOST_PATTERN = /(?:^|\.)(?:googleapis\.com|google\.com|gstatic\.com|antigravity\.google)$/i
const SPECIAL_NON_PROXY_TYPES = new Set(['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass'])
const PREFERRED_GROUP_PATTERN = /^(?:proxy|proxies|节点选择|🚀\s*节点选择|🔰\s*节点选择|手动切换|select|main)$/i
const OWN_SIDECAR_PIPE_PATTERN = /^dsh-agy-mihomo-/i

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

/**
 * Extract `external-controller` (TCP or pipe/unix) and `secret` from a Clash/Mihomo YAML config
 * without requiring a third-party YAML parser.
 */
export function parseControllerFromYaml(yamlText) {
  const cleaned = String(yamlText || '').replace(/^\uFEFF/, '')
  if (!cleaned) return null
  const secretMatch = /^\s*secret\s*:\s*['"]?([^'"#\r\n]*)['"]?/m.exec(cleaned)
  const secret = secretMatch ? secretMatch[1].trim() : ''

  const pipeMatch = /^\s*external-controller-(?:pipe|unix)\s*:\s*['"]?([^'"#\r\n]+)['"]?/m.exec(cleaned)
  const ctrlMatch = /^\s*external-controller\s*:\s*['"]?([^'"#\r\n]+)['"]?/m.exec(cleaned)
  const out = []

  if (pipeMatch && pipeMatch[1].trim()) {
    out.push({ transport: 'pipe', target: pipeMatch[1].trim(), secret })
  }
  if (ctrlMatch && ctrlMatch[1].trim()) {
    let raw = ctrlMatch[1].trim()
    if (raw.startsWith(':')) raw = `127.0.0.1${raw}`
    raw = raw.replace(/^0\.0\.0\.0(?=:)/, '127.0.0.1').replace(/^\[::\](?=:)/, '127.0.0.1')
    const parsed = parseHttpController(raw, secret)
    if (parsed) out.push(parsed)
  }
  return out.length > 0 ? out : null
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

/** Discover a reachable Clash / Mihomo controller (configured, IPC pipe/socket, local YAML configs, or local HTTP). */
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

  const seenTargets = new Set()
  const tryCandidate = async (candidate, timeoutMs = 1200) => {
    if (!candidate) return null
    const key = `${candidate.transport}:${candidate.target}:${candidate.secret ? 's' : ''}`
    if (seenTargets.has(key)) return null
    seenTargets.add(key)
    const verified = await verifyEndpoint(candidate, timeoutMs)
    return verified?.available ? verified : null
  }

  // 1. Windows IPC named pipes (Clash Verge / Mihomo Party / Nyanpasu / FlClash)
  if (process.platform === 'win32') {
    let pipeNames = []
    try {
      pipeNames = filterMainClashPipeNames(readdirSync('\\\\.\\pipe\\'))
    } catch { pipeNames = [] }
    for (const name of pipeNames) {
      const verified = await tryCandidate({ transport: 'pipe', target: `\\\\.\\pipe\\${name}`, secret }, 1500)
      if (verified) return verified
    }
  } else {
    // 1b. macOS / Linux Unix sockets
    const unixSockets = [
      '/tmp/verge/verge-mihomo.sock',
      '/tmp/mihomo-party.sock',
      '/tmp/clash-nyanpasu.sock',
      ...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, 'verge-mihomo.sock')] : []),
    ]
    for (const sockPath of unixSockets) {
      if (!existsSync(sockPath)) continue
      const verified = await tryCandidate({ transport: 'pipe', target: sockPath, secret }, 1200)
      if (verified) return verified
    }
  }

  // 2. Local Clash / Mihomo client YAML configs (reads custom external-controller & secret automatically!)
  for (const cfgFile of candidateClashConfigFiles()) {
    try {
      if (!existsSync(cfgFile)) continue
      const text = readFileSync(cfgFile, 'utf8').slice(0, 16_384)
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
  for (const fallbackUrl of ['http://127.0.0.1:9097', 'http://127.0.0.1:9090', 'http://127.0.0.1:9091']) {
    const candidate = parseHttpController(fallbackUrl, secret)
    const verified = await tryCandidate(candidate, 800)
    if (verified) return verified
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
      tunEnabled: false,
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
  const tlsSock = tls.connect(
    socket ? { socket, servername: targetHost, timeout: timeoutMs } : { host: targetHost, port: 443, servername: targetHost, timeout: timeoutMs },
    () => {
      tlsSock.write(
        `GET / HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: antigravity-acp-doctor/1.0\r\nConnection: close\r\n\r\n`,
      )
    },
  )
  let buf = ''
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
  tlsSock.on('end', () => {
    const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(buf)
    if (match) {
      const status = Number(match[1])
      done(status >= 500 ? { ok: false, httpStatus: status, error: `HTTP ${status}` } : { ok: true, httpStatus: status })
    } else {
      done({ ok: false, error: '连接意外中断（空响应 EOF）' })
    }
  })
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

    const req = http.request({
      host: proxyHost || '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:443`,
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
    const req = http.request({
      host: parsed.host,
      port: parsed.port,
      method: 'CONNECT',
      path: `${targetHost}:443`,
      headers,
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

/** Probe both Google AI endpoints through any HTTP / SOCKS5 proxy URL. */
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

/**
 * Walk user-prioritized Clash nodes in order until one passes both Google endpoint probes,
 * switch the group to it, clear stale Google connections, and verify end-to-end through the proxy/TUN.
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
  const runDirectProbe = deps.probeGoogleDirect ?? probeGoogleDirect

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
    // Verify the live proxy port (or TUN direct path) actually routes Google endpoints through the new node.
    if (clash.mixedPort > 0) {
      const verified = await runProxyProbe(clash.mixedPort, timeoutMs)
      if (!verified.ok) {
        tried.push({ node: candidate, ok: false, stage: 'proxy_verify', error: verified.error || '代理验证失败' })
        continue
      }
    } else if (clash.tunEnabled) {
      const verified = await runDirectProbe(timeoutMs)
      if (!verified.ok) {
        tried.push({ node: candidate, ok: false, stage: 'tun_verify', error: verified.error || 'TUN 验证失败' })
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
