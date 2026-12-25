/**
 * Deployment-specific settings. Nothing in this file is a default for a
 * particular machine. Values come from the environment, then from
 * ~/.dsh/antigravity-acp.local.json, which is outside the repository.
 *
 * Zero-config local mode works out of the box without any local JSON or
 * hardcoded environment variables: when no SSH host is configured, the plugin
 * runs the local `agy` CLI directly and auto-discovers the active proxy port.
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

let lastLocalConfigError = null

function sleepSync(ms) {
  const duration = Math.max(1, Math.floor(ms))
  try {
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, duration)
    return
  } catch { /* fallback below */ }
  const end = Date.now() + duration
  while (Date.now() < end) { /* brief busy wait fallback */ }
}

export function localFilePath() {
  return process.env.DSH_AGY_LOCAL_FILE || join(homedir(), '.dsh', 'antigravity-acp.local.json')
}

export function getLocalConfigError() {
  return lastLocalConfigError ? { ...lastLocalConfigError } : null
}

function readLocalConfigDetailed(filePath = localFilePath()) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      lastLocalConfigError = null
      return { ok: true, exists: false, data: {}, error: null }
    }
    lastLocalConfigError = {
      path: filePath,
      code: String(err?.code || 'READ_ERROR'),
      message: err instanceof Error ? err.message : String(err),
    }
    return { ok: false, exists: true, data: {}, error: lastLocalConfigError }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      lastLocalConfigError = null
      return { ok: true, exists: true, data: parsed, error: null }
    }
    lastLocalConfigError = {
      path: filePath,
      code: 'CORRUPT_JSON',
      message: 'configuration root must be a JSON object',
    }
    return { ok: false, exists: true, data: {}, error: lastLocalConfigError }
  } catch (err) {
    lastLocalConfigError = {
      path: filePath,
      code: 'CORRUPT_JSON',
      message: err instanceof Error ? err.message : String(err),
    }
    return { ok: false, exists: true, data: {}, error: lastLocalConfigError }
  }
}

export function readLocalConfig() {
  return readLocalConfigDetailed().data
}

export function writeLocalConfig(mutator) {
  const filePath = localFilePath()
  const loaded = readLocalConfigDetailed(filePath)
  if (!loaded.ok && loaded.exists && loaded.error?.code === 'CORRUPT_JSON') {
    const backupPath = `${filePath}.corrupt.bak`
    try { copyFileSync(filePath, backupPath) } catch { /* best effort backup */ }
    const err = new Error(
      `本地配置文件 JSON 已损坏，已自动备份至 ${backupPath} 并中止覆写，请修复或清理原文件后重试（原因：${loaded.error.message}）`,
    )
    err.code = 'LOCAL_CONFIG_CORRUPT'
    err.backupPath = backupPath
    throw err
  }
  const current = loaded.data
  const next = typeof mutator === 'function' ? mutator(current) : { ...current, ...mutator }
  mkdirSync(dirname(filePath), { recursive: true })
  const suffix = randomBytes(4).toString('hex')
  const tmp = `${filePath}.${process.pid}.${suffix}.tmp`
  let renamed = false
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmp, filePath)
        renamed = true
        break
      } catch (err) {
        const code = err?.code
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
          sleepSync(25 * (attempt + 1))
          continue
        }
        throw err
      }
    }
    lastLocalConfigError = null
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp) } catch { /* ignore cleanup error */ }
    }
  }
  return next
}

function pick(envName, localValue, fallback = '') {
  const fromEnv = process.env[envName]
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  if (localValue !== undefined && localValue !== null && String(localValue) !== '') return String(localValue)
  return fallback
}

function parsePositiveInt(value) {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function normalizeContextWindowsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim()
    const n = parsePositiveInt(v)
    if (key && n !== undefined) out[key] = n
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Normalize explicitly configured models from `~/.dsh/antigravity-acp.local.json`.
 * Models & per-model thinking efforts are discovered dynamically from upstream `agy`
 * by default; configured models serve only as an offline seed unless `staticModels: true`
 * (or `DSH_AGY_DYNAMIC_MODELS=0`) is explicitly set.
 */
export function normalizeConfiguredModels(rawModels) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return []
  const out = []
  const seen = new Set()
  for (const entry of rawModels) {
    const item = entry !== null && typeof entry === 'object' ? entry : {}
    const id = String(item.id || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = String(item.name || id).trim() || id
    const efforts = Array.isArray(item.efforts)
      ? [...new Set(item.efforts.map((e) => String(e ?? '').trim()).filter(Boolean))]
      : undefined
    const effortLabels = item.effortLabels && typeof item.effortLabels === 'object' ? { ...item.effortLabels } : {}
    const defaultEffort = Array.isArray(efforts) && efforts.length > 0
      ? String(item.defaultEffort && efforts.includes(String(item.defaultEffort))
        ? item.defaultEffort
        : (efforts.includes('medium') ? 'medium' : efforts[0]))
      : undefined
    out.push({ id, name, efforts, effortLabels, defaultEffort })
  }
  return out
}

function routeFrom(raw, index) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const configuredModels = normalizeConfiguredModels(source.models)
  const modelId = String(source.modelId || configuredModels[0]?.id || '').trim()
  const modelName = String(source.modelName || configuredModels[0]?.name || modelId).trim()
  const staticModels = process.env.DSH_AGY_DYNAMIC_MODELS === '0' || Boolean(source.staticModels)
  const configuredContextWindow = parsePositiveInt(source.contextWindow)
  const configuredContextWindows = normalizeContextWindowsMap(source.contextWindows)
  return {
    id: String(source.id || (index === 0 ? 'primary' : `route-${index + 1}`)),
    provider: String(source.provider || (index === 0 ? 'antigravity' : `antigravity-${index + 1}`)),
    providerName: String(source.providerName || (index === 0 ? 'Gemini (AI Pro)' : `Gemini (AI Pro ${index + 1})`)),
    mode: String(source.mode || '').trim().toLowerCase(),
    modelId,
    modelName,
    staticModels,
    configuredModels,
    models: configuredModels,
    ...(configuredContextWindow !== undefined ? { configuredContextWindow } : {}),
    ...(configuredContextWindows !== undefined ? { configuredContextWindows } : {}),
    sshHost: String(source.sshHost || ''),
    sshKey: String(source.sshKey || ''),
    proxyUrl: String(source.proxyUrl || ''),
    agyBinary: String((index === 0 ? process.env.DSH_AGY_BINARY : '') || source.agyBinary || ''),
    agyHome: String((index === 0 ? process.env.DSH_AGY_LOCAL_HOME : '') || source.agyHome || ''),
    mcpPort: Number((index === 0 ? process.env.DSH_AGY_MCP_PORT : '') || source.mcpPort || 0) || 0,
    /**
     * The port the remote host dials. Left at 0 the plugin moves it itself when
     * the configured one is held by a forward left behind on that host.
     */
    remotePort: Number(source.remotePort || 0) || 0,
    home: String(source.home || '$HOME/.dsh-antigravity'),
    agent: String(source.agent || 'dsh-bridge'),
    quotaUrl: String(source.quotaUrl || ''),
    quotaCredential: String(source.quotaCredential || ''),
  }
}

function configuredRoutes() {
  const local = readLocalConfig()
  if (Array.isArray(local.routes) && local.routes.length > 0) {
    return local.routes.map((entry, index) => routeFrom(entry, index))
  }
  return [routeFrom({
    id: 'primary',
    provider: 'antigravity',
    providerName: 'Gemini (AI Pro)',
    mode: pick('DSH_AGY_MODE', local.mode, ''),
    modelId: pick('DSH_AGY_MODEL_ID', local.modelId, ''),
    modelName: pick('DSH_AGY_MODEL_NAME', local.modelName, ''),
    staticModels: Boolean(local.staticModels),
    models: Array.isArray(local.models) ? local.models : undefined,
    contextWindow: local.contextWindow,
    contextWindows: local.contextWindows,
    sshHost: pick('DSH_AGY_SSH_HOST', local.sshHost),
    sshKey: pick('DSH_AGY_SSH_KEY', local.sshKey),
    proxyUrl: pick('DSH_AGY_PROXY', local.proxyUrl),
    agyBinary: pick('DSH_AGY_BINARY', local.agyBinary),
    agyHome: pick('DSH_AGY_LOCAL_HOME', local.agyHome),
    mcpPort: pick('DSH_AGY_MCP_PORT', local.mcpPort, '0'),
    home: pick('DSH_AGY_HOME', local.home, '$HOME/.dsh-antigravity'),
    quotaUrl: pick('DSH_AGY_QUOTA_URL', local.quotaUrl),
    quotaCredential: pick('DSH_AGY_QUOTA_CREDENTIAL', local.quotaCredential),
  }, 0)]
}

/** Routes that should actually start. */
export function routes() {
  const all = configuredRoutes()
  return disambiguate(all)
}

/** Two routes that share a model label would be indistinguishable in the picker. */
function disambiguate(list) {
  const counts = new Map()
  for (const route of list) {
    if (!route.modelName) continue
    counts.set(route.modelName, (counts.get(route.modelName) ?? 0) + 1)
  }
  return list.map((route) => (
    route.modelName && counts.get(route.modelName) > 1
      ? { ...route, modelName: `${route.modelName} · ${route.providerName}` }
      : route
  ))
}

function normalizeStringList(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const text = String(item ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

export const DEFAULT_STALL_TIMEOUT_SEC = 45
export const MIN_STALL_TIMEOUT_SEC = 10
export const MAX_STALL_TIMEOUT_SEC = 600

export function normalizeStallTimeoutSec(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_STALL_TIMEOUT_SEC
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_STALL_TIMEOUT_SEC
  if (n <= 0) return 0
  return Math.max(MIN_STALL_TIMEOUT_SEC, Math.min(MAX_STALL_TIMEOUT_SEC, Math.round(n)))
}

export function normalizeDoctorConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawClash = source.clash !== null && typeof source.clash === 'object' && !Array.isArray(source.clash) ? source.clash : {}
  const disabledRaw = rawClash.disabledNodes !== undefined ? rawClash.disabledNodes : ['DIRECT', 'REJECT']
  return {
    enabled: source.enabled !== false,
    stallTimeoutSec: normalizeStallTimeoutSec(source.stallTimeoutSec),
    proxyUrl: String(source.proxyUrl || '').trim(),
    clash: {
      enabled: rawClash.enabled !== false,
      group: String(rawClash.group ?? '').trim() || 'PROXY',
      nodePriority: normalizeStringList(rawClash.nodePriority),
      disabledNodes: normalizeStringList(disabledRaw),
      controllerUrl: String(rawClash.controllerUrl || '').trim(),
      secret: String(rawClash.secret || '').trim(),
    },
  }
}

export function doctorConfig() {
  const current = readLocalConfig()
  return normalizeDoctorConfig(current.doctor)
}

export const VALID_PROXY_MODES = new Set(['auto', 'clash_isolated', 'clash_shared', 'custom', 'direct'])

export function normalizeProxyConfig(raw, fallbackDoctor = null) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawMode = String(source.mode || '').trim().toLowerCase()
  const mode = VALID_PROXY_MODES.has(rawMode) ? rawMode : 'auto'
  const rawIso = source.isolated !== null && typeof source.isolated === 'object' && !Array.isArray(source.isolated)
    ? source.isolated
    : {}
  const disabledRaw = rawIso.disabledNodes !== undefined ? rawIso.disabledNodes : ['DIRECT', 'REJECT']
  const fallbackUrl = mode === 'custom' && source.customUrl === undefined
    ? String(fallbackDoctor?.proxyUrl || '').trim()
    : ''
  return {
    mode,
    customUrl: String(source.customUrl !== undefined ? source.customUrl : fallbackUrl).trim(),
    isolated: {
      node: String(rawIso.node || '').trim(),
      nodePriority: normalizeStringList(rawIso.nodePriority),
      disabledNodes: normalizeStringList(disabledRaw),
      mihomoBinary: String(rawIso.mihomoBinary || '').trim(),
      clashConfigPath: String(rawIso.clashConfigPath || '').trim(),
    },
  }
}

export function proxyConfig() {
  const current = readLocalConfig()
  return normalizeProxyConfig(current.proxy, current.doctor)
}

function decodeComponentSafe(value) {
  try { return decodeURIComponent(String(value ?? '')) } catch { return String(value ?? '') }
}

function isMaskedSecret(value) {
  return /^\*{3,}$/.test(decodeComponentSafe(value))
}

function preserveMaskedProxyPassword(incomingUrl, previousCandidates = []) {
  const rawIncoming = String(incomingUrl || '').trim()
  if (!rawIncoming) return rawIncoming
  let parsedIn
  try { parsedIn = new URL(rawIncoming) } catch { return rawIncoming }
  if (!parsedIn.password || !isMaskedSecret(parsedIn.password)) return rawIncoming
  const inUser = decodeComponentSafe(parsedIn.username)
  for (const candidate of previousCandidates) {
    const rawPrev = String(candidate || '').trim()
    if (!rawPrev) continue
    let parsedPrev
    try { parsedPrev = new URL(rawPrev) } catch { continue }
    if (!parsedPrev.password || isMaskedSecret(parsedPrev.password)) continue
    if (
      parsedIn.protocol === parsedPrev.protocol &&
      parsedIn.hostname === parsedPrev.hostname &&
      parsedIn.port === parsedPrev.port &&
      inUser === decodeComponentSafe(parsedPrev.username)
    ) {
      parsedIn.password = decodeComponentSafe(parsedPrev.password)
      const restored = parsedIn.toString()
      if (!rawIncoming.endsWith('/') && parsedIn.pathname === '/' && !parsedIn.search && !parsedIn.hash && restored.endsWith('/')) {
        return restored.slice(0, -1)
      }
      return restored
    }
  }
  return rawIncoming
}

export function saveProxyConfig(patch) {
  let normalized
  writeLocalConfig((file) => {
    const current = normalizeProxyConfig(file.proxy, file.doctor)
    const nextMode = patch?.mode !== undefined ? String(patch.mode || '').trim().toLowerCase() : current.mode
    let nextCustomUrl = patch?.customUrl !== undefined
      ? String(patch.customUrl || '').trim()
      : current.customUrl
    nextCustomUrl = preserveMaskedProxyPassword(nextCustomUrl, [current.customUrl, file.doctor?.proxyUrl])
    if (nextMode === 'custom' && !nextCustomUrl) {
      const legacyDoctorUrl = String(file.doctor?.proxyUrl || '').trim()
      if (legacyDoctorUrl) nextCustomUrl = legacyDoctorUrl
    }
    const nextRaw = {
      mode: nextMode,
      customUrl: nextCustomUrl,
      isolated: {
        ...current.isolated,
        ...(patch?.isolated && typeof patch.isolated === 'object' ? patch.isolated : {}),
      },
    }
    normalized = normalizeProxyConfig(nextRaw, file.doctor)
    return {
      ...file,
      proxy: normalized,
    }
  })
  return normalized
}

function parseOptionalBoolean(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const s = String(value).trim().toLowerCase()
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true
  return undefined
}

export function normalizeToolsConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const allowedBuiltins = Array.isArray(source.allowedBuiltins)
    ? normalizeStringList(source.allowedBuiltins)
    : undefined
  const descRaw = Number(source.descriptionMaxChars)
  const descriptionMaxChars = Number.isFinite(descRaw) && descRaw > 0 ? Math.max(256, Math.floor(descRaw)) : undefined
  const showNativeProgress = parseOptionalBoolean(source.showNativeProgress)
  const dedupeContext = parseOptionalBoolean(source.dedupeContext)
  return {
    allowedBuiltins,
    descriptionMaxChars,
    showNativeProgress,
    dedupeContext,
  }
}

export function toolsConfig() {
  const current = readLocalConfig()
  return normalizeToolsConfig(current.tools)
}

export function saveDoctorConfig(patch) {
  let normalized
  writeLocalConfig((file) => {
    const current = normalizeDoctorConfig(file.doctor)
    const nextRaw = {
      enabled: patch?.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
      stallTimeoutSec: patch?.stallTimeoutSec !== undefined ? patch.stallTimeoutSec : current.stallTimeoutSec,
      proxyUrl: patch?.proxyUrl !== undefined ? String(patch.proxyUrl || '').trim() : current.proxyUrl,
      clash: {
        ...current.clash,
        ...(patch?.clash && typeof patch.clash === 'object' ? patch.clash : {}),
      },
    }
    normalized = normalizeDoctorConfig(nextRaw)
    return {
      ...file,
      doctor: normalized,
    }
  })
  return normalized
}

const initialLocal = readLocalConfig()
const first = configuredRoutes()[0]

export const deployment = {
  sshHost: first.sshHost,
  sshKey: first.sshKey,
  mcpPort: first.mcpPort,
  quotaUrl: first.quotaUrl,
  quotaCredential: first.quotaCredential,
  clientName: pick('DSH_AGY_CLIENT_NAME', initialLocal.clientName, 'dsh'),
  screenshotDir: pick('DSH_AGY_SCREENSHOT_DIR', initialLocal.screenshotDir, join(homedir(), '.dsh', 'cache', 'screenshots')).replaceAll('\\', '/'),
}

export function requireSsh(route = first) {
  if (!route.sshHost || !route.sshKey) {
    throw new Error('antigravity-acp: SSH mode requires sshHost and sshKey in ~/.dsh/antigravity-acp.local.json')
  }
}
