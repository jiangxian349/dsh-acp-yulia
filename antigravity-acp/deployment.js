/**
 * Deployment-specific settings. Nothing in this file is a default for a
 * particular machine. Values come from the environment, then from
 * ~/.dsh/antigravity-acp.local.json, which is outside the repository.
 *
 * One file can list several routes. Each route is one DSH provider, one remote
 * host, and one Antigravity login. The chat path is the same for every route.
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

function normalizeModels(rawModels, fallbackId, fallbackName) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    return [{
      id: fallbackId,
      name: fallbackName,
      efforts: [...DEFAULT_EFFORTS],
      defaultEffort: 'medium',
    }]
  }
  return rawModels.map((entry) => {
    const item = entry !== null && typeof entry === 'object' ? entry : {}
    const id = String(item.id || fallbackId)
    const name = String(item.name || id)
    const efforts = Array.isArray(item.efforts)
      ? item.efforts.map(String).filter(Boolean)
      : [...DEFAULT_EFFORTS]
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
    // Whatever id `agy` accepts on that host. The default is the one this plugin
    // was brought up on; the tunnel and the tool path do not change with it.
    modelId: models[0].id,
    modelName: models[0].name,
    models,
    sshHost: String(source.sshHost || ''),
    sshKey: String(source.sshKey || ''),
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

const local = readLocalConfig()

function configuredRoutes() {
  if (Array.isArray(local.routes) && local.routes.length > 0) {
    return local.routes.map((entry, index) => routeFrom(entry, index))
  }
  return [routeFrom({
    id: 'primary',
    provider: 'antigravity',
    providerName: 'Gemini (AI Pro)',
    modelId: pick('DSH_AGY_MODEL_ID', local.modelId, 'gemini-4-hydrogen'),
    modelName: pick('DSH_AGY_MODEL_NAME', local.modelName, 'Gemini 4 Hydrogen'),
    sshHost: pick('DSH_AGY_SSH_HOST', local.sshHost),
    sshKey: pick('DSH_AGY_SSH_KEY', local.sshKey),
    mcpPort: pick('DSH_AGY_MCP_PORT', local.mcpPort, '0'),
    home: pick('DSH_AGY_HOME', local.home, '$HOME/.dsh-antigravity'),
    quotaUrl: pick('DSH_AGY_QUOTA_URL', local.quotaUrl),
    quotaCredential: pick('DSH_AGY_QUOTA_CREDENTIAL', local.quotaCredential),
  }, 0)]
}

/** Routes that should actually start. */
export function routes() {
  const all = configuredRoutes()
  const named = disambiguate(all)
  // Every route is a separate provider and a separate MCP port, so the model
  // picker can offer all of them; agy itself is started lazily when warmup=0.
  if (process.env.DSH_AGY_ACP_COMMAND) return named
  return named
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
    clash: {
      enabled: rawClash.enabled !== false,
      group: String(rawClash.group || 'PROXY').trim() || 'PROXY',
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

export function saveDoctorConfig(patch) {
  const current = doctorConfig()
  const nextRaw = {
    enabled: patch?.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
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

const first = configuredRoutes()[0]

export const deployment = {
  sshHost: first.sshHost,
  sshKey: first.sshKey,
  mcpPort: first.mcpPort,
  quotaUrl: first.quotaUrl,
  quotaCredential: first.quotaCredential,
  clientName: pick('DSH_AGY_CLIENT_NAME', local.clientName, 'dsh'),
  screenshotDir: pick('DSH_AGY_SCREENSHOT_DIR', local.screenshotDir, join(homedir(), '.dsh', 'cache', 'screenshots')).replaceAll('\\', '/'),
}

export function requireSsh(route = first) {
  if (!route.sshHost || !route.sshKey) {
    throw new Error('antigravity-acp: each route needs sshHost and sshKey in ~/.dsh/antigravity-acp.local.json')
  }
}
