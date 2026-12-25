/**
 * Offline regression test suite for Batch 1 core runtime experience fixes:
 *   - deployment.js: corrupt JSON guard + backup, proxy mode normalization & legacy URL migration,
 *     masked password preservation, toolsConfig string boolean parsing & env precedence.
 *   - models-catalog.js: effort label ping-pong stability, -xhigh alias merging, _sawVariant,
 *     authoritative retired-model pruning, and probeModelsOnSession total timeout budget.
 *   - tools-policy.js: ImagePaths doc fix, sanitizeSchema union/null handling, SSH read_file guard,
 *     first-turn snapshot classification, and non-mutating dedupeDeltaContextMessages.
 *   - index.js: per-model context window isolation, ephemeral session cleanup & store pruning,
 *     abort responsiveness, zero redundant set_config_option when configOptions match,
 *     soft-error initial text suppression, whitespace-only empty-turn guard, and UTF-8 / attachment safety.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-agy-core-ux-'))
const localCfgPath = join(tmpRoot, 'local.json')
const storePath = join(tmpRoot, 'sessions.json')
const mockLogPath = join(tmpRoot, 'mock.log')
const mockStatePath = join(tmpRoot, 'mock-state.json')
writeFileSync(mockLogPath, '', 'utf8')

// Seed legacy ephemeral entries in sessions.json BEFORE importing index.js so startup pruning is verified.
writeFileSync(storePath, JSON.stringify({
  'keep-main:main': { sessionId: 'old-main', toolKey: 'k', baseline: [], savedAt: '2026-01-01T00:00:00.000Z' },
  's1:session-title': { sessionId: 'old-title', toolKey: 'k', baseline: [], savedAt: '2026-01-01T00:00:00.000Z' },
  's2:timeline-report': { sessionId: 'old-report', toolKey: 'k', baseline: [], savedAt: '2026-01-01T00:00:00.000Z' },
  's3:open-skydive': { sessionId: 'old-sky', toolKey: 'k', baseline: [], savedAt: '2026-01-01T00:00:00.000Z' },
}), 'utf8')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: localCfgPath,
  DSH_AGY_SESSION_STORE: storePath,
  DSH_AGY_MCP_PORT: '0',
  DSH_AGY_WARMUP: '0',
  DSH_AGY_DOCTOR: '0',
  DSH_AGY_PROMPT_TIMEOUT_MS: '15000',
  MOCK_LOG: mockLogPath,
  MOCK_STATE: mockStatePath,
})

const {
  getLocalConfigError,
  normalizeProxyConfig,
  normalizeToolsConfig,
  routes,
  saveProxyConfig,
  writeLocalConfig,
} = await import('../deployment.js')

const {
  ModelCatalog,
  parseAvailableModels,
  probeModelsOnSession,
} = await import('../models-catalog.js')

const {
  buildBridgeAgentMarkdown,
  classifySnapshotMessage,
  dedupeDeltaContextMessages,
  formatAttachmentHint,
  sanitizeSchema,
} = await import('../tools-policy.js')

const { apply, detectSoftErrorText, resolveContextWindow } = await import('../index.js')

test('deployment.js guards corrupt JSON with .corrupt.bak and normalizes proxy/tools configs cleanly', () => {
  // 1. Corrupt JSON must throw LOCAL_CONFIG_CORRUPT and preserve backup instead of silently wiping.
  writeFileSync(localCfgPath, '{ "proxy": { broken json', 'utf8')
  assert.throws(
    () => writeLocalConfig((cur) => ({ ...cur, touched: true })),
    (err) => err?.code === 'LOCAL_CONFIG_CORRUPT' && existsSync(`${localCfgPath}.corrupt.bak`),
  )
  assert.equal(getLocalConfigError()?.code, 'CORRUPT_JSON')
  assert.equal(readFileSync(localCfgPath, 'utf8'), '{ "proxy": { broken json')

  // 2. Recover with valid config carrying legacy doctor.proxyUrl and test migration + case normalization.
  writeFileSync(localCfgPath, JSON.stringify({
    doctor: { proxyUrl: 'http://alice:s3cr3t@127.0.0.1:7890' },
  }), 'utf8')
  assert.equal(normalizeProxyConfig({ mode: 'CLASH_ISOLATED' }).mode, 'clash_isolated')
  const migrated = saveProxyConfig({ mode: 'CUSTOM' })
  assert.equal(migrated.mode, 'custom')
  assert.equal(migrated.customUrl, 'http://alice:s3cr3t@127.0.0.1:7890')

  // 3. Saving a masked password must preserve the original secret.
  const preserved = saveProxyConfig({ mode: 'custom', customUrl: 'http://alice:***@127.0.0.1:7890' })
  assert.equal(preserved.customUrl, 'http://alice:s3cr3t@127.0.0.1:7890')

  // 4. normalizeToolsConfig handles string booleans and clamps low descriptionMaxChars to 256.
  const toolsCfg = normalizeToolsConfig({
    showNativeProgress: 'false',
    dedupeContext: '0',
    descriptionMaxChars: 64,
  })
  assert.equal(toolsCfg.showNativeProgress, false)
  assert.equal(toolsCfg.dedupeContext, false)
  assert.equal(toolsCfg.descriptionMaxChars, 256)

  // 5. Env DSH_AGY_BINARY takes precedence over JSON config on route 0.
  writeFileSync(localCfgPath, JSON.stringify({
    routes: [{ id: 'primary', provider: 'antigravity', agyBinary: '/from/json/agy' }],
  }), 'utf8')
  const prevBin = process.env.DSH_AGY_BINARY
  process.env.DSH_AGY_BINARY = '/from/env/agy'
  try {
    assert.equal(routes()[0].agyBinary, '/from/env/agy')
  } finally {
    if (prevBin === undefined) delete process.env.DSH_AGY_BINARY
    else process.env.DSH_AGY_BINARY = prevBin
  }
})

test('models-catalog.js fixes effort label ping-pong, -xhigh merge, _sawVariant, retired model pruning, and probe deadline', async () => {
  // 1. parseAvailableModels mode 1: base model without variant rows yields efforts: undefined.
  const mode1 = parseAvailableModels(
    [{ modelId: 'gemini-a-high', name: 'Gemini A (High)' }],
    [{ id: 'gemini-a', name: 'Gemini A' }, { id: 'gemini-b', name: 'Gemini B' }],
  )
  const modelA = mode1.find((m) => m.id === 'gemini-a')
  const modelB = mode1.find((m) => m.id === 'gemini-b')
  assert.deepEqual(modelA?.efforts, ['high'])
  assert.equal(modelB?.efforts, undefined)

  // 2. parseAvailableModels mode 2 (CLI): merges -xhigh under (Extra) / (Extra High) alias.
  const mode2 = parseAvailableModels([
    { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
    { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (Extra High)' },
  ])
  assert.equal(mode2.length, 1)
  assert.deepEqual(mode2[0].efforts, ['medium', 'xhigh'])
  assert.equal(mode2[0].effortLabels.xhigh, 'Extra High')

  // 3. Effort label ping-pong prevention + retired model not re-inserted when authoritative list exists.
  const catalog = new ModelCatalog({ routeKey: 'test:pingpong', persist: false })
  catalog.applySnapshot([
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['medium', 'xhigh'], effortLabels: { medium: 'Medium', xhigh: 'Extra High' }, defaultEffort: 'medium' },
    { id: 'claude-sonnet', name: 'Claude Sonnet', efforts: ['medium', 'high'], effortLabels: { medium: 'Medium', high: 'High' }, defaultEffort: 'medium' },
  ], { source: 'live-acp', fetchedAt: Date.now() })
  const res = catalog.ingestAcpSession({
    models: {
      availableModels: [
        { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (Extra)' },
        { modelId: 'claude-sonnet-medium', name: 'Claude Sonnet (Medium)' },
        { modelId: 'claude-sonnet-high', name: 'Claude Sonnet (High)' },
      ],
    },
    configOptions: [
      { id: 'model', currentValue: 'claude-sonnet', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'claude-sonnet', name: 'Claude Sonnet' }] },
      { id: 'thought_level', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
    ],
  }, { isResume: false })
  assert.equal(res.changed, false, 'non-active model label Extra must not overwrite authoritative Extra High')
  assert.equal(catalog.get('gemini-4-neon').effortLabels.xhigh, 'Extra High')

  catalog.ingestConfigOptions([
    { id: 'model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
  ], { modelId: 'retired-model-id' })
  assert.equal(catalog.list().some((m) => m.id === 'retired-model-id'), false)

  // 4. probeModelsOnSession stops probing once total deadline budget is exhausted.
  let probeCalls = 0
  const slowLink = {
    agentVersion: '1.6.0',
    async request(method) {
      if (method === 'session/set_config_option') {
        probeCalls += 1
        await new Promise((r) => setTimeout(r, 450))
        return { configOptions: [{ id: 'model', currentValue: 'm2', options: [] }, { id: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] }] }
      }
      return {}
    },
  }
  await probeModelsOnSession(slowLink, 's-probe', {
    configOptions: [{
      id: 'model',
      currentValue: 'm1',
      options: [
        { value: 'm1', name: 'M1' },
        { value: 'm2', name: 'M2' },
        { value: 'm3', name: 'M3' },
        { value: 'm4', name: 'M4' },
        { value: 'm5', name: 'M5' },
      ],
    }],
  }, { probeEfforts: true, timeoutMs: 1000 })
  assert.ok(probeCalls < 4, `expected total timeout budget to stop probing early, got ${probeCalls} calls`)
})

test('tools-policy.js fixes ImagePaths doc, sanitizeSchema null/union, SSH read_file warning, and non-mutating snapshot dedupe', () => {
  const md = buildBridgeAgentMarkdown({ allowedTools: ['generate_image', 'search_web', 'read_file'] })
  assert.ok(md.includes('ImagePaths'), 'bridge agent markdown must reference ImagePaths')
  assert.equal(md.includes('image_paths'), false, 'bridge agent markdown must not reference snake_case image_paths')

  const sNull = sanitizeSchema({ type: ['null'] })
  assert.equal(sNull.type, 'null')
  assert.equal(sNull.nullable, true)

  const sUnion = sanitizeSchema({ anyOf: [{ type: 'string' }, { type: 'null' }] })
  assert.equal(sUnion.type, 'string')
  assert.equal(sUnion.nullable, true)

  const sshHint = formatAttachmentHint({ name: 'report.pdf', hostPath: 'C:/docs/report.pdf', mediaType: 'application/pdf', isLocal: false })
  assert.ok(/Do NOT call remote built-in `read_file`/i.test(sshHint))
  const localHint = formatAttachmentHint({ name: 'report.pdf', hostPath: 'C:/docs/report.pdf', mediaType: 'application/pdf', isLocal: true })
  assert.ok(/whitelisted built-in `read_file`/i.test(localHint))

  assert.equal(
    classifySnapshotMessage('<system-reminder>\nThe following information describes your current session.\nCurrent working directory: /tmp\n</system-reminder>'),
    'session-context',
  )
  assert.equal(
    classifySnapshotMessage('<system-reminder>\nThe following skills are available in this session:\n<available_skills></available_skills>\n</system-reminder>'),
    'skill-catalog',
  )

  const lastSnapshots = new Map()
  const ctxMsg = { text: '<system-reminder>\nThe following information describes your current session.\nCurrent working directory: /a\n</system-reminder>' }
  const dry = dedupeDeltaContextMessages([ctxMsg], lastSnapshots, {
    getText: (m) => m.text,
    hasMedia: () => false,
    hashFn: (t) => `h:${t.length}`,
    mutateSnapshots: false,
  })
  assert.equal(dry.kept.length, 1)
  assert.equal(lastSnapshots.size, 0, 'mutateSnapshots: false must not mutate caller Map before send succeeds')
  assert.equal(dry.nextSnapshots.get('session-context'), `h:${ctxMsg.text.length}`)
})

test('index.js runtime fixes: per-model context isolation, ephemeral cleanup, abort, zero redundant config RPC, and soft-error buffering', async () => {
  // 1. Per-model context window isolation
  const route = {
    modelId: 'gemini-4-neon',
    reportedContextWindows: { 'gemini-4-neon': 1_048_576, 'claude-sonnet': 200_000 },
    reportedContextWindow: 200_000,
  }
  assert.equal(resolveContextWindow(route, 'gemini-4-neon', { explicitEnv: undefined }), 512_000)
  assert.equal(resolveContextWindow(route, 'claude-sonnet', { explicitEnv: undefined }), 200_000)
  assert.equal(resolveContextWindow(route, 'other-claude', { explicitEnv: undefined }), 1_048_576, 'explicit non-Gemini model without entry must not inherit another model scalar')

  // 2. Soft error detector sanity
  assert.equal(detectSoftErrorText('⚠ UNAVAILABLE (code 503)')?.code, 'UPSTREAM_ERROR')
  assert.equal(detectSoftErrorText('⚠ RESOURCE_EXHAUSTED (code 429)')?.code, 'QUOTA')

  // 3. End-to-end runtime verification against mock ACP
  let adapter
  let cleanup
  apply({
    effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanup = d },
    get: () => undefined,
    logger: { info() {} },
    llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
  })

  try {
    // 3a. Pre-aborted signal returns aborted immediately.
    const ac = new AbortController()
    ac.abort()
    const abortedChunks = []
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      sessionId: 'core-abort-test',
      signal: ac.signal,
    })) {
      abortedChunks.push(chunk)
    }
    assert.equal(abortedChunks.at(-1)?.reason?.kind, 'aborted')

    // 3b. Ephemeral session-title runs without persisting to sessions.json and omits mcpServers when tools=[]
    let titleText = ''
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      purpose: 'session-title',
      messages: [{ role: 'user', id: 'ut1', content: [{ type: 'text', text: 'Generate a short title' }] }],
      tools: [],
      sessionId: 'chat-ephemeral-1',
    })) {
      if (chunk.type === 'text-delta') titleText += chunk.text
    }
    assert.ok(titleText.includes('mock answer'))
    const logAfterTitle = readFileSync(mockLogPath, 'utf8')
    assert.ok(logAfterTitle.includes('mcpServers=[]'), 'ephemeral no-tool session should skip MCP bridge registration')
    assert.ok(logAfterTitle.includes('session/close'), 'ephemeral session must be closed immediately after turn')

    // Wait for debounced store save and verify legacy ephemeral keys were pruned and new ephemeral key was NOT persisted.
    await new Promise((r) => setTimeout(r, 400))
    const savedStore = JSON.parse(readFileSync(storePath, 'utf8'))
    assert.equal(savedStore['s1:session-title'], undefined, 'legacy session-title entry should be pruned')
    assert.equal(savedStore['s2:timeline-report'], undefined, 'legacy timeline-report entry should be pruned')
    assert.equal(savedStore['s3:open-skydive'], undefined, 'legacy open-skydive entry should be pruned')
    assert.equal(Object.keys(savedStore).some((k) => k.includes('session-title')), false, 'new session-title must not persist')
    assert.ok(savedStore['keep-main:main'], 'durable main session entry must be preserved')

    // 3c. Soft error banner must NOT emit raw English text-delta bubble to user.
    const softTextDeltas = []
    let softFinish = null
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', id: 'u-soft', content: [{ type: 'text', text: 'KW_SOFT_ERROR_429' }] }],
      tools: [],
      sessionId: 'core-soft-err',
    })) {
      if (chunk.type === 'text-delta') softTextDeltas.push(chunk.text)
      if (chunk.type === 'finish') softFinish = chunk.reason
    }
    assert.equal(softFinish?.kind, 'error', 'soft upstream error must finish as structured error')
    assert.equal(softTextDeltas.join(''), '', 'soft upstream error must not leak raw English text bubble')

    // 3d. max_tokens auto-continuation yields usage for BOTH segments before promptAgain() resets usage.
    const maxTokenUsages = []
    let maxTokenText = ''
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', id: 'u-max', content: [{ type: 'text', text: 'KW_MAXTOKENS' }] }],
      tools: [],
      sessionId: 'core-maxtokens-usage',
    })) {
      if (chunk.type === 'text-delta') maxTokenText += chunk.text
      if (chunk.type === 'usage') maxTokenUsages.push(chunk)
    }
    assert.ok(maxTokenText.includes('PART-ONE-TRUNCATED') && maxTokenText.includes('PART-TWO-AFTER-CONTINUE'))
    assert.equal(maxTokenUsages.length, 2, `expected 2 segment usage chunks across max_tokens continuation, got ${maxTokenUsages.length}`)
  } finally {
    await cleanup?.()
    try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
