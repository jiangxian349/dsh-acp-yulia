/**
 * Dynamic upstream model & thinking-level (thought_level) discovery for dsh-acp-yulia.
 *
 * Zero hardcoded model lists or per-model effort matrices:
 *   1. Primary source: official ACP protocol (`session/new` + per-model `session/set_config_option`
 *      on the live `agy acp` link — ~1.5s total including 56ms for all models, works identically
 *      for local and SSH modes).
 *   2. Passive live sync: every real `session/new`, `session/resume`, `session/set_config_option`,
 *      and `config_option_update` notification continuously refreshes the catalog.
 *   3. Local CLI fallback: `agy models` TSV output if an older ACP server omits `configOptions`.
 *   4. Disk cache (`~/.dsh/cache/antigravity-acp/models-cache.json`): instant cold-start reads
 *      and offline last-known-good retention; whenever live discovery detects any change, DSH is
 *      notified via `llm/models-updated` so the model & effort pickers update without a restart.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildExecSpec, buildProxyEnv } from './doctor/env.js'

const NATURAL_EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const CACHE_SCHEMA_VERSION = 1
const CACHE_REFRESH_WRITE_MS = 300_000
const EFFORT_SLUG_ALIASES = Object.freeze({
  extra: ['xhigh', 'extra-high'],
  'extra-high': ['xhigh', 'extra'],
  xhigh: ['extra', 'extra-high'],
})

/** Resolve the on-disk dynamic model catalog cache path. */
export function modelsCachePath() {
  return process.env.DSH_AGY_MODELS_CACHE_FILE || join(homedir(), '.dsh', 'cache', 'antigravity-acp', 'models-cache.json')
}

/** Format a human-readable display label for any effort ID, preferring upstream's own label. */
export function formatEffortLabel(effortId, upstreamLabel = '') {
  const given = String(upstreamLabel ?? '').trim()
  if (given) return given
  const id = String(effortId ?? '').trim()
  if (!id) return ''
  const lower = id.toLowerCase()
  if (lower === 'xhigh') return 'Extra High'
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** Sort effort IDs using upstream canonical order if known, else natural intensity order without dropping unknown IDs. */
export function sortEfforts(efforts, canonicalOrder = []) {
  const unique = []
  const seen = new Set()
  for (const raw of efforts ?? []) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  if (unique.length <= 1) return unique
  const order = Array.isArray(canonicalOrder) && canonicalOrder.length > 0 ? canonicalOrder : NATURAL_EFFORT_ORDER
  const rankOf = (id) => {
    const exact = order.indexOf(id)
    if (exact !== -1) return exact
    const lower = order.indexOf(id.toLowerCase())
    if (lower !== -1) return lower
    const nat = NATURAL_EFFORT_ORDER.indexOf(id.toLowerCase())
    if (nat !== -1) return order.length + nat
    return order.length + NATURAL_EFFORT_ORDER.length + unique.indexOf(id)
  }
  return [...unique].sort((a, b) => rankOf(a) - rankOf(b))
}

/** Normalize a model entry while preserving `efforts: undefined` (unknown) vs `efforts: []` (known unsupported). */
export function normalizeModelEntry(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const id = String(raw.id ?? raw.value ?? raw.modelId ?? '').trim()
  if (!id) return null
  const name = String(raw.name ?? raw.label ?? id).trim() || id
  let efforts
  if (Array.isArray(raw.efforts)) {
    efforts = sortEfforts(raw.efforts)
  } else if (raw.efforts === null) {
    efforts = undefined
  }
  const effortLabels = {}
  if (raw.effortLabels && typeof raw.effortLabels === 'object') {
    for (const [k, v] of Object.entries(raw.effortLabels)) {
      const key = String(k).trim()
      const val = String(v ?? '').trim()
      if (key && val) effortLabels[key] = val
    }
  }
  let defaultEffort
  if (Array.isArray(efforts) && efforts.length > 0) {
    const candidate = raw.defaultEffort !== undefined && raw.defaultEffort !== null ? String(raw.defaultEffort).trim() : ''
    if (candidate && efforts.includes(candidate)) defaultEffort = candidate
    else if (efforts.includes('medium')) defaultEffort = 'medium'
    else defaultEffort = efforts[0]
  }
  return { id, name, efforts, effortLabels, defaultEffort }
}

/** Flatten ACP select options, supporting both flat `[{value, name}]` and grouped `[{group, options}]` shapes. */
export function flattenConfigOptionChoices(option) {
  if (!option || !Array.isArray(option.options)) return []
  const out = []
  const seen = new Set()
  const pushChoice = (item) => {
    if (!item || typeof item !== 'object') return
    const value = String(item.value ?? item.id ?? '').trim()
    if (!value || seen.has(value)) return
    seen.add(value)
    out.push({
      value,
      name: String(item.name ?? item.label ?? value).trim() || value,
      ...(item.description ? { description: String(item.description) } : {}),
    })
  }
  for (const item of option.options) {
    if (item && Array.isArray(item.options)) {
      for (const sub of item.options) pushChoice(sub)
    } else {
      pushChoice(item)
    }
  }
  return out
}

/** Parse ACP `configOptions` into model choices, active thought_level choices, and mode choices. */
export function parseAcpConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) {
    return {
      hasConfigOptions: false,
      hasModelOption: false,
      currentModel: undefined,
      models: [],
      hasThoughtLevel: false,
      currentEffort: undefined,
      efforts: undefined,
      effortLabels: {},
      currentMode: undefined,
      modes: [],
    }
  }
  const modelOpt = configOptions.find((c) => c?.id === 'model' || c?.category === 'model')
  const tlOpt = configOptions.find((c) => c?.id === 'thought_level' || c?.category === 'thought_level')
  const modeOpt = configOptions.find((c) => c?.id === 'mode' || c?.category === 'mode')

  const modelChoices = flattenConfigOptionChoices(modelOpt)
  const tlChoices = flattenConfigOptionChoices(tlOpt)
  const modeChoices = flattenConfigOptionChoices(modeOpt)

  const effortLabels = {}
  const efforts = tlOpt ? tlChoices.map((c) => {
    effortLabels[c.value] = c.name
    return c.value
  }) : undefined

  return {
    hasConfigOptions: true,
    hasModelOption: Boolean(modelOpt),
    currentModel: modelOpt?.currentValue ? String(modelOpt.currentValue).trim() : undefined,
    models: modelChoices.map((c) => ({ id: c.value, name: c.name })),
    hasThoughtLevel: Boolean(tlOpt),
    currentEffort: tlOpt?.currentValue ? String(tlOpt.currentValue).trim() : undefined,
    efforts,
    effortLabels,
    currentMode: modeOpt?.currentValue ? String(modeOpt.currentValue).trim() : undefined,
    modes: modeChoices.map((c) => ({ id: c.value, name: c.name, ...(c.description ? { description: c.description } : {}) })),
  }
}

function slugifyLabel(text) {
  return String(text ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function splitTrailingParen(name) {
  const m = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(String(name ?? '').trim())
  if (!m) return null
  const baseName = m[1].trim()
  const paren = m[2].trim()
  if (!baseName || !paren) return null
  return { baseName, paren }
}

/**
 * Parse ACP `models.availableModels` or `agy models` rows into canonical base models with per-model efforts.
 *
 * - When `baseModels` (from `configOptions[id='model'].options`) are provided, matching uses exact
 *   longest-prefix matching against canonical base IDs — zero heuristics or assumptions.
 * - When `baseModels` are omitted (standalone `agy models` CLI output), multi-variant groups infer
 *   the active effort vocabulary dynamically from the same response so standalone models whose names
 *   happen to end in `(Variant)` (e.g. `gemini-pro-orchestrator-neon` / `Orchestrator (Neon)`) stay
 *   intact with `efforts: []`.
 */
export function parseAvailableModels(availableModels, baseModels = []) {
  const rows = Array.isArray(availableModels)
    ? availableModels
      .map((item) => ({
        modelId: String(item?.modelId ?? item?.id ?? '').trim(),
        name: String(item?.name ?? item?.label ?? item?.modelId ?? item?.id ?? '').trim(),
      }))
      .filter((r) => r.modelId.length > 0)
    : []

  // Mode 1: Exact base-model-guided grouping (from ACP configOptions).
  if (Array.isArray(baseModels) && baseModels.length > 0) {
    const entries = baseModels
      .map((b) => ({
        id: String(b?.id ?? b?.value ?? '').trim(),
        name: String(b?.name ?? b?.id ?? b?.value ?? '').trim(),
        efforts: [],
        effortLabels: {},
        defaultEffort: undefined,
        _sawVariant: false,
      }))
      .filter((b) => b.id.length > 0)
    const byId = new Map(entries.map((e) => [e.id, e]))
    const sortedByLen = [...entries].sort((a, b) => b.id.length - a.id.length)

    for (const row of rows) {
      const exact = byId.get(row.modelId)
      if (exact) {
        exact._sawVariant = true
        continue
      }
      const owner = sortedByLen.find((base) => row.modelId.startsWith(`${base.id}-`))
      if (!owner) continue
      const suffix = row.modelId.slice(owner.id.length + 1).trim()
      if (!suffix) continue
      owner._sawVariant = true
      if (!owner.efforts.includes(suffix)) owner.efforts.push(suffix)
      const split = splitTrailingParen(row.name)
      if (split && !owner.effortLabels[suffix]) {
        owner.effortLabels[suffix] = split.paren
      }
    }

    return entries.map((e) => {
      // If `availableModels` was empty or omitted this model entirely, efforts remain unknown.
      const efforts = (rows.length === 0 || !e._sawVariant) ? undefined : sortEfforts(e.efforts)
      return normalizeModelEntry({
        id: e.id,
        name: e.name,
        efforts,
        effortLabels: e.effortLabels,
      })
    }).filter(Boolean)
  }

  // Mode 2: Standalone parsing (e.g. `agy models` CLI or ACP without configOptions).
  if (rows.length === 0) return []

  const candidates = rows.map((row) => {
    const split = splitTrailingParen(row.name)
    if (!split) return { row, split: null }
    const slug = slugifyLabel(split.paren)
    const candidateSlugs = slug ? [slug, ...(EFFORT_SLUG_ALIASES[slug] ?? [])] : []
    const lowerId = row.modelId.toLowerCase()
    for (const candidateSlug of candidateSlugs) {
      const suffixToken = `-${candidateSlug}`
      if (lowerId.endsWith(suffixToken) && row.modelId.length > suffixToken.length) {
        const baseId = row.modelId.slice(0, -suffixToken.length)
        const effortId = row.modelId.slice(baseId.length + 1)
        return { row, split: { baseId, baseName: split.baseName, effortId, effortLabel: split.paren } }
      }
    }
    return { row, split: null }
  })

  // Count how many distinct effort suffixes share each candidate (baseId, baseName).
  const groupBuckets = new Map()
  for (const item of candidates) {
    if (!item.split) continue
    const key = `${item.split.baseId}\u0000${item.split.baseName}`
    if (!groupBuckets.has(key)) groupBuckets.set(key, [])
    groupBuckets.get(key).push(item.split)
  }

  // Collect effort vocabulary dynamically from multi-variant groups in this listing.
  const observedEfforts = new Set()
  for (const list of groupBuckets.values()) {
    if (list.length >= 2) {
      for (const s of list) observedEfforts.add(s.effortId.toLowerCase())
    }
  }

  const ordered = []
  const byBaseId = new Map()
  for (const item of candidates) {
    const s = item.split
    const key = s ? `${s.baseId}\u0000${s.baseName}` : ''
    const isMultiVariant = Boolean(s && (groupBuckets.get(key)?.length ?? 0) >= 2)
    const isKnownEffortSuffix = Boolean(s && observedEfforts.has(s.effortId.toLowerCase()))
    if (s && (isMultiVariant || isKnownEffortSuffix)) {
      let entry = byBaseId.get(s.baseId)
      if (!entry) {
        entry = { id: s.baseId, name: s.baseName, efforts: [], effortLabels: {} }
        byBaseId.set(s.baseId, entry)
        ordered.push(entry)
      }
      if (!entry.efforts.includes(s.effortId)) entry.efforts.push(s.effortId)
      if (!entry.effortLabels[s.effortId]) entry.effortLabels[s.effortId] = s.effortLabel
    } else {
      const id = item.row.modelId
      if (!byBaseId.has(id)) {
        const entry = { id, name: item.row.name || id, efforts: [], effortLabels: {} }
        byBaseId.set(id, entry)
        ordered.push(entry)
      }
    }
  }

  return ordered.map((e) => normalizeModelEntry({
    id: e.id,
    name: e.name,
    efforts: sortEfforts(e.efforts),
    effortLabels: e.effortLabels,
  })).filter(Boolean)
}

/** Parse stdout of `agy models` (`<modelId>\t<displayName>` per line). */
export function parseAgyModelsCliOutput(stdout) {
  const rows = []
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^fetching\b/i.test(line)) continue
    const tab = line.indexOf('\t')
    if (tab > 0) {
      const modelId = line.slice(0, tab).trim()
      const name = line.slice(tab + 1).trim()
      if (modelId) rows.push({ modelId, name: name || modelId })
      continue
    }
    const spaced = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)\s{2,}(.+)$/.exec(line)
    if (spaced) {
      rows.push({ modelId: spaced[1].trim(), name: spaced[2].trim() })
    }
  }
  return parseAvailableModels(rows)
}

/** Extract canonical models, per-model efforts, modes, and tier from an ACP `session/new` or `session/resume` response. */
export function parseAcpSessionCatalog(sessionResponse) {
  if (!sessionResponse || typeof sessionResponse !== 'object') return null
  const parsedConfig = parseAcpConfigOptions(sessionResponse.configOptions)
  const availableModels = Array.isArray(sessionResponse.models?.availableModels)
    ? sessionResponse.models.availableModels
    : []

  let models = []
  if (parsedConfig.models.length > 0) {
    models = parseAvailableModels(availableModels, parsedConfig.models)
  } else if (availableModels.length > 0) {
    models = parseAvailableModels(availableModels)
  }
  if (models.length === 0) return null

  // Apply exact active-model thought_level (options, upstream labels, and defaultEffort) from configOptions.
  const activeModelId = parsedConfig.currentModel
  if (activeModelId && parsedConfig.hasConfigOptions) {
    models = models.map((entry) => {
      if (entry.id !== activeModelId) return entry
      if (!parsedConfig.hasThoughtLevel) {
        return normalizeModelEntry({ ...entry, efforts: [], effortLabels: {}, defaultEffort: undefined })
      }
      return normalizeModelEntry({
        ...entry,
        efforts: sortEfforts(parsedConfig.efforts ?? [], parsedConfig.efforts ?? []),
        effortLabels: { ...entry.effortLabels, ...parsedConfig.effortLabels },
        defaultEffort: parsedConfig.currentEffort ?? entry.defaultEffort,
      })
    })
  }

  // Propagate observed thought_level display labels (e.g. xhigh -> Extra) to sibling models if not already set.
  if (parsedConfig.hasThoughtLevel && Object.keys(parsedConfig.effortLabels).length > 0) {
    const canonicalOrder = parsedConfig.efforts ?? []
    models = models.map((entry) => {
      if (!Array.isArray(entry.efforts) || entry.efforts.length === 0) return entry
      const labels = { ...entry.effortLabels }
      for (const id of entry.efforts) {
        if (!labels[id] && parsedConfig.effortLabels[id]) labels[id] = parsedConfig.effortLabels[id]
      }
      return normalizeModelEntry({
        ...entry,
        efforts: sortEfforts(entry.efforts, canonicalOrder),
        effortLabels: labels,
      })
    })
  }

  return {
    models,
    currentModel: activeModelId,
    currentEffort: parsedConfig.currentEffort,
    modes: parsedConfig.modes,
    currentMode: parsedConfig.currentMode,
    tier: sessionResponse._meta?.antigravity?.tier ?? null,
  }
}

/**
 * Probe exact upstream models & per-model thinking efforts on an already-opened ACP probe
 * session. Caller owns `session/new` and `session/close`, allowing `/usage` and model refresh
 * to share one ephemeral session instead of spinning up two.
 */
export async function probeModelsOnSession(link, sessionId, created, { probeEfforts = true, timeoutMs = 25_000 } = {}) {
  if (!link || typeof link.request !== 'function' || !created) return null
  const snapshot = parseAcpSessionCatalog(created)
  if (!snapshot || snapshot.models.length === 0) return null
  const models = snapshot.models.map((m) => ({ ...m, effortLabels: { ...m.effortLabels } }))

  const parsedInit = parseAcpConfigOptions(created?.configOptions)
  const deadline = Date.now() + Math.max(1_000, Number(timeoutMs) || 25_000)
  if (probeEfforts && sessionId && parsedInit.hasModelOption && models.length > 1) {
    for (let i = 0; i < models.length; i += 1) {
      const entry = models[i]
      if (entry.id === parsedInit.currentModel) continue
      const remaining = deadline - Date.now()
      if (remaining <= 200) break
      try {
        const res = await link.request(
          'session/set_config_option',
          { sessionId, configId: 'model', value: entry.id },
          Math.min(remaining, 10_000),
        )
        const parsed = parseAcpConfigOptions(res?.configOptions)
        if (!parsed.hasConfigOptions) {
          // Server does not return updated configOptions on switch (e.g. minimal mock); stop probing.
          break
        }
        if (!parsed.hasThoughtLevel) {
          models[i] = normalizeModelEntry({ ...entry, efforts: [], effortLabels: {}, defaultEffort: undefined })
        } else {
          models[i] = normalizeModelEntry({
            ...entry,
            efforts: sortEfforts(parsed.efforts ?? [], parsed.efforts ?? []),
            effortLabels: { ...entry.effortLabels, ...parsed.effortLabels },
            defaultEffort: parsed.currentEffort ?? entry.defaultEffort,
          })
        }
      } catch {
        // Keep availableModels-derived efforts for this entry if a single switch fails.
      }
    }
  }

  return {
    models,
    modes: snapshot.modes,
    tier: snapshot.tier,
    source: 'live-acp',
    fetchedAt: Date.now(),
    agentVersion: link.agentVersion ?? null,
  }
}

/**
 * Discover exact upstream models & per-model thinking efforts directly over a live ACP Link.
 * Opens a lightweight probe session (`mcpServers: []`), probes `thought_level` for each model
 * via `session/set_config_option` (~5ms/model), and closes the probe session immediately.
 * When `resumeSessionId` is provided, tries `session/resume` first so repeated probes reuse
 * one 0-step conversation instead of leaking hundreds of empty SQLite DBs on disk.
 */
export async function discoverModelsViaAcp(link, {
  cwd,
  probeEfforts = true,
  timeoutMs = 25_000,
  resumeSessionId = null,
  onSessionCreated = null,
  onResumeFailed = null,
} = {}) {
  if (!link || typeof link.request !== 'function') return null
  let created = null
  let sessionId = null
  const candidateResumeId = typeof resumeSessionId === 'string' ? resumeSessionId.trim() : ''
  if (candidateResumeId) {
    try {
      const resumed = await link.request('session/resume', { sessionId: candidateResumeId, cwd, mcpServers: [] }, Math.min(timeoutMs, 15_000))
      if (resumed && typeof resumed === 'object') {
        created = resumed
        sessionId = resumed.sessionId || candidateResumeId
      }
    } catch {
      try { onResumeFailed?.(candidateResumeId) } catch { /* ignore */ }
    }
  }
  if (!created || !sessionId) {
    created = await link.request('session/new', { cwd, mcpServers: [] }, timeoutMs)
    sessionId = created?.sessionId
    if (sessionId) {
      try { onSessionCreated?.(sessionId) } catch { /* ignore */ }
    }
  }
  const owner = { refusals: [], onUpdate() {} }
  if (sessionId && typeof link.register === 'function') link.register(sessionId, owner)
  try {
    return await probeModelsOnSession(link, sessionId, created, { probeEfforts, timeoutMs })
  } finally {
    if (sessionId && (!link.listeners || link.listeners.get(sessionId) === owner)) {
      try {
        await link.request('session/close', { sessionId }, 5_000).catch(() => {})
      } finally {
        if (typeof link.unregister === 'function') link.unregister(sessionId, owner)
      }
    }
  }
}

/** Local CLI fallback (`agy models`) for older builds where ACP omits model listing. */
export async function discoverModelsViaCli({ agyBinary, proxyUrl = '', agyHome = '', timeoutMs = 25_000, execFn = null } = {}) {
  const run = async () => {
    if (typeof execFn === 'function') {
      return execFn({ agyBinary, proxyUrl, agyHome, timeoutMs })
    }
    const env = buildProxyEnv(proxyUrl, process.env, { clearOnEmpty: true })
    const cliArgs = agyHome
      ? ['models', '--include-default-customizations=false', '--gemini-dir', String(agyHome)]
      : ['models', '--include-default-customizations=false']
    const spec = buildExecSpec(agyBinary, cliArgs, { env })
    return new Promise((resolve) => {
      execFile(spec.command, spec.args, { env, timeout: timeoutMs, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: err ? (err.message || String(err)) : null,
        })
      })
    })
  }
  const res = await run()
  if (res.code !== 0) {
    throw new Error(res.stderr?.trim() || res.error || `agy models exited (${res.code})`)
  }
  const models = parseAgyModelsCliOutput(res.stdout)
  if (models.length === 0) return null
  return {
    models,
    modes: [],
    tier: null,
    source: 'live-cli',
    fetchedAt: Date.now(),
    agentVersion: null,
  }
}

function readCacheFile(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.schemaVersion === CACHE_SCHEMA_VERSION
      && parsed.routes && typeof parsed.routes === 'object' && !Array.isArray(parsed.routes)
    ) {
      return parsed
    }
  } catch { /* missing or corrupt */ }
  return { schemaVersion: CACHE_SCHEMA_VERSION, routes: {} }
}

function writeCacheFile(filePath, doc) {
  let tmp
  let renamed = false
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const suffix = randomBytes(4).toString('hex')
    tmp = `${filePath}.${process.pid}.${suffix}.tmp`
    writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
    renameSync(tmp, filePath)
    renamed = true
  } catch { /* cache persistence is best-effort */ } finally {
    if (tmp && !renamed) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
  }
}

function sortRecord(obj) {
  const src = obj && typeof obj === 'object' ? obj : {}
  const out = {}
  for (const key of Object.keys(src).sort()) out[key] = src[key]
  return out
}

function canonicalSignature(models) {
  return JSON.stringify((models ?? []).map((m) => ({
    id: m.id,
    name: m.name,
    efforts: Array.isArray(m.efforts) ? m.efforts : null,
    effortLabels: sortRecord(m.effortLabels),
    defaultEffort: m.defaultEffort ?? null,
  })))
}

function diffModels(prev, next) {
  const prevMap = new Map((prev ?? []).map((m) => [m.id, m]))
  const nextMap = new Map((next ?? []).map((m) => [m.id, m]))
  const added = []
  const removed = []
  const updated = []
  for (const [id, m] of nextMap) {
    const old = prevMap.get(id)
    if (!old) added.push(id)
    else if (canonicalSignature([old]) !== canonicalSignature([m])) updated.push(id)
  }
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id)) removed.push(id)
  }
  const changed = canonicalSignature(prev) !== canonicalSignature(next)
  return { changed, added, removed, updated }
}

/**
 * Stateful per-route model catalog with disk cache persistence, passive live updates,
 * and change notification hook (wired to DSH `ctx.emit('llm/models-updated', provider)`).
 */
export class ModelCatalog {
  constructor({
    routeKey = 'primary:antigravity',
    staticModels = false,
    seedModels = [],
    cacheFile = modelsCachePath(),
    persist = true,
    onChanged = null,
  } = {}) {
    this.routeKey = String(routeKey)
    this.staticModels = Boolean(staticModels)
    this.seedModels = (seedModels ?? []).map(normalizeModelEntry).filter(Boolean)
    this.cacheFile = cacheFile
    this.persist = Boolean(persist)
    this.onChanged = typeof onChanged === 'function' ? onChanged : null
    this.models = []
    this.modes = []
    this.tier = null
    this.source = 'empty'
    this.fetchedAt = 0
    this.lastSavedAt = 0
    this.agentVersion = null
    this.lastError = null

    if (this.staticModels) {
      this.models = this.seedModels.map((m) => ({ ...m, effortLabels: { ...m.effortLabels } }))
      this.source = this.models.length > 0 ? 'config-static' : 'empty'
    } else {
      this.#loadFromDisk()
      if (this.models.length === 0 && this.seedModels.length > 0) {
        this.models = this.seedModels.map((m) => ({ ...m, effortLabels: { ...m.effortLabels } }))
        this.source = 'config-seed'
      }
    }
  }

  #loadFromDisk() {
    if (!this.persist || !this.cacheFile) return
    const doc = readCacheFile(this.cacheFile)
    const saved = doc.routes?.[this.routeKey]
    if (!saved || !Array.isArray(saved.models) || saved.models.length === 0) return
    const normalized = saved.models.map(normalizeModelEntry).filter(Boolean)
    if (normalized.length === 0) return
    this.models = normalized
    this.modes = Array.isArray(saved.modes) ? saved.modes : []
    this.tier = saved.tier ?? null
    this.source = 'disk-cache'
    this.fetchedAt = Number(saved.fetchedAt || 0) || 0
    this.lastSavedAt = this.fetchedAt
    this.agentVersion = saved.agentVersion ?? null
  }

  #saveToDisk() {
    if (!this.persist || !this.cacheFile || this.staticModels || this.models.length === 0) return
    const doc = readCacheFile(this.cacheFile)
    doc.schemaVersion = CACHE_SCHEMA_VERSION
    doc.routes = doc.routes ?? {}
    doc.routes[this.routeKey] = {
      source: this.source,
      fetchedAt: this.fetchedAt,
      agentVersion: this.agentVersion,
      modes: this.modes,
      tier: this.tier,
      models: this.models,
    }
    writeCacheFile(this.cacheFile, doc)
    this.lastSavedAt = Date.now()
  }

  hasModels() {
    return this.models.length > 0
  }

  hasLiveModels() {
    return this.models.length > 0 && (this.source === 'live-acp' || this.source === 'live-cli' || this.source === 'live-bridge')
  }

  isStale(ttlMs = 300_000) {
    if (this.staticModels) return false
    if (!this.hasLiveModels()) return true
    if (ttlMs <= 0) return true
    return Date.now() - this.fetchedAt >= ttlMs
  }

  list() {
    return this.models.map((m) => ({
      ...m,
      efforts: Array.isArray(m.efforts) ? [...m.efforts] : undefined,
      effortLabels: { ...m.effortLabels },
    }))
  }

  defaultModelId() {
    return this.models[0]?.id ?? ''
  }

  get(modelId) {
    const id = String(modelId ?? '').trim() || this.defaultModelId()
    const hit = this.models.find((m) => m.id === id)
    if (hit) {
      return {
        ...hit,
        efforts: Array.isArray(hit.efforts) ? [...hit.efforts] : undefined,
        effortLabels: { ...hit.effortLabels },
        known: true,
      }
    }
    return {
      id,
      name: id,
      efforts: undefined,
      effortLabels: {},
      defaultEffort: undefined,
      known: false,
    }
  }

  recordError(error) {
    this.lastError = error instanceof Error ? error.message : String(error ?? 'unknown error')
  }

  /** Replace active catalog from an authoritative full discovery snapshot. */
  applySnapshot(rawModels, { source = 'live-acp', fetchedAt = Date.now(), agentVersion = null, modes = null, tier = null } = {}) {
    if (this.staticModels) return { changed: false, added: [], removed: [], updated: [] }
    const next = (rawModels ?? []).map(normalizeModelEntry).filter(Boolean)
    if (next.length === 0) return { changed: false, added: [], removed: [], updated: [] }

    const prev = this.models
    const prevSource = this.source
    const prevAgentVersion = this.agentVersion
    const prevTier = this.tier
    const prevModesSig = JSON.stringify(this.modes)
    const diff = diffModels(prev, next)
    this.models = next
    this.source = source
    this.fetchedAt = fetchedAt
    if (agentVersion) this.agentVersion = agentVersion
    if (Array.isArray(modes) && modes.length > 0) this.modes = modes
    if (tier !== null && tier !== undefined) this.tier = tier
    this.lastError = null
    const metaChanged = prevSource !== this.source
      || prevAgentVersion !== this.agentVersion
      || prevTier !== this.tier
      || prevModesSig !== JSON.stringify(this.modes)
    const saveStale = this.lastSavedAt === 0 || (Date.now() - this.lastSavedAt >= CACHE_REFRESH_WRITE_MS)
    if (diff.changed || metaChanged || saveStale) {
      this.#saveToDisk()
    }
    if (diff.changed) {
      try { this.onChanged?.(diff) } catch { /* ignore listener errors */ }
    }
    return diff
  }

  /** Passively absorb model list & active thought_level from a real `session/new` or `session/resume`. */
  ingestAcpSession(sessionResponse, { agentVersion = null, isResume = false } = {}) {
    if (this.staticModels) return { changed: false, added: [], removed: [], updated: [] }
    const parsed = parseAcpSessionCatalog(sessionResponse)
    if (!parsed || parsed.models.length === 0) return { changed: false, added: [], removed: [], updated: [] }

    // Preserve previously probed per-model defaultEffort & effortLabels when still valid.
    // On session/new, the active model carries upstream's true default thought_level; on
    // session/resume, it carries whatever effort that session previously selected.
    const prevById = new Map(this.models.map((m) => [m.id, m]))
    const merged = parsed.models.map((entry) => {
      const prev = prevById.get(entry.id)
      if (entry.id === parsed.currentModel && !isResume) return entry
      if (!prev) return entry
      const efforts = Array.isArray(entry.efforts) ? entry.efforts : prev.efforts
      // For non-active models, preserve previously probed authoritative labels instead of
      // letting availableModels parenthetical suffixes overwrite them and cause label ping-pong.
      const effortLabels = entry.id === parsed.currentModel
        ? { ...prev.effortLabels, ...entry.effortLabels }
        : { ...entry.effortLabels, ...prev.effortLabels }
      const defaultEffort = (prev.defaultEffort && Array.isArray(efforts) && efforts.includes(prev.defaultEffort))
        ? prev.defaultEffort
        : entry.defaultEffort
      return normalizeModelEntry({ ...entry, efforts, effortLabels, defaultEffort })
    }).filter(Boolean)

    return this.applySnapshot(merged, {
      source: 'live-acp',
      fetchedAt: Date.now(),
      agentVersion: agentVersion ?? this.agentVersion,
      modes: parsed.modes,
      tier: parsed.tier,
    })
  }

  /** Passively absorb exact per-model `thought_level` (and any model-list changes) from `session/set_config_option` or `config_option_update`. */
  ingestConfigOptions(configOptions, { modelId = '', updateDefaultEffort = false } = {}) {
    if (this.staticModels) return { changed: false, added: [], removed: [], updated: [] }
    const parsed = parseAcpConfigOptions(configOptions)
    if (!parsed.hasConfigOptions) return { changed: false, added: [], removed: [], updated: [] }
    if (!parsed.hasModelOption && !parsed.hasThoughtLevel) return { changed: false, added: [], removed: [], updated: [] }

    const targetId = parsed.currentModel || String(modelId || '').trim()
    const prevById = new Map(this.models.map((m) => [m.id, m]))
    const hasAuthoritativeModelList = parsed.hasModelOption && parsed.models.length > 0
    let hasNewlyDiscoveredUnprobed = false
    let next
    if (hasAuthoritativeModelList) {
      next = parsed.models.map((choice) => {
        const prev = prevById.get(choice.id)
        if (!prev && choice.id !== targetId) hasNewlyDiscoveredUnprobed = true
        return normalizeModelEntry({
          id: choice.id,
          name: choice.name,
          efforts: prev?.efforts,
          effortLabels: prev?.effortLabels,
          defaultEffort: prev?.defaultEffort,
        })
      }).filter(Boolean)
    } else {
      next = this.list()
    }

    if (targetId) {
      let found = false
      next = next.map((entry) => {
        if (entry.id !== targetId) return entry
        found = true
        if (!parsed.hasThoughtLevel) {
          // Only treat absent thought_level as empty efforts when the payload includes full model configOptions.
          if (!parsed.hasModelOption) return entry
          return normalizeModelEntry({ ...entry, efforts: [], effortLabels: {}, defaultEffort: undefined })
        }
        const nextEfforts = sortEfforts(parsed.efforts ?? [], parsed.efforts ?? [])
        const keepPrevDefault = !updateDefaultEffort && entry.defaultEffort && nextEfforts.includes(entry.defaultEffort)
        return normalizeModelEntry({
          ...entry,
          efforts: nextEfforts,
          effortLabels: { ...entry.effortLabels, ...parsed.effortLabels },
          defaultEffort: keepPrevDefault ? entry.defaultEffort : (parsed.currentEffort ?? entry.defaultEffort),
        })
      })
      // When an authoritative model list is present, never re-insert a retired/absent targetId.
      if (!found && !hasAuthoritativeModelList) {
        next.push(normalizeModelEntry({
          id: targetId,
          name: targetId,
          efforts: parsed.hasThoughtLevel ? sortEfforts(parsed.efforts ?? [], parsed.efforts ?? []) : [],
          effortLabels: parsed.hasThoughtLevel ? parsed.effortLabels : {},
          defaultEffort: parsed.hasThoughtLevel ? parsed.currentEffort : undefined,
        }))
      }
    }

    if (next.length === 0) return { changed: false, added: [], removed: [], updated: [] }
    const hasUnprobed = hasNewlyDiscoveredUnprobed || next.some((m) => m.efforts === undefined)
    return this.applySnapshot(next, {
      source: 'live-acp',
      fetchedAt: hasUnprobed ? this.fetchedAt : Date.now(),
      agentVersion: this.agentVersion,
      modes: parsed.modes.length > 0 ? parsed.modes : this.modes,
    })
  }

  /** Absorb remote HTTP quota bridge `/v1/models` only if no live ACP catalog is held yet. */
  ingestBridgeModels(rawModels) {
    if (this.staticModels || this.source === 'live-acp') return { changed: false, added: [], removed: [], updated: [] }
    if (!Array.isArray(rawModels) || rawModels.length === 0) return { changed: false, added: [], removed: [], updated: [] }
    const normalized = rawModels.map((entry) => normalizeModelEntry({
      id: entry?.id ?? entry?.modelId,
      name: entry?.name ?? entry?.id,
      efforts: Array.isArray(entry?.efforts) ? entry.efforts : undefined,
      defaultEffort: entry?.defaultEffort,
    })).filter(Boolean)
    if (normalized.length === 0) return { changed: false, added: [], removed: [], updated: [] }
    return this.applySnapshot(normalized, { source: 'live-bridge', fetchedAt: Date.now() })
  }

  summary() {
    return {
      source: this.source,
      fetchedAt: this.fetchedAt || null,
      agentVersion: this.agentVersion,
      count: this.models.length,
      staticModels: this.staticModels,
      lastError: this.lastError,
      modes: this.modes,
    }
  }
}
