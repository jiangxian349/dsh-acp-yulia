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
  discoverActiveProxy,
  isLocalRoute,
  isMockAcpCommand,
  resolveAgyBinary,
} from './doctor/env.js'

const FRESH_OK_MS = 60_000
const FRESH_ERR_MS = 5_000
const AUTH_CACHE_MS = 30 * 60_000
const LOCAL_USAGE_TIMEOUT_MS = 25_000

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

export function groupsOf(usage) {
  const groups = usage?.command?.data?.groups ?? usage?.data?.groups ?? usage?.groups ?? []
  const windowRank = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2)
  return groups.map((group) => ({
    name: formatQuotaGroupName(group.name ?? group.displayName ?? 'Quota'),
    description: group.description ?? '',
    windows: (Array.isArray(group.buckets) ? group.buckets : []).map((bucket) => ({
      id: bucket.id ?? bucket.window,
      window: bucket.window ?? '',
      label: formatQuotaWindowLabel(bucket.window, bucket.name ?? bucket.window ?? ''),
      note: bucket.description ?? '',
      remaining: typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction
        : typeof bucket.remainingFraction === 'number' ? bucket.remainingFraction : null,
      resetTime: bucket.reset_time ?? bucket.resetTime ?? null,
    })).sort((a, b) => windowRank(a.window) - windowRank(b.window)),
  }))
}

function pickGemini(groups) {
  return groups.find((group) => /gemini/i.test(group.name)) ?? groups[0] ?? null
}

function pickClaude(groups) {
  return groups.find((group) => /claude/i.test(group.name)) ?? null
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
    // agy may emit warnings before/after the JSON line; try full parse first, then last JSON line.
    try {
      parsed = JSON.parse(rawOut)
    } catch {
      const lines = rawOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse()
      for (const line of lines) {
        if (!line.startsWith('{')) continue
        try { parsed = JSON.parse(line); break } catch { /* continue */ }
      }
    }
  }
  if (parsed && parsed.status === 'SUCCESS') {
    const groups = groupsOf(parsed)
    if (groups.length > 0) return { ok: true, usage: parsed }
  }
  const errText = String(parsed?.error || rawErr || rawOut || spawnError?.message || `agy /usage 退出码 ${code}`).trim()
  if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login/i.test(errText)) {
    return { ok: false, kind: 'auth', error: 'agy 登录态已失效，请在终端运行 agy login 重新登录后刷新额度' }
  }
  if (/EOF|timed? ?out|ETIMEDOUT|TLS|handshake|proxyconnect|ECONNREFUSED|ECONNRESET|socket/i.test(errText) || spawnError?.killed) {
    return { ok: false, kind: 'network', error: '通过本地代理查询额度超时或连接中断，请单击重试或在设置页点击「诊断并修复」切换代理节点' }
  }
  return { ok: false, kind: 'unknown', error: formatQuotaError(errText.slice(0, 160)) }
}

/**
 * Convert reset timestamps emitted by `agy acp` `/usage` (e.g. `2026-12-20 23:25 CST`,
 * `2026-12-20 15:25 UTC`, `2026-12-20T15:25:24Z`, or `2026-12-20 23:25 +08:00`) into ISO UTC.
 * Note: local `agy` uses Go `time.Local.Format("2006-01-02 15:04 MST")`, where `CST` on
 * Asia/Shanghai machines means UTC+8 rather than V8's US Central Time (UTC-6), so bare
 * non-UTC abbreviations are parsed in the local system timezone.
 */
export function parseAcpResetTime(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const ms = Date.parse(text)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : text
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+(.+))?$/.exec(text)
  if (!m) return text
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
  // Local Go abbreviation (e.g. CST/JST/PDT) or omitted tz: interpret in local system timezone.
  const local = new Date(year, month - 1, day, hour, minute, second)
  return Number.isFinite(local.getTime()) ? local.toISOString() : text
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
  if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login/i.test(raw)) {
    return { ok: false, kind: 'auth', error: 'agy 登录态已失效，请在终端运行 agy login 重新登录后刷新额度' }
  }
  const quotaHeading = /^###\s*Quota\b/im.exec(raw)
  const section = quotaHeading ? raw.slice(quotaHeading.index + quotaHeading[0].length) : raw
  const groups = []
  let current = null
  for (const line of section.split(/\r?\n/)) {
    if (quotaHeading && /^###\s+/.test(line.trim())) break
    const groupMatch = /^\s*[-*]\s+\*\*(.+?)\*\*\s*$/.exec(line)
    if (groupMatch) {
      current = { name: formatQuotaGroupName(groupMatch[1].trim()), description: '', buckets: [] }
      groups.push(current)
      continue
    }
    if (!current) continue
    const bucketMatch = /^\s*[-*]\s+([^:]+):\s*(\d+(?:\.\d+)?)%(?:\s*\(\s*resets?\s+([^)]+)\))?/i.exec(line)
    if (!bucketMatch) continue
    const label = bucketMatch[1].trim()
    const pct = Number(bucketMatch[2])
    const resetRaw = bucketMatch[3] ? bucketMatch[3].trim() : ''
    const window = /five\s*hour|5\s*h/i.test(label)
      ? '5h'
      : /week/i.test(label)
        ? 'weekly'
        : label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
    current.buckets.push({
      id: `${current.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'quota'}-${window}`,
      name: formatQuotaWindowLabel(window, label),
      description: '',
      window,
      remaining_fraction: Math.max(0, Math.min(1, pct / 100)),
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

function runLocalUsageCli({ agyBinary, proxyUrl = '', timeoutMs = LOCAL_USAGE_TIMEOUT_MS, execFn = null }) {
  if (typeof execFn === 'function') {
    return Promise.resolve(execFn({ agyBinary, proxyUrl, timeoutMs })).then(parseLocalUsageOutput)
  }
  const env = buildProxyEnv(proxyUrl)
  const spec = buildExecSpec(agyBinary, ['--no-server', '-p', '/usage', '--output-format', 'json'], { env })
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
      resolve(parseLocalUsageOutput({
        code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        spawnError: error && typeof error.code !== 'number' ? error : null,
      }))
    })
  })
}

/** Cached signed-in email per route so repeated quota refreshes do not re-spawn `agy login --status`. */
const authCache = new Map()

/**
 * Collect real-time subscription quota for a local route (no HTTP quota bridge needed).
 * Prefers in-band `agy acp` `/usage` on the isolated `runtime.link` (zero MCP spawns, zero
 * Windows console flash, ~250ms); falls back to standalone `agy --no-server -p /usage` only
 * when ACP is unavailable or `deps.execUsage` is injected.
 */
export async function collectLocalRoute(route, deps = {}) {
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
    cachedAuthEntry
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
    if (useAuthCache && res?.status === 'signed_in') {
      authCache.set(authKey, { at: Date.now(), res })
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

  if (acpQueryFn) {
    const [acpRaw, authOut] = await Promise.all([
      Promise.resolve(acpQueryFn({ refreshModels: Boolean(deps.force) }))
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
        authCache.delete(authKey)
        usageRes = parsed
      }
    } else if (acpRaw?.error && /not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login/i.test(String(acpRaw.error))) {
      authCache.delete(authKey)
      usageRes = { ok: false, kind: 'auth', error: 'agy 登录态已失效，请在终端运行 agy login 重新登录后刷新额度' }
    }
  }

  if (!usageRes) {
    const proxyUrl = await resolveProxyUrl()
    const refreshModelsTask = deps.force && !modelsRefreshedByAcp && typeof deps.runtime?.refreshModels === 'function'
      ? deps.runtime.refreshModels({ force: true, reason: 'quota-refresh' }).catch(() => null)
      : Promise.resolve(null)
    const [cliUsage, authOut] = await Promise.all([
      runUsage({ agyBinary, proxyUrl }),
      authRes ? Promise.resolve(authRes) : fetchAuth(),
      refreshModelsTask,
    ])
    usageRes = cliUsage
    authRes = authOut
    if (usageRes?.kind === 'auth') authCache.delete(authKey)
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

/** Last payload, with one in-flight collection at a time. */
const cache = { at: 0, payload: undefined, inFlight: undefined }

/** Clear cached quota snapshot (e.g. right after Doctor switches Clash node or repairs ACP). */
export function invalidateQuotaCache() {
  cache.at = 0
  cache.payload = undefined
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
    try {
      const [account, usage, catalogue] = await Promise.all([
        bridgeJson(ctx.credentials, route, '/v1/account'),
        bridgeJson(ctx.credentials, route, '/v1/usage', 150_000),
        bridgeJson(ctx.credentials, route, '/v1/models', 90_000),
      ])
      if (Array.isArray(catalogue?.data) && typeof runtime?.catalog?.ingestBridgeModels === 'function') {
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
  if (cache.inFlight !== undefined) return cache.inFlight
  cache.inFlight = (async () => {
    try {
      const accounts = []
      for (const route of routes()) accounts.push(await collectRoute(ctx, route, { runtimes, force }))
      const firstOk = accounts.find((account) => account.ok)
      cache.payload = {
        ok: accounts.length > 0,
        anyQuotaOk: Boolean(firstOk),
        accounts,
        account: firstOk?.account,
        models: firstOk?.models ?? [],
        groups: firstOk?.groups ?? [],
        gemini: firstOk?.gemini ?? null,
        claude: firstOk?.claude ?? null,
      }
      cache.at = Date.now()
      return cache.payload
    } finally {
      cache.inFlight = undefined
    }
  })()
  return cache.inFlight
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

function formatResetSummary(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return `，${iso} 重置`
  const diff = ms - Date.now()
  let rel
  if (diff <= 0) rel = '即将重置'
  else {
    const minutes = Math.round(diff / 60_000)
    const hours = Math.floor(minutes / 60)
    const days = Math.floor(hours / 24)
    rel = days >= 1 ? `${days} 天 ${hours % 24} 小时后重置`
      : hours >= 1 ? `${hours} 小时 ${minutes % 60} 分后重置`
        : `${minutes} 分后重置`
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
          // Stale-while-revalidate: answer now, refresh behind the panel.
          void collect(ctx, { runtimes, force: false }).catch(() => {})
          return Response.json(cache.payload)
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
          const lines = []
          for (const route of routes()) {
            const status = await collectRoute(ctx, route, { runtimes, force: false })
            const acctLabel = status.account?.email ? `（${status.account.email}）` : ''
            lines.push(`${route.providerName}${acctLabel}`)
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
          if (lines.length === 0) throw new Error('【未配置 Antigravity 线路】当前没有可用的 Antigravity 路由。原因：未找到已启用的本机或 SSH 线路配置。修复方法：请检查 ~/.dsh/antigravity-acp.local.json 或插件启用状态后重试。')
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
