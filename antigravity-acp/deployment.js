/**
 * Deployment-specific settings. Nothing in this file is a default for a
 * particular machine. Values come from the environment, then from
 * ~/.dsh/antigravity-acp.local.json, which is outside the repository.
 *
 * Zero-config local mode works out of the box without any local JSON or
 * hardcoded environment variables: when no SSH host is configured, the plugin
 * runs the local `agy` CLI directly and auto-discovers the active proxy port.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function localFilePath() {
  return process.env.DSH_AGY_LOCAL_FILE || join(homedir(), '.dsh', 'antigravity-acp.local.json')
}

export function readLocalConfig() {
  try {
    const parsed = JSON.parse(readFileSync(localFilePath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeLocalConfig(mutator) {
  const filePath = localFilePath()
  const current = readLocalConfig()
  const next = typeof mutator === 'function' ? mutator(current) : { ...current, ...mutator }
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
  return next
}

function pick(envName, localValue, fallback = '') {
  const fromEnv = process.env[envName]
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  if (localValue !== undefined && localValue !== null && String(localValue) !== '') return String(localValue)
  return fallback
}

export const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh']
export const THREE_LEVEL_EFFORTS = ['low', 'medium', 'high']

/**
 * Exact thinking-level catalogue verified against official agy 1.6.0 CLI:
 * - gemini-4-neon / gemini-4-hydrogen: low, medium, high, xhigh
 * - gemini-4-carbon / claude-opus-5-5 / claude-sonnet-5-5: low, medium, high (no xhigh)
 * - orchestrator models: no thought_level
 * - none of agy's models accept "max"
 */
export const DEFAULT_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: [...DEFAULT_EFFORTS], defaultEffort: 'medium' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: [...THREE_LEVEL_EFFORTS], defaultEffort: 'medium' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: [...DEFAULT_EFFORTS], defaultEffort: 'medium' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [...THREE_LEVEL_EFFORTS], defaultEffort: 'medium' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: [...THREE_LEVEL_EFFORTS], defaultEffort: 'medium' },
]

export function defaultEffortsFor(modelId) {
  const id = String(modelId || '').toLowerCase()
  const known = DEFAULT_MODELS.find((m) => m.id === id)
  if (known) return [...known.efforts]
  if (id.includes('orchestrator')) return []
  if (id.startsWith('claude-') || id.includes('carbon')) return [...THREE_LEVEL_EFFORTS]
  return [...DEFAULT_EFFORTS]
}

function normalizeModels(rawModels, fallbackId, fallbackName) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    // Include the requested primary model first, followed by the remaining standard models
    // so zero-config and minimal single-model configs still expose the full agy catalogue.
    const primary = DEFAULT_MODELS.find((m) => m.id === fallbackId) ?? {
      id: fallbackId,
      name: fallbackName,
      efforts: defaultEffortsFor(fallbackId),
      defaultEffort: 'medium',
    }
    const rest = DEFAULT_MODELS.filter((m) => m.id !== primary.id).map((m) => ({
      ...m,
      efforts: [...m.efforts],
    }))
    return [{ ...primary, efforts: [...primary.efforts] }, ...rest]
  }
  return rawModels.map((entry) => {
    const item = entry !== null && typeof entry === 'object' ? entry : {}
    const id = String(item.id || fallbackId)
    const name = String(item.name || id)
    const efforts = Array.isArray(item.efforts)
      ? item.efforts.map(String).filter(Boolean)
      : defaultEffortsFor(id)
    const defaultEffort = efforts.length === 0
      ? undefined
      : String(item.defaultEffort && efforts.includes(String(item.defaultEffort))
        ? item.defaultEffort
        : (efforts.includes('medium') ? 'medium' : efforts[0]))
    return { id, name, efforts, defaultEffort }
  })
}

function routeFrom(raw, index) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const modelId = String(source.modelId || 'gemini-4-hydrogen')
  const modelName = String(source.modelName || 'Gemini 4 Hydrogen')
  const models = normalizeModels(source.models, modelId, modelName)
  return {
    id: String(source.id || (index === 0 ? 'primary' : `route-${index + 1}`)),
    provider: String(source.provider || (index === 0 ? 'antigravity' : `antigravity-${index + 1}`)),
    providerName: String(source.providerName || (index === 0 ? 'Gemini (AI Pro)' : `Gemini (AI Pro ${index + 1})`)),
    mode: String(source.mode || '').trim().toLowerCase(),
    modelId: models[0].id,
    modelName: models[0].name,
    models,
    sshHost: String(source.sshHost || ''),
    sshKey: String(source.sshKey || ''),
    proxyUrl: String(source.proxyUrl || ''),
    agyBinary: String(source.agyBinary || ''),
    agyHome: String(source.agyHome || ''),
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
    modelId: pick('DSH_AGY_MODEL_ID', local.modelId, 'gemini-4-hydrogen'),
    modelName: pick('DSH_AGY_MODEL_NAME', local.modelName, 'Gemini 4 Hydrogen'),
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
  for (const route of list) counts.set(route.modelName, (counts.get(route.modelName) ?? 0) + 1)
  return list.map((route) => (
    counts.get(route.modelName) > 1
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

export function normalizeDoctorConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawClash = source.clash !== null && typeof source.clash === 'object' && !Array.isArray(source.clash) ? source.clash : {}
  const disabledRaw = rawClash.disabledNodes !== undefined ? rawClash.disabledNodes : ['DIRECT', 'REJECT']
  return {
    enabled: source.enabled !== false,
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

export function normalizeToolsConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const allowedBuiltins = Array.isArray(source.allowedBuiltins)
    ? normalizeStringList(source.allowedBuiltins)
    : undefined
  const descRaw = Number(source.descriptionMaxChars)
  const descriptionMaxChars = Number.isFinite(descRaw) && descRaw >= 256 ? Math.floor(descRaw) : undefined
  const showNativeProgress = source.showNativeProgress !== undefined ? Boolean(source.showNativeProgress) : undefined
  const dedupeContext = source.dedupeContext !== undefined ? Boolean(source.dedupeContext) : undefined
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
  const current = doctorConfig()
  const nextRaw = {
    enabled: patch?.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    proxyUrl: patch?.proxyUrl !== undefined ? String(patch.proxyUrl || '').trim() : current.proxyUrl,
    clash: {
      ...current.clash,
      ...(patch?.clash && typeof patch.clash === 'object' ? patch.clash : {}),
    },
  }
  const normalized = normalizeDoctorConfig(nextRaw)
  writeLocalConfig((file) => ({
    ...file,
    doctor: normalized,
  }))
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
