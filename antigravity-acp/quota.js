/**
 * Host half of the Antigravity subscription surface.
 *
 * Supports two quota sources seamlessly:
 *  1. Remote HTTP quota bridge (`route.quotaUrl` + `route.quotaCredential`) for SSH deployments;
 *  2. Native local CLI (`agy -p "/usage" --output-format json` + `agy login --status`)
 *     for local deployments — zero extra bridge service required!
 *
 * Two caches keep the settings panel instant:
 *  - this host keeps the last payload and answers stale-while-revalidate (with `force: true`
 *    bypassing cache when the user clicks Refresh);
 *  - the client keeps the last payload in localStorage and renders it before any request returns.
 */
import { execFile } from 'node:child_process'
import { doctorConfig, routes } from './deployment.js'
import { checkAgyAuth } from './doctor/auth.js'
import { getClashState } from './doctor/clash.js'
import { formatQuotaError, formatQuotaGroupName, formatQuotaWindowLabel } from './errors.js'
import {
  buildExecSpec,
  buildProxyEnv,
  defaultAgyHome,
  discoverActiveProxy,
  isLocalRoute,
  isMockAcpCommand,
  resolveAgyBinary,
} from './doctor/env.js'

const FRESH_OK_MS = 60_000
const FRESH_ERR_MS = 5_000
const AUTH_CACHE_MS = 30 * 60_000
const LOCAL_USAGE_TIMEOUT_MS = 25_000
const LOCAL_FALLBACK_USAGE_TIMEOUT_MS = 20_000

async function bridgeJson(credentials, route, path, timeoutMs = 120_000) {
  if (!route.quotaUrl || !route.quotaCredential) {
    throw new Error('quota bridge is not configured')
  }
  const credential = await credentials.resolve(route.quotaCredential)
  if (credential === undefined) throw new Error('quota credential is not configured')
  const response = await fetch(`${route.quotaUrl}${path}`, {
    headers: { authorization: `Bearer ${credential.value}` },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`bridge ${path} returned HTTP ${response.status}`)
  return JSON.parse(text)
}

function clampFraction(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(1, value))
}

export function groupsOf(usage) {
  const groups = usage?.command?.data?.groups ?? usage?.data?.groups ?? usage?.groups ?? []
  const windowRank = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2)
  return groups.map((group) => ({
    name: formatQuotaGroupName(group.name ?? group.displayName ?? 'Quota'),
    description: group.description ?? '',
    windows: (Array.isArray(group.buckets) ? group.buckets : []).map((bucket) => {
      const rawRemaining = typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction
        : typeof bucket.remainingFraction === 'number' ? bucket.remainingFraction : null
      return {
        id: bucket.id ?? bucket.window,
        window: bucket.window ?? '',
        label: formatQuotaWindowLabel(bucket.window, bucket.name ?? bucket.window ?? ''),
        note: bucket.description ?? '',
        remaining: clampFraction(rawRemaining),
        resetTime: bucket.reset_time ?? bucket.resetTime ?? null,
      }
    }).sort((a, b) => windowRank(a.window) - windowRank(b.window)),
  }))
}

function pickGemini(groups) {
  return groups.find((group) => /gemini/i.test(group.name))
    ?? groups.find((group) => !/claude|gpt/i.test(group.name))
    ?? null
}

function pickClaude(groups) {
  return groups.find((group) => /claude|gpt/i.test(group.name)) ?? null
}

function windowPair(group) {
  if (!group) return null
  const findWindow = (window) => group.windows.find((item) => item.window === window) ?? null
  return {
    name: group.name,
    fiveHour: findWindow('5h'),
    weekly: findWindow('weekly'),
  }
}

export function publicStatus(account, usage, models, transport = 'tunnel') {
  const groups = groupsOf(usage)
  const gemini = pickGemini(groups)
  const claude = pickClaude(groups)
  return {
    ok: true,
    account: { email: account?.email ?? null, auth: account?.auth ?? null },
    models: Array.isArray(models) ? models : [],
    groups,
    gemini: windowPair(gemini),
    claude: windowPair(claude),
    security: { transport },
  }
}

/** Parse raw stdout/stderr from local `agy -p "/usage" --output-format json`. */
export function parseLocalUsageOutput({ code = 0, stdout = '', stderr = '', spawnError = null }) {
  if (spawnError?.code === 'ENOENT') {
    return { ok: false, kind: 'binary_missing', error: '未找到本地 agy 可执行文件，无法读取额度' }
  }
  const rawOut = String(stdout ?? '').trim()
  const rawErr = String(stderr ?? '').trim()
  let parsed = null
  if (rawOut) {
    // agy may emit warnings before/after single-line or pretty-printed JSON.
    try {
      parsed = JSON.parse(rawOut)
    } catch {
      const lastClose = rawOut.lastIndexOf('}')
      if (lastClose > 0) {
        let start = rawOut.indexOf('{')
        while (start !== -1 && start < lastClose) {
          try {
            const candidate = JSON.parse(rawOut.slice(start, lastClose + 1))
            if (candidate && typeof candidate === 'object') {
              parsed = candidate
              break
            }
          } catch { /* try next opening brace */ }
          start = rawOut.indexOf('{', start + 1)
        }
      }
      if (!parsed) {
        const lines = rawOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse()
        for (const line of lines) {
          if (!line.startsWith('{')) continue
          try { parsed = JSON.parse(line); break } catch { /* continue */ }
        }
      }
    }
  }
  if (parsed && parsed.status === 'SUCCESS') {
    const groups = groupsOf(parsed)
    if (groups.length > 0) return { ok: true, usage: parsed }
    return { ok: false, kind: 'empty', error: '上游已响应，但暂未返回任何订阅额度分组数据（请稍后重试或确认账号订阅状态）' }
  }
  const errText = String(parsed?.error || rawErr || rawOut || spawnError?.message || `agy /usage 退出码 ${code}`).trim()
  if (/\b407\b|proxy[\s_-]?auth|SOCKS5 代理.*认证|HTTP 代理而非 SOCKS5|SOCKS5 代理而非 HTTP/i.test(errText)) {
    return { ok: false, kind: 'network', error: formatQuotaError(errText) }
  }
  if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login/i.test(errText)) {
    return { ok: false, kind: 'auth', error: 'agy 登录态已失效，请在终端运行 agy login 重新登录后刷新额度' }
  }
  if (/EOF|timed? ?out|ETIMEDOUT|TLS|handshake|proxyconnect|ECONNREFUSED|ECONNRESET|socket/i.test(errText) || spawnError?.killed) {
    return { ok: false, kind: 'network', error: '通过本地代理查询额度超时或连接中断，请单击重试或在设置页点击「诊断并修复」切换代理节点' }
  }
  return { ok: false, kind: 'unknown', error: formatQuotaError(errText.slice(0, 160)) }
}

/** Parse common relative duration expressions (such as 2h 30m or 45 minutes) into milliseconds. */
function parseRelativeDurationMs(text) {
  const clean = String(text ?? '').trim()
  if (!clean) return null
  if (!/^(?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s*,?\s*|\s+and\s+)?)+$/i.test(clean)) {
    return null
  }
  const unitRe = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi
  let totalMs = 0
  let matched = false
  let m
  while ((m = unitRe.exec(clean)) !== null) {
    const val = Number(m[1])
    if (!Number.isFinite(val)) return null
    matched = true
    const unit = m[2].toLowerCase()
    if (unit.startsWith('d')) totalMs += val * 86_400_000
    else if (unit.startsWith('h')) totalMs += val * 3_600_000
    else if (unit.startsWith('m')) totalMs += val * 60_000
    else if (unit.startsWith('s')) totalMs += val * 1_000
  }
  return matched && Number.isFinite(totalMs) && totalMs >= 0 ? Math.round(totalMs) : null
}

/**
 * Convert reset expressions emitted by `agy acp` `/usage` into ISO UTC strings.
 * Handles ISO timestamps, explicit UTC/GMT/numeric offsets, local Go timezone
 * abbreviations (interpreted in the local system timezone), optional leading
 * "at "/"in " prefixes, and common relative durations.
 */
export function parseAcpResetTime(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  const text = trimmed.replace(/^(?:at|in)\s+/i, '').trim()
  if (!text) return null
  const relMs = parseRelativeDurationMs(text)
  if (relMs !== null) {
    return new Date(Date.now() + relMs).toISOString()
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const ms = Date.parse(text)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+(.+))?$/.exec(text)
  if (!m) return trimmed
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = m[6] ? Number(m[6]) : 0
  const tz = (m[7] ?? '').trim()
  if (tz === 'UTC' || tz === 'GMT' || tz === 'Z') {
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second)).toISOString()
  }
  const off = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(tz)
  if (off) {
    const sign = off[1] === '-' ? -1 : 1
    const oh = Number(off[2])
    const om = off[3] ? Number(off[3]) : 0
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - sign * (oh * 60 + om) * 60_000
    return new Date(utcMs).toISOString()
  }
  // Local Go abbreviation or omitted tz: interpret in local system timezone.
  const local = new Date(year, month - 1, day, hour, minute, second)
  return Number.isFinite(local.getTime()) ? local.toISOString() : trimmed
}

/** Build a deterministic non-empty slug for ASCII and non-ASCII window labels. */
function normalizeWindowSlug(label, fallbackIndex) {
  if (/five\s*hour|5\s*h|五小时|5\s*小时/i.test(label)) return '5h'
  if (/week|周额度|每周/i.test(label)) return 'weekly'
  const ascii = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
  if (ascii) return ascii
  const unicode = label.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '')
  return unicode || `window_${fallbackIndex}`
}

/**
 * Parse the structured markdown emitted by `agy acp` `/usage` into the same `usage` object
 * shape produced by `agy -p /usage --output-format json`.
 */
export function parseAcpUsageMarkdown(text) {
  const raw = String(text ?? '').trim()
  if (!raw) {
    return { ok: false, kind: 'unparsed', error: '读取额度返回空结果，请稍后单击重试或在设置页点击「立即诊断」' }
  }
  if (/\b407\b|proxy[\s_-]?auth|SOCKS5 代理.*认证|HTTP 代理而非 SOCKS5|SOCKS5 代理而非 HTTP/i.test(raw)) {
    return { ok: false, kind: 'network', deterministic: true, error: formatQuotaError(raw) }
  }
  if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login/i.test(raw)) {
    return { ok: false, kind: 'auth', error: 'agy 登录态已失效，请在终端运行 agy login 重新登录后刷新额度' }
  }
  if (/(?:\bEOF\b|TLS\s+handshake|context deadline exceeded|timed?\s*out|ECONNREFUSED|ECONNRESET|connection reset|proxyconnect|UNAVAILABLE)/i.test(raw) && !/^###\s*Quota\b/im.test(raw)) {
    return { ok: false, kind: 'network', error: formatQuotaError(raw) }
  }
  const quotaHeading = /^###\s*Quota\b/im.exec(raw)
  const section = quotaHeading ? raw.slice(quotaHeading.index + quotaHeading[0].length) : raw
  const groups = []
  let current = null
  for (const line of section.split(/\r?\n/)) {
    const trimmedLine = line.trim()
    if (quotaHeading && /^###\s+/.test(trimmedLine)) break
    const bulletGroupMatch = /^\s*[-*]\s+\*\*(.+?)\*\*(?:\s*[（(][^）)]*[）)])?\s*[:：]?\s*$/.exec(line)
    const h4GroupMatch = /^\s*####\s+(.+?)(?:\s*[（(][^）)]*[）)])?\s*[:：]?\s*$/.exec(line)
    const rawGroup = (bulletGroupMatch?.[1] ?? h4GroupMatch?.[1] ?? '').trim().replace(/[:：]+$/, '').trim()
    if (rawGroup) {
      current = { name: formatQuotaGroupName(rawGroup), description: '', buckets: [] }
      groups.push(current)
      continue
    }
    if (!current) continue
    const bucketMatch = /^\s*[-*]\s+([^:：]+)[:：]\s*(\d+(?:\.\d+)?)%(?:\s*[（(]\s*resets?\s+([^)）]+)[)）])?/i.exec(line)
    if (!bucketMatch) continue
    const label = bucketMatch[1].trim()
    const pct = Number(bucketMatch[2])
    if (!Number.isFinite(pct)) continue
    const resetRaw = bucketMatch[3] ? bucketMatch[3].trim() : ''
    const window = normalizeWindowSlug(label, current.buckets.length + 1)
    const groupSlug = current.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      || current.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
      || 'quota'
    current.buckets.push({
      id: `${groupSlug}-${window}`,
      name: formatQuotaWindowLabel(window, label),
      description: '',
      window,
      remaining_fraction: clampFraction(pct / 100),
      reset_time: resetRaw ? parseAcpResetTime(resetRaw) : null,
    })
  }
  const nonEmpty = groups.filter((g) => g.buckets.length > 0)
  if (nonEmpty.length === 0) {
    return { ok: false, kind: 'unparsed', error: formatQuotaError(raw.slice(0, 160)) }
  }
  return {
    ok: true,
    usage: {
      status: 'SUCCESS',
      command: { name: 'usage', data: { groups: nonEmpty } },
    },
  }
}

function runLocalUsageCli({ agyBinary, proxyUrl = '', agyHome = '', timeoutMs = LOCAL_USAGE_TIMEOUT_MS, execFn = null }) {
  if (typeof execFn === 'function') {
    return Promise.resolve(execFn({ agyBinary, proxyUrl, agyHome, timeoutMs })).then(parseLocalUsageOutput)
  }
  const env = buildProxyEnv(proxyUrl, process.env, { clearOnEmpty: true })
  const cliArgs = [
    '--no-server',
    '--include-default-customizations=false',
    ...(agyHome ? ['--gemini-dir', String(agyHome)] : []),
    '-p',
    '/usage',
    '--output-format',
    'json',
  ]
  const spec = buildExecSpec(agyBinary, cliArgs, { env })
  return new Promise((resolve) => {
    // `--no-server` keeps the legacy fallback from spawning a detached shared `agy` server.
    execFile(spec.command, spec.args, {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      const preserveSpawnError = Boolean(error && (typeof error.code !== 'number' || error.killed || error.signal))
      resolve(parseLocalUsageOutput({
        code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        spawnError: preserveSpawnError ? error : null,
      }))
    })
  })
}

/** Classify deterministic ACP errors where spawning CLI fallback would only double-wait. */
function classifyDeterministicAcpFailure(errText) {
  const text = String(errText ?? '').trim()
  if (!text) return null
  if (/\b407\b|proxy[\s_-]?auth|SOCKS5 代理.*认证|HTTP 代理而非 SOCKS5|SOCKS5 代理而非 HTTP/i.test(text)) {
    return { ok: false, kind: 'network', error: formatQuotaError(text) }
  }
  if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login/i.test(text)) {
    return { ok: false, kind: 'auth', error: 'agy 登录态已失效，请在终端运行 agy login 重新登录后刷新额度' }
  }
  if (/ENOENT|binary_missing|未找到可执行文件|未找到本地 agy|cannot find the file specified/i.test(text)) {
    return { ok: false, kind: 'binary_missing', error: '未找到本地 agy 可执行文件，无法读取额度' }
  }
  if (/ECONNREFUSED|proxyconnect|拒绝连接/i.test(text)) {
    return { ok: false, kind: 'network', error: formatQuotaError(text) }
  }
  if (/timed? ?out|timeout|ETIMEDOUT|DEADLINE_EXCEEDED|deadline/i.test(text)) {
    return { ok: false, kind: 'timeout', error: formatQuotaError(text) }
  }
  return null
}

/** Cached signed-in email per route so repeated background quota refreshes do not re-spawn `agy login --status`. */
const authCache = new Map()

/**
 * Collect real-time subscription quota for a local route (no HTTP quota bridge needed).
 * Prefers in-band `agy acp` `/usage` on the isolated `runtime.link` (zero MCP spawns, zero
 * Windows console flash); falls back to standalone `agy --no-server -p /usage` only
 * when ACP is unavailable or `deps.execUsage` is injected.
 */
export async function collectLocalRoute(route, deps = {}) {
  const epoch = cache.epoch
  const label = { id: route.id, provider: route.provider, name: route.providerName }
  const allowMockQuota = Boolean(deps.allowMockAcp || process.env.DSH_AGY_ALLOW_MOCK_QUOTA === '1')
  if (!deps.execUsage && !deps.checkAuth && !deps.queryAcpUsage && !allowMockQuota && isMockAcpCommand()) {
    return { ...label, ok: false, error: '当前处于测试桩模式（跳过本机额度查询）' }
  }

  const readClash = deps.getClashState ?? getClashState
  const findProxy = deps.discoverActiveProxy ?? discoverActiveProxy
  const runUsage = deps.execUsage
    ? (opts) => runLocalUsageCli({ ...opts, execFn: deps.execUsage })
    : runLocalUsageCli

  let proxyPromise
  const resolveProxyUrl = () => {
    if (!proxyPromise) {
      proxyPromise = (async () => {
        try {
          if (deps.runtime?.proxyManager && !isMockAcpCommand()) {
            return await deps.runtime.proxyManager.getGatewayUrl()
          }
          const cfg = doctorConfig()
          const clash = await readClash(cfg.clash).catch(() => null)
          const proxy = await findProxy({ clashState: clash, route, doctorCfg: cfg })
          return proxy.url || ''
        } catch {
          return ''
        }
      })()
    }
    return proxyPromise
  }

  const agyBinary = deps.agyBinary ?? resolveAgyBinary({ configured: route.agyBinary })
  const authKey = String(route.id || route.provider || 'primary')
  const useAuthCache = deps.useAuthCache ?? !deps.checkAuth
  const cachedAuthEntry = useAuthCache ? authCache.get(authKey) : undefined
  const hasFreshAuth = Boolean(
    !deps.force
    && cachedAuthEntry
    && cachedAuthEntry.res?.status === 'signed_in'
    && Date.now() - cachedAuthEntry.at < AUTH_CACHE_MS,
  )
  const fetchAuth = async () => {
    if (hasFreshAuth) return cachedAuthEntry.res
    if (!deps.checkAuth && isMockAcpCommand()) {
      return { status: 'signed_in', ok: true, email: null }
    }
    const proxyUrl = await resolveProxyUrl()
    const runAuth = deps.checkAuth ?? checkAgyAuth
    const res = await runAuth({ agyBinary, proxyUrl, timeoutMs: 10_000 })
      .catch(() => ({ status: 'unknown', ok: false, email: null }))
    if (useAuthCache && epoch === cache.epoch) {
      if (res?.status === 'signed_in') {
        authCache.set(authKey, { at: Date.now(), res })
      } else if (res?.status === 'logged_out') {
        authCache.delete(authKey)
      }
    }
    return res
  }

  const acpQueryFn = !deps.execUsage
    ? (typeof deps.queryAcpUsage === 'function'
      ? deps.queryAcpUsage
      : (typeof deps.runtime?.queryLocalUsage === 'function'
        ? (opts) => deps.runtime.queryLocalUsage(opts)
        : null))
    : null

  let usageRes = null
  let authRes = null
  let modelsRefreshedByAcp = false
  let acpFallbackErr = ''

  if (acpQueryFn) {
    const [acpRaw, authOut] = await Promise.all([
      Promise.resolve(acpQueryFn({ refreshModels: Boolean(deps.force), epoch }))
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) })),
      fetchAuth(),
    ])
    authRes = authOut
    modelsRefreshedByAcp = Boolean(acpRaw?.modelsRefreshed)
    if (acpRaw?.ok) {
      const parsed = parseAcpUsageMarkdown(acpRaw.text)
      if (parsed.ok) {
        usageRes = parsed
      } else if (parsed.kind === 'auth') {
        if (epoch === cache.epoch) authCache.delete(authKey)
        usageRes = parsed
      } else if (parsed.deterministic) {
        usageRes = parsed
      } else {
        acpFallbackErr = parsed.error || ''
      }
    } else if (acpRaw?.error) {
      const deterministic = classifyDeterministicAcpFailure(acpRaw.error)
      if (deterministic) {
        if (deterministic.kind === 'auth' && epoch === cache.epoch) authCache.delete(authKey)
        usageRes = deterministic
      } else {
        acpFallbackErr = String(acpRaw.error)
      }
    }
  }

  if (!usageRes) {
    if (deps.runtime?.stopping || epoch !== cache.epoch) return { ...label, ok: false, error: '额度查询已取消' }
    const proxyUrl = await resolveProxyUrl()
    const agyHome = deps.agyHome ?? deps.runtime?.link?.agyHome ?? defaultAgyHome(route)
    const refreshModelsTask = deps.force && !modelsRefreshedByAcp && typeof deps.runtime?.refreshModels === 'function'
      ? deps.runtime.refreshModels({ force: true, reason: 'quota-refresh' }).catch(() => null)
      : Promise.resolve(null)
    const cliTimeoutMs = acpQueryFn ? LOCAL_FALLBACK_USAGE_TIMEOUT_MS : LOCAL_USAGE_TIMEOUT_MS
    const [cliUsage, authOut] = await Promise.all([
      runUsage({ agyBinary, proxyUrl, agyHome, timeoutMs: cliTimeoutMs }),
      authRes ? Promise.resolve(authRes) : fetchAuth(),
      refreshModelsTask,
    ])
    usageRes = cliUsage
    if (!usageRes.ok && usageRes.kind === 'unknown' && acpFallbackErr) {
      usageRes = { ...usageRes, error: formatQuotaError(acpFallbackErr) }
    }
    authRes = authOut
    if (usageRes?.kind === 'auth' && epoch === cache.epoch) authCache.delete(authKey)
  }

  if (!usageRes.ok) {
    return {
      ...label,
      ok: false,
      account: authRes?.email ? { email: authRes.email, auth: 'google-oauth' } : undefined,
      error: usageRes.error,
      security: { transport: 'local' },
    }
  }

  const liveModels = typeof deps.runtime?.catalog?.list === 'function' ? deps.runtime.catalog.list() : []
  const sourceModels = liveModels.length > 0
    ? liveModels
    : (Array.isArray(route.models) && route.models.length > 0
      ? route.models
      : (route.modelId ? [{ id: route.modelId, name: route.modelName || route.modelId }] : []))
  const models = sourceModels.map((m) => ({
    id: m.id,
    name: m.name,
    provider: route.provider,
    providerName: route.providerName,
    efforts: Array.isArray(m.efforts) ? m.efforts : [],
    effortLabels: m.effortLabels ?? {},
    defaultEffort: m.defaultEffort,
  }))
  const account = {
    email: authRes?.email ?? null,
    auth: authRes?.status === 'signed_in' ? 'google-oauth' : (acpQueryFn ? 'google-oauth' : null),
  }
  return { ...label, ...publicStatus(account, usageRes.usage, models, 'local') }
}

/** Last payload with epoch-isolated in-flight deduplication. */
const cache = { at: 0, payload: undefined, epoch: 0, inFlightMeta: null }

/** Clear cached quota snapshot and advance epoch so stale in-flight requests cannot overwrite fresh state. */
export function invalidateQuotaCache() {
  cache.epoch += 1
  cache.at = 0
  cache.payload = undefined
  cache.inFlightMeta = null
  authCache.clear()
}

function runtimeForRoute(runtimes, route) {
  if (!Array.isArray(runtimes) || runtimes.length === 0) return null
  return runtimes.find((r) => r?.route?.id === route.id && r?.route?.provider === route.provider)
    ?? runtimes.find((r) => r?.route?.provider === route.provider)
    ?? null
}

async function collectRoute(ctx, route, { runtimes = [], force = false } = {}) {
  const label = { id: route.id, provider: route.provider, name: route.providerName }
  const runtime = runtimeForRoute(runtimes, route)
  if (route.quotaUrl && route.quotaCredential) {
    const epoch = cache.epoch
    try {
      const [account, usage, catalogue] = await Promise.all([
        bridgeJson(ctx.credentials, route, '/v1/account'),
        bridgeJson(ctx.credentials, route, '/v1/usage', 150_000),
        bridgeJson(ctx.credentials, route, '/v1/models', 90_000),
      ])
      if (epoch === cache.epoch && !runtime?.stopping && Array.isArray(catalogue?.data) && typeof runtime?.catalog?.ingestBridgeModels === 'function') {
        runtime.catalog.ingestBridgeModels(catalogue.data)
      }
      const liveModels = typeof runtime?.catalog?.list === 'function' ? runtime.catalog.list() : []
      const models = liveModels.length > 0
        ? liveModels.map((m) => ({
          id: m.id,
          name: m.name,
          provider: route.provider,
          providerName: route.providerName,
          efforts: Array.isArray(m.efforts) ? m.efforts : [],
          effortLabels: m.effortLabels ?? {},
          defaultEffort: m.defaultEffort,
        }))
        : catalogue?.data
      return { ...label, ...publicStatus(account, usage, models, 'tunnel') }
    } catch (error) {
      return { ...label, ok: false, error: formatQuotaError(error instanceof Error ? error.message : String(error)) }
    }
  }
  if (isLocalRoute(route)) {
    return collectLocalRoute(route, { runtime, force })
  }
  return { ...label, ok: false, error: '这条 SSH 远端线路尚未配置额度桥（quotaUrl / quotaCredential）' }
}

function collect(ctx, { runtimes = [], force = false } = {}) {
  const existing = cache.inFlightMeta
  if (existing && existing.epoch === cache.epoch && (!force || existing.force)) {
    return existing.promise
  }
  // Forced reads supersede background refreshes, including their auth result
  // and the per-runtime probe. A late background response cannot win the race.
  if (existing && force) cache.epoch++
  const myEpoch = cache.epoch
  const meta = { promise: null, epoch: myEpoch, force: Boolean(force) }
  const promise = (async () => {
    try {
      const accounts = []
      for (const route of routes()) {
        if (myEpoch !== cache.epoch) break
        accounts.push(await collectRoute(ctx, route, { runtimes, force }))
      }
      const firstOk = accounts.find((account) => account.ok)
      const fetchedAt = Date.now()
      const payload = {
        ok: accounts.length > 0,
        anyQuotaOk: Boolean(firstOk),
        fetchedAt,
        accounts,
        account: firstOk?.account,
        models: firstOk?.models ?? [],
        groups: firstOk?.groups ?? [],
        gemini: firstOk?.gemini ?? null,
        claude: firstOk?.claude ?? null,
      }
      if (myEpoch === cache.epoch) {
        cache.payload = payload
        cache.at = fetchedAt
      }
      return payload
    } finally {
      if (cache.inFlightMeta === meta) {
        cache.inFlightMeta = null
      }
    }
  })()
  meta.promise = promise
  cache.inFlightMeta = meta
  return promise
}

async function readRequestJson(request) {
  try {
    const text = await request.text()
    if (!text) return {}
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function formatResetSummary(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return `，${iso} 重置`
  const diff = ms - Date.now()
  let rel
  if (diff < 60_000) {
    rel = '即将重置'
  } else {
    const minutes = Math.round(diff / 60_000)
    if (minutes < 1) {
      rel = '即将重置'
    } else {
      const hours = Math.floor(minutes / 60)
      const days = Math.floor(hours / 24)
      if (days >= 1) {
        const remHours = hours % 24
        rel = remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`
      } else if (hours >= 1) {
        const remMins = minutes % 60
        rel = remMins > 0 ? `${hours} 小时 ${remMins} 分后重置` : `${hours} 小时后重置`
      } else {
        rel = `${minutes} 分后重置`
      }
    }
  }
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  const localText = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `，${rel}（本地 ${localText}）`
}

export function applyQuota(ctx, runtimes = []) {
  if (typeof ctx.inject !== 'function' || typeof ctx.effect !== 'function' || !ctx.tools) return
  ctx.inject(['connection'], (scoped) => scoped.effect(() => {
    const connection = scoped.connection ?? scoped.get?.('connection')
    if (typeof connection?.fetch?.register !== 'function') return undefined
    return connection.fetch.register({
      path: '/api/agy-subscription/status',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const body = await readRequestJson(request)
        const force = Boolean(body.force)
        const ttl = cache.payload?.anyQuotaOk ? FRESH_OK_MS : FRESH_ERR_MS
        const fresh = !force && cache.payload !== undefined && Date.now() - cache.at < ttl
        if (fresh) return Response.json(cache.payload)
        if (!force && cache.payload !== undefined && cache.payload.anyQuotaOk) {
          // Stale-while-revalidate: answer immediately with real fetchedAt + stale flag, refresh in background.
          void collect(ctx, { runtimes, force: false }).catch(() => {})
          return Response.json({ ...cache.payload, stale: true })
        }
        try {
          return Response.json(await collect(ctx, { runtimes, force }))
        } catch (error) {
          return Response.json(
            { ok: false, error: formatQuotaError(error instanceof Error ? error.message : String(error)) },
            { status: 502 },
          )
        }
      },
    })
  }))

  ctx.effect(() => {
    let dispose
    try {
      dispose = ctx.tools.register({
        name: 'gemini_quota',
        description: 'Report the remaining Antigravity (Google AI Pro) quota: the five-hour and weekly windows per model family (Gemini and Claude/GPT), with reset times. Works natively in both local mode and remote SSH bridge mode.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
          render(_args, value) { return [{ type: 'text', text: value.text }] },
        },
        isConcurrencySafe() { return true },
        async execute() {
          const ttl = cache.payload?.anyQuotaOk ? FRESH_OK_MS : FRESH_ERR_MS
          const fresh = cache.payload !== undefined && Date.now() - cache.at < ttl
          const snapshot = fresh ? cache.payload : await collect(ctx, { runtimes, force: false })
          const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : []
          if (accounts.length === 0) {
            throw new Error('【未配置 Antigravity 线路】当前没有可用的 Antigravity 路由。原因：未找到已启用的本机或 SSH 线路配置。修复方法：请检查 ~/.dsh/antigravity-acp.local.json 或插件启用状态后重试。')
          }
          const lines = []
          for (const status of accounts) {
            const acctLabel = status.account?.email ? `（${status.account.email}）` : ''
            lines.push(`${status.name || status.provider || 'Antigravity'}${acctLabel}`)
            if (!status.ok) {
              lines.push(`  ${status.error || '无法读取额度'}`)
              continue
            }
            const groups = status.groups ?? []
            if (groups.length === 0) {
              lines.push('  没有额度数据')
              continue
            }
            for (const group of groups) {
              lines.push(`  ${group.name}`)
              for (const window of group.windows) {
                const percent = typeof window.remaining === 'number' ? `${(window.remaining * 100).toFixed(1)}%` : '未知'
                const labelText = formatQuotaWindowLabel(window.window, window.label)
                const reset = formatResetSummary(window.resetTime)
                lines.push(`    ${labelText}：剩余 ${percent}${reset}`)
              }
            }
          }
          return { text: lines.join('\n') }
        },
      })
    } catch (error) {
      // A reload can overlap the previous registration. Keep the adapter up;
      // the existing tool is the same quota command.
      if (!String(error?.message ?? error).includes('already registered')) throw error
    }
    return typeof dispose === 'function' ? dispose : undefined
  })
}
