/**
 * Zero-hardcoding runtime environment discovery for dsh-acp-yulia.
 *
 * Automatically resolves:
 * - Local vs SSH mode (zero-config local mode works out of the box when sshHost is absent)
 * - Native `agy` binary path with full Unicode support (handles CJK usernames on Windows)
 * - Local proxy URL & port from live Clash/Mihomo controller -> explicit config ->
 *   env vars -> OS system proxy (Windows WinInet / macOS scutil) -> fast loopback probe
 * - Shell binary fallback (for custom DSH_AGY_ACP_COMMAND / mock test runners on Windows
 *   machines where Git Bash is installed but not on PATH)
 * - Automatic creation of local `dsh-bridge.md` agent definition on first launch
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { buildBridgeAgentMarkdown, DEFAULT_ALLOWED_BUILTIN_TOOLS, isManagedBridgeAgentFile } from '../tools-policy.js'

const COMMON_PROXY_PORTS = [7897, 7890, 7898, 10809, 10808, 2080, 1081]
const SYSTEM_PROXY_CACHE_MS = 15_000
const PROXY_ENV_LOWER_KEYS = new Set(['http_proxy', 'https_proxy', 'all_proxy'])
const NO_PROXY_ENV_LOWER_KEYS = new Set(['no_proxy'])
let systemProxyCache = { at: 0, value: null }

/** True when `acpCommand` looks like an automated test mock runner rather than real `agy`. */
export function isMockAcpCommand(acpCommand = process.env.DSH_AGY_ACP_COMMAND || '') {
  return /mock-agy-acp|flaky-acp/i.test(String(acpCommand || ''))
}

/** Decide whether a route should run against a local `agy` binary instead of SSH. */
export function isLocalRoute(route = {}, env = process.env) {
  const mode = String(route?.mode || '').trim().toLowerCase()
  if (mode === 'local') return true
  if (mode === 'ssh') return false
  if (env.DSH_AGY_ACP_COMMAND || env.DSH_AGY_NO_TUNNEL === '1') return true
  // Zero-config out-of-the-box default: when no SSH host is configured, use local agy
  return !String(route?.sshHost || '').trim()
}

/** Convert MSYS / Git-Bash style `/c/Users/...` paths to `C:/Users/...` on Windows. */
export function normalizePathString(raw) {
  if (!raw) return ''
  let p = String(raw).trim().replace(/^["']|["']$/g, '')
  if (process.platform === 'win32') {
    const msys = /^\/([a-zA-Z])\/(.*)$/.exec(p)
    if (msys) p = `${msys[1].toUpperCase()}:/${msys[2]}`
  }
  return p
}

/** Extract proxy URL if hardcoded in DSH_AGY_ACP_COMMAND (supports quotes and ALL_PROXY). */
export function parseProxyFromCommand(acpCommand = process.env.DSH_AGY_ACP_COMMAND || '') {
  if (!acpCommand) return ''
  const httpMatch = /(?:^|[\s;])(?:HTTPS_PROXY|HTTP_PROXY|https_proxy|http_proxy)=(?:"([^"]+)"|'([^']+)'|([^\s"';]+))/.exec(acpCommand)
  if (httpMatch) {
    return normalizeProxyUrl((httpMatch[1] ?? httpMatch[2] ?? httpMatch[3] ?? '').trim())
  }
  const allMatch = /(?:^|[\s;])(?:ALL_PROXY|all_proxy)=(?:"([^"]+)"|'([^']+)'|([^\s"';]+))/.exec(acpCommand)
  if (allMatch) {
    return normalizeProxyUrl((allMatch[1] ?? allMatch[2] ?? allMatch[3] ?? '').trim())
  }
  return ''
}

/** Normalize a host:port or URL proxy string into `scheme://host:port`. */
export function normalizeProxyUrl(raw) {
  if (!raw) return ''
  const text = String(raw).trim().replace(/^["']|["']$/g, '')
  if (!text) return ''
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) return text
  return `http://${text}`
}

/** Parse `{ host, port, protocol, url }` from a proxy URL string. */
export function parseProxyUrl(urlString) {
  const normalized = normalizeProxyUrl(urlString)
  if (!normalized) return { url: '', host: '', port: 0, protocol: '' }
  try {
    const parsed = new URL(normalized)
    const defaultPort = parsed.protocol === 'https:'
      ? 443
      : (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:' || parsed.protocol === 'socks:')
        ? 1080
        : 80
    return {
      url: normalized,
      host: parsed.hostname || '127.0.0.1',
      port: Number(parsed.port || defaultPort) || 0,
      protocol: parsed.protocol.replace(/:$/, ''),
    }
  } catch {
    return { url: '', host: '', port: 0, protocol: '' }
  }
}

/** Parse port number from a proxy URL string like http://127.0.0.1:7897. */
export function portOfProxyUrl(urlString) {
  return parseProxyUrl(urlString).port
}

/**
 * Parse Windows Registry `ProxyServer` value into an HTTP/HTTPS/SOCKS5 proxy URL.
 * Supports:
 * - `127.0.0.1:7897`
 * - `http://127.0.0.1:7897`
 * - `http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808`
 */
export function parseWindowsProxyServer(raw) {
  if (!raw) return ''
  const text = String(raw).trim()
  if (!text) return ''
  if (!text.includes('=')) {
    return normalizeProxyUrl(text)
  }
  const entries = {}
  for (const part of text.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (val) entries[key] = val
  }
  if (entries.https) return normalizeProxyUrl(entries.https)
  if (entries.http) return normalizeProxyUrl(entries.http)
  if (entries.socks) {
    const v = entries.socks
    return v.includes('://') ? v : `socks5://${v}`
  }
  return ''
}

/** Parse macOS `scutil --proxy` output into an HTTP or SOCKS5 proxy URL. */
export function parseMacOsScutilProxy(stdout = '') {
  const text = String(stdout || '')
  if (/HTTPSEnable\s*:\s*1/.test(text)) {
    const host = (/HTTPSProxy\s*:\s*([^\s]+)/.exec(text) || [])[1]
    const port = (/HTTPSPort\s*:\s*(\d+)/.exec(text) || [])[1]
    if (host && port) return `http://${host}:${port}`
  }
  if (/HTTPEnable\s*:\s*1/.test(text)) {
    const host = (/HTTPProxy\s*:\s*([^\s]+)/.exec(text) || [])[1]
    const port = (/HTTPPort\s*:\s*(\d+)/.exec(text) || [])[1]
    if (host && port) return `http://${host}:${port}`
  }
  if (/SOCKSEnable\s*:\s*1/.test(text)) {
    const host = (/SOCKSProxy\s*:\s*([^\s]+)/.exec(text) || [])[1]
    const port = (/SOCKSPort\s*:\s*(\d+)/.exec(text) || [])[1]
    if (host && port) return `socks5://${host}:${port}`
  }
  return ''
}

/** Read the OS system proxy setting (read-only, cached briefly; bypassCache refreshes cache). */
export async function readSystemProxy({ bypassCache = false, platform = process.platform, execFn = null } = {}) {
  const now = Date.now()
  if (!bypassCache && typeof execFn !== 'function' && platform === process.platform && systemProxyCache.value !== null && now - systemProxyCache.at < SYSTEM_PROXY_CACHE_MS) {
    return systemProxyCache.value
  }

  let result = ''
  try {
    if (typeof execFn === 'function') {
      result = await execFn()
    } else if (platform === 'win32') {
      const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
      const regBin = join(systemRoot, 'System32', 'reg.exe')
      const regCmd = existsSync(regBin) ? regBin : 'reg'
      const stdout = await new Promise((resolve) => {
        execFile(
          regCmd,
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
          { timeout: 2500, windowsHide: true },
          (err, out) => resolve(err ? '' : String(out || '')),
        )
      })
      const enabledMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i.exec(stdout)
      const enabled = enabledMatch ? Number.parseInt(enabledMatch[1], 16) !== 0 : false
      if (enabled) {
        const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout)
        if (serverMatch) result = parseWindowsProxyServer(serverMatch[1])
      }
    } else if (platform === 'darwin') {
      const stdout = await new Promise((resolve) => {
        execFile('scutil', ['--proxy'], { timeout: 2500 }, (err, out) => resolve(err ? '' : String(out || '')))
      })
      result = parseMacOsScutilProxy(stdout)
    }
  } catch {
    result = ''
  }

  if (typeof execFn !== 'function' && platform === process.platform) {
    systemProxyCache = { at: Date.now(), value: result }
  }
  return result
}

function rawLoopbackProbe(port, payload, host = '127.0.0.1', timeoutMs = 350) {
  return new Promise((resolve) => {
    let done = false
    let didConnect = false
    let buf = Buffer.alloc(0)
    let settleTimer = null
    const finish = (res) => {
      if (done) return
      done = true
      if (settleTimer) clearTimeout(settleTimer)
      sock.destroy()
      resolve(res)
    }
    const sock = net.createConnection({ host, port })
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => {
      didConnect = true
      if (payload) sock.write(payload)
    })
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length >= 2 && !settleTimer) {
        settleTimer = setTimeout(() => finish({ connected: true, data: buf }), 25)
        settleTimer.unref?.()
      }
    })
    sock.once('end', () => finish({ connected: didConnect, eof: true, data: buf }))
    sock.once('timeout', () => finish({ connected: didConnect, timeout: true, data: buf }))
    sock.once('error', () => finish({ connected: didConnect, data: buf }))
  })
}

function looksLikeHttpProxyConnectReply(buf) {
  const text = buf.toString('latin1')
  const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+([^\r\n]*))?/i.exec(text)
  if (!match) return false
  const status = Number(match[1])
  const reason = String(match[2] || '')
  // Ordinary web servers reject CONNECT with 400/404/405/501/3xx or serve HTML.
  if (status === 407 || status === 502 || status === 503) return true
  if (status === 400 && /proxy-authenticate|proxy-agent/i.test(text)) return true
  if (status === 200) {
    if (/connection\s+established/i.test(reason)) return true
    return !/content-type\s*:\s*text\/html/i.test(text)
  }
  if (status === 403 || status === 500) {
    return !/content-type\s*:\s*text\/html/i.test(text)
  }
  return false
}

/**
 * Verify whether a local loopback port actually speaks HTTP CONNECT proxy or SOCKS5
 * (preventing non-proxy local web servers from being hijacked as proxies, and
 * returning `socks5` rather than `http` for pure SOCKS5 ports like v2rayN 10808).
 */
export async function detectLoopbackProxyProtocol(port, host = '127.0.0.1', timeoutMs = 350) {
  const socksRes = await rawLoopbackProbe(port, Buffer.from([0x05, 0x01, 0x00]), host, timeoutMs)
  if (!socksRes.connected) return ''
  const isSocks5 = socksRes.data.length >= 2 && socksRes.data[0] === 0x05 && socksRes.data[1] !== 0xff
  // Use non-zero reserved loopback port :1 so strict proxies do not reject port 0 with 400
  const httpRes = await rawLoopbackProbe(
    port,
    Buffer.from('CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: 127.0.0.1:1\r\n\r\n'),
    host,
    timeoutMs,
  )
  if (httpRes.connected && looksLikeHttpProxyConnectReply(httpRes.data)) {
    return 'http'
  }
  return isSocks5 ? 'socks5' : ''
}

/** Fast protocol-verified loopback scan for common local proxy ports as a last-resort fallback. */
export async function probeCommonProxyPort(ports = COMMON_PROXY_PORTS, checkFn = null) {
  const probe = typeof checkFn === 'function'
    ? async (port) => {
      const res = await checkFn(port)
      if (res === 'http' || res === 'https' || res === 'socks5') return res
      return res ? 'http' : ''
    }
    : (port) => detectLoopbackProxyProtocol(port)
  const checks = await Promise.all(ports.map(async (port) => ({ port, protocol: await probe(port) })))
  const hit = checks.find((item) => Boolean(item.protocol))
  return hit ? `${hit.protocol}://127.0.0.1:${hit.port}` : ''
}

/** True when `binaryPath` is a Windows batch wrapper (`.cmd` / `.bat`). */
export function isWindowsBatchFile(binaryPath, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(binaryPath || '').trim())
}

function quoteCmdToken(token) {
  return `"${String(token ?? '').replaceAll('"', '""')}"`
}

/**
 * Build a Node `spawn` / `execFile` invocation spec safe on modern Windows Node runtimes.
 * Native `.exe` binaries run directly without a shell; `.cmd`/`.bat` shims run through
 * `cmd.exe /d /s /c` with `windowsVerbatimArguments` to avoid `spawn EINVAL` and DEP0190.
 */
export function buildExecSpec(binaryPath, args = [], { platform = process.platform, env = process.env } = {}) {
  const cleanBin = String(binaryPath || '').trim()
  const list = Array.isArray(args) ? args.map((a) => String(a ?? '')) : []
  if (!isWindowsBatchFile(cleanBin, platform)) {
    return { command: cleanBin, args: list, windowsVerbatimArguments: false }
  }
  const systemRoot = env.SystemRoot || env.windir || 'C:\\Windows'
  const defaultComSpec = join(systemRoot, 'System32', 'cmd.exe')
  const comspec = env.ComSpec || (existsSync(defaultComSpec) ? defaultComSpec : 'cmd.exe')
  const cmdLine = `"${[quoteCmdToken(cleanBin), ...list.map(quoteCmdToken)].join(' ')}"`
  return {
    command: comspec,
    args: ['/d', '/s', '/c', cmdLine],
    windowsVerbatimArguments: true,
  }
}

/**
 * Resolve the active local proxy automatically without hardcoding a port.
 *
 * Priority order:
 *   1. Explicit config (DSH_AGY_PROXY / route.proxyUrl / doctor.proxyUrl)
 *   2. Live Clash / Mihomo controller mixed-port or socks-port
 *   3. Process environment variables (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY)
 *   4. OS system proxy (Windows WinInet registry / macOS scutil)
 *   5. Legacy proxy embedded in DSH_AGY_ACP_COMMAND
 *   6. Clash TUN direct mode (no HTTP proxy port required)
 *   7. Fast common loopback port probe fallback
 */
export async function discoverActiveProxy({
  clashState = null,
  route = null,
  doctorCfg = null,
  acpCommand = process.env.DSH_AGY_ACP_COMMAND || '',
  env = process.env,
  probeFallbackPorts = true,
  readSystemProxyFn = readSystemProxy,
  probePortFn = probeCommonProxyPort,
} = {}) {
  const warnings = []
  const cmdProxy = parseProxyFromCommand(acpCommand)
  const cmdPort = portOfProxyUrl(cmdProxy)

  const clashPort = Number(clashState?.available ? clashState.mixedPort : 0) || 0
  const clashSocksPort = Number(clashState?.available ? clashState.socksPort : 0) || 0
  const activeClashPort = clashPort || clashSocksPort
  if (activeClashPort > 0 && cmdPort > 0 && cmdPort !== activeClashPort) {
    warnings.push(`环境变量 DSH_AGY_ACP_COMMAND 中写死了代理端口 ${cmdPort}，而 Clash 当前端口为 ${activeClashPort}（已自动优先采用 ${activeClashPort}；建议移除写死端口的 DSH_AGY_ACP_COMMAND 改用自动匹配）`)
  }

  const build = (rawUrl, source, extra = {}) => {
    const parsed = parseProxyUrl(rawUrl)
    return {
      url: parsed.url,
      host: parsed.host || '127.0.0.1',
      port: parsed.port,
      protocol: parsed.protocol,
      source,
      tunDirect: false,
      warnings,
      ...extra,
    }
  }

  // 1. Explicit config override
  const explicit = String(env.DSH_AGY_PROXY || route?.proxyUrl || doctorCfg?.proxyUrl || '').trim()
  if (explicit) {
    return build(explicit, 'config')
  }

  // 2. Live Clash controller mixed-port or socks-port
  if (clashPort > 0) {
    return build(`http://127.0.0.1:${clashPort}`, 'clash')
  }
  if (clashSocksPort > 0) {
    return build(`socks5://127.0.0.1:${clashSocksPort}`, 'clash')
  }

  // 3. Process environment variables
  const envProxy = String(
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '',
  ).trim()
  if (envProxy) {
    return build(envProxy, 'env')
  }

  // 4. OS system proxy
  const sysProxy = await readSystemProxyFn()
  if (sysProxy) {
    return build(sysProxy, 'system')
  }

  // 5. Legacy proxy embedded in DSH_AGY_ACP_COMMAND
  if (cmdProxy) {
    return build(cmdProxy, 'command')
  }

  // 6. Clash TUN mode (traffic captured at virtual NIC without HTTP proxy port)
  if (clashState?.available && clashState.tunEnabled) {
    return {
      url: '',
      host: '',
      port: 0,
      protocol: 'tun',
      source: 'clash_tun',
      tunDirect: true,
      warnings,
    }
  }

  // 7. Last-resort loopback probe on well-known local proxy ports
  if (probeFallbackPorts) {
    const probed = await probePortFn()
    if (probed) {
      return build(probed, 'probed')
    }
  }

  return {
    url: '',
    host: '',
    port: 0,
    protocol: '',
    source: 'none',
    tunDirect: false,
    warnings,
  }
}

function isExistingFile(filePath, existsFn, statFn) {
  if (!filePath) return false
  try {
    if (!existsFn(filePath)) return false
    if (statFn) return Boolean(statFn(filePath)?.isFile?.())
    if (existsFn === existsSync) return statSync(filePath).isFile()
    return true
  } catch {
    return false
  }
}

function isBareBinaryName(candidate) {
  return Boolean(candidate) && !/[\\/]/.test(candidate)
}

/**
 * Find the `agy` CLI executable using native Node filesystem checks (Unicode-safe,
 * avoids Windows `where.exe` CP936 mojibake for non-ASCII usernames).
 * Bare binary names are fully resolved across PATH with `isFile()` validation and `.bat` support.
 */
export function resolveAgyBinary({
  acpCommand = process.env.DSH_AGY_ACP_COMMAND || '',
  configured = '',
  env = process.env,
  platform = process.platform,
  existsFn = existsSync,
  statFn = null,
} = {}) {
  const pathEnv = String(env.PATH || env.Path || '')
  const pathDirs = pathEnv
    .split(delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  const defaultNames = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy']

  const resolveBareInPath = (bareName) => {
    const lower = bareName.toLowerCase()
    const hasWinExt = platform === 'win32' && /\.(?:exe|cmd|bat)$/i.test(lower)
    const namesToTry = hasWinExt
      ? [bareName]
      : (platform === 'win32' ? [`${bareName}.exe`, `${bareName}.cmd`, `${bareName}.bat`, bareName] : [bareName])
    for (const dir of pathDirs) {
      for (const name of namesToTry) {
        const full = join(dir, name)
        if (isExistingFile(full, existsFn, statFn)) return full
      }
    }
    return ''
  }

  let bareFallback = ''
  const explicitBin = String(configured || env.DSH_AGY_BINARY || '').trim()
  if (explicitBin) {
    const norm = normalizePathString(explicitBin)
    if (norm) {
      if (!isBareBinaryName(norm)) {
        if (isExistingFile(norm, existsFn, statFn)) return norm
      } else {
        const fromPath = resolveBareInPath(norm)
        if (fromPath) return fromPath
        bareFallback = norm
      }
    }
  }

  if (acpCommand) {
    const quoted = /"([^"]*\bagy(?:\.(?:exe|cmd|bat))?)"|'([^']*\bagy(?:\.(?:exe|cmd|bat))?)'/i.exec(acpCommand)
    if (quoted) {
      const candidate = normalizePathString(quoted[1] || quoted[2])
      if (candidate && !isBareBinaryName(candidate) && isExistingFile(candidate, existsFn, statFn)) return candidate
      if (candidate && isBareBinaryName(candidate)) {
        const fromPath = resolveBareInPath(candidate)
        if (fromPath) return fromPath
        if (!bareFallback) bareFallback = candidate
      }
    }
    const bare = /(?:^|\s)([^\s"']*\bagy(?:\.(?:exe|cmd|bat))?)(?:\s|$)/i.exec(acpCommand)
    if (bare) {
      const candidate = normalizePathString(bare[1])
      if (candidate) {
        if (!isBareBinaryName(candidate)) {
          if (isExistingFile(candidate, existsFn, statFn)) return candidate
        } else {
          const fromPath = resolveBareInPath(candidate)
          if (fromPath) return fromPath
          if (!bareFallback) bareFallback = candidate
        }
      }
    }
  }

  const home = env.USERPROFILE || env.HOME || homedir()
  const candidates = []
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    candidates.push(
      join(localAppData, 'agy', 'bin', 'agy.exe'),
      join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
      join(home, '.antigravity', 'bin', 'agy.exe'),
      join(home, '.local', 'bin', 'agy.exe'),
      join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.cmd'),
      join(appData, 'npm', 'agy.cmd'),
      join(appData, 'npm', 'agy.bat'),
    )
  } else {
    candidates.push(
      join(home, '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
    )
  }

  // Scan PATH directly in Node (Unicode-safe on Windows, validates isFile and includes .bat)
  for (const dir of pathDirs) {
    for (const name of defaultNames) {
      candidates.push(join(dir, name))
    }
  }

  for (const candidate of candidates) {
    if (isExistingFile(candidate, existsFn, statFn)) return candidate
  }
  if (bareFallback) return bareFallback
  return platform === 'win32' ? 'agy.exe' : 'agy'
}

/**
 * Find a usable POSIX `sh` binary for running explicit shell-based DSH_AGY_ACP_COMMAND.
 * On Windows, checks PATH first and then falls back to standard Git Bash installation paths
 * so machines without Git\bin on PATH still work cleanly.
 */
export function resolveShellBinary({ env = process.env, platform = process.platform, existsFn = existsSync } = {}) {
  if (platform !== 'win32') return 'sh'
  const isWslShim = (p) => /[\\/](?:system32|syswow64|windowsapps)[\\/]bash\.exe$/i.test(p)
  const pathEnv = String(env.PATH || env.Path || '')
  // 1. Prefer sh.exe on PATH
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '')
    if (!cleanDir) continue
    const full = join(cleanDir, 'sh.exe')
    try { if (existsFn(full)) return full } catch { /* ignore */ }
  }
  // 2. Standard Git Bash locations (handles machines where only Git\cmd is on PATH)
  const pf = env.ProgramFiles || 'C:\\Program Files'
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const localAppData = env.LOCALAPPDATA || join(env.USERPROFILE || env.HOME || homedir(), 'AppData', 'Local')
  const gitCandidates = [
    join(pf, 'Git', 'bin', 'sh.exe'),
    join(pf, 'Git', 'usr', 'bin', 'sh.exe'),
    join(pf86, 'Git', 'bin', 'sh.exe'),
    join(pf86, 'Git', 'usr', 'bin', 'sh.exe'),
    join(localAppData, 'Programs', 'Git', 'bin', 'sh.exe'),
  ]
  for (const candidate of gitCandidates) {
    try { if (existsFn(candidate)) return candidate } catch { /* ignore */ }
  }
  // 3. Non-WSL bash.exe on PATH
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '')
    if (!cleanDir) continue
    const full = join(cleanDir, 'bash.exe')
    if (isWslShim(full)) continue
    try { if (existsFn(full)) return full } catch { /* ignore */ }
  }
  return 'sh'
}

/** Default local `--gemini-dir` for isolating DSH bridge customizations. */
export function defaultAgyHome(route = null, env = process.env) {
  const fromEnv = String(env.DSH_AGY_LOCAL_HOME || '').trim()
  if (fromEnv) return normalizePathString(fromEnv)
  const fromRoute = String(route?.agyHome || '').trim()
  if (fromRoute && !fromRoute.startsWith('$HOME')) return normalizePathString(fromRoute)
  return join(env.USERPROFILE || env.HOME || homedir(), '.dsh', 'cache', 'antigravity-acp', 'agy-home')
}

/**
 * Ensure the local `dsh-bridge.md` agent definition and isolated `mcp_config.json`
 * exist so first-time users can run native local `agy acp` cleanly.
 * Managed or legacy auto-generated `dsh-bridge.md` files stay in sync with the
 * configured whitelist; custom hand-authored files are preserved untouched.
 */
export function ensureLocalBridgeAgent({
  agyHome = defaultAgyHome(),
  agentName = 'dsh-bridge',
  allowedTools = [...DEFAULT_ALLOWED_BUILTIN_TOOLS],
  screenshotDir = '',
} = {}) {
  const configDir = join(agyHome, 'config')
  const agentsDir = join(configDir, 'agents')
  const agentFile = join(agentsDir, `${agentName}.md`)
  mkdirSync(agentsDir, { recursive: true })
  // Keep an empty local mcp_config.json so agy never inherits unrelated global MCP servers.
  const mcpConfigFile = join(configDir, 'mcp_config.json')
  if (!existsSync(mcpConfigFile)) writeFileSync(mcpConfigFile, '', 'utf8')
  const content = buildBridgeAgentMarkdown({ agentName, allowedTools, screenshotDir })
  if (existsSync(agentFile)) {
    try {
      const existing = readFileSync(agentFile, 'utf8')
      if (!isManagedBridgeAgentFile(existing) || existing === content) return agentFile
    } catch { return agentFile }
  }
  writeFileSync(agentFile, content, 'utf8')
  return agentFile
}

function deleteEnvKeysCaseInsensitive(envObj, lowerKeySet) {
  for (const key of Object.keys(envObj)) {
    if (lowerKeySet.has(key.toLowerCase())) {
      delete envObj[key]
    }
  }
}

/** Build environment variables with automatic dynamic proxy injection (case-insensitive cleanup for Windows). */
export function buildProxyEnv(proxyUrl = '', baseEnv = process.env, { clearOnEmpty = false } = {}) {
  const env = { ...baseEnv }
  if (proxyUrl) {
    const existingNoProxyParts = []
    for (const [key, val] of Object.entries(env)) {
      if (NO_PROXY_ENV_LOWER_KEYS.has(key.toLowerCase()) && val) {
        for (const item of String(val).split(',')) {
          const t = item.trim()
          if (t) existingNoProxyParts.push(t)
        }
      }
    }
    deleteEnvKeysCaseInsensitive(env, PROXY_ENV_LOWER_KEYS)
    deleteEnvKeysCaseInsensitive(env, NO_PROXY_ENV_LOWER_KEYS)
    env.HTTP_PROXY = proxyUrl
    env.HTTPS_PROXY = proxyUrl
    env.http_proxy = proxyUrl
    env.https_proxy = proxyUrl
    const required = ['127.0.0.1', 'localhost', '::1']
    const merged = [...new Set([...existingNoProxyParts, ...required])]
    env.NO_PROXY = merged.join(',')
    env.no_proxy = env.NO_PROXY
  } else if (clearOnEmpty) {
    deleteEnvKeysCaseInsensitive(env, PROXY_ENV_LOWER_KEYS)
  }
  return env
}

/** Build a copy-ready `agy login` terminal command that routes through the plugin proxy when active. */
export function buildProxyLoginCommand(proxyUrl = '', { platform = process.platform, baseCommand = 'agy login' } = {}) {
  const cleanUrl = String(proxyUrl || '').trim()
  const cmd = String(baseCommand || 'agy login').trim() || 'agy login'
  if (!cleanUrl) return cmd
  if (platform === 'win32') {
    const psEscaped = cleanUrl.replaceAll("'", "''")
    return `$env:HTTPS_PROXY='${psEscaped}'; $env:HTTP_PROXY='${psEscaped}'; $env:ALL_PROXY=''; $env:NO_PROXY='127.0.0.1,localhost,::1'; ${cmd}`
  }
  const shEscaped = cleanUrl.replaceAll("'", "'\\''")
  return `HTTPS_PROXY='${shEscaped}' HTTP_PROXY='${shEscaped}' ALL_PROXY='' NO_PROXY='127.0.0.1,localhost,::1' ${cmd}`
}

/**
 * Determine whether an `ACP_COMMAND` string is just a standard local `agy acp`
 * wrapper with a stale hardcoded proxy port, so we can keep its flags while
 * overriding the proxy URL dynamically (supports quotes, ALL_PROXY, and `$` literals safely).
 */
export function rewriteStaleProxyInCommand(acpCommand, liveProxyUrl) {
  if (!acpCommand || !liveProxyUrl) return acpCommand
  const livePort = portOfProxyUrl(liveProxyUrl)
  const cmdPort = portOfProxyUrl(parseProxyFromCommand(acpCommand))
  if (!livePort || !cmdPort || livePort === cmdPort) return acpCommand
  return acpCommand.replace(
    /((?:^|[\s;])(?:HTTPS_PROXY|HTTP_PROXY|ALL_PROXY|https_proxy|http_proxy|all_proxy)=)(?:"([^"]+)"|'([^']+)'|([^\s"';]+))/g,
    (_match, prefix, dq, sq) => {
      if (dq !== undefined) return `${prefix}"${liveProxyUrl}"`
      if (sq !== undefined) return `${prefix}'${liveProxyUrl}'`
      return `${prefix}${liveProxyUrl}`
    },
  )
}

/**
 * Build the exact `spawn(command, args, options)` spec for local ACP startup.
 *
 * - Default (no `DSH_AGY_ACP_COMMAND`): spawns `agy.exe` / `agy` directly with
 *   full Unicode paths, dynamic proxy env vars, and zero `sh` / Git Bash dependency.
 * - Explicit `DSH_AGY_ACP_COMMAND` (e.g. mock test harnesses or custom wrappers):
 *   preserves shell execution via `resolveShellBinary()`, while auto-correcting
 *   stale hardcoded proxy ports when a live Clash port differs.
 */
export function buildLocalAgySpawnSpec({
  route = {},
  acpCommand = process.env.DSH_AGY_ACP_COMMAND || '',
  proxyUrl = '',
  allowedTools = [...DEFAULT_ALLOWED_BUILTIN_TOOLS],
  screenshotDir = '',
  env = process.env,
  platform = process.platform,
  ensureAgent = true,
  clearProxyOnEmpty = !isMockAcpCommand(acpCommand),
} = {}) {
  const spawnEnv = buildProxyEnv(proxyUrl, env, { clearOnEmpty: Boolean(clearProxyOnEmpty) })

  if (acpCommand && acpCommand.trim()) {
    const isMock = isMockAcpCommand(acpCommand)
    const rewritten = isMock
      ? acpCommand
      : rewriteStaleProxyInCommand(acpCommand, proxyUrl)
    if (!isMock && ensureAgent) {
      const agentMatch = /--agent(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(rewritten)
      if (agentMatch) {
        const parsedAgent = agentMatch[1] || agentMatch[2] || agentMatch[3]
        const homeMatch = /--gemini-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(rewritten)
        const parsedHome = homeMatch ? (homeMatch[1] || homeMatch[2] || homeMatch[3]) : defaultAgyHome(route, env)
        try {
          ensureLocalBridgeAgent({ agyHome: parsedHome, agentName: parsedAgent, allowedTools, screenshotDir })
        } catch { /* best effort */ }
      }
    }
    const shBin = resolveShellBinary({ env, platform })
    return {
      launchKind: isMockAcpCommand(acpCommand) ? 'mock-local' : 'command-local',
      command: shBin,
      args: ['-c', rewritten],
      env: spawnEnv,
      windowsVerbatimArguments: false,
      agyBinary: resolveAgyBinary({ acpCommand: rewritten, configured: route.agyBinary, env, platform }),
      proxyUrl,
    }
  }

  const agyBinary = resolveAgyBinary({ configured: route.agyBinary, env, platform })
  const agyHome = defaultAgyHome(route, env)
  const agentName = String(route.agent || 'dsh-bridge').trim() || 'dsh-bridge'
  if (ensureAgent) {
    try {
      ensureLocalBridgeAgent({ agyHome, agentName, allowedTools, screenshotDir })
    } catch { /* best effort; agy still runs without custom dir if unwritable */ }
  }

  const args = [
    'acp',
    '--process-per-session',
    '--dangerously-skip-permissions',
    '--disable-telemetry',
    '--include-default-customizations=false',
    '--gemini-dir',
    agyHome,
    '--agent',
    agentName,
  ]
  const execSpec = buildExecSpec(agyBinary, args, { platform, env })

  return {
    launchKind: 'native-local',
    command: execSpec.command,
    args: execSpec.args,
    windowsVerbatimArguments: execSpec.windowsVerbatimArguments,
    env: spawnEnv,
    agyBinary,
    agyHome,
    agentName,
    proxyUrl,
  }
}
