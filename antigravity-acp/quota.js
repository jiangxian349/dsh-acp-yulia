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
import {
  buildProxyEnv,
  discoverActiveProxy,
  isLocalRoute,
  isMockAcpCommand,
  resolveAgyBinary,
} from './doctor/env.js'

const FRESH_OK_MS = 60_000
const FRESH_ERR_MS = 5_000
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
  return groups.map((group) => ({
    name: group.name ?? group.displayName ?? 'Quota',
    description: group.description ?? '',
    windows: (Array.isArray(group.buckets) ? group.buckets : []).map((bucket) => ({
      id: bucket.id ?? bucket.window,
      window: bucket.window ?? '',
      label: bucket.name ?? bucket.window ?? '',
      note: bucket.description ?? '',
      remaining: typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction
        : typeof bucket.remainingFraction === 'number' ? bucket.remainingFraction : null,
      resetTime: bucket.reset_time ?? bucket.resetTime ?? null,
    })),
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
    return { ok: false, kind: 'network', error: `通过本地代理查询额度超时/中断（${errText.slice(0, 90)}），可点击上方「诊断并修复」切换节点` }
  }
  return { ok: false, kind: 'unknown', error: errText.slice(0, 160) }
}

function runLocalUsageCli({ agyBinary, proxyUrl = '', timeoutMs = LOCAL_USAGE_TIMEOUT_MS, execFn = null }) {
  if (typeof execFn === 'function') {
    return Promise.resolve(execFn({ agyBinary, proxyUrl, timeoutMs })).then(parseLocalUsageOutput)
  }
  const env = buildProxyEnv(proxyUrl)
  return new Promise((resolve) => {
    execFile(agyBinary, ['-p', '/usage', '--output-format', 'json'], {
      env,
      timeout: timeoutMs,
      windowsHide: true,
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

/** Collect real-time subscription quota directly from local `agy` CLI (no HTTP quota bridge needed). */
export async function collectLocalRoute(route, deps = {}) {
  const label = { id: route.id, provider: route.provider, name: route.providerName }
  if (!deps.execUsage && !deps.checkAuth && isMockAcpCommand()) {
    return { ...label, ok: false, error: '当前处于测试桩模式（跳过本机额度查询）' }
  }

  const readClash = deps.getClashState ?? getClashState
  const findProxy = deps.discoverActiveProxy ?? discoverActiveProxy
  const runAuth = deps.checkAuth ?? checkAgyAuth
  const runUsage = deps.execUsage
    ? (opts) => runLocalUsageCli({ ...opts, execFn: deps.execUsage })
    : runLocalUsageCli

  let proxyUrl = ''
  try {
    const cfg = doctorConfig()
    const clash = await readClash(cfg.clash).catch(() => null)
    const proxy = await findProxy({ clashState: clash, route, doctorCfg: cfg })
    proxyUrl = proxy.url || ''
  } catch { /* fall back to process env */ }

  const agyBinary = deps.agyBinary ?? resolveAgyBinary({ configured: route.agyBinary })
  const refreshModelsTask = deps.force && typeof deps.runtime?.refreshModels === 'function'
    ? deps.runtime.refreshModels({ force: true, reason: 'quota-refresh' }).catch(() => null)
    : Promise.resolve(null)
  const [usageRes, authRes] = await Promise.all([
    runUsage({ agyBinary, proxyUrl }),
    runAuth({ agyBinary, proxyUrl, timeoutMs: 10_000 }).catch(() => ({ status: 'unknown', ok: false, email: null })),
    refreshModelsTask,
  ])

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
    auth: authRes?.status === 'signed_in' ? 'google-oauth' : null,
  }
  return { ...label, ...publicStatus(account, usageRes.usage, models, 'local') }
}

/** Last payload, with one in-flight collection at a time. */
const cache = { at: 0, payload: undefined, inFlight: undefined }

/** Clear cached quota snapshot (e.g. right after Doctor switches Clash node or repairs ACP). */
export function invalidateQuotaCache() {
  cache.at = 0
  cache.payload = undefined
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
      return { ...label, ok: false, error: error instanceof Error ? error.message : String(error) }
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
            { ok: false, error: error instanceof Error ? error.message : String(error) },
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
                const reset = window.resetTime === null ? '' : `，${window.resetTime} 重置`
                lines.push(`    ${window.label}：${percent}${reset}`)
              }
            }
          }
          if (lines.length === 0) throw new Error('gemini_quota: no routes configured')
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
