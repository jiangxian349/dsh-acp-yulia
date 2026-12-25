/**
 * Non-intrusive Antigravity CLI authentication checker.
 *
 * Strictly obeys the hint-only policy: never opens a browser automatically.
 * Carefully distinguishes network/proxy failures during token verification
 * (e.g. `Post "https://oauth2.googleapis.com/token": EOF`) from genuine
 * logged-out / expired OAuth state so users never get false logout prompts.
 */
import { execFile } from 'node:child_process'
import {
  buildExecSpec,
  buildProxyEnv,
  parseProxyFromCommand,
  portOfProxyUrl,
  resolveAgyBinary as resolveAgyBinaryFromEnv,
} from './env.js'

const NETWORK_ERR_PATTERN = /EOF|timed? ?out|context deadline|connection refused|connection reset|no such host|proxyconnect|proxy authentication|\b(?:407|502|503)\b|x509|certificate|dial tcp|wsarecv|wsasend|forcibly closed|broken pipe|socks|tls|handshake|network is unreachable|temporary failure|i\/o timeout|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EHOSTUNREACH|ECONNABORTED/i
const AUTH_ERR_PATTERN = /not signed in|not logged in|not authenticated|logged out|no saved credentials|no credentials|invalid_grant|token expired|unauthenticated|authentication required|please run.*agy login/i

export { parseProxyFromCommand, portOfProxyUrl }

/** Resolve the local `agy` binary path with full Unicode support. */
export function resolveAgyBinary(acpCommandOrOptions = process.env.DSH_AGY_ACP_COMMAND || '') {
  if (acpCommandOrOptions !== null && typeof acpCommandOrOptions === 'object') {
    return resolveAgyBinaryFromEnv(acpCommandOrOptions)
  }
  return resolveAgyBinaryFromEnv({ acpCommand: String(acpCommandOrOptions || '') })
}

function makeLoggedOutResult(combined) {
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

/** Classify raw `agy login --status` exit code & combined output. */
export function classifyAuthOutput({ code, stdout = '', stderr = '', spawnError = null }) {
  const combined = [stdout, stderr].map((s) => String(s || '').trim()).filter(Boolean).join('\n')
  if (spawnError?.code === 'ENOENT') {
    return {
      status: 'binary_missing',
      ok: false,
      email: null,
      message: '未找到本地 agy 可执行文件',
      hint: '请确认已安装 Antigravity CLI（agy）并加入 PATH，或在配置中指定 agyBinary。',
      raw: combined || spawnError.message,
    }
  }
  if (code === 0 && !spawnError?.killed && !spawnError?.signal) {
    if (AUTH_ERR_PATTERN.test(combined)) {
      return makeLoggedOutResult(combined)
    }
    const emailMatch = /signed in as\s+([^\s(]+)/i.exec(combined) ?? /([\w.+-]+@[\w.-]+\.[a-zA-Z]{2,})/.exec(combined)
    return {
      status: 'signed_in',
      ok: true,
      email: emailMatch ? emailMatch[1] : null,
      message: combined || '已登录',
      raw: combined,
    }
  }
  if (NETWORK_ERR_PATTERN.test(combined) || spawnError?.killed || spawnError?.signal) {
    return {
      status: 'network_error',
      ok: false,
      email: null,
      message: combined || '校验登录状态时网络超时/中断',
      hint: '校验 Google OAuth 时遇到代理/网络波动，并非账号掉线；优先检查或切换代理节点。',
      raw: combined,
    }
  }
  if (AUTH_ERR_PATTERN.test(combined)) {
    return makeLoggedOutResult(combined)
  }
  if (!combined && code === 1) {
    return {
      status: 'unknown',
      ok: false,
      email: null,
      message: 'agy login --status 异常退出（无输出，退出码 1）',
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
  const env = buildProxyEnv(proxyUrl, process.env, { clearOnEmpty: true })
  const spec = buildExecSpec(agyBinary, ['login', '--status'], { env })
  return new Promise((resolve) => {
    execFile(spec.command, spec.args, {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      maxBuffer: 256 * 1024,
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      const preserveSpawnError = Boolean(error && (typeof error.code !== 'number' || error.killed || error.signal))
      resolve(classifyAuthOutput({
        code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        spawnError: preserveSpawnError ? error : null,
      }))
    })
  })
}
