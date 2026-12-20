/**
 * Regression tests for:
 *  1. Comprehensive Chinese chat-window error translation (cause + recovery steps)
 *     and DSH UI code-safety (never returning AUTH/QUOTA codes that DSH overwrites).
 *  2. Pure Chinese quota labels ("五小时额度" / "周额度") on host + client + legacy cache.
 *  3. Streamlined Settings Panel layout: Diagnosis on top, Quota immediately below,
 *     and Logs / Clash / Models / Connection / 4-layer Details collapsed by default
 *     with click-to-expand dropdown behavior.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  formatChatFailure,
  formatEmptyTurnMessage,
  formatQuotaError,
  formatQuotaGroupName,
  formatQuotaWindowLabel,
} from '../errors.js'
import { groupsOf, parseAcpUsageMarkdown } from '../quota.js'
import { detectSoftErrorText } from '../index.js'

const CLIENT_JS_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const CLIENT_SOURCE = readFileSync(CLIENT_JS_PATH, 'utf8')

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function hasStructuredZh(msg) {
  return /^【[^】]+】/.test(msg) && msg.includes('原因：') && msg.includes('修复方法：')
}

// ===================================================================== Suite 1: errors.js
{
  const forbiddenCodes = new Set(['AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_SIGN_IN_REQUIRED'])
  const cases = [
    { name: 'RPC -32000 auth', err: Object.assign(new Error('Authentication required'), { rpcCode: -32000 }), code: 'INVALID_CREDENTIAL', must: ['登录状态已失效', 'agy login'] },
    { name: 'SSH mode auth', err: new Error('invalid_grant: token expired'), ctx: { isLocal: false }, code: 'INVALID_CREDENTIAL', must: ['远端 SSH', 'agy login'] },
    { name: 'Proxy down overrides auth error', err: Object.assign(new Error('Authentication required'), { rpcCode: -32000 }), ctx: { diagnosis: { rootCause: 'proxy_down', layers: { l1_infra: { detail: '本地端口 7897 拒绝连接' } } } }, code: 'TRANSPORT', must: ['本地代理未启动', 'Clash Verge'] },
    { name: 'All Clash nodes failed', err: new Error('EOF'), ctx: { diagnosis: { rootCause: 'proxy_all_failed', layers: { l2_network: { detail: '全部 3 个节点不可达' } } } }, code: 'TRANSPORT', must: ['代理节点无法连通 Google', '全部 3 个节点不可达'] },
    { name: 'HTTP 403 region blocked', err: new Error('PERMISSION_DENIED: location is not supported (HTTP 403)'), code: 'INVALID_CREDENTIAL', must: ['403', '切换至美国、日本'] },
    { name: 'Context window exceeded', err: new Error('INVALID_ARGUMENT: prompt is too long, context_length_exceeded'), code: 'CONTEXT_WINDOW_EXCEEDED', must: ['上下文长度超出上限', '/compact'] },
    { name: 'Model capacity exhausted', err: new Error('⚠ MODEL_CAPACITY_EXHAUSTED (code 429)'), ctx: { model: 'gemini-4-neon' }, code: 'RATE_LIMIT', must: ['算力临时拥挤', 'gemini-4-neon'] },
    { name: 'Quota exhausted', err: new Error('⚠ QUOTA_EXHAUSTED (code 429)'), code: 'RATE_LIMIT', must: ['订阅额度已用尽', '五小时额度', '周额度'] },
    { name: 'Generic 429 resource exhausted', err: new Error('⚠ RESOURCE_EXHAUSTED (code 429)'), code: 'RATE_LIMIT', must: ['HTTP 429', '五小时额度', '/compact'] },
    { name: 'Unknown model', err: new Error('model not found: gemini-9-ultra'), ctx: { model: 'gemini-9-ultra' }, code: 'UNKNOWN_MODEL', must: ['模型或思考档位不可用', '刷新模型'] },
    { name: 'Content safety filter', err: new Error('blocked by safety filter: PROHIBITED_CONTENT'), code: 'CONTENT_REFUSED', must: ['安全拦截'] },
    { name: 'Session not found (-32002)', err: Object.assign(new Error('Session not found'), { rpcCode: -32002 }), code: 'SERVER', must: ['底层对话会话已失效', '自动重建会话'] },
    { name: 'Concurrency cap', err: new Error('too many concurrent Antigravity sessions (12)'), code: 'SERVER', must: ['并发会话数量达到上限', '12', 'DSH_AGY_MAX_SESSIONS_HARD'] },
    { name: 'Tool continuation conflict', err: new Error('tool results arrived without an Antigravity session'), code: 'INVALID_REQUEST', must: ['对话状态同步冲突'] },
    { name: 'Inactivity watchdog timeout', err: new Error('ACP turn produced no activity for 180s'), code: 'TIMEOUT', must: ['对话响应超时', '180 秒'] },
    { name: 'First-response stall after failed retry', err: Object.assign(new Error('ACP turn produced no activity for 45s (first-response stall)'), { stall: true, firstResponse: true }), ctx: { diagnosis: { repaired: true, summary: '已重启本地 ACP 通道进程' }, retriedAfterRepair: true }, code: 'TIMEOUT', must: ['模型长时间无响应', '45 秒', '已自动执行一次诊断修复', '并重试一次，但仍未成功'] },
    { name: 'RPC request timeout', err: new Error('ACP session/prompt timed out after 300000ms'), code: 'TIMEOUT', must: ['请求超时', '300 秒'] },
    { name: 'SSH tunnel missing config', err: new Error('antigravity-acp: SSH mode requires sshHost and sshKey'), code: 'TRANSPORT', must: ['SSH 远端通道连接失败', 'sshHost'] },
    { name: 'agy binary missing', err: new Error('agy acp failed to start: spawn agy ENOENT'), code: 'TRANSPORT', must: ['无法启动本机 agy 通道程序', 'agy --version'] },
    { name: 'agy upgrade stale .old', err: new Error('fork/exec C:/agy.exe.old: no such file'), code: 'TRANSPORT', must: ['刚完成更新'] },
    { name: 'ACP process exited', err: new Error('agy acp exited (1); panic'), code: 'TRANSPORT', must: ['底层 ACP 通道进程中断'] },
    { name: 'Network EOF / reset', err: new Error('read tcp: ECONNRESET'), code: 'TRANSPORT', must: ['网络或代理连接中断', '意外断开'] },
    { name: 'Port in use', err: new Error('listen EADDRINUSE: address already in use'), code: 'TRANSPORT', must: ['本地桥接端口被占用', 'DSH_AGY_MCP_PORT'] },
    { name: 'Upstream 503', err: new Error('⚠ UNAVAILABLE (code 503)'), code: 'SERVER', must: ['上游服务端临时异常', '503'] },
    { name: 'Bad params -32602', err: Object.assign(new Error('invalid params'), { rpcCode: -32602 }), code: 'INVALID_REQUEST', must: ['请求参数或附件格式不合法'] },
    { name: 'Aborted', err: new Error('aborted'), code: 'ABORTED', must: ['对话已中止'] },
    { name: 'Unknown opaque English error', err: new Error('weird_upstream_xyz_code_999'), code: 'SERVER', must: ['对话请求失败', '诊断并修复'] },
  ]

  let allCasesOk = true
  const bad = []
  for (const tc of cases) {
    const out = formatChatFailure(tc.err, tc.ctx ?? {})
    const ok = out.code === tc.code && !forbiddenCodes.has(out.code) && hasStructuredZh(out.message) && tc.must.every((s) => out.message.includes(s))
    if (!ok) {
      allCasesOk = false
      bad.push(`${tc.name}: code=${out.code} msg=${out.message.slice(0, 90)}`)
    }
  }
  record(
    `all ${cases.length} chat failure categories translate to detailed Chinese with cause+fix and DSH-safe codes`,
    allCasesOk,
    bad.length ? bad.join(' | ') : `${cases.length}/${cases.length} verified`,
  )

  const emptyMsg = formatEmptyTurnMessage({ stopReason: 'end_turn', tried: [], reasoningChars: 120 })
  record(
    'formatEmptyTurnMessage produces structured Chinese cause & fix with no nested raw stopReason',
    hasStructuredZh(emptyMsg) && !emptyMsg.includes('end_turn') && emptyMsg.includes('正常结束'),
    emptyMsg.slice(0, 90),
  )

  const qErr1 = formatQuotaError('Failed to fetch')
  const qErr2 = formatQuotaError('HTTP 502')
  record(
    'formatQuotaError translates raw network/HTTP errors into Chinese with fix guidance',
    qErr1.includes('连接失败') && qErr1.includes('修复') && qErr2.includes('连接失败'),
    `${qErr1.slice(0, 40)} | ${qErr2.slice(0, 40)}`,
  )

  record(
    'formatQuotaWindowLabel & formatQuotaGroupName eliminate English quota labels',
    formatQuotaWindowLabel('5h', 'Five Hour Limit Remaining') === '五小时额度'
      && formatQuotaWindowLabel('weekly', 'Weekly Limit Remaining') === '周额度'
      && formatQuotaGroupName('Gemini Models') === 'Gemini 模型'
      && formatQuotaGroupName('Claude and GPT models') === 'Claude 与 GPT 模型',
  )
}

// ===================================================================== Suite 2: quota.js normalization
{
  const sample = [
    '### Quota',
    '- **Gemini Models**',
    '  - Five Hour Limit Remaining: 30% (resets 2026-12-20 23:25 UTC)',
    '  - Weekly Limit Remaining: 56% (resets 2026-12-27 04:59 UTC)',
    '- **Claude and GPT models**',
    '  - Five Hour Limit Remaining: 100%',
    '  - Weekly Limit Remaining: 95%',
  ].join('\n')
  const parsed = parseAcpUsageMarkdown(sample)
  const groups = parsed.ok ? groupsOf(parsed.usage) : []
  const labels = groups.flatMap((g) => g.windows.map((w) => w.label))
  const names = groups.map((g) => g.name)
  record(
    'parseAcpUsageMarkdown + groupsOf output pure Chinese 五小时额度/周额度 & Chinese group names',
    parsed.ok
      && names[0] === 'Gemini 模型'
      && names[1] === 'Claude 与 GPT 模型'
      && labels.every((l) => l === '五小时额度' || l === '周额度'),
    `names=${JSON.stringify(names)} labels=${JSON.stringify(labels)}`,
  )
}

// ===================================================================== Suite 3: Settings Panel UI & legacy cache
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
      // Reuse nested component hook state by key/index inside parent.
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

function loadClient({ cachedSnapshot, fetchImpl }) {
  const harness = createReactHarness()
  const storage = new Map()
  if (cachedSnapshot) storage.set('dsh.agy.subscription.snapshot.v2', JSON.stringify(cachedSnapshot))
  const styles = new Map()
  const timers = new Set()
  const documentObj = {
    visibilityState: 'visible',
    head: { appendChild(el) { if (el.id) styles.set(el.id, el) } },
    getElementById(id) { return styles.get(id) ?? null },
    createElement(tag) { return { tagName: tag.toUpperCase(), id: '', textContent: '' } },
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
    navigator: { clipboard: { async writeText() {} } },
    Date, Math, Number, String, Boolean, Array, Object, Set, Map, JSON, Promise, Error, RegExp, console,
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' })
  const plugin = registered.factory((id) => { if (id === 'react') return harness.React; throw new Error(id) })
  let Panel = null
  let Badge = null
  const slots = {
    inject(_n, fn) { fn() },
    register(meta, Comp) { if (meta.id === 'agy-subscription') Panel = Comp; if (meta.id === 'agy-subscription-quota') Badge = Comp; return () => {} },
  }
  plugin.apply({ slots, get: (k) => (k === 'modelDirectories' ? { directoryFor: () => ({ store: {} }) } : undefined) })
  return { harness, Panel, Badge, styles, cleanup: () => { for (const t of timers) { clearInterval(t); clearTimeout(t) } } }
}

{
  // Legacy localStorage cache deliberately contains old English labels!
  const legacyCache = {
    at: Date.now(),
    data: {
      ok: true,
      anyQuotaOk: true,
      account: { email: 'user@example.com' },
      accounts: [{
        id: 'primary', provider: 'antigravity', name: 'Gemini (AI Pro)', ok: true,
        account: { email: 'user@example.com' },
        groups: [
          {
            name: 'Gemini Models',
            windows: [
              { window: '5h', label: 'Five Hour Limit Remaining', remaining: 0.30, resetTime: new Date(Date.now() + 7_200_000).toISOString() },
              { window: 'weekly', label: 'Weekly Limit Remaining', remaining: 0.56, resetTime: new Date(Date.now() + 500_000_000).toISOString() },
            ],
          },
          {
            name: 'Claude and GPT models',
            windows: [
              { window: '5h', label: 'Five Hour Limit Remaining', remaining: 1.0, resetTime: new Date(Date.now() + 7_200_000).toISOString() },
              { window: 'weekly', label: 'Weekly Limit Remaining', remaining: 0.95, resetTime: new Date(Date.now() + 500_000_000).toISOString() },
            ],
          },
        ],
        gemini: {
          name: 'Gemini Models',
          fiveHour: { window: '5h', label: 'Five Hour Limit Remaining', remaining: 0.30, resetTime: new Date(Date.now() + 7_200_000).toISOString() },
          weekly: { window: 'weekly', label: 'Weekly Limit Remaining', remaining: 0.56, resetTime: new Date(Date.now() + 500_000_000).toISOString() },
        },
        security: { transport: 'local' },
      }],
    },
  }

  const mockDoctorStatus = {
    ok: true,
    config: { enabled: true, clash: { enabled: true, group: 'PROXY', nodePriority: ['JP-01', 'US-01'], disabledNodes: ['DIRECT'] } },
    clash: { available: true, version: '1.19', mixedPort: 7897, group: 'PROXY', activeNode: 'JP-01', groups: [{ name: 'PROXY', type: 'Selector', all: ['JP-01', 'US-01'] }], nodes: [{ name: 'JP-01', type: 'Vless', delay: 120 }, { name: 'US-01', type: 'Vless', delay: 240 }] },
    proxy: { host: '127.0.0.1', port: 7897, source: 'clash', sourceLabel: 'Clash 自动匹配', warnings: [] },
    runtime: { mode: 'local', launchKind: 'native-local', agentVersion: '1.6.1', mcpPort: 19988, linkAlive: true },
    models: [{ id: 'gemini-4-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' }],
    modelsMeta: { source: 'live-acp' },
    lastReport: {
      at: new Date().toISOString(), ok: true, mode: 'check', rootCause: 'healthy',
      summary: '全部 4 层链路检测通过',
      layers: {
        l1_infra: { status: 'ok', label: '本地代理与 MCP 桥', detail: 'PROXY_LAYER_SECRET_DETAIL' },
        l2_network: { status: 'ok', label: 'Google AI 接口连通性', detail: 'cloudcode 120ms' },
        l3_auth: { status: 'ok', label: 'agy 登录状态', detail: '已登录（user@example.com）' },
        l4_process: { status: 'ok', label: 'ACP 通道进程', detail: '运行正常 (1.6.1)' },
      },
    },
    history: [
      { at: new Date().toISOString(), ok: true, rootCause: 'healthy', summary: 'UNIQUE_LOG_ENTRY_ALPHA' },
    ],
  }

  const env = loadClient({
    cachedSnapshot: legacyCache,
    fetchImpl: async (url) => {
      if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => mockDoctorStatus }
      if (url === '/api/agy-doctor/check') return { ok: true, status: 200, json: async () => mockDoctorStatus.lastReport }
      return { ok: true, status: 200, json: async () => legacyCache.data }
    },
  })

  // 1) Legacy cache in Badge renders pure Chinese
  const dir = { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'antigravity', model: 'gemini-4-neon' } }) }
  const badge = env.harness.mount(env.Badge, { directory: dir })
  const badgeText = collectText(badge.tree)
  const badgeTitle = badge.tree.props.title
  record(
    'Badge normalizes legacy cached English labels to pure Chinese 五小时额度 / 周额度',
    badgeText === '五小时额度 30% · 周额度 56%'
      && badgeTitle.includes('五小时额度：剩余 30%')
      && badgeTitle.includes('周额度：剩余 56%')
      && !/Five Hour|Weekly|\b5h\b/i.test(badgeText + badgeTitle),
    `text=${badgeText} title=${badgeTitle.replace(/\n/g, ' | ')}`,
  )

  // 2) Stylesheet enables pre-line wrapping on chat turnErrorMessage
  const css = env.styles.get('dsh-agy-quota-badge-style')?.textContent ?? ''
  record(
    'injected CSS enables pre-line wrapping for multi-line Chinese chat error messages',
    css.includes('turnErrorMessage') && css.includes('white-space: pre-line'),
  )

  // 3) Mount Panel and settle doctor status fetch
  const panel = env.harness.mount(env.Panel, {})
  await new Promise((r) => setTimeout(r, 25))

  const sections = findAll(panel.tree, (n) => typeof n.props?.['data-section'] === 'string').map((n) => n.props['data-section'])
  record(
    'Settings Panel places Diagnosis first, Quota second, and Collapsibles third',
    sections.join(',') === 'diagnosis,quota,collapsibles',
    `order=${sections.join(' -> ')}`,
  )

  const initialText = collectText(panel.tree)
  const collapsibles = findAll(panel.tree, (n) => typeof n.props?.['data-collapsible'] === 'string')
  const allClosedInitially = collapsibles.length === 4 && collapsibles.every((c) => c.props['data-open'] === 'false')
  record(
    'all verbose sections (logs, clash, models, connection) & 4-layer details are hidden by default',
    allClosedInitially
      && !initialText.includes('UNIQUE_LOG_ENTRY_ALPHA')
      && !initialText.includes('PROXY_LAYER_SECRET_DETAIL')
      && !initialText.includes('gemini-4-neon')
      && !initialText.includes('127.0.0.1:19988'),
    `collapsibles=${collapsibles.map((c) => `${c.props['data-collapsible']}:${c.props['data-open']}`).join(',')}`,
  )

  record(
    'Settings Panel quota cards display pure Chinese 五小时额度 / 周额度 and Chinese group headings',
    initialText.includes('五小时额度') && initialText.includes('周额度') && initialText.includes('Gemini 模型') && initialText.includes('Claude 与 GPT 模型') && !/Five Hour|Weekly|Gemini Models|Claude and GPT/i.test(initialText),
  )

  // 4) Click to expand Logs dropdown -> reveals log entry -> click again hides it
  const logsBox = findNode(panel.tree, (n) => n.props?.['data-collapsible'] === 'logs')
  const logsBtn = findNode(logsBox, (n) => n.type === 'button' && n.props.className === 'dsh-agy-collapse-btn')
  logsBtn.props.onClick()
  const afterOpenLogs = collectText(panel.tree)
  const logsBoxOpen = findNode(panel.tree, (n) => n.props?.['data-collapsible'] === 'logs')
  record(
    'clicking 排查日志 expands dropdown and reveals diagnostic history entries',
    logsBoxOpen?.props?.['data-open'] === 'true' && afterOpenLogs.includes('UNIQUE_LOG_ENTRY_ALPHA'),
  )
  const logsBtnAgain = findNode(logsBoxOpen, (n) => n.type === 'button' && n.props.className === 'dsh-agy-collapse-btn')
  logsBtnAgain.props.onClick()
  record(
    'clicking 排查日志 again collapses it cleanly',
    !collectText(panel.tree).includes('UNIQUE_LOG_ENTRY_ALPHA'),
  )

  // 5) Click to expand Clash, Models, Connection dropdowns
  for (const [id, marker] of [['clash', 'US-01'], ['models', 'gemini-4-neon'], ['connection', '127.0.0.1:19988']]) {
    const box = findNode(panel.tree, (n) => n.props?.['data-collapsible'] === id)
    const btn = findNode(box, (n) => n.type === 'button' && n.props.className === 'dsh-agy-collapse-btn')
    btn.props.onClick()
    record(`clicking ${id} dropdown expands its details`, collectText(panel.tree).includes(marker), `marker=${marker}`)
  }

  // 6) Clicking 立即诊断 automatically expands 4-layer diagnostic details
  const checkBtn = findNode(panel.tree, (n) => n.type === 'button' && collectText(n) === '立即诊断')
  await checkBtn.props.onClick()
  record(
    'clicking 立即诊断 automatically expands the 4-layer diagnostic details',
    collectText(panel.tree).includes('PROXY_LAYER_SECRET_DETAIL'),
  )

  // 7) Soft error detector catches bare capacity / ❌ / auth banners without false positives
  record(
    'detectSoftErrorText catches ❌ banners, bare capacity exhaustion, and auth-required notices without false positives',
    Boolean(detectSoftErrorText('❌ RESOURCE_EXHAUSTED (code 429)'))
      && Boolean(detectSoftErrorText('You have exhausted your capacity on this model. Your quota will reset after 2h.'))
      && Boolean(detectSoftErrorText('Authentication required. Please run agy login.'))
      && detectSoftErrorText('刚才排查发现上游返回了 RESOURCE_EXHAUSTED (code 429)，稍后重试即可。') === null,
  )

  // 8) auth_required banner stays directly visible at top without opening any dropdown
  {
    const authDoctor = {
      ...mockDoctorStatus,
      lastReport: {
        at: new Date().toISOString(), ok: false, mode: 'check', rootCause: 'auth_required',
        summary: 'agy 命令行登录状态已失效',
        layers: { ...mockDoctorStatus.lastReport.layers, l3_auth: { status: 'error', label: 'agy 登录状态', detail: '登录状态已失效', loginCommand: 'agy login' } },
      },
    }
    const env2 = loadClient({
      cachedSnapshot: legacyCache,
      fetchImpl: async (url) => {
        if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => authDoctor }
        return { ok: true, status: 200, json: async () => legacyCache.data }
      },
    })
    const p2 = env2.harness.mount(env2.Panel, {})
    await new Promise((r) => setTimeout(r, 25))
    const t2 = collectText(p2.tree)
    record(
      'auth_required error shows agy login copy banner directly at top even while details are collapsed',
      t2.includes('agy login') && t2.includes('复制命令') && !t2.includes('PROXY_LAYER_SECRET_DETAIL'),
    )
    env2.cleanup()
  }

  // 9) Standalone proxy mode UI inside 代理与节点优先级: renders 4 modes, system proxy badge, and hot-switches via /api/agy-doctor/proxy
  {
    const proxyPosts = []
    const configPosts = []
    const proxyDoctor = {
      ...mockDoctorStatus,
      config: { ...mockDoctorStatus.config, stallTimeoutSec: 45 },
      proxyConfig: { mode: 'clash_isolated', customUrl: '', isolated: { node: 'US-01', nodePriority: ['US-01'], disabledNodes: ['DIRECT', 'REJECT'] } },
      proxySettings: {
        mode: 'clash_isolated',
        modeLabel: '插件独享节点',
        customUrl: '',
        systemProxy: { enabled: false, url: '' },
        gateway: { listening: true, port: 54321, maskedUrl: 'http://127.0.0.1:54321' },
        sidecar: { running: true, port: 18555, activeNode: 'US-01', version: 'v1.19.35' },
        effective: { mode: 'http', source: 'clash_isolated', label: '独享节点 US-01', isolatedFromSystemProxy: true },
      },
      clash: { ...mockDoctorStatus.clash, isolated: true, group: 'GLOBAL', mixedPort: 18555 },
    }
    const env3 = loadClient({
      cachedSnapshot: legacyCache,
      fetchImpl: async (url, init) => {
        if (url === '/api/agy-doctor/status') return { ok: true, status: 200, json: async () => proxyDoctor }
        if (url === '/api/agy-doctor/proxy') {
          proxyPosts.push(JSON.parse(init?.body || '{}'))
          return { ok: true, status: 200, json: async () => ({ ok: true, applied: { label: '直连（不走代理）' } }) }
        }
        if (url === '/api/agy-doctor/config') {
          configPosts.push(JSON.parse(init?.body || '{}'))
          return { ok: true, status: 200, json: async () => ({ ok: true }) }
        }
        return { ok: true, status: 200, json: async () => legacyCache.data }
      },
    })
    const p3 = env3.harness.mount(env3.Panel, {})
    await new Promise((r) => setTimeout(r, 25))
    const collapsedText = collectText(p3.tree)
    record(
      'collapsed clash summary shows isolated proxy exit and system proxy OFF status directly',
      collapsedText.includes('独享节点 US-01') && collapsedText.includes('系统代理已关'),
    )
    const clashBox = findNode(p3.tree, (n) => n.props?.['data-collapsible'] === 'clash')
    const clashBtn = findNode(clashBox, (n) => n.type === 'button' && n.props.className === 'dsh-agy-collapse-btn')
    clashBtn.props.onClick()
    const openText = collectText(p3.tree)
    record(
      'expanded clash section shows all 4 standalone proxy modes, isolated title, and sync button',
      openText.includes('独享节点（推荐）')
        && openText.includes('借用后台 Clash')
        && openText.includes('自定义代理')
        && openText.includes('直连')
        && openText.includes('系统代理：已关闭')
        && openText.includes('同步 Clash 节点')
        && openText.includes('不影响主 Clash'),
    )
    const directBtn = findNode(p3.tree, (n) => n.type === 'button' && n.props?.['data-proxy-mode'] === 'direct')
    await directBtn.props.onClick()
    record(
      'clicking 直连 mode hot-switches via POST /api/agy-doctor/proxy',
      proxyPosts.length === 1 && proxyPosts[0].mode === 'direct',
    )
    const stallSelect = findNode(p3.tree, (n) => n.type === 'select' && n.props?.value === '45')
    if (stallSelect) stallSelect.props.onChange({ target: { value: '30' } })
    await new Promise((r) => setTimeout(r, 10))
    record(
      'expanded clash section shows stall auto-diagnosis timeout selector and persists stallTimeoutSec via /api/agy-doctor/config',
      openText.includes('无响应自动触发诊断时长') && Boolean(stallSelect) && configPosts.some((b) => b.stallTimeoutSec === 30),
      `posts=${JSON.stringify(configPosts)}`,
    )
    env3.cleanup()
  }

  env.cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
