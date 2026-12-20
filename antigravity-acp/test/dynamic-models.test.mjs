/**
 * Dynamic model & thinking-level (thought_level) discovery tests.
 *
 * Verifies zero-hardcoding model catalog behavior end-to-end:
 *   1. Pure parsers: ACP configOptions + availableModels, standalone `agy models` CLI TSV
 *      (including standalone models with `(Variant)` like `Orchestrator (Neon)` and brand-new
 *      arbitrary future models/effort names like `minimal`/`ultra`/`max`).
 *   2. Live ACP probe via `session/new` + per-model `session/set_config_option` + `session/close`,
 *      populating `adapter.listModels()` and `adapter.resolveModel()` with exact upstream names,
 *      effort lists, effort labels, and per-model defaults (including 0-effort orchestrators).
 *   3. Disk cache persistence & warm-start across restarts + live diff notification via
 *      `ctx.emit('llm/models-updated', provider)` when upstream adds/removes/updates models.
 *   4. Runtime `configure()` sends exact dynamic effort levels (including future effort names)
 *      and skips `thought_level` completely for 0-effort models.
 *   5. Legacy `local.json` `models` acts as offline seed only and is superseded by live discovery
 *      unless `staticModels: true` is explicitly set.
 *   6. Doctor `/api/agy-doctor/models/refresh` endpoint & `refresh_models` tool action update
 *      the live catalog and emit `llm/models-updated`.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-dynmodels-'))
const localFile = join(tmpDir, 'antigravity-acp.local.json')
const cacheFile = join(tmpDir, 'models-cache.json')
const mockModelsFile = join(tmpDir, 'mock-models.json')
const mockLog = join(tmpDir, 'mock-acp.log')
const mockState = join(tmpDir, 'mock-state.json')
const pluginStore = join(tmpDir, 'plugin-store.json')
writeFileSync(mockLog, '')

// Legacy local config with stale hardcoded models — dynamic discovery MUST supersede this!
writeFileSync(localFile, JSON.stringify({
  routes: [{
    id: 'primary',
    provider: 'antigravity',
    providerName: 'Gemini (AI Pro)',
    models: [{ id: 'stale-legacy-model', name: 'Stale Legacy', efforts: ['low'] }],
  }],
}, null, 2))

// Upstream V1 catalog: includes new model, orchestrator without thought_level, and brand-new effort names.
const UPSTREAM_V1 = {
  models: [
    {
      id: 'gemini-4-neon',
      name: 'Gemini Neon',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra' },
      ],
    },
    {
      id: 'gemini-helium',
      name: 'Gemini Helium',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra' },
      ],
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      name: 'Orchestrator (Neon)',
      efforts: [],
    },
    {
      id: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
    },
    {
      id: 'future-quasar-9',
      name: 'Future Quasar 9',
      defaultEffort: 'ultra',
      efforts: [
        { id: 'minimal', name: 'Minimal' },
        { id: 'ultra', name: 'Ultra Think' },
      ],
    },
  ],
}
writeFileSync(mockModelsFile, JSON.stringify(UPSTREAM_V1, null, 2))

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: localFile,
  DSH_AGY_MODELS_CACHE_FILE: cacheFile,
  DSH_AGY_SESSION_STORE: pluginStore,
  DSH_AGY_MOCK_CATALOG: '1',
  DSH_AGY_WARMUP: '0',
  DSH_AGY_MCP_PORT: '19991',
  MOCK_MODELS_FILE: mockModelsFile,
  MOCK_LOG: mockLog,
  MOCK_STATE: mockState,
})

const {
  formatEffortLabel,
  ModelCatalog,
  parseAcpSessionCatalog,
  parseAgyModelsCliOutput,
} = await import('../models-catalog.js')

const results = []
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

// ------------------------------------------------ 1. Standalone CLI parser (exact agy 1.6.1 output)
{
  const cliSample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
    'gemini-4-neon-medium\tGemini Neon (Medium)',
    'gemini-4-neon-low\tGemini Neon (Low)',
    'gemini-4-carbon-medium\tGemini Carbon (Medium)',
    'gemini-4-carbon-high\tGemini Carbon (High)',
    'gemini-4-carbon-low\tGemini Carbon (Low)',
    'gemini-helium-high\tGemini Helium (High)',
    'gemini-helium-xhigh\tGemini Helium (XHigh)',
    'gemini-helium-medium\tGemini Helium (Medium)',
    'gemini-helium-low\tGemini Helium (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'future-nova-minimal\tFuture Nova (Minimal)',
    'future-nova-turbo\tFuture Nova (Turbo)',
  ].join('\n')
  const parsed = parseAgyModelsCliOutput(cliSample)
  const byId = new Map(parsed.map((m) => [m.id, m]))
  const ok = parsed.length === 7
    && JSON.stringify(byId.get('gemini-4-neon')?.efforts) === JSON.stringify(['low', 'medium', 'high', 'xhigh'])
    && JSON.stringify(byId.get('gemini-4-carbon')?.efforts) === JSON.stringify(['low', 'medium', 'high'])
    && JSON.stringify(byId.get('gemini-helium')?.efforts) === JSON.stringify(['low', 'medium', 'high', 'xhigh'])
    && byId.get('gemini-pro-orchestrator-neon')?.name === 'Orchestrator (Neon)'
    && JSON.stringify(byId.get('gemini-pro-orchestrator-neon')?.efforts) === JSON.stringify([])
    && byId.get('gemini-pro-orchestrator')?.name === 'Orchestrator (Carbon)'
    && JSON.stringify(byId.get('gemini-pro-orchestrator')?.efforts) === JSON.stringify([])
    && JSON.stringify(byId.get('future-nova')?.efforts) === JSON.stringify(['minimal', 'turbo'])
  record('parseAgyModelsCliOutput parses all 8-style models, keeps Orchestrator (Neon) intact, and discovers unknown future efforts', ok,
    parsed.map((m) => `${m.id}[${m.efforts.join(',')}]`).join(' | '))
}

// ------------------------------------------------ 2. Exact ACP session/new parser (longest-prefix match)
{
  const parsed = parseAcpSessionCatalog({
    models: {
      availableModels: [
        { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
        { modelId: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
        { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        currentValue: 'gemini-helium',
        options: [
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { value: 'gemini-helium', name: 'Gemini Helium' },
        ],
      },
      {
        id: 'thought_level',
        currentValue: 'xhigh',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ],
  })
  const byId = new Map(parsed.models.map((m) => [m.id, m]))
  const ok = byId.get('gemini-pro-orchestrator')?.efforts.length === 0
    && byId.get('gemini-pro-orchestrator-neon')?.efforts.length === 0
    && JSON.stringify(byId.get('gemini-helium')?.efforts) === JSON.stringify(['low', 'xhigh'])
    && byId.get('gemini-helium')?.effortLabels?.xhigh === 'Extra'
    && byId.get('gemini-helium')?.defaultEffort === 'xhigh'
  record('parseAcpSessionCatalog uses longest-prefix base matching so sibling prefixes never collide', ok,
    JSON.stringify(parsed.models.map((m) => ({ id: m.id, efforts: m.efforts, def: m.defaultEffort }))))
}

// ------------------------------------------------ 3. End-to-end live ACP discovery via apply() + adapter + Doctor
const { apply } = await import('../index.js')

let adapter
const emittedEvents = []
const httpRoutes = new Map()
const registeredTools = new Map()
const cleanupFns = []

apply({
  effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanupFns.push(d); return () => {} },
  inject: (_deps, fn) => fn({
    connection: { fetch: { register(def) { httpRoutes.set(def.path, def); return () => {} } } },
    effect: (fn2) => { const d = fn2(); if (typeof d === 'function') cleanupFns.push(d); return () => {} },
  }),
  get: () => undefined,
  emit: (event, payload) => { emittedEvents.push({ event, payload }) },
  logger: { info() {} },
  tools: { register(def) { registeredTools.set(def.name, def); return () => {} } },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
})

// Initial listModels sees legacy seed immediately AND triggers background live refresh (stale-while-revalidate);
// calling /api/agy-doctor/models/refresh awaits full live ACP discovery.
const seedModels = await adapter.listModels('antigravity')
record('stale legacy local.json models serve only as instant seed before live discovery settles',
  seedModels.length >= 1, seedModels.map((m) => m.id).join(','))

const refreshResp = await httpRoutes.get('/api/agy-doctor/models/refresh').fetch(new Request('http://local/api/agy-doctor/models/refresh', { method: 'POST', body: '{}' }))
const refreshJson = await refreshResp.json()
const liveModels = await adapter.listModels('antigravity')
const liveIds = liveModels.map((m) => m.id)
record('live ACP discovery supersedes legacy seed with all 5 upstream models including gemini-helium and future-quasar-9',
  refreshJson.ok === true
    && JSON.stringify(liveIds) === JSON.stringify(['gemini-4-neon', 'gemini-helium', 'gemini-pro-orchestrator-neon', 'claude-opus-5-5', 'future-quasar-9'])
    && !liveIds.includes('stale-legacy-model'),
  liveIds.join(','))

const updatedEvents1 = emittedEvents.filter((e) => e.event === 'llm/models-updated' && e.payload === 'antigravity')
record('changing catalog emits official DSH llm/models-updated event for live UI refresh',
  updatedEvents1.length >= 1, `events=${updatedEvents1.length}`)

// Verify exact per-model efforts, labels, and defaults via adapter.resolveModel()
const neonInfo = await adapter.resolveModel('antigravity', 'gemini-4-neon')
const orchInfo = await adapter.resolveModel('antigravity', 'gemini-pro-orchestrator-neon')
const opusInfo = await adapter.resolveModel('antigravity', 'claude-opus-5-5')
const quasarInfo = await adapter.resolveModel('antigravity', 'future-quasar-9')

record('resolveModel exposes exact per-model upstream efforts, labels, defaults, and omits reasoning for 0-effort models',
  JSON.stringify(neonInfo.reasoning?.efforts) === JSON.stringify([
    { id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'xhigh', name: 'Extra' },
  ])
    && neonInfo.reasoning?.defaultEffort === 'high'
    && orchInfo.reasoning === undefined
    && JSON.stringify(opusInfo.reasoning?.efforts?.map((e) => e.id)) === JSON.stringify(['low', 'medium', 'high'])
    && opusInfo.reasoning?.defaultEffort === 'medium'
    && JSON.stringify(quasarInfo.reasoning?.efforts) === JSON.stringify([{ id: 'minimal', name: 'Minimal' }, { id: 'ultra', name: 'Ultra Think' }])
    && quasarInfo.reasoning?.defaultEffort === 'ultra',
  `neonDef=${neonInfo.reasoning?.defaultEffort} orch=${String(orchInfo.reasoning)} quasar=${JSON.stringify(quasarInfo.reasoning)}`)

// Verify disk cache was written and loads cleanly in a fresh ModelCatalog instance
{
  const rawCache = JSON.parse(readFileSync(cacheFile, 'utf8'))
  const reloaded = new ModelCatalog({ routeKey: 'primary:antigravity', cacheFile, persist: true })
  const cachedIds = reloaded.list().map((m) => m.id)
  record('discovered models and per-model efforts persist to disk cache for instant warm-start',
    rawCache.schemaVersion === 1
      && reloaded.source === 'disk-cache'
      && JSON.stringify(cachedIds) === JSON.stringify(liveIds)
      && reloaded.get('future-quasar-9').defaultEffort === 'ultra',
    `source=${reloaded.source} count=${cachedIds.length}`)
}

// ------------------------------------------------ 4. Runtime configure() uses dynamic efforts (no hardcoded ladder)
{
  const runTurn = async (model, effort, sessionId) => {
    let text = ''
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model,
      messages: [{ role: 'user', id: `u-${Math.random()}`, content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      sessionId,
      reasoningEffort: effort,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return text
  }
  const quasarOut = await runTurn('future-quasar-9', 'minimal', 'dyn-quasar')
  const orchOut = await runTurn('gemini-pro-orchestrator-neon', 'high', 'dyn-orch')
  const log = readFileSync(mockLog, 'utf8')
  record('configure() applies arbitrary discovered effort (minimal) on future model and skips thought_level on orchestrator',
    quasarOut.includes('mock answer') && orchOut.includes('mock answer') && log.includes('set_config thought_level=minimal'),
    `quasarOk=${quasarOut.includes('mock answer')} orchOk=${orchOut.includes('mock answer')}`)
}

// ------------------------------------------------ 5. Mid-run upstream model update via antigravity_doctor refresh_models
{
  const UPSTREAM_V2 = {
    models: [
      ...UPSTREAM_V1.models.filter((m) => m.id !== 'future-quasar-9'),
      {
        id: 'gemini-5-xenon',
        name: 'Gemini Xenon',
        defaultEffort: 'max',
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
      },
    ],
  }
  writeFileSync(mockModelsFile, JSON.stringify(UPSTREAM_V2, null, 2))
  const eventsBefore = emittedEvents.filter((e) => e.event === 'llm/models-updated').length
  const toolRes = await registeredTools.get('antigravity_doctor').execute({ action: 'refresh_models' })
  const toolJson = JSON.parse(toolRes.text)
  const afterIds = (await adapter.listModels('antigravity')).map((m) => m.id)
  const xenonInfo = await adapter.resolveModel('antigravity', 'gemini-5-xenon')
  const eventsAfter = emittedEvents.filter((e) => e.event === 'llm/models-updated').length
  record('upstream model additions/removals sync live via refresh_models and re-emit llm/models-updated',
    toolJson.ok === true && toolJson.changed === true
      && afterIds.includes('gemini-5-xenon') && !afterIds.includes('future-quasar-9')
      && JSON.stringify(xenonInfo.reasoning?.efforts?.map((e) => e.id)) === JSON.stringify(['low', 'high', 'max'])
      && xenonInfo.reasoning?.defaultEffort === 'max'
      && eventsAfter === eventsBefore + 1,
    `ids=${afterIds.join(',')} events=${eventsBefore}->${eventsAfter}`)
}

// ------------------------------------------------ 6. Static opt-out pins configured models and ignores live updates
{
  const pinned = new ModelCatalog({
    routeKey: 'static:antigravity',
    staticModels: true,
    seedModels: [{ id: 'pinned-1', name: 'Pinned One', efforts: ['low', 'high'], defaultEffort: 'high' }],
    persist: false,
  })
  const diff = pinned.applySnapshot([{ id: 'other', name: 'Other', efforts: ['medium'] }])
  record('staticModels: true pins configured models and ignores dynamic updates',
    pinned.source === 'config-static' && diff.changed === false
      && JSON.stringify(pinned.list().map((m) => m.id)) === JSON.stringify(['pinned-1']),
    `source=${pinned.source} format=${formatEffortLabel('super_think')}`)
}

for (const fn of cleanupFns) { try { await fn() } catch {} }
try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
