/**
 * Composer quota badge click-to-refresh regression tests.
 *
 * Executes the real `client.js` module inside a lightweight React + DOM
 * harness so we verify:
 *  1. Clicking the composer quota badge sends POST /api/agy-subscription/status with { force: true }.
 *  2. Spinning busy state, single-flight dedupe, focus preservation (onMouseDown preventDefault),
 *     and brief success confirmation checkmark.
 *  3. Model family switching (Gemini vs Claude) and strict hiding for non-Antigravity providers.
 *  4. Graceful error retention: failed refresh keeps last known numbers + amber warning + retry,
 *     and failed cold start on an Antigravity provider shows a clickable retry badge.
 *  5. Settings Panel shares manual refreshing state with the composer badge.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const CLIENT_JS_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const CLIENT_SOURCE = readFileSync(CLIENT_JS_PATH, 'utf8')

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function makeQuotaPayload({ five = 0.34, weekly = 0.04, claudeFive = 0.82, claudeWeekly = 0.65, accountOk = true, error = undefined } = {}) {
  const account = accountOk
    ? {
      id: 'primary',
      provider: 'antigravity',
      name: 'Gemini (AI Pro)',
      ok: true,
      gemini: {
        name: 'Gemini Models',
        fiveHour: { window: '5h', label: '5h Window', remaining: five, resetTime: new Date(Date.now() + 3_600_000).toISOString() },
        weekly: { window: 'weekly', label: 'Weekly Window', remaining: weekly, resetTime: new Date(Date.now() + 86_400_000).toISOString() },
      },
      claude: {
        name: 'Claude and GPT models',
        fiveHour: { window: '5h', label: '5h Window', remaining: claudeFive, resetTime: new Date(Date.now() + 3_600_000).toISOString() },
        weekly: { window: 'weekly', label: 'Weekly Window', remaining: claudeWeekly, resetTime: new Date(Date.now() + 86_400_000).toISOString() },
      },
      security: { transport: 'local' },
    }
    : {
      id: 'primary',
      provider: 'antigravity',
      name: 'Gemini (AI Pro)',
      ok: false,
      error: error ?? '通过本地代理查询额度超时',
      security: { transport: 'local' },
    }
  return {
    ok: true,
    anyQuotaOk: accountOk,
    accounts: [account],
    gemini: account.gemini ?? null,
    claude: account.claude ?? null,
  }
}

/** Minimal synchronous React hook harness sufficient for testing functional components. */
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
    useRef(initial) {
      const { idx, slots } = nextSlot(() => ({ current: initial }))
      return slots[idx]
    },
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
      const { idx, slots } = nextSlot(() => ({ deps: undefined, cleanup: undefined, mounted: false }))
      const prev = slots[idx]
      const changed = !prev.mounted || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        current.pendingEffects.push(() => {
          if (typeof prev.cleanup === 'function') prev.cleanup()
          prev.cleanup = fn()
          prev.deps = deps
          prev.mounted = true
        })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, bump] = React.useReducer((x) => x + 1, 0)
      React.useEffect(() => subscribe(bump), [subscribe])
      return getSnapshot()
    },
  }

  function expand(node) {
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const saved = current
      current = { slots: [], cursor: 0, pendingEffects: [], rerender() {}, unmounted: false }
      try {
        return expand(node.type(node.props))
      } finally {
        current = saved
      }
    }
    return { ...node, children: (node.children ?? []).map(expand) }
  }

  function mount(Component, initialProps) {
    const inst = { slots: [], cursor: 0, props: initialProps, pendingEffects: [], tree: null, unmounted: false }
    inst.rerender = () => {
      if (inst.unmounted) return
      current = inst
      inst.cursor = 0
      inst.pendingEffects = []
      const raw = Component(inst.props)
      inst.tree = expand(raw)
      const effects = inst.pendingEffects
      inst.pendingEffects = []
      current = null
      for (const eff of effects) eff()
    }
    inst.setProps = (nextProps) => { inst.props = nextProps; inst.rerender() }
    inst.unmount = () => {
      inst.unmounted = true
      for (const slot of inst.slots) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
      }
    }
    inst.rerender()
    return inst
  }

  return { React, mount }
}

function collectText(node) {
  if (node == null) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return (node.children ?? []).map(collectText).join('')
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return null
}

function loadClientPlugin({ cachedSnapshot = null, fetchImpl }) {
  const harness = createReactHarness()
  const storage = new Map()
  if (cachedSnapshot) storage.set('dsh.agy.subscription.snapshot.v2', JSON.stringify(cachedSnapshot))
  const styles = new Map()
  const timers = new Set()

  let registeredBadge = null
  let registeredPanel = null

  const sandbox = {
    console,
    Date,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Error,
    RegExp,
    fetch: fetchImpl,
    document: {
      visibilityState: 'visible',
      head: {
        appendChild(el) { if (el?.id) styles.set(el.id, el) },
      },
      getElementById(id) { return styles.get(id) ?? null },
      createElement(tag) { return { tagName: tag.toUpperCase(), id: '', textContent: '' } },
    },
    window: {
      localStorage: {
        getItem(k) { return storage.has(k) ? storage.get(k) : null },
        setItem(k, v) { storage.set(k, String(v)) },
      },
      setInterval(fn, ms) { const id = setInterval(fn, ms); id.unref?.(); timers.add(id); return id },
      clearInterval(id) { clearInterval(id); timers.delete(id) },
      setTimeout(fn, ms) { const id = setTimeout(fn, ms); id.unref?.(); timers.add(id); return id },
      clearTimeout(id) { clearTimeout(id); timers.delete(id) },
      __ModuleLoader__: {
        load(def) {
          const plugin = def.factory((mod) => {
            if (mod === 'react') return harness.React
            throw new Error(`unexpected require: ${mod}`)
          })
          const ctx = {
            get(name) {
              if (name === 'modelDirectories') return { directoryFor: () => ({ store: {} }) }
              return undefined
            },
            slots: {
              inject(_slot, fn) { fn() },
              register(meta, Component) {
                if (meta.id === 'agy-subscription-quota') registeredBadge = Component
                if (meta.id === 'agy-subscription') registeredPanel = Component
              },
            },
          }
          plugin.apply(ctx)
        },
      },
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: CLIENT_JS_PATH })

  return {
    harness,
    Badge: registeredBadge,
    Panel: registeredPanel,
    styles,
    storage,
    cleanup() { for (const id of timers) { clearInterval(id); clearTimeout(id) } },
  }
}

function makeDirectory(initialCurrent) {
  let current = initialCurrent
  const subs = new Set()
  return {
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn) },
    getSnapshot() { return { current } },
    setCurrent(next) { current = next; for (const fn of [...subs]) fn() },
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// -------------------------------- Suite 1: Render, click-to-refresh, dedupe, focus, success & error recovery
{
  const calls = []
  let nextHandler = async () => ({ ok: true, status: 200, json: async () => makeQuotaPayload({ five: 0.34, weekly: 0.04 }) })
  const env = loadClientPlugin({
    cachedSnapshot: { data: makeQuotaPayload({ five: 0.34, weekly: 0.04 }), at: Date.now() },
    fetchImpl: async (url, init) => {
      if (url === '/api/agy-doctor/status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, runtime: { mode: 'local' } }) }
      }
      const body = JSON.parse(init?.body || '{}')
      calls.push({ url, body })
      return nextHandler(url, body)
    },
  })

  const dir = makeDirectory({ provider: 'antigravity', model: 'gemini-4-neon' })
  const badge = env.harness.mount(env.Badge, { directory: dir })

  const btn0 = badge.tree
  const txt0 = collectText(btn0)
  record(
    'renders clickable <button type="button"> with initial quota & click hint tooltip',
    btn0?.type === 'button' && btn0.props.type === 'button' && txt0 === '五小时额度 34% · 周额度 4%' && btn0.props.title.includes('五小时额度：剩余 34%') && btn0.props.title.includes('周额度：剩余 4%') && !/Five Hour|Weekly|5h Window/i.test(btn0.props.title) && btn0.props.title.includes('单击刷新额度'),
    `tag=${btn0?.type} text=${JSON.stringify(txt0)}`,
  )

  record(
    'injects badge hover/spin CSS stylesheet once into document.head',
    env.styles.has('dsh-agy-quota-badge-style') && env.styles.get('dsh-agy-quota-badge-style').textContent.includes('@keyframes dsh-agy-spin'),
    `styles=${[...env.styles.keys()].join(',')}`,
  )

  // Focus preservation on mousedown
  let prevented = false
  btn0.props.onMouseDown({ preventDefault() { prevented = true } })
  record('onMouseDown calls preventDefault so chat input keeps focus', prevented)

  // Click to force refresh: verify busy/spinning state & single-flight dedupe
  const gate = deferred()
  nextHandler = async () => gate.promise
  let stopped = false
  const clickPromise = badge.tree.props.onClick({ stopPropagation() { stopped = true } })
  // Attempt rapid second click while refresh is in-flight
  const secondClickPromise = badge.tree.props.onClick({ stopPropagation() {} })

  const busyBtn = badge.tree
  const spinningIcon = findNode(busyBtn, (n) => n.type === 'svg' && n.props.className === 'dsh-agy-spin')
  record(
    'clicking badge sends POST with force:true, sets busy spinner, and dedupes rapid repeat clicks',
    stopped && calls.length === 1 && calls[0].url === '/api/agy-subscription/status' && calls[0].body.force === true && busyBtn.props['data-busy'] === 'true' && busyBtn.props.disabled === true && spinningIcon !== null && busyBtn.props.title.includes('正在刷新额度'),
    `calls=${calls.length} busy=${busyBtn.props['data-busy']} spin=${Boolean(spinningIcon)}`,
  )

  // Panel shares manualRefreshing while badge refresh is in-flight
  const panel = env.harness.mount(env.Panel, {})
  const panelRefreshBtn = findNode(panel.tree, (n) => n.type === 'button' && collectText(n) === '刷新中…')
  record(
    'Settings Panel reflects shared manualRefreshing state during badge click',
    panelRefreshBtn !== null && panelRefreshBtn.props.disabled === true,
    panelRefreshBtn ? `text=${collectText(panelRefreshBtn)} disabled=${panelRefreshBtn.props.disabled}` : 'not found',
  )

  // Resolve with updated quota numbers
  gate.resolve({ ok: true, status: 200, json: async () => makeQuotaPayload({ five: 0.29, weekly: 0.04 }) })
  await Promise.all([clickPromise, secondClickPromise])

  const afterOkBtn = badge.tree
  const checkSvg = findNode(afterOkBtn, (n) => n.type === 'svg' && n.props.stroke === '#3fb950')
  record(
    'updates quota numbers and shows green checkmark confirmation after refresh succeeds',
    collectText(afterOkBtn) === '五小时额度 29% · 周额度 4%' && afterOkBtn.props['data-status'] === 'ok' && afterOkBtn.props.disabled === false && checkSvg !== null && afterOkBtn.props.title.includes('已刷新'),
    `text=${collectText(afterOkBtn)} status=${afterOkBtn.props['data-status']}`,
  )

  // Switch model to Claude under same provider
  dir.setCurrent({ provider: 'antigravity', model: 'claude-opus-5-5' })
  record(
    'switches displayed quota bucket to Claude when selecting a Claude model',
    collectText(badge.tree) === '五小时额度 82% · 周额度 65%',
    collectText(badge.tree),
  )

  // Switch back to Gemini and simulate a failed manual refresh (account ok=false)
  dir.setCurrent({ provider: 'antigravity', model: 'gemini-4-neon' })
  nextHandler = async () => ({ ok: true, status: 200, json: async () => makeQuotaPayload({ accountOk: false, error: '代理连接超时' }) })
  await badge.tree.props.onClick({ stopPropagation() {} })
  const errBtn = badge.tree
  const warnSvg = findNode(errBtn, (n) => n.type === 'svg' && n.props.stroke === '#d29922')
  record(
    'failed refresh keeps last known numbers visible with amber warning & retry tooltip instead of vanishing',
    errBtn !== null && collectText(errBtn) === '五小时额度 29% · 周额度 4%' && errBtn.props['data-status'] === 'error' && warnSvg !== null && errBtn.props.title.includes('代理连接超时') && errBtn.props.title.includes('单击重试'),
    `text=${collectText(errBtn)} status=${errBtn?.props?.['data-status']}`,
  )

  // Retry click recovers cleanly
  nextHandler = async () => ({ ok: true, status: 200, json: async () => makeQuotaPayload({ five: 0.27, weekly: 0.03 }) })
  await badge.tree.props.onClick({ stopPropagation() {} })
  record(
    'clicking badge again after error retries with force:true and recovers',
    collectText(badge.tree) === '五小时额度 27% · 周额度 3%' && badge.tree.props['data-status'] === 'ok',
    `text=${collectText(badge.tree)} status=${badge.tree?.props?.['data-status']}`,
  )

  // Switch to non-Antigravity provider -> must return null
  dir.setCurrent({ provider: 'deepseek', model: 'deepseek-chat' })
  record('hides badge completely when active provider is not Antigravity', badge.tree === null, `tree=${badge.tree}`)

  badge.unmount()
  panel.unmount()
  env.cleanup()
}

// -------------------------------- Suite 2: Cold start failure on Antigravity shows clickable retry badge
{
  let phase = 1
  const env = loadClientPlugin({
    cachedSnapshot: null,
    fetchImpl: async () => {
      if (phase === 1) {
        return { ok: true, status: 200, json: async () => makeQuotaPayload({ accountOk: false, error: 'agy 登录态已失效' }) }
      }
      return { ok: true, status: 200, json: async () => makeQuotaPayload({ five: 0.91, weekly: 0.88 }) }
    },
  })
  const dir = makeDirectory({ provider: 'antigravity', model: 'gemini-4-neon' })
  const badge = env.harness.mount(env.Badge, { directory: dir })
  // Wait for initial ensureFresh() microtasks to settle
  await new Promise((r) => setTimeout(r, 20))
  record(
    'cold-start failure on Antigravity renders clickable error retry badge',
    badge.tree !== null && collectText(badge.tree) === '额度异常' && badge.tree.props['data-status'] === 'error' && badge.tree.props.title.includes('agy 登录态已失效'),
    `text=${collectText(badge.tree)}`,
  )

  phase = 2
  await badge.tree.props.onClick({ stopPropagation() {} })
  record(
    'clicking cold-start error badge fetches fresh quota and switches to normal display',
    collectText(badge.tree) === '五小时额度 91% · 周额度 88%' && badge.tree.props['data-status'] === 'ok',
    `text=${collectText(badge.tree)}`,
  )

  badge.unmount()
  env.cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
