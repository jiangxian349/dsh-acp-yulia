/**
 * Comprehensive UX regression tests for dsh-acp-yulia:
 *  1. errors.js: DSH forbidden-code guard, proxy protocol/407 vs OAuth disambiguation,
 *     account suspension vs region 403, disk quota guard, safety/recitation empty turns,
 *     reset hints, repaired-pending-retry wording, PowerShell login hint, quota error guidance.
 *  2. quota.js: pretty-printed JSON parsing, clamping, relative/UTC reset times, Unicode slugs,
 *     formatResetSummary formatting, deterministic ACP fast-fail (0 CLI fallback spawns),
 *     SWR stale flag + epoch-isolated invalidateQuotaCache, shared gemini_quota cache.
 *  3. client.js: theme tokens & ctx.effect cleanup, custom proxy validation + https:// + dirty badge
 *     + Enter save + one-click protocol fix, SWR bounded resync, stale auth banner downgrade,
 *     clipboard failure warning, >10 node search & scroll & drag guard, delay sorting, auto-reenable
 *     disabled node on select, isolatedFallback warning, custom stallTimeoutSec, Badge tooltip.
 *  4. icon.svg & locale/{zh,en}.json metadata validation.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import {
  formatChatFailure,
  formatEmptyTurnMessage,
  formatQuotaError,
  translateStopReason,
} from '../errors.js'
import {
  parseLocalUsageOutput,
  parseAcpResetTime,
  parseAcpUsageMarkdown,
  groupsOf,
  formatResetSummary,
  collectLocalRoute,
  invalidateQuotaCache,
  applyQuota,
} from '../quota.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = join(HERE, '..')
const CLIENT_SOURCE = readFileSync(join(PKG_DIR, 'client.js'), 'utf8')

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

// ===================================================================== Suite 1: errors.js
{
  // 1a. FORBIDDEN_DSH_CODES sanitized on pre-formatted error while keeping message + appending diagnosis
  const forbiddenCodes = ['AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_SIGN_IN_REQUIRED']
  let allSanitized = true
  for (const code of forbiddenCodes) {
    const err = Object.assign(new Error('【已有提示】概要。\n原因：原始原因。\n修复方法：原始修复。'), { code })
    const out = formatChatFailure(err, { diagnosis: { rootCause: 'healthy', summary: '链路正常' } })
    if (out.code !== 'SERVER' || !out.message.includes('原始原因') || !out.message.includes('补充诊断：')) {
      allSanitized = false
    }
  }
  record('formatChatFailure sanitizes all 5 forbidden DSH codes on pre-formatted messages', allSanitized)

  // 1b. Proxy protocol mismatch vs HTTP 407 vs Google OAuth 401
  const protoErr = formatChatFailure(new Error('目标端口是 HTTP 代理而非 SOCKS5 代理'))
  const auth407 = formatChatFailure(new Error('HTTP 407 Proxy Authentication Required'))
  const socksAuth = formatChatFailure(new Error('SOCKS5 代理认证失败'))
  const oauth401 = formatChatFailure(new Error('HTTP 401 Unauthenticated'), {
    diagnosis: { rootCause: 'auth_required', layers: { l3_auth: { loginCommand: '$env:HTTPS_PROXY="http://127.0.0.1:7897"; agy login' } } },
  })
  record(
    'proxy protocol mismatch and 407/SOCKS5 auth return TRANSPORT without misclassifying as Google OAuth',
    protoErr.code === 'TRANSPORT' && protoErr.message.includes('代理协议配置不匹配') && protoErr.message.includes('https://')
      && auth407.code === 'TRANSPORT' && auth407.message.includes('HTTP 407') && auth407.message.includes('并非 Google OAuth 登录失效')
      && socksAuth.code === 'TRANSPORT' && socksAuth.message.includes('HTTP 407')
      && oauth401.code === 'INVALID_CREDENTIAL' && oauth401.message.includes('在 PowerShell 中运行'),
    `proto=${protoErr.code} 407=${auth407.code} oauth=${oauth401.code}`,
  )

  // 1c. Account suspension vs region 403
  const suspended = formatChatFailure(new Error('HTTP 403: Account suspended due to Terms of Service violation'))
  const region403 = formatChatFailure(new Error('PERMISSION_DENIED (403): unsupported region'))
  record(
    'account suspension/ToS produces distinct message separate from region 403',
    suspended.code === 'INVALID_CREDENTIAL' && suspended.message.includes('Google 账号访问受限') && !suspended.message.includes('香港')
      && region403.code === 'INVALID_CREDENTIAL' && region403.message.includes('地区受限（HTTP 403）'),
  )

  // 1d. Disk quota is not misclassified as Google AI RATE_LIMIT
  const diskQuota = formatChatFailure(new Error('EDQUOT: disk quota exceeded while writing temp file'))
  record(
    'disk quota error is not misclassified as AI subscription RATE_LIMIT',
    diskQuota.code !== 'RATE_LIMIT' && !diskQuota.message.includes('五小时额度'),
    `code=${diskQuota.code}`,
  )

  // 1e. Empty turn safety/refusal/recitation & translateStopReason new values
  const safetyEmpty = formatEmptyTurnMessage({ stopReason: 'safety' })
  const recitationEmpty = formatEmptyTurnMessage({ stopReason: 'recitation' })
  record(
    'formatEmptyTurnMessage and translateStopReason distinguish safety/recitation stops',
    safetyEmpty.includes('【内容触发安全或策略拦截】') && safetyEmpty.includes('无需反复直接重试')
      && recitationEmpty.includes('【内容触发引用复述限制】')
      && translateStopReason('stop') === '正常结束'
      && translateStopReason('length') === '达到单轮最大输出长度'
      && translateStopReason('recitation') === '触发版权或引用内容复述限制'
      && translateStopReason('malformed_function_call') === '模型生成的工具调用格式异常'
      && translateStopReason('pause_turn') === '模型主动暂停本轮生成',
  )

  // 1f. Reset hint extraction + repairedPendingRetry vs retriedAfterRepair wording
  const capReset = formatChatFailure(new Error('MODEL_CAPACITY_EXHAUSTED: try again after 2h 15m'))
  const repairedOnce = formatChatFailure(new Error('ETIMEDOUT waiting for upstream'), {
    diagnosis: { repaired: true, summary: '已切换至 JP-01' },
    retriedAfterRepair: false,
  })
  const retriedStall = formatChatFailure(Object.assign(new Error('first-response stall: no activity for 45s'), { firstResponse: true }), {
    diagnosis: { repaired: true, summary: '已切换至 US-01' },
    retriedAfterRepair: true,
  })
  record(
    'extractResetHint and repairedPendingRetry vs retriedAfterRepair produce tailored Chinese guidance',
    capReset.message.includes('2 小时 15 分钟 后重置')
      && repairedOnce.message.includes('自动诊断修复已完成，直接重新发送当前消息即可继续')
      && retriedStall.message.includes('模型长时间无响应') && retriedStall.message.includes('无响应自动触发诊断时长') && retriedStall.message.includes('自动诊断与重试均未恢复'),
  )

  // 1g. Session lost -32002 vs model 404 vs generic 404
  const sessLost = formatChatFailure(Object.assign(new Error('HTTP 404: Session not found'), { rpcCode: -32002 }))
  const model404 = formatChatFailure(new Error('HTTP 404 NOT_FOUND: models/gemini-old is unavailable'))
  const generic404 = formatChatFailure(new Error('HTTP 404 NOT_FOUND: static asset missing'))
  record(
    'session lost takes priority over 404 and non-model 404 avoids false UNKNOWN_MODEL classification',
    sessLost.code === 'SERVER' && sessLost.message.includes('底层对话会话已失效')
      && model404.code === 'UNKNOWN_MODEL' && model404.message.includes('刷新模型')
      && generic404.code !== 'UNKNOWN_MODEL',
  )

  // 1h. formatQuotaError handles Chinese bare proxy mismatch/auth, 407, binary_missing, empty ACP, and passthrough
  const qProtoCn = formatQuotaError('目标端口是 HTTP 代理而非 SOCKS5 代理')
  const qSocksAuthCn = formatQuotaError('SOCKS5 代理认证失败')
  const q407 = formatQuotaError('HTTP 407 Proxy Authentication Required')
  const qGuided = formatQuotaError('代理配置或认证异常（原因：自定义；修复：点击测试）')
  const qMissing = formatQuotaError('spawn agy ENOENT')
  const qEmpty = formatQuotaError('empty ACP /usage output')
  record(
    'formatQuotaError wraps bare Chinese proxy mismatch/auth with actionable fix and preserves guided Chinese',
    qProtoCn.includes('原因：') && qProtoCn.includes('修复：')
      && qSocksAuthCn.includes('原因：') && qSocksAuthCn.includes('修复：')
      && q407.includes('代理配置或认证异常')
      && qGuided === '代理配置或认证异常（原因：自定义；修复：点击测试）'
      && qMissing.includes('未找到本机 agy 程序')
      && qEmpty.includes('读取额度返回空结果'),
  )
}

// ===================================================================== Suite 2: quota.js
{
  // 2a. parseLocalUsageOutput handles pretty-printed JSON with noise, clamping, empty groups, and 407
  const prettyOut = [
   '[warn] experimental flag enabled',
   JSON.stringify({
      status: 'SUCCESS',
     groups: [{
        name: 'Gemini Models',
        buckets: [
          { window: '5h', name: 'Five Hour', remaining_fraction: 1.4, reset_time: '2026-12-30T10:00:00Z' },
          { window: 'weekly', name: 'Weekly', remaining_fraction: -0.25, reset_time: '2026-12-31T10:00:00Z' },
        ],
      }],
    }, null, 2),
    'trailing debug log',
  ].join('\n')
 const parsedPretty = parseLocalUsageOutput({ code: 0, stdout: prettyOut })
 const prettyGroups = parsedPretty.ok ? groupsOf(parsedPretty.usage) : []
  const parsedEmpty = parseLocalUsageOutput({ code: 0, stdout: JSON.stringify({ status: 'SUCCESS', groups: [] }) })
 const parsed407 = parseLocalUsageOutput({ code: 1, stderr: 'HTTP 407 Proxy Authentication Required' })
  record(
    'parseLocalUsageOutput parses pretty-printed JSON with noise, clamps fractions, and classifies empty/407',
    parsedPretty.ok
      && prettyGroups[0]?.windows?.[0]?.remaining === 1
      && prettyGroups[0]?.windows?.[1]?.remaining === 0
      && !parsedEmpty.ok && parsedEmpty.kind === 'empty'
      && !parsed407.ok && parsed407.kind === 'network' && parsed407.error.includes('代理配置或认证异常'),
  )

  // 2b. parseAcpResetTime handles relative durations and at/in prefixes
  const beforeMs = Date.now()
  const relIso = parseAcpResetTime('in 2h 30m')
  const relMs = Date.parse(relIso)
  const atUtc = parseAcpResetTime('at 2026-12-20 15:25 UTC')
  record(
    'parseAcpResetTime converts relative durations and at/in prefixes to UTC ISO',
    Number.isFinite(relMs) && Math.abs((relMs - beforeMs) - 150 * 60_000) < 5_000
      && atUtc === '2026-12-20T15:25:00.000Z',
    `relIso=${relIso} atUtc=${atUtc}`,
  )

  // 2c. parseAcpUsageMarkdown supports #### headings, Unicode slugs without collision, clamping >100%
  const unicodeMd = [
    '### Quota',
    '#### 图像模型',
    '- 五小时额度: 120% (resets in 45m)',
    '- 特殊配额: 55%',
    '#### 语音模型',
    '- 五小时额度: 80%',
  ].join('\n')
  const parsedUni = parseAcpUsageMarkdown(unicodeMd)
  const uniGroups = parsedUni.ok ? groupsOf(parsedUni.usage) : []
  const ids = uniGroups.flatMap((g) => g.windows.map((w) => w.id))
  record(
    'parseAcpUsageMarkdown handles #### headings, clamping, and collision-free Unicode window/group slugs',
    parsedUni.ok && uniGroups.length === 2
      && uniGroups[0].windows[0].remaining === 1
      && new Set(ids).size === ids.length
      && ids[0] !== ids[2],
    `ids=${JSON.stringify(ids)}`,
  )

  // 2d. formatResetSummary avoids zero-minute/zero-hour noise and formats <60s as 即将重置
  const soon = formatResetSummary(new Date(Date.now() + 25_000).toISOString())
  const exact2h = formatResetSummary(new Date(Date.now() + 120 * 60_000 + 5_000).toISOString())
  const exact3d = formatResetSummary(new Date(Date.now() + 72 * 60 * 60_000 + 5_000).toISOString())
 record(
   'formatResetSummary formats <60s as 即将重置 and omits trailing 0 分 / 0 小时',
    soon.startsWith('，即将重置')
      && exact2h.startsWith('，2 小时后重置') && !exact2h.includes('0 分')
      && exact3d.startsWith('，3 天后重置') && !exact3d.includes('0 小时'),
   `soon=${soon} | 2h=${exact2h} | 3d=${exact3d}`,
 )

  // 2e. collectLocalRoute deterministic ACP fast-fail skips CLI fallback (0 spawns)
  const testRoute = { id: 'ux-local', provider: 'antigravity', providerName: 'Antigravity', models: [{ id: 'gemini-4-neon', name: 'Gemini' }] }
  let fallbackSpawns = 0
  const deterministicCases = [
    'ECONNREFUSED 127.0.0.1:7897',
    'HTTP 407 Proxy Authentication Required',
    'ACP prompt timed out after 20000ms',
    'ENOENT: agy binary_missing',
  ]
  let allFastFailed = true
  for (const errMsg of deterministicCases) {
    const res = await collectLocalRoute(testRoute, {
      allowMockAcp: true,
      checkAuth: async () => ({ status: 'signed_in', ok: true, email: 'user@example.com' }),
      queryAcpUsage: async () => ({ ok: false, error: errMsg }),
      runtime: { queryLocalUsage: async () => ({ ok: false, error: errMsg }) },
      execUsage: undefined,
    })
    // Also verify with queryAcpUsage failing + no CLI spawn by using spy on getClashState (only called in fallback resolveProxyUrl)
    if (res.ok || !res.error) allFastFailed = false
  }
  const spyRes = await collectLocalRoute(testRoute, {
    allowMockAcp: true,
    useAuthCache: true,
    getClashState: async () => { fallbackSpawns += 1; return null },
    discoverActiveProxy: async () => { fallbackSpawns += 1; return { url: '' } },
    checkAuth: async () => ({ status: 'signed_in', ok: true, email: 'cached@example.com' }),
    queryAcpUsage: async () => ({ ok: false, error: 'HTTP 407 Proxy Authentication Required' }),
  })
  // Note: checkAuth runs once (not cached yet) and resolves proxy once; prime cache first and verify 0 fallback calls
  invalidateQuotaCache()
  let proxyResolutions = 0
  await collectLocalRoute(testRoute, {
    allowMockAcp: true,
    useAuthCache: true,
    getClashState: async () => { proxyResolutions += 1; return null },
    discoverActiveProxy: async () => ({ url: '' }),
    checkAuth: async () => ({ status: 'signed_in', ok: true, email: 'cached@example.com' }),
    queryAcpUsage: async () => ({ ok: true, text: '### Quota\n- **Claude and GPT models**:\n  - Five Hour: 70%\n' }),
  })
  const beforeFailProxyCount = proxyResolutions
  const fastFailRes = await collectLocalRoute(testRoute, {
    allowMockAcp: true,
    useAuthCache: true,
    getClashState: async () => { proxyResolutions += 1; return null },
    discoverActiveProxy: async () => ({ url: '' }),
    checkAuth: async () => ({ status: 'signed_in', ok: true, email: 'cached@example.com' }),
    queryAcpUsage: async () => ({ ok: false, error: 'timed out waiting for /usage' }),
  })
  record(
    'collectLocalRoute fast-fails deterministic ACP errors without triggering CLI fallback',
    allFastFailed && !spyRes.ok && !fastFailRes.ok && proxyResolutions === beforeFailProxyCount && fastFailRes.error.includes('超时'),
    `proxyBefore=${beforeFailProxyCount} proxyAfter=${proxyResolutions} err=${fastFailRes.error}`,
  )

  // 2f. Claude/GPT-only usage does not leak into gemini bucket
  const claudeOnlyRes = await collectLocalRoute(testRoute, {
    allowMockAcp: true,
    checkAuth: async () => ({ status: 'signed_in', ok: true, email: 'c@example.com' }),
    queryAcpUsage: async () => ({ ok: true, text: '### Quota\n- **GPT Models**:\n  - Five Hour: 44%\n' }),
  })
  record(
    'Claude/GPT-only usage maps to claude slot and leaves gemini null instead of mislabeling',
    claudeOnlyRes.ok && claudeOnlyRes.gemini === null && claudeOnlyRes.claude?.fiveHour?.remaining === 0.44,
  )

  // 2g. applyQuota epoch isolation prevents slow stale request from overwriting post-invalidation fresh result
  invalidateQuotaCache()
  let registeredRoute = null
  let registeredTool = null
 const fakeCtx = {
    effect(cb) { cb() },
    tools: { register(def) { registeredTool = def; return () => {} } },
   inject(deps, fn) {
     if (deps.includes('connection')) {
       fn({ connection: { fetch: { register(def) { registeredRoute = def; return () => {} } } }, effect(cb) { cb() } })
     }
   },
 }
  let callNum = 0
  let releaseFirst = null
  const fakeRuntime = {
    route: { id: 'primary', provider: 'antigravity', providerName: 'Antigravity' },
    catalog: { list: () => [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    queryLocalUsage: () => {
      callNum += 1
      const n = callNum
      if (n === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve({ ok: true, text: '### Quota\n- **Gemini Models**:\n  - Five Hour: 11%\n' })
        })
      }
      return Promise.resolve({ ok: true, text: '### Quota\n- **Gemini Models**:\n  - Five Hour: 88%\n' })
    },
  }
  const prevMockEnv = process.env.DSH_AGY_ALLOW_MOCK_QUOTA
  const prevMockCmd = process.env.DSH_AGY_ACP_COMMAND
  process.env.DSH_AGY_ALLOW_MOCK_QUOTA = '1'
  process.env.DSH_AGY_ACP_COMMAND = 'mock-agy-acp.mjs'
  try {
    applyQuota(fakeCtx, [fakeRuntime])
    const req = (body) => ({ text: async () => JSON.stringify(body) })
    const pSlow = registeredRoute.fetch(req({ force: true }))
    await new Promise((r) => setTimeout(r, 15))
    invalidateQuotaCache()
    const freshRes = await (await registeredRoute.fetch(req({ force: false }))).json()
    releaseFirst?.()
    await pSlow
    const afterSlowRes = await (await registeredRoute.fetch(req({ force: false }))).json()
    const toolOut = await registeredTool.execute()
    record(
      'applyQuota epoch isolation blocks stale in-flight overwrite and gemini_quota reuses fresh cache',
      freshRes.accounts?.[0]?.gemini?.fiveHour?.remaining === 0.88
        && afterSlowRes.accounts?.[0]?.gemini?.fiveHour?.remaining === 0.88
       && typeof afterSlowRes.fetchedAt === 'number'
       && callNum === 2
        && toolOut.text.includes('88.0%'),
     `calls=${callNum} fresh=${freshRes.accounts?.[0]?.gemini?.fiveHour?.remaining} after=${afterSlowRes.accounts?.[0]?.gemini?.fiveHour?.remaining}`,
    )
  } finally {
    if (prevMockEnv === undefined) delete process.env.DSH_AGY_ALLOW_MOCK_QUOTA
    else process.env.DSH_AGY_ALLOW_MOCK_QUOTA = prevMockEnv
    if (prevMockCmd === undefined) delete process.env.DSH_AGY_ACP_COMMAND
    else process.env.DSH_AGY_ACP_COMMAND = prevMockCmd
    invalidateQuotaCache()
  }
}

// ===================================================================== Suite 3: client.js UX harness
function createReactHarness() {
  let current = null
  function nextSlot(init) {
    const idx = current.cursor++
    if (!(idx in current.slots)) current.slots[idx] = init()
    return { idx, slots: current.slots }
  }
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
    },
    useState(initial) {
      const { idx, slots } = nextSlot(() => (typeof initial === 'function' ? initial() : initial))
      const inst = current
      const set = (next) => {
        const val = typeof next === 'function' ? next(slots[idx]) : next
        if (!Object.is(val, slots[idx])) {
          slots[idx] = val
          inst.rerender()
        }
      }
      return [slots[idx], set]
    },
    useReducer(reducer, initial) {
      const [state, setState] = React.useState(initial)
      return [state, (action) => setState((prev) => reducer(prev, action))]
    },
    useRef(initial) { return nextSlot(() => ({ current: initial })).slots[current.cursor - 1] },
    useCallback(fn, deps) {
      const { idx, slots } = nextSlot(() => ({ fn, deps }))
      const prev = slots[idx]
      const changed = !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) slots[idx] = { fn, deps }
      return slots[idx].fn
    },
    useMemo(fn, deps) {
      const { idx, slots } = nextSlot(() => ({ val: fn(), deps }))
      const prev = slots[idx]
      const changed = !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) slots[idx] = { val: fn(), deps }
      return slots[idx].val
    },
    useEffect(fn, deps) {
      const { idx, slots } = nextSlot(() => ({ deps: undefined, cleanup: undefined }))
      const prev = slots[idx]
      const changed = !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) current.pendingEffects.push({ idx, fn, deps })
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, force] = React.useReducer((x) => x + 1, 0)
      React.useEffect(() => subscribe(() => force()), [subscribe])
      return getSnapshot()
    },
  }
  function renderElement(el, parent = null) {
    if (el === null || el === undefined || typeof el !== 'object') return el
    if (typeof el.type === 'function') {
      const key = `${el.type.name || 'anon'}:${el.props?.id ?? el.props?.key ?? parent?.childIdx ?? 0}`
      if (parent) parent.childIdx += 1
      let sub = parent?.childrenMap?.get(key)
      if (!sub) {
        sub = { slots: [], cursor: 0, pendingEffects: [], childrenMap: new Map(), childIdx: 0, rerender: parent ? parent.rerender : () => {} }
        parent?.childrenMap?.set(key, sub)
      }
      const prevCurrent = current
      current = sub
      sub.cursor = 0
      sub.childIdx = 0
      sub.pendingEffects = []
      let rendered
      try { rendered = el.type({ ...el.props, children: el.children }) } finally { current = prevCurrent }
      const out = renderElement(rendered, sub)
      for (const eff of sub.pendingEffects) {
        const prevCleanup = sub.slots[eff.idx]?.cleanup
        sub.slots[eff.idx] = { deps: eff.deps, cleanup: undefined }
        if (typeof prevCleanup === 'function') prevCleanup()
        sub.slots[eff.idx].cleanup = eff.fn()
      }
      return out
    }
    return { ...el, children: el.children.map((c) => renderElement(c, parent)) }
  }
  function mount(Component, props = {}) {
    const root = { slots: [], cursor: 0, pendingEffects: [], childrenMap: new Map(), childIdx: 0, tree: null, rerender() {} }
    root.rerender = () => {
      root.childIdx = 0
      root.tree = renderElement({ type: Component, props, children: [] }, root)
    }
    root.rerender()
    return root
  }
  return { React, mount }
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return (node.children ?? []).map(collectText).join('')
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const hit = findNode(child, predicate)
    if (hit) return hit
  }
  return null
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

function loadClient({ cachedSnapshot, fetchImpl, clipboardImpl = null, useCtxEffect = true }) {
  const harness = createReactHarness()
  const storage = new Map()
  if (cachedSnapshot) storage.set('dsh.agy.subscription.snapshot.v2', JSON.stringify(cachedSnapshot))
  const styles = new Map()
  const timers = new Set()
  const cleanups = []
  const documentObj = {
    visibilityState: 'visible',
    head: { appendChild(el) { if (el.id) styles.set(el.id, el) } },
    getElementById(id) { return styles.get(id) ?? null },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(), id: '', textContent: '',
        remove() { if (el.id) styles.delete(el.id) },
      }
      return el
    },
  }
  let registered = null
  const windowObj = {
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.add(t); return t },
    clearInterval: (t) => { timers.delete(t); clearInterval(t) },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.add(t); return t },
    clearTimeout: (t) => { timers.delete(t); clearTimeout(t) },
    __ModuleLoader__: { load(mod) { registered = mod } },
  }
  const sandbox = {
    window: windowObj, document: documentObj, fetch: fetchImpl,
    navigator: { clipboard: clipboardImpl ?? { async writeText() {} } },
    Date, Math, Number, String, Boolean, Array, Object, Set, Map, JSON, Promise, Error, RegExp, URL, console,
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' })
  const plugin = registered.factory((id) => { if (id === 'react') return harness.React; throw new Error(id) })
  let Panel = null
  let Badge = null
  const slots = {
    inject(_n, fn) { fn() },
    register(meta, Comp) { if (meta.id === 'agy-subscription') Panel = Comp; if (meta.id === 'agy-subscription-quota') Badge = Comp; return () => {} },
  }
  const ctxObj = {
    slots,
    get: (k) => (k === 'modelDirectories' ? { directoryFor: () => ({ store: {} }) } : undefined),
    ...(useCtxEffect ? { effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) } } : {}),
  }
  plugin.apply(ctxObj)
  return {
    harness, Panel, Badge, styles,
    disposeEffects() { while (cleanups.length) { const fn = cleanups.pop(); fn() } },
    cleanup() { for (const t of timers) { clearInterval(t); clearTimeout(t) } },
  }
}

const baseQuotaSnapshot = {
  at: Date.now(),
  data: {
    ok: true, anyQuotaOk: true, fetchedAt: Date.now(),
    accounts: [{
      id: 'primary', provider: 'antigravity', name: 'Antigravity', ok: true,
      account: { email: 'user@example.com' },
      groups: [{
        name: 'Gemini 模型',
        windows: [
          { id: 'g-5h', window: '5h', label: '五小时额度', remaining: 0.72, resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() },
          { id: 'g-w', window: 'weekly', label: '周额度', remaining: 0.85, resetTime: new Date(Date.now() + 4 * 86400_000).toISOString() },
        ],
      }],
      gemini: {
        name: 'Gemini 模型',
        fiveHour: { window: '5h', label: '五小时额度', remaining: 0.72, resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() },
        weekly: { window: 'weekly', label: '周额度', remaining: 0.85, resetTime: new Date(Date.now() + 4 * 86400_000).toISOString() },
      },
    }],
  },
}

// 3a. Stylesheet semantic tokens, select/responsive CSS, and ctx.effect disposal
{
  const env = loadClient({
    cachedSnapshot: baseQuotaSnapshot,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => baseQuotaSnapshot.data }),
  })
  const css = env.styles.get('dsh-agy-quota-badge-style')?.textContent ?? ''
  const hasTokensAndMedia = css.includes('.dsh-agy-select') && css.includes('@media (max-width: 560px)') && css.includes('var(--dsh-')
  env.disposeEffects()
  const removedAfterDispose = !env.styles.has('dsh-agy-quota-badge-style')
  record(
    'client.js injects semantic theme & responsive styles and removes <style> cleanly on ctx.effect dispose',
    hasTokensAndMedia && removedAfterDispose,
  )
  env.cleanup()
}

// 3b. Custom proxy URL validation (incl. https://), dirty badge, Enter save, and one-click protocol fix
{
  const proxyPosts = []
  const testPosts = []
  let currentStatus = {
    ok: true,
    config: { enabled: true, stallTimeoutSec: 75, clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'] } },
    proxyConfig: { mode: 'clash_isolated', customUrl: '' },
    proxySettings: {
      mode: 'clash_isolated', modeLabel: '插件独享节点', customUrl: '',
      systemProxy: { enabled: false, url: '' },
      effective: { mode: 'http', source: 'clash_isolated', label: '独享节点 US-01', isolatedFromSystemProxy: true },
    },
    clash: { available: false, isolated: false, groups: [], nodes: [] },
    proxy: { host: '127.0.0.1', port: 7897, source: 'clash_isolated', sourceLabel: '插件独享', warnings: [] },
    runtime: { mode: 'local', linkAlive: true, agentVersion: '2.0.0' },
    models: [], history: [], lastReport: null,
  }
  const env = loadClient({
    cachedSnapshot: baseQuotaSnapshot,
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {}
      if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => currentStatus }
      if (url === '/api/agy-doctor/proxy/test') {
        testPosts.push(body)
        if (String(body.url).startsWith('socks5://')) {
          return { ok: true, status: 200, json: async () => ({ ok: false, mismatch: true, detectedProtocol: 'http', error: '目标端口实际为 HTTP 代理而非 SOCKS5' }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, protocol: 'http', cloudcode: { elapsedMs: 120 }, oauth2: { elapsedMs: 95 } }) }
      }
      if (url === '/api/agy-doctor/proxy') {
        proxyPosts.push(body)
        currentStatus = { ...currentStatus, proxyConfig: { mode: body.mode, customUrl: body.customUrl || '' }, proxySettings: { ...currentStatus.proxySettings, mode: body.mode, customUrl: body.customUrl || '' } }
        return { ok: true, status: 200, json: async () => ({ ok: true, applied: { label: '自定义代理' } }) }
      }
      return { ok: true, status: 200, json: async () => baseQuotaSnapshot.data }
    },
  })
  const panel = env.harness.mount(env.Panel, {})
  await new Promise((r) => setTimeout(r, 25))
  const clashBox = findNode(panel.tree, (n) => n.props?.['data-collapsible'] === 'clash')
  findNode(clashBox, (n) => n.type === 'button' && n.props.className === 'dsh-agy-collapse-btn').props.onClick()

  // Custom non-preset stallTimeoutSec (75) renders custom option
  const stallSelect = findNode(panel.tree, (n) => n.type === 'select' && n.props?.value === '75')
  const hasCustomStallOpt = Boolean(stallSelect && collectText(stallSelect).includes('75 秒（自定义）'))

  // Switch to custom mode without URL -> shows hint, does NOT POST yet
  findNode(panel.tree, (n) => n.type === 'button' && n.props?.['data-proxy-mode'] === 'custom').props.onClick()
  const noPostWhenEmpty = proxyPosts.length === 0 && collectText(panel.tree).includes('请输入代理地址后点击「保存并生效」')

  // Enter invalid protocol ftp:// -> rejected client-side without POST
  const input1 = findNode(panel.tree, (n) => n.props?.['data-input'] === 'custom-proxy-url')
  input1.props.onChange({ target: { value: 'ftp://127.0.0.1:2121' } })
  const dirtyBadge = findNode(panel.tree, (n) => n.props?.['data-badge'] === 'custom-proxy-dirty')
  const saveBtn1 = findNode(panel.tree, (n) => n.type === 'button' && collectText(n) === '保存并生效')
  await saveBtn1.props.onClick()
  const rejectedFtp = proxyPosts.length === 0 && collectText(panel.tree).includes('不支持的代理协议「ftp」')

 // Enter socks5:// -> test detects HTTP mismatch -> click 一键改用 http:// -> auto rewrites & re-tests
 findNode(panel.tree, (n) => n.props?.['data-input'] === 'custom-proxy-url').props.onChange({ target: { value: 'socks5://127.0.0.1:7897' } })
  findNode(panel.tree, (n) => n.type === 'button' && collectText(n) === '测试连通').props.onClick()
  await new Promise((r) => setTimeout(r, 25))
 const fixProtoBtn = findNode(panel.tree, (n) => n.props?.['data-action'] === 'fix-proxy-protocol')
 let fixedAndRetested = false
 if (fixProtoBtn) {
    fixProtoBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 25))
   const updatedInput = findNode(panel.tree, (n) => n.props?.['data-input'] === 'custom-proxy-url')
   fixedAndRetested = updatedInput?.props?.value === 'http://127.0.0.1:7897' && testPosts.length === 2 && testPosts[1].url === 'http://127.0.0.1:7897' && collectText(panel.tree).includes('连通正常（HTTP）')
 }

  // Enter https:// proxy URL and submit with Enter key
  findNode(panel.tree, (n) => n.props?.['data-input'] === 'custom-proxy-url').props.onChange({ target: { value: 'https://proxy.example.com:8443' } })
  findNode(panel.tree, (n) => n.props?.['data-input'] === 'custom-proxy-url').props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await new Promise((r) => setTimeout(r, 25))
  const savedHttpsByEnter = proxyPosts.length === 1 && proxyPosts[0].mode === 'custom' && proxyPosts[0].customUrl === 'https://proxy.example.com:8443'
  const dirtyCleared = !findNode(panel.tree, (n) => n.props?.['data-badge'] === 'custom-proxy-dirty')
  record(
    'custom proxy UI validates protocols, supports https:// + Enter save + dirty badge + one-click protocol fix + custom stallTimeout',
    hasCustomStallOpt && noPostWhenEmpty && Boolean(dirtyBadge) && rejectedFtp && fixedAndRetested && savedHttpsByEnter && dirtyCleared,
    `customStall=${hasCustomStallOpt} empty=${noPostWhenEmpty} ftp=${rejectedFtp} fix=${fixedAndRetested} httpsEnter=${savedHttpsByEnter} cleared=${dirtyCleared}`,
  )
  env.cleanup()
}

// 3c. Stale auth_required banner downgrades when newer quota succeeded; active auth banner shows PowerShell hint & copy error
{
  const now = Date.now()
  const staleDoctor = {
    ok: true, config: { enabled: true, clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: [] } },
    clash: { available: false, groups: [], nodes: [] }, runtime: { mode: 'local', linkAlive: true }, models: [], history: [],
    lastReport: {
      at: new Date(now - 60_000).toISOString(), ok: false, mode: 'check', rootCause: 'auth_required',
      summary: 'agy 登录状态已失效',
      layers: { l3_auth: { status: 'error', label: 'agy 登录状态', detail: '未登录', loginCommand: 'agy login' } },
    },
  }
  const envStale = loadClient({
    cachedSnapshot: { ...baseQuotaSnapshot, at: now, data: { ...baseQuotaSnapshot.data, fetchedAt: now } },
    fetchImpl: async (url) => {
      if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => staleDoctor }
      return { ok: true, status: 200, json: async () => ({ ...baseQuotaSnapshot.data, fetchedAt: now }) }
    },
  })
  const pStale = envStale.harness.mount(envStale.Panel, {})
  await new Promise((r) => setTimeout(r, 25))
  const hasStaleNotice = Boolean(findNode(pStale.tree, (n) => n.props?.['data-auth-stale'] === 'true'))
    && !findNode(pStale.tree, (n) => n.props?.['data-auth-banner'] === 'active')
  envStale.cleanup()

  const freshAuthDoctor = {
    ...staleDoctor,
    lastReport: {
      at: new Date(now + 60_000).toISOString(), ok: false, mode: 'check', rootCause: 'auth_required',
      summary: 'agy 登录状态已失效',
      layers: { l3_auth: { status: 'error', label: 'agy 登录状态', detail: '未登录', loginCommand: '$env:HTTPS_PROXY="http://127.0.0.1:7897"; agy login' } },
    },
  }
  const envCopyFail = loadClient({
    cachedSnapshot: { ...baseQuotaSnapshot, at: now - 10_000, data: { ...baseQuotaSnapshot.data, fetchedAt: now - 10_000 } },
    clipboardImpl: { async writeText() { throw new Error('clipboard denied') } },
    fetchImpl: async (url) => {
      if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => freshAuthDoctor }
      return { ok: true, status: 200, json: async () => ({ ...baseQuotaSnapshot.data, fetchedAt: now - 10_000 }) }
    },
  })
  const pCopy = envCopyFail.harness.mount(envCopyFail.Panel, {})
  await new Promise((r) => setTimeout(r, 25))
  const hasPsHint = collectText(pCopy.tree).includes('请在 PowerShell 终端运行以下命令')
  const copyBtn = findNode(pCopy.tree, (n) => n.type === 'button' && collectText(n) === '复制命令')
  await copyBtn.props.onClick()
  const hasCopyFailWarn = collectText(pCopy.tree).includes('自动复制失败')
  envCopyFail.cleanup()
  record(
    'auth banner downgrades when newer quota succeeds, shows PowerShell hint, and surfaces clipboard failure',
    hasStaleNotice && hasPsHint && hasCopyFailWarn,
    `stale=${hasStaleNotice} psHint=${hasPsHint} copyWarn=${hasCopyFailWarn}`,
  )
}

// 3d. >10 nodes search/scroll/drag-guard, isolatedFallback badge, delay sorting, and auto-reenabling disabled node
{
  const nodes = Array.from({ length: 12 }, (_, i) => ({
    name: `NODE-${String(i + 1).padStart(2, '0')}`,
    delay: 0,
  }))
  const configPosts = []
  const nodeDoctor = {
    ok: true,
    config: { enabled: true, stallTimeoutSec: 45, clash: { enabled: true, group: 'GLOBAL', nodePriority: nodes.map((n) => n.name), disabledNodes: ['NODE-12'] } },
    proxyConfig: { mode: 'clash_isolated', customUrl: '' },
    proxySettings: {
      mode: 'clash_isolated', modeLabel: '插件独享节点', customUrl: '',
      systemProxy: { enabled: false, url: '' },
      effective: { mode: 'http', source: 'clash_shared', label: '借用后台 Clash', fallbackUsed: true, warning: '独享内核启动失败，已临时降级' },
    },
    clash: {
      available: true, isolated: false, isolatedFallback: true, group: 'GLOBAL', activeNode: 'NODE-01',
      mixedPort: 7897, version: '1.19', groups: [{ name: 'GLOBAL', all: nodes.map((n) => n.name) }],
      nodes, orderedNames: nodes.map((n) => n.name), disabledNodes: ['NODE-12'],
    },
    runtime: { mode: 'local', linkAlive: true }, models: [], history: [], lastReport: null,
  }
  const env = loadClient({
    cachedSnapshot: baseQuotaSnapshot,
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {}
      if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => nodeDoctor }
      if (url === '/api/agy-doctor/clash/test') {
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true,
            results: [
              { node: 'NODE-01', ok: true, delayMs: 320 },
              { node: 'NODE-02', ok: false, delayMs: 0 },
              { node: 'NODE-03', ok: true, delayMs: 85 },
            ],
          }),
        }
      }
      if (url === '/api/agy-doctor/clash/select') {
        return { ok: true, status: 200, json: async () => ({ ok: true, closedConnections: 2 }) }
      }
      if (url === '/api/agy-doctor/config') {
        configPosts.push(body)
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      return { ok: true, status: 200, json: async () => baseQuotaSnapshot.data }
    },
  })
  const panel = env.harness.mount(env.Panel, {})
  await new Promise((r) => setTimeout(r, 25))
  const clashBox = findNode(panel.tree, (n) => n.props?.['data-collapsible'] === 'clash')
  findNode(clashBox, (n) => n.type === 'button' && n.props.className === 'dsh-agy-collapse-btn').props.onClick()

  const hasFallbackBadge = Boolean(findNode(panel.tree, (n) => n.props?.['data-badge'] === 'isolated-fallback'))
  const scrollList = findNode(panel.tree, (n) => n.props?.['data-node-list'] === 'scrollable')
  const searchInput = findNode(panel.tree, (n) => n.props?.['data-input'] === 'node-search')
  const sortBtnBefore = findNode(panel.tree, (n) => n.props?.['data-action'] === 'sort-nodes-delay')
  const sortDisabledInitially = sortBtnBefore?.props?.disabled === true

  // Filter nodes via search -> disables dragging and shows match count
  searchInput.props.onChange({ target: { value: 'NODE-12' } })
  const filteredRows = findAll(panel.tree, (n) => n.props?.className === 'dsh-agy-node-row')
  const searchFilteredOk = filteredRows.length === 1 && filteredRows[0].props.draggable === false && collectText(panel.tree).includes('匹配 1/12')

 // Select disabled NODE-12 -> auto-reenables it in disabledNodes
  const useNode12Btn = findNode(filteredRows[0], (n) => n.type === 'button' && collectText(n) === '切换')
 await useNode12Btn.props.onClick()
  const autoReenabled = configPosts.some((p) => Array.isArray(p.clash?.disabledNodes) && !p.clash.disabledNodes.includes('NODE-12'))
    && collectText(panel.tree).includes('已自动恢复参与故障切换')

  // Clear search, run Google 测速, then sort by delay -> NODE-03 (85ms) comes first
  findNode(panel.tree, (n) => n.type === 'button' && collectText(n) === '清空').props.onClick()
  await findNode(panel.tree, (n) => n.type === 'button' && collectText(n) === 'Google 测速').props.onClick()
  const sortBtnAfter = findNode(panel.tree, (n) => n.props?.['data-action'] === 'sort-nodes-delay')
  const sortEnabledAfterTest = sortBtnAfter?.props?.disabled === false
  sortBtnAfter.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  const lastCfg = configPosts[configPosts.length - 1]
  const sortedFastestFirst = lastCfg?.clash?.nodePriority?.[0] === 'NODE-03' && lastCfg?.clash?.nodePriority?.[1] === 'NODE-01'
  record(
    'node list shows isolatedFallback badge, >10 search/scroll/drag-guard, auto-reenable on select, and latency sorting',
    hasFallbackBadge && Boolean(scrollList) && sortDisabledInitially && searchFilteredOk && autoReenabled && sortEnabledAfterTest && sortedFastestFirst,
    `fallback=${hasFallbackBadge} scroll=${Boolean(scrollList)} search=${searchFilteredOk} reenable=${autoReenabled} sort=${sortedFastestFirst}`,
  )
  env.cleanup()
}

// 3e. SWR stale:true response triggers bounded background resync & preserves real fetchedAt
{
  let quotaCalls = 0
  const oldStamp = Date.now() - 120_000
  const freshStamp = Date.now()
  const env = loadClient({
    cachedSnapshot: null,
    fetchImpl: async (url) => {
      if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => ({ ok: true, config: { enabled: true, clash: {} }, clash: { available: false, groups: [], nodes: [] }, models: [], history: [] }) }
      quotaCalls += 1
      if (quotaCalls === 1) {
        return { ok: true, status: 200, json: async () => ({ ...baseQuotaSnapshot.data, fetchedAt: oldStamp, stale: true }) }
      }
      const freshData = structuredClone(baseQuotaSnapshot.data)
      freshData.fetchedAt = freshStamp
      freshData.accounts[0].gemini.fiveHour.remaining = 0.99
      return { ok: true, status: 200, json: async () => freshData }
    },
  })
  const dir = { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'antigravity', model: 'gemini-4-neon' } }) }
  const badge = env.harness.mount(env.Badge, { directory: dir })
  await new Promise((r) => setTimeout(r, 30))
  const initialText = collectText(badge.tree)
  await new Promise((r) => setTimeout(r, 1650))
  const resyncedText = collectText(badge.tree)
  record(
    'Badge auto-resyncs after server SWR stale:true response and updates to fresh percentage',
    quotaCalls === 2 && initialText.includes('72%') && resyncedText.includes('99%'),
    `calls=${quotaCalls} before=${initialText} after=${resyncedText}`,
  )
  env.cleanup()
}

// ===================================================================== Suite 4: icon.svg & locale metadata
{
  const iconSvg = readFileSync(join(PKG_DIR, 'icon.svg'), 'utf8')
  const zhLocale = JSON.parse(readFileSync(join(PKG_DIR, 'locale', 'zh.json'), 'utf8'))
  const enLocale = JSON.parse(readFileSync(join(PKG_DIR, 'locale', 'en.json'), 'utf8'))
  record(
    'icon.svg has valid 36x36 viewBox, accessible aria-label, and unique dsh-acp-yulia-grad id',
    iconSvg.includes('<svg') && iconSvg.includes('viewBox="0 0 36 36"')
      && iconSvg.includes('aria-label="Antigravity ACP (Yulia)"')
      && iconSvg.includes('id="dsh-acp-yulia-grad"'),
  )
  record(
    'locale/zh.json and locale/en.json clearly document agy login prerequisite, Settings entry, and standalone proxy',
    zhLocale.meta?.title === 'Antigravity ACP (Yulia)'
      && enLocale.meta?.title === 'Antigravity ACP (Yulia)'
      && zhLocale.meta?.description?.includes('agy login')
      && zhLocale.meta?.description?.includes('设置 → Antigravity 订阅')
      && zhLocale.meta?.description?.includes('免开系统代理')
      && enLocale.meta?.description?.includes('agy login')
      && enLocale.meta?.description?.includes('Settings → Antigravity 订阅')
      && enLocale.meta?.description?.includes('without system proxy'),
  )
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
