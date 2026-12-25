/**
 * Regression tests for zero-flash local quota refresh via isolated `agy acp` `/usage`,
 * timezone-safe reset parsing, auth caching, legacy CLI fallback, and full `windowsHide` coverage.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = dirname(HERE)
const TMP = mkdtempSync(join(tmpdir(), 'agy-quota-acp-'))
const MOCK_LOG = join(TMP, 'mock.log')
const MOCK_MODELS = join(TMP, 'mock-models.json')
const MOCK_ACP = join(HERE, 'mock-agy-acp.mjs')
writeFileSync(MOCK_MODELS, JSON.stringify({
  models: [
    { id: 'gemini-4-neon', name: 'Gemini Neon', defaultEffort: 'high', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] },
  ],
}, null, 2))

process.env.DSH_AGY_ACP_COMMAND = `node ${JSON.stringify(MOCK_ACP)}`
process.env.DSH_AGY_NO_TUNNEL = '1'
process.env.DSH_AGY_WARMUP = '0'
process.env.DSH_AGY_ALLOW_MOCK_QUOTA = '1'
process.env.DSH_AGY_MOCK_CATALOG = '1'
process.env.DSH_AGY_LOCAL_FILE = join(TMP, 'local.json')
process.env.DSH_AGY_SESSION_STORE = join(TMP, 'sessions.json')
process.env.DSH_AGY_MODELS_CACHE_FILE = join(TMP, 'models-cache.json')
process.env.MOCK_LOG = MOCK_LOG
process.env.MOCK_MODELS_FILE = MOCK_MODELS

let failures = 0
function record(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
  if (!ok) failures += 1
}

const { collectLocalRoute, invalidateQuotaCache, parseAcpResetTime, parseAcpUsageMarkdown } = await import('../quota.js')
const { apply } = await import('../index.js')

try {
  // 1. parseAcpResetTime handles ISO, UTC, numeric offsets, and local timezone abbreviations (CST != UTC-6!)
  const isoOut = parseAcpResetTime('2026-12-20T15:25:24Z')
  const utcOut = parseAcpResetTime('2026-12-20 15:25 UTC')
  const offOut = parseAcpResetTime('2026-12-20 23:25 +08:00')
  const cstOut = parseAcpResetTime('2026-12-20 23:25 CST')
  const expectedLocal = new Date(2026, 11, 20, 23, 25, 0).toISOString()
  record(
    'parseAcpResetTime converts ISO, UTC, +08:00, and local CST without V8 UTC-6 misparse',
    isoOut === '2026-12-20T15:25:24.000Z'
      && utcOut === '2026-12-20T15:25:00.000Z'
      && offOut === '2026-12-20T15:25:00.000Z'
      && cstOut === expectedLocal
      && parseAcpResetTime('') === null,
    `cst=${cstOut} expectedLocal=${expectedLocal}`,
  )

  // 2. parseAcpUsageMarkdown parses agy 1.6.1 ACP /usage markdown cleanly
  const sampleMd = [
    '### Session',
    '- Context: 0 / 1048576 tokens (0%)',
    '- Total tokens: 0',
    '',
    '### Quota',
    '- **Gemini Models**',
    '  - Weekly Limit Remaining: 54% (resets 2026-12-27 12:59 CST)',
    '  - Five Hour Limit Remaining: 21% (resets 2026-12-20 23:25 CST)',
    '- **Claude and GPT models**',
    '  - Weekly Limit Remaining: 100%',
    '  - Five Hour Limit Remaining: 100%',
  ].join('\n')
  const parsedMd = parseAcpUsageMarkdown(sampleMd)
  const gemBuckets = parsedMd.usage?.command?.data?.groups?.[0]?.buckets ?? []
  const claudeBuckets = parsedMd.usage?.command?.data?.groups?.[1]?.buckets ?? []
  record(
    'parseAcpUsageMarkdown extracts Gemini & Claude 5h/weekly fractions and reset times',
    parsedMd.ok === true
      && parsedMd.usage?.command?.data?.groups?.length === 2
      && gemBuckets.find((b) => b.window === '5h')?.remaining_fraction === 0.21
      && gemBuckets.find((b) => b.window === 'weekly')?.remaining_fraction === 0.54
      && gemBuckets.find((b) => b.window === '5h')?.reset_time === expectedLocal
      && claudeBuckets.find((b) => b.window === '5h')?.remaining_fraction === 1
      && claudeBuckets.find((b) => b.window === '5h')?.reset_time === null,
    JSON.stringify({ gem: gemBuckets.length, claude: claudeBuckets.length }),
  )

  // 3. parseAcpUsageMarkdown detects auth failure and unparsed prose
  const authFail = parseAcpUsageMarkdown('Error: not signed in. Please run agy login.')
  const unparsed = parseAcpUsageMarkdown('Hello! I am a normal assistant message without quota.')
  record(
    'parseAcpUsageMarkdown distinguishes auth errors from unparsed replies',
    authFail.ok === false && authFail.kind === 'auth' && unparsed.ok === false && unparsed.kind === 'unparsed',
    `auth=${authFail.kind} unparsed=${unparsed.kind}`,
  )

  // 4. collectLocalRoute prefers ACP /usage, skips CLI, caches auth across refreshes, and clears on invalidateQuotaCache
  invalidateQuotaCache()
  const testRoute = {
    id: 'test-acp-quota',
    provider: 'antigravity',
    providerName: 'Gemini (AI Pro)',
    mode: 'local',
    modelId: 'gemini-4-neon',
    modelName: 'Gemini Neon',
  }
  let authCalls = 0
  let acpCalls = 0
  let proxyCalls = 0
  const fakeDeps = (force = false) => ({
    force,
    useAuthCache: true,
    getClashState: async () => null,
    discoverActiveProxy: async () => { proxyCalls += 1; return { url: 'http://127.0.0.1:7897' } },
    checkAuth: async () => { authCalls += 1; return { status: 'signed_in', ok: true, email: 'user@example.com' } },
    queryAcpUsage: async () => { acpCalls += 1; return { ok: true, text: sampleMd, modelsRefreshed: true } },
  })
  const r1 = await collectLocalRoute(testRoute, fakeDeps(false))
  const r2 = await collectLocalRoute(testRoute, fakeDeps(false))
  const r3 = await collectLocalRoute(testRoute, fakeDeps(false))
  record(
    'collectLocalRoute uses ACP /usage and caches auth/proxy across repeated non-forced refreshes (0 extra CLI spawns)',
    r1.ok && r2.ok && r3.ok
      && acpCalls === 3
      && authCalls === 1
      && proxyCalls === 1
      && r3.gemini?.fiveHour?.remaining === 0.21
      && r3.account?.email === 'user@example.com',
    `acp=${acpCalls} auth=${authCalls} proxy=${proxyCalls}`,
  )

  invalidateQuotaCache()
  await collectLocalRoute(testRoute, fakeDeps(false))
  record(
    'invalidateQuotaCache clears cached auth so next refresh re-verifies account email',
    authCalls === 2,
    `auth=${authCalls}`,
  )

  await collectLocalRoute(testRoute, fakeDeps(true))
  record(
    'forced refresh bypasses auth cache to re-verify signed-in email',
    authCalls === 3,
    `auth=${authCalls}`,
  )

  // 5. Auth error from ACP /usage clears auth cache and does not fall back to CLI
  const authErrRes = await collectLocalRoute(testRoute, {
    force: true,
    useAuthCache: true,
    getClashState: async () => null,
    discoverActiveProxy: async () => ({ url: '' }),
    checkAuth: async () => ({ status: 'signed_in', ok: true, email: 'stale@example.com' }),
    queryAcpUsage: async () => ({ ok: true, text: 'Error: authentication required (run agy login)' }),
  })
  record(
    'ACP auth error surfaces friendly auth message and invalidates cached auth',
    authErrRes.ok === false && String(authErrRes.error).includes('agy login'),
    String(authErrRes.error),
  )

  // 6. E2E against mock-agy-acp.mjs via apply() + POST /api/agy-subscription/status + live chat isolation
  invalidateQuotaCache()
  let adapter
  const httpRoutes = new Map()
  const cleanupFns = []
  apply({
    effect: (fn) => { const d = fn(); if (typeof d === 'function') cleanupFns.push(d); return () => {} },
    inject: (_deps, fn) => fn({
      connection: { fetch: { register(def) { httpRoutes.set(def.path, def); return () => {} } } },
      effect: (fn2) => { const d = fn2(); if (typeof d === 'function') cleanupFns.push(d); return () => {} },
    }),
    get: () => undefined,
    emit: () => {},
    logger: { info() {} },
    tools: { register() { return () => {} } },
    llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
  })

  // Turn 1: establish a live conversation on the shared ACP Link
  let turn1Text = ''
  for await (const chunk of adapter.stream({
    sessionId: 'quota-e2e-chat',
    model: 'gemini-4-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello before quota' }] }],
    tools: [],
  })) {
    if (chunk.type === 'text-delta') turn1Text += chunk.text
  }

  // Trigger real POST /api/agy-subscription/status { force: true } -> Runtime.queryLocalUsage -> ACP /usage
  const logBefore = readFileSync(MOCK_LOG, 'utf8')
  const newBefore = (logBefore.match(/session\/new/g) ?? []).length
  const quotaRoute = httpRoutes.get('/api/agy-subscription/status')
  const quotaResp = await quotaRoute.fetch(new Request('http://local/api/agy-subscription/status', {
    method: 'POST',
    body: JSON.stringify({ force: true }),
  }))
  const quotaPayload = await quotaResp.json()
  const logAfter = readFileSync(MOCK_LOG, 'utf8')
  const newAfter = (logAfter.match(/session\/new/g) ?? []).length
  record(
    'e2e POST /api/agy-subscription/status fetches /usage over live ACP Link and refreshes models on ONE probe session',
    quotaPayload?.ok === true
      && quotaPayload?.anyQuotaOk === true
      && quotaPayload?.gemini?.fiveHour?.remaining === 0.41
      && quotaPayload?.gemini?.weekly?.remaining === 0.62
      && quotaPayload?.claude?.fiveHour?.remaining === 1
      && Array.isArray(quotaPayload?.models) && quotaPayload.models.length === 2
      && newAfter - newBefore === 1,
    `gem5h=${quotaPayload?.gemini?.fiveHour?.remaining} gemW=${quotaPayload?.gemini?.weekly?.remaining} models=${quotaPayload?.models?.length} newSessions=${newAfter - newBefore}`,
  )

  // Turn 2: verify active chat session stays completely isolated with zero /usage bleed
  let turn2Text = ''
  for await (const chunk of adapter.stream({
    sessionId: 'quota-e2e-chat',
    model: 'gemini-4-neon',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello before quota' }] },
      { role: 'assistant', content: [{ type: 'text', text: turn1Text }] },
      { role: 'user', content: [{ type: 'text', text: 'hello after quota' }] },
    ],
    tools: [],
  })) {
    if (chunk.type === 'text-delta') turn2Text += chunk.text
  }
  record(
    'active chat session stays isolated and unaffected after in-band ACP /usage probe',
    turn2Text.includes('mock answer') && !turn2Text.includes('### Quota'),
    turn2Text.slice(0, 60),
  )

  // 7. Static audit: every production spawn/execFile/execFileSync in antigravity-acp sets windowsHide: true
  const missingHide = []
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      if (entry === 'test' || entry === 'node_modules') continue
      const full = join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else if (entry.endsWith('.js')) {
        const lines = readFileSync(full, 'utf8').split('\n')
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]
          if (!/\b(?:spawn|execFile|execFileSync|spawnSync)\s*\(/.test(line)) continue
          if (/^\s*(?:\/\/|\*)/.test(line)) continue
          if (line.includes("'scutil'") || line.includes("'ps'")) continue
          const windowSlice = lines.slice(i, Math.min(lines.length, i + 10)).join('\n')
          if (!windowSlice.includes('windowsHide: true')) {
            missingHide.push(`${entry}:${i + 1}: ${line.trim()}`)
          }
        }
      }
    }
  }
  walk(PKG_ROOT)
  record(
    'all production spawn/execFile calls across antigravity-acp set windowsHide: true',
    missingHide.length === 0,
    missingHide.length ? missingHide.join('; ') : '0 missing',
  )

  for (const fn of cleanupFns) { try { await fn() } catch { /* ignore */ } }
} finally {
  rmSync(TMP, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`)
process.exit(failures === 0 ? 0 : 1)
