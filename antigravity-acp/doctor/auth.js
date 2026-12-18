/**
 * Non-intrusive Antigravity CLI authentication checker.
 *
 * Strictly obeys the hint-only policy: never opens a browser automatically.
 * Carefully distinguishes network/proxy failures during token verification
 * (e.g. `Post "https://oauth2.googleapis.com/token": EOF`) from genuine
 * logged-out / expired OAuth state so users never get false logout prompts.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const NETWORK_ERR_PATTERN = /EOF|timed? ?out|context deadline|connection refused|connection reset|no such host|proxyconnect|tls|handshake|dial tcp|network is unreachable|bad gateway|service unavailable|ECONNREFUSED|ECONNRESET|ETIMEDOUT|\b502\b|\b503\b|\b504\b/i
const AUTH_ERR_PATTERN = /not signed in|not logged in|invalid_grant|token.*expired|unauthorized|authentication required|no saved credentials|no credentials|please run.*agy login|\b401\b/i

/** Convert MSYS2/Git-Bash paths like `/c/Users/...` into `C:/Users/...` on Windows. */
function normalizeBashPath(rawPath) {
  if (!rawPath) return ''
  const trimmed = String(rawPath).trim().replace(/^["']|["']$/g, '')
  if (process.platform === 'win32') {
    const msys = /^\/([a-zA-Z])\/(.*)$/.exec(trimmed)
    if (msys) return `${msys[1].toUpperCase()}:/${msys[2]}`
  }
  return trimmed
}

/** Resolve the local `agy` binary path from DSH_AGY_ACP_COMMAND, env, or standard install paths. */
export function resolveAgyBinary(acpCommand = process.env.DSH_AGY_ACP_COMMAND || '') {
  if (process.env.DSH_AGY_BIN) return normalizeBashPath(process.env.DSH_AGY_BIN)
  if (acpCommand) {
    // Match quoted or unquoted path ending in agy or agy.exe
    const quoted = /"([^"]*\bagy(?:\.exe)?)"/i.exec(acpCommand) ?? /'([^']*\bagy(?:\.exe)?)'/i.exec(acpCommand)
    if (quoted) {
      const candidate = normalizeBashPath(quoted[1])
      if (candidate && existsSync(candidate)) return candidate
    }
    const bare = /(?:^|\s)([^\s"']*\bagy(?:\.exe)?)(?:\s|$)/i.exec(acpCommand)
    if (bare) {
      const candidate = normalizeBashPath(bare[1])
      if (candidate && (candidate === 'agy' || candidate === 'agy.exe' || existsSync(candidate))) return candidate
    }
  }
  if (process.platform === 'win32') {
    const winDefault = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    if (existsSync(winDefault)) return winDefault
  } else {
    const unixDefault = join(homedir(), '.local', 'bin', 'agy')
    if (existsSync(unixDefault)) return unixDefault
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy'
}

/** Extract proxy URL if hardcoded in DSH_AGY_ACP_COMMAND (e.g. HTTPS_PROXY=http://127.0.0.1:7897). */
export function parseProxyFromCommand(acpCommand = process.env.DSH_AGY_ACP_COMMAND || '') {
  if (!acpCommand) return ''
  const match = /(?:HTTPS_PROXY|HTTP_PROXY|https_proxy|http_proxy)=([^\s"']+)/.exec(acpCommand)
  return match ? match[1].trim() : ''
}

/** Parse port number from a proxy URL string like http://127.0.0.1:7897. */
export function portOfProxyUrl(urlString) {
  if (!urlString) return 0
  try {
    const parsed = new URL(urlString.includes('://') ? urlString : `http://${urlString}`)
    return Number(parsed.port || 0) || 0
  } catch {
    return 0
  }
}

/** Classify raw `agy login --status` exit code & combined output. */
export function classifyAuthOutput({ code, stdout = '', stderr = '', spawnError = null }) {
  const combined = [stdout, stderr].map((s) => String(s || '').trim()).filter(Boolean).join('\n')
  if (spawnError?.code === 'ENOENT') {
    return {
      status: 'binary_missing',
      ok: false,
      email: null,
      message: '未找到本地 agy 可执行文件',
      hint: '请确认 agy CLI 已安装并在 PATH 或 DSH_AGY_ACP_COMMAND 中配置正确。',
      raw: combined || spawnError.message,
    }
  }
  if (code === 0) {
    const emailMatch = /signed in as\s+([^\s(]+)/i.exec(combined) ?? /([\w.+-]+@[\w.-]+\.[a-zA-Z]{2,})/.exec(combined)
    return {
      status: 'signed_in',
      ok: true,
      email: emailMatch ? emailMatch[1] : null,
      message: combined || '已登录',
      raw: combined,
    }
  }
  if (NETWORK_ERR_PATTERN.test(combined) || spawnError?.killed) {
    return {
      status: 'network_error',
      ok: false,
      email: null,
      message: combined || '校验登录状态时网络超时/中断',
      hint: '校验 Google OAuth 时遇到代理/网络波动，并非账号掉线；优先检查或切换 Clash 节点。',
      raw: combined,
    }
  }
  if (AUTH_ERR_PATTERN.test(combined) || code === 1) {
    return {
      status: 'logged_out',
      ok: false,
      email: null,
      message: combined || 'agy 未登录或凭证已失效',
      loginCommand: 'agy login',
      hint: '检测到 agy 命令行登录状态已失效。请在终端执行 `agy login` 重新完成 Google 授权登录，完成后重试对话即可。',
      raw: combined,
    }
  }
  return {
    status: 'unknown',
    ok: false,
    email: null,
    message: combined || `agy login --status 退出码 ${code}`,
    raw: combined,
  }
}

/**
 * Run `agy login --status` with the currently active proxy URL.
 * Never opens a browser or modifies user credentials.
 */
export function checkAgyAuth({ agyBinary = resolveAgyBinary(), proxyUrl = '', timeoutMs = 10_000, execFn = null } = {}) {
  if (typeof execFn === 'function') {
    return Promise.resolve(execFn({ agyBinary, proxyUrl, timeoutMs })).then(classifyAuthOutput)
  }
  const env = { ...process.env }
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl
    env.HTTPS_PROXY = proxyUrl
    env.http_proxy = proxyUrl
    env.https_proxy = proxyUrl
    env.NO_PROXY = env.NO_PROXY || '127.0.0.1,localhost,::1'
  }
  return new Promise((resolve) => {
    execFile(agyBinary, ['login', '--status'], {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve(classifyAuthOutput({
        code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        spawnError: error && typeof error.code !== 'number' ? error : null,
      }))
    })
  })
}
