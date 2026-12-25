window.__ModuleLoader__.load({
  id: 'dsh-acp-yulia',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const CACHE_KEY = 'dsh.agy.subscription.snapshot.v2'
    const FRESH_MS = 60_000
    const POLL_MS = 300_000
    const MINUTE_TICK_MS = 60_000
    const STALE_RESYNC_MS = 1_500
    const MAX_STALE_RESYNC_PER_STAMP = 2

    /* ---------------- semantic theme tokens ---------------- */
    const COLOR_OK = 'var(--dsh-color-success, var(--dsh-success, #3fb950))'
    const COLOR_WARN = 'var(--dsh-color-warning, var(--dsh-warning, #d29922))'
    const COLOR_ERR = 'var(--dsh-color-danger, var(--dsh-error, #f85149))'
    const COLOR_INFO = 'var(--dsh-color-info, var(--dsh-accent, #58a6ff))'
    const COLOR_MUTED = 'var(--dsh-text-muted, #8b8b8b)'

    /* ---------------- shared subscription store ---------------- */
    function accountsOf(data) {
      if (!data) return []
      if (Array.isArray(data.accounts)) return data.accounts
      if (data.gemini || data.claude) {
        return [{
          provider: 'antigravity',
          ok: Boolean(data.ok),
          error: data.error,
          gemini: data.gemini ?? null,
          claude: data.claude ?? null,
        }]
      }
      return []
    }

    function hasValidQuota(data) {
      if (!data?.ok) return false
      if (typeof data.anyQuotaOk === 'boolean') return data.anyQuotaOk
      return accountsOf(data).some((account) => account?.ok && (account.gemini || account.claude))
    }

    function readCache() {
      try {
        const raw = window.localStorage.getItem(CACHE_KEY)
        if (!raw) return null
        const parsed = JSON.parse(raw)
        return parsed && parsed.data ? parsed : null
      } catch {
        return null
      }
    }

    let snapshot = readCache()
    let lastGoodSnapshot = hasValidQuota(snapshot?.data) ? snapshot : null
    let lastError = null
    let everAttempted = snapshot !== null
    let inFlight = null
    let inFlightForce = false
    let requestSeq = 0
    let pollTimer = null
    let staleSyncTimer = null
    let staleSyncStamp = 0
    let staleSyncCount = 0
    let visibilityBound = false
    const listeners = new Set()

    /* Shared module-level minute ticker for countdown & relative time labels */
    let minuteTimer = null
    const minuteListeners = new Set()
    function subscribeMinuteTick(listener) {
      minuteListeners.add(listener)
      if (minuteListeners.size === 1 && !minuteTimer) {
        minuteTimer = window.setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          for (const fn of [...minuteListeners]) {
            try { fn() } catch {}
          }
        }, MINUTE_TICK_MS)
      }
      return () => {
        minuteListeners.delete(listener)
        if (minuteListeners.size === 0 && minuteTimer) {
          window.clearInterval(minuteTimer)
          minuteTimer = null
        }
      }
    }

    function useMinuteTick() {
      const [, tick] = React.useReducer((x) => x + 1, 0)
      React.useEffect(() => subscribeMinuteTick(tick), [])
    }

    function notify() {
      for (const listener of [...listeners]) {
        try { listener() } catch {}
      }
    }

    function clearStaleSync() {
      if (staleSyncTimer) {
        window.clearTimeout(staleSyncTimer)
        staleSyncTimer = null
      }
    }

    function scheduleStaleResync(stamp) {
      if (listeners.size === 0) return
      if (stamp === staleSyncStamp) {
        if (staleSyncCount >= MAX_STALE_RESYNC_PER_STAMP) return
        staleSyncCount += 1
      } else {
        staleSyncStamp = stamp
        staleSyncCount = 1
      }
      clearStaleSync()
      staleSyncTimer = window.setTimeout(() => {
        staleSyncTimer = null
        if (listeners.size === 0) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void refresh({ force: false })
      }, STALE_RESYNC_MS)
    }

    function onVisibilityChange() {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        ensureFresh()
      }
    }

    function startPolling() {
      if (!pollTimer) {
        pollTimer = window.setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') ensureFresh()
        }, POLL_MS)
      }
      if (!visibilityBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange)
        visibilityBound = true
      }
    }

    function stopPolling() {
      if (pollTimer) {
        window.clearInterval(pollTimer)
        pollTimer = null
      }
      clearStaleSync()
      if (visibilityBound && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
        visibilityBound = false
      }
    }

    function publish(next) {
      snapshot = next
      if (hasValidQuota(next?.data)) {
        lastGoodSnapshot = next
        try { window.localStorage.setItem(CACHE_KEY, JSON.stringify(next)) } catch {}
      }
      notify()
    }

    function subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) startPolling()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stopPolling()
      }
    }

    async function refresh({ force = false } = {}) {
      if (inFlight && (!force || inFlightForce)) return inFlight
      clearStaleSync()
      const seq = ++requestSeq
      const task = (async () => {
        try {
          const response = await fetch('/api/agy-subscription/status', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(force ? { force: true } : {}),
          })
          const data = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
          if (seq !== requestSeq) return { ok: Boolean(response.ok && data?.ok), data, stale: true }
          const ok = Boolean(response.ok && data?.ok)
          const err = ok ? null : formatClientApiError(data?.error ?? `HTTP ${response.status}`, 'quota')
          lastError = err
          const fetchedAt = typeof data?.fetchedAt === 'number' && Number.isFinite(data.fetchedAt) ? data.fetchedAt : Date.now()
          if (ok || !lastGoodSnapshot) {
            publish({ data, at: fetchedAt })
          } else {
            // Preserve last good snapshot when server returns a transient HTTP/gateway failure
            notify()
          }
          if (!force && ok && data?.stale === true) {
            scheduleStaleResync(fetchedAt)
          } else if (ok && data?.stale !== true) {
            staleSyncStamp = 0
            staleSyncCount = 0
          }
          return { ok, data, error: err }
        } catch (error) {
          const err = formatClientApiError(error instanceof Error ? error.message : String(error), 'quota')
          if (seq === requestSeq) {
            lastError = err
            notify()
          }
          return { ok: false, data: null, error: err }
        } finally {
          if (inFlight === task) {
            inFlight = null
            inFlightForce = false
            notify()
          }
        }
      })()
      everAttempted = true
      inFlight = task
      inFlightForce = Boolean(force)
      notify()
      return task
    }

    function ensureFresh() {
      if (snapshot === null || Date.now() - snapshot.at > FRESH_MS) void refresh()
    }

    function useSubscription() {
      const [, bump] = React.useReducer((x) => x + 1, 0)
      React.useEffect(() => {
        const off = subscribe(bump)
        ensureFresh()
        return off
      }, [])
      return {
        state: snapshot,
        lastGood: lastGoodSnapshot,
        error: lastError,
        attempted: everAttempted,
        refreshing: inFlight !== null,
        manualRefreshing: inFlight !== null && inFlightForce,
      }
    }

    /* ---------------- doctor & clash API helper ---------------- */
    async function doctorPost(apiPath, payload = {}, subject = 'doctor') {
      try {
        const response = await fetch(apiPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
        if (!response.ok && data?.ok !== false) {
          return { ok: false, error: formatClientApiError(data?.error ?? `HTTP ${response.status}`, subject) }
        }
        if (data && data.ok === false && data.error) {
          return { ...data, error: formatClientApiError(data.error, subject) }
        }
        return data ?? { ok: false, error: formatClientApiError('空响应', subject) }
      } catch (error) {
        return {
          ok: false,
          error: formatClientApiError(error instanceof Error ? error.message : String(error), subject),
        }
      }
    }

    /* ---------------- formatting & Chinese localization ---------------- */
    function percent(value) {
      return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%` : '—'
    }

    function formatWindowLabel(bucket) {
      const kind = String(bucket?.window ?? '').trim().toLowerCase()
      const raw = String(bucket?.label ?? bucket?.name ?? '').trim()
      if (kind === '5h' || /five\s*hour|5\s*h/i.test(raw)) return '五小时额度'
      if (kind === 'weekly' || /week/i.test(raw)) return '周额度'
      if (raw && !/[a-zA-Z]{3,}/.test(raw)) return raw
      return '订阅额度'
    }

    function formatGroupName(rawName) {
      const raw = String(rawName ?? '').trim()
      if (!raw) return '默认模型额度'
      if (/claude/i.test(raw) && /gpt/i.test(raw)) return 'Claude 与 GPT 模型'
      if (/claude/i.test(raw)) return 'Claude 模型'
      if (/gemini/i.test(raw)) return 'Gemini 模型'
      if (/^quota$/i.test(raw)) return '订阅额度'
      return raw
    }

    function formatClientApiError(rawError, subject = 'quota') {
      const text = String(rawError ?? '').trim()
      const labels = {
        quota: {
          noun: '订阅额度',
          timeout: '查询额度超时（原因：代理节点延迟过高或断流；修复：单击重试或在「代理与节点优先级」测速切换节点）',
          network: '额度接口连接失败（原因：本地服务或代理暂不可达；修复：确认代理模式正常后重试或点击「诊断并修复」）',
          httpPrefix: '额度接口返回异常',
          fallback: '读取订阅额度失败（原因：上游返回异常；修复：单击重试或在设置页点击「诊断并修复」）',
        },
        models: {
          noun: '模型列表',
          timeout: '拉取模型列表超时（原因：代理节点延迟过高或上游响应缓慢；修复：请稍后重试或在「代理与节点优先级」测速换节点）',
          network: '模型列表接口连接失败（原因：本地服务或代理暂不可达；修复：确认代理正常后重试或点击「诊断并修复」）',
          httpPrefix: '模型接口返回异常',
          fallback: '拉取模型列表失败（原因：上游返回异常；修复：请稍后重试或点击「立即诊断」）',
        },
        doctor: {
          noun: '诊断与代理服务',
          timeout: '诊断或代理请求超时（原因：本地检测耗时过长或连接中断；修复：请稍后重试）',
          network: '诊断服务连接失败（原因：DSH 本地插件接口暂不可达；修复：稍后重试或刷新页面）',
          httpPrefix: '诊断接口返回异常',
          fallback: '诊断或代理操作失败（原因：接口返回异常；修复：请重试或刷新页面）',
        },
      }
      const copy = labels[subject] ?? labels.quota
      if (!text) return copy.fallback
      if (/[\u4e00-\u9fff]{3,}/.test(text) && !/^HTTP\s*\d+/i.test(text) && !/^bridge\s/i.test(text) && !/^empty ACP/i.test(text)) {
        return text
      }
      if (/\b407\b|proxy[\s_-]?auth|SOCKS5 代理.*认证|HTTP 代理而非 SOCKS5|SOCKS5 代理而非 HTTP/i.test(text)) {
        return '代理认证或协议配置异常（原因：自定义代理用户名密码错误或 HTTP/SOCKS5 前缀写反；修复：在「代理与节点优先级」检查并测试自定义代理）'
      }
      if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login|\b401\b/i.test(text)) {
        return 'agy 登录状态已失效（原因：Google 授权已过期；修复：在终端运行 agy login 重新登录后重试）'
      }
      if (/ENOENT|binary_missing/i.test(text)) {
        return '未找到本机 agy 程序（原因：未安装或不在 PATH 中；修复：安装 Antigravity CLI 或在配置中指定 agyBinary）'
      }
      if (/empty ACP \/usage output/i.test(text)) {
        return '读取额度返回空结果（原因：底层通道尚未返回额度数据；修复：请稍后重试或点击「立即诊断」）'
      }
      if (/timed? ?out|timeout|deadline|aborted/i.test(text)) {
        return copy.timeout
      }
      if (/failed to fetch|networkerror|econnrefused|econnreset|eof|proxy|socks|tls|ssl|eproto|certificate|socket|broken pipe|stream closed|stream terminated|HTTP\s*50[234]/i.test(text)) {
        return copy.network
      }
      const httpMatch = /^HTTP\s*(\d{3})/i.exec(text)
      if (httpMatch) {
        return `${copy.httpPrefix}（状态码 ${httpMatch[1]}；修复：请重试或点击「诊断并修复」）`
      }
      return copy.fallback
    }

    function formatClientQuotaError(rawError) {
      return formatClientApiError(rawError, 'quota')
    }

    function validateCustomProxyUrl(raw) {
      const clean = String(raw ?? '').trim()
      if (!clean) {
        return { ok: false, error: '请先填写代理地址（例如 http://127.0.0.1:7897、https://proxy.example:443 或 socks5://127.0.0.1:10808）' }
      }
      if (/\s/.test(clean)) {
        return { ok: false, error: '代理地址不能包含空格，请检查后重试' }
      }
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(clean)
      if (schemeMatch) {
        const proto = schemeMatch[1].toLowerCase()
        if (proto !== 'http' && proto !== 'https' && proto !== 'socks5' && proto !== 'socks5h') {
          return { ok: false, error: `不支持的代理协议「${proto}」，仅支持 http / https / socks5` }
        }
      } else if (!/:\d{1,5}(?:\/|$)/.test(clean)) {
        return { ok: false, error: '代理地址格式无效，请使用 http://、https:// 或 socks5:// 格式（例如 http://127.0.0.1:7897）' }
      }
      const normalized = schemeMatch ? clean : `http://${clean}`
      if (typeof URL === 'function') {
        try {
          const parsed = new URL(normalized)
          const host = parsed.hostname.replace(/^\[|\]$/g, '')
          const defaultPort = parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : 1080
          const port = Number(parsed.port || defaultPort)
          if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
            return { ok: false, error: '代理主机或端口无效（端口需在 1–65535 之间）' }
          }
          return { ok: true, clean }
        } catch {
          return { ok: false, error: '代理地址格式无效，请检查主机与端口号' }
        }
      }
      // Pure regex fallback for minimal runtimes without global URL
      const m = /^(?:https?|socks5h?):\/\/(?:[^/@]+@)?(\[[^\]]+\]|[^/:]+)(?::(\d+))?(?:\/.*)?$/i.exec(normalized)
      if (!m) return { ok: false, error: '代理地址格式无效，请检查主机与端口号' }
      const portNum = m[2] ? Number(m[2]) : 80
      if (!m[1] || !Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) {
        return { ok: false, error: '代理端口无效（需在 1–65535 之间）' }
      }
      return { ok: true, clean }
    }

    function rewriteProxyScheme(rawUrl, targetProtocol) {
      const clean = String(rawUrl ?? '').trim()
      const proto = String(targetProtocol ?? '').trim().toLowerCase()
      if (!clean || !proto) return clean
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(clean)) {
        return clean.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, `${proto}://`)
      }
      return `${proto}://${clean}`
    }

    function remainingText(iso) {
      if (!iso) return '重置时间未知'
      const diff = Date.parse(iso) - Date.now()
      if (!Number.isFinite(diff)) return iso
      if (diff < 60_000) return '即将重置'
      const minutes = Math.round(diff / 60_000)
      if (minutes < 1) return '即将重置'
      const hours = Math.floor(minutes / 60)
      const days = Math.floor(hours / 24)
      if (days >= 1) {
        const remHours = hours % 24
        return remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`
      }
      if (hours >= 1) {
        const remMins = minutes % 60
        return remMins > 0 ? `${hours} 小时 ${remMins} 分后重置` : `${hours} 小时后重置`
      }
      return `${minutes} 分后重置`
    }

    function ago(stamp) {
      if (!stamp) return '尚未更新'
      const seconds = Math.max(0, Math.round((Date.now() - stamp) / 1000))
      if (seconds < 60) return '刚刚更新'
      if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前更新`
      return `${Math.floor(seconds / 3600)} 小时前更新`
    }

    function shortTime(iso) {
      if (!iso) return ''
      try {
        const d = new Date(iso)
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return ''
      }
    }

    function accent(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return COLOR_MUTED
      if (value > 0.5) return COLOR_OK
      if (value > 0.2) return COLOR_WARN
      return COLOR_ERR
    }

    function statusColor(status) {
      if (status === 'ok') return COLOR_OK
      if (status === 'warn') return COLOR_WARN
      if (status === 'error') return COLOR_ERR
      return COLOR_MUTED
    }

    function delayColor(ms, ok) {
      if (ok === false) return COLOR_ERR
      if (typeof ms !== 'number' || ms <= 0) return 'rgba(128,128,128,0.65)'
      if (ms < 220) return COLOR_OK
      if (ms < 600) return COLOR_WARN
      return COLOR_ERR
    }

    function mergeOrderedNodes(rawNodes, savedPriority) {
      const names = (rawNodes ?? []).map((n) => n.name)
      const available = new Set(names)
      const result = []
      const seen = new Set()
      for (const name of savedPriority ?? []) {
        if (!available.has(name) || seen.has(name)) continue
        seen.add(name)
        result.push(name)
      }
      for (const name of names) {
        if (seen.has(name)) continue
        seen.add(name)
        result.push(name)
      }
      return result
    }

    /* ---------------- UI primitives ---------------- */
    const card = {
      borderRadius: '10px',
      border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))',
      background: 'var(--dsh-surface-subtle, rgba(128,128,128,0.06))',
      padding: '12px 14px',
    }

    const btnStyle = (disabled = false) => ({
      fontSize: '12px',
      padding: '4px 10px',
      borderRadius: '7px',
      border: '1px solid var(--dsh-border-default, rgba(128,128,128,0.3))',
      background: 'transparent',
      color: 'inherit',
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.45 : 0.92,
      whiteSpace: 'nowrap',
    })

    const miniBtnStyle = (disabled = false) => ({
      fontSize: '11px',
      padding: '2px 7px',
      borderRadius: '5px',
      border: '1px solid var(--dsh-border-default, rgba(128,128,128,0.26))',
      background: 'transparent',
      color: 'inherit',
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.34 : 0.88,
      lineHeight: 1.4,
      whiteSpace: 'nowrap',
    })

    function NoticeBox({ notice, action, style }) {
      if (!notice) return null
      const obj = typeof notice === 'string' ? { kind: 'info', text: notice } : notice
      if (!obj?.text) return null
      const palette = {
        ok: { border: 'rgba(63,185,80,0.45)', bg: 'rgba(63,185,80,0.09)', color: COLOR_OK },
        warn: { border: 'rgba(210,153,34,0.45)', bg: 'rgba(210,153,34,0.09)', color: COLOR_WARN },
        error: { border: 'rgba(248,81,73,0.45)', bg: 'rgba(248,81,73,0.09)', color: COLOR_ERR },
        info: { border: 'rgba(88,166,255,0.38)', bg: 'rgba(88,166,255,0.08)', color: 'inherit' },
      }[obj.kind] ?? { border: 'rgba(128,128,128,0.3)', bg: 'rgba(128,128,128,0.07)', color: 'inherit' }
      return h('div', {
        'data-notice-kind': obj.kind || 'info',
        style: {
          fontSize: '11px',
          padding: '6px 9px',
          borderRadius: '6px',
          border: `1px solid ${palette.border}`,
          background: palette.bg,
          color: palette.color,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
          lineHeight: 1.45,
          ...(style || {}),
        },
      },
        h('span', { style: { minWidth: 0, flex: '1 1 auto', overflowWrap: 'anywhere' } }, obj.text),
        action ?? null)
    }

    function SaveStatusBadge({ saveState, saveError }) {
      if (saveState === 'idle') return null
      return h('span', { 'data-save-state': saveState, style: { fontSize: '11px', whiteSpace: 'nowrap' } },
        saveState === 'saving' && h('span', { style: { opacity: 0.65 } }, '保存中…'),
        saveState === 'saved' && h('span', { style: { color: COLOR_OK } }, '已保存'),
        saveState === 'error' && h('span', { style: { color: COLOR_ERR }, title: saveError || undefined }, saveError || '保存失败'))
    }

    function StatusDot({ color, size = 8 }) {
      return h('span', {
        style: {
          display: 'inline-block',
          width: `${size}px`,
          height: `${size}px`,
          borderRadius: '999px',
          background: color,
          flexShrink: 0,
        },
      })
    }

    function Meter({ fraction }) {
      const width = typeof fraction === 'number' && Number.isFinite(fraction) ? `${Math.max(0, Math.min(100, fraction * 100))}%` : '0%'
      return h('div', {
        style: {
          height: '6px', borderRadius: '999px',
          background: 'rgba(128,128,128,0.18)', overflow: 'hidden',
        },
      }, h('div', {
        style: {
          width, height: '100%', borderRadius: '999px',
          background: accent(fraction), transition: 'width 240ms ease',
        },
      }))
    }

    function WindowCard({ title, bucket }) {
      if (!bucket) return null
      return h('div', { style: card },
        h('div', { style: { fontSize: '12px', opacity: 0.68, marginBottom: '4px' } }, title),
        h('div', {
          style: {
            fontSize: '26px', fontWeight: 600, letterSpacing: '-0.02em',
            fontVariantNumeric: 'tabular-nums', marginBottom: '8px',
            color: accent(bucket.remaining),
          },
        }, percent(bucket.remaining)),
        h(Meter, { fraction: bucket.remaining }),
        h('div', { style: { fontSize: '11px', opacity: 0.6, marginTop: '7px' } }, remainingText(bucket.resetTime)),
      )
    }

    function Line({ label, children, mono }) {
      return h('div', {
        style: {
          display: 'grid', gridTemplateColumns: '88px 1fr', gap: '12px',
          padding: '4px 0', alignItems: 'baseline', fontSize: '12px',
        },
      },
        h('span', { style: { opacity: 0.6, flexShrink: 0 } }, label),
        h('span', {
          style: {
            minWidth: 0,
            overflowWrap: 'anywhere',
            ...(mono ? { fontVariantNumeric: 'tabular-nums' } : {}),
          },
        }, children))
    }

    function SectionTitle({ children, action, marginTop = '16px' }) {
      return h('div', {
        style: {
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          gap: '10px', flexWrap: 'wrap', margin: `${marginTop} 0 8px`,
        },
      },
        h('h3', { style: { margin: 0, fontSize: '13px', fontWeight: 600, letterSpacing: '0.02em', opacity: 0.88 } }, children),
        action ?? null)
    }

    function CollapsibleSection({ id, title, summary, summaryColor, action, defaultOpen = false, controlledOpen, onToggle, children }) {
      const [localOpen, setLocalOpen] = React.useState(defaultOpen)
      const open = typeof controlledOpen === 'boolean' ? controlledOpen : localOpen
      const toggle = () => {
        if (typeof onToggle === 'function') onToggle(!open)
        else setLocalOpen((prev) => !prev)
      }

      return h('div', {
        'data-collapsible': id,
        'data-open': open ? 'true' : 'false',
        style: {
          borderRadius: '10px',
          border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))',
          background: 'var(--dsh-surface-subtle, rgba(128,128,128,0.05))',
          overflow: 'hidden',
        },
      },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            gap: '8px', padding: '4px 10px 4px 4px',
          },
        },
          h('button', {
            type: 'button',
            className: 'dsh-agy-collapse-btn',
            'aria-expanded': open ? 'true' : 'false',
            onClick: toggle,
            style: {
              flex: 1, minWidth: 0,
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              gap: '10px', padding: '7px 8px', border: 'none', borderRadius: '7px',
              background: 'transparent', color: 'inherit', cursor: 'pointer', textAlign: 'left',
            },
          },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '13px', fontWeight: 600, flexShrink: 0 } },
              h('span', { style: { fontSize: '11px', opacity: 0.65, width: '10px', display: 'inline-block' } }, open ? '▾' : '▸'),
              h('span', null, title)),
            summary && h('span', {
              title: typeof summary === 'string' ? summary : undefined,
              style: {
                fontSize: '11px', opacity: summaryColor ? 0.95 : 0.62,
                color: summaryColor || 'inherit',
                minWidth: 0,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              },
            }, summary)),
          action && h('div', {
            style: { display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 },
            onClick: (e) => { e.stopPropagation() },
          }, action)),
        open && h('div', {
          style: {
            borderTop: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.14))',
            padding: '12px 14px',
          },
        }, children))
    }

    /* ---------------- Doctor & Clash controller hook ---------------- */
    function useDoctorController(doctorState, onReloadDoctor, onRefreshQuota) {
      const [doctorEnabled, setDoctorEnabled] = React.useState(true)
      const [clashEnabled, setClashEnabled] = React.useState(true)
      const [stallTimeoutSec, setStallTimeoutSec] = React.useState(45)
      const [selectedGroup, setSelectedGroup] = React.useState('PROXY')
      const [nodeOrder, setNodeOrder] = React.useState([])
      const [disabledSet, setDisabledSet] = React.useState(() => new Set(['DIRECT', 'REJECT']))
      const [saveState, setSaveState] = React.useState('idle')
      const [saveError, setSaveError] = React.useState('')
      const [dragIndex, setDragIndex] = React.useState(null)
      const [dragOverIndex, setDragOverIndex] = React.useState(null)
      const [testingNodes, setTestingNodes] = React.useState(false)
      const [reloadingNodes, setReloadingNodes] = React.useState(false)
      const [delayMap, setDelayMap] = React.useState({})
      const [nodeSearch, setNodeSearch] = React.useState('')
      const [switchingNode, setSwitchingNode] = React.useState('')
      const [runningAction, setRunningAction] = React.useState('')
      const [liveReport, setLiveReport] = React.useState(null)
      const [detailsOpen, setDetailsOpen] = React.useState(false)
      const [copiedCmd, setCopiedCmd] = React.useState(false)
      const [copyFeedback, setCopyFeedback] = React.useState(null)
      const [doctorNotice, setDoctorNotice] = React.useState(null)
      const [clashNotice, setClashNotice] = React.useState(null)
      const [proxyMode, setProxyMode] = React.useState('auto')
      const [customProxyUrl, setCustomProxyUrl] = React.useState('')
      const [customUrlDirty, setCustomUrlDirty] = React.useState(false)
      const [proxyBusy, setProxyBusy] = React.useState(false)
      const [proxyNotice, setProxyNotice] = React.useState(null)
      const [proxyTestBusy, setProxyTestBusy] = React.useState(false)
      const [proxyTestResult, setProxyTestResult] = React.useState(null)
      const [syncBusy, setSyncBusy] = React.useState(false)

      const mountedRef = React.useRef(true)
      const saveTimerRef = React.useRef(null)
      const copyTimerRef = React.useRef(null)
      const saveChainRef = React.useRef(Promise.resolve())
      const saveSeqRef = React.useRef(0)
      const customUrlDirtyRef = React.useRef(false)
      const proxyModeDirtyRef = React.useRef(false)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (saveTimerRef.current) {
            window.clearTimeout(saveTimerRef.current)
            saveTimerRef.current = null
          }
          if (copyTimerRef.current) {
            window.clearTimeout(copyTimerRef.current)
            copyTimerRef.current = null
          }
        }
      }, [])

      const dsConfig = doctorState?.config
      const dsClash = doctorState?.clash
      const dsProxyConfig = doctorState?.proxyConfig
      const dsProxySettings = doctorState?.proxySettings
      const dsLastReport = doctorState?.lastReport

      React.useEffect(() => {
        if (!dsConfig && !dsClash && !dsProxyConfig && !dsProxySettings && !dsLastReport) return
        const cfg = dsConfig ?? {}
        const clashCfg = cfg.clash ?? {}
        const clashData = dsClash ?? {}
        const pCfg = dsProxyConfig ?? dsProxySettings ?? {}
        if (dsConfig) {
          setDoctorEnabled(cfg.enabled !== false)
          setClashEnabled(clashCfg.enabled !== false)
          if (cfg.stallTimeoutSec !== undefined && Number.isFinite(Number(cfg.stallTimeoutSec))) {
            setStallTimeoutSec(Number(cfg.stallTimeoutSec))
          }
        }
        if (dsClash || dsConfig) {
          const grp = clashData.group || clashCfg.group || 'PROXY'
          setSelectedGroup(grp)
          const rawDisabled = Array.isArray(clashData.disabledNodes)
            ? clashData.disabledNodes
            : (Array.isArray(clashCfg.disabledNodes) ? clashCfg.disabledNodes : ['DIRECT', 'REJECT'])
          setDisabledSet(new Set(rawDisabled))
          const rawPriority = Array.isArray(clashData.orderedNames) && clashData.orderedNames.length > 0
            ? clashData.orderedNames
            : clashCfg.nodePriority
          setNodeOrder(mergeOrderedNodes(clashData.nodes, rawPriority))
        }
        if ((dsProxyConfig || dsProxySettings) && pCfg.mode && !proxyModeDirtyRef.current) {
          setProxyMode(pCfg.mode)
        }
        if ((dsProxyConfig || dsProxySettings) && typeof pCfg.customUrl === 'string' && !customUrlDirtyRef.current) {
          setCustomProxyUrl(pCfg.customUrl)
        }
        if (dsLastReport) setLiveReport(dsLastReport)
      }, [dsConfig, dsClash, dsProxyConfig, dsProxySettings, dsLastReport])

      const clash = dsClash ?? { available: false, groups: [], nodes: [] }
      const nodeMetaByName = React.useMemo(() => {
        const map = new Map()
        for (const n of clash.nodes ?? []) map.set(n.name, n)
        return map
      }, [clash.nodes])

      const persistConfig = (next) => {
        const seq = ++saveSeqRef.current
        if (saveTimerRef.current) {
          window.clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
        }
        setSaveState('saving')
        setSaveError('')
        const payload = {
          enabled: next.doctorEnabled,
          stallTimeoutSec: next.stallTimeoutSec !== undefined ? next.stallTimeoutSec : stallTimeoutSec,
          clash: {
            enabled: next.clashEnabled,
            group: next.selectedGroup,
            nodePriority: next.nodeOrder,
            disabledNodes: [...next.disabledSet],
          },
        }
        const run = async () => {
          try {
            const res = await doctorPost('/api/agy-doctor/config', payload, 'doctor')
            if (!mountedRef.current || seq !== saveSeqRef.current) return res
            if (res.ok) {
              setSaveState('saved')
              saveTimerRef.current = window.setTimeout(() => {
                saveTimerRef.current = null
                if (mountedRef.current) setSaveState((cur) => (cur === 'saved' ? 'idle' : cur))
              }, 1800)
            } else {
              setSaveState('error')
              setSaveError(res.error || '保存失败')
            }
            return res
          } catch (err) {
            const msg = formatClientApiError(err instanceof Error ? err.message : String(err), 'doctor')
            if (mountedRef.current && seq === saveSeqRef.current) {
              setSaveState('error')
              setSaveError(msg)
            }
            return { ok: false, error: msg }
          }
        }
        const queued = saveChainRef.current.catch(() => {}).then(run)
        saveChainRef.current = queued
        return queued
      }

      const handleToggleDoctor = (checked) => {
        setDoctorEnabled(checked)
        void persistConfig({ doctorEnabled: checked, clashEnabled, stallTimeoutSec, selectedGroup, nodeOrder, disabledSet })
      }

      const handleToggleClash = (checked) => {
        setClashEnabled(checked)
        void persistConfig({ doctorEnabled, clashEnabled: checked, stallTimeoutSec, selectedGroup, nodeOrder, disabledSet })
      }

      const handleStallTimeoutChange = (rawSec) => {
        const sec = Number(rawSec)
        const safeSec = Number.isFinite(sec) && sec >= 0 ? Math.round(sec) : 45
        setStallTimeoutSec(safeSec)
        void persistConfig({ doctorEnabled, clashEnabled, stallTimeoutSec: safeSec, selectedGroup, nodeOrder, disabledSet })
      }

      const handleGroupChange = async (nextGroup) => {
        setSelectedGroup(nextGroup)
        setDelayMap({})
        setNodeSearch('')
        setClashNotice(null)
        const grpObj = (clash.groups ?? []).find((g) => g.name === nextGroup)
        const nextOrder = grpObj ? mergeOrderedNodes(grpObj.all.map((name) => ({ name })), nodeOrder) : []
        setNodeOrder(nextOrder)
        setReloadingNodes(true)
        try {
          const saved = await persistConfig({ doctorEnabled, clashEnabled, selectedGroup: nextGroup, nodeOrder: nextOrder, disabledSet })
          if (!saved?.ok && mountedRef.current) {
            setClashNotice({ kind: 'error', text: saved?.error || '保存策略组失败' })
          }
          await onReloadDoctor()
        } finally {
          if (mountedRef.current) setReloadingNodes(false)
        }
      }

      const handleReloadNodes = async () => {
        if (reloadingNodes) return
        setReloadingNodes(true)
        setDelayMap({})
        setClashNotice(null)
        try {
          const ok = await onReloadDoctor()
          if (mountedRef.current && ok === false) {
            setClashNotice({ kind: 'error', text: '刷新节点列表失败，请稍后重试' })
          }
        } finally {
          if (mountedRef.current) setReloadingNodes(false)
        }
      }

      const applyOrder = (nextOrder) => {
        setNodeOrder(nextOrder)
        void persistConfig({ doctorEnabled, clashEnabled, selectedGroup, nodeOrder: nextOrder, disabledSet })
      }

      const moveItem = (from, to) => {
        if (from === to || from < 0 || to < 0 || from >= nodeOrder.length || to >= nodeOrder.length) return
        const next = [...nodeOrder]
        const [moved] = next.splice(from, 1)
        next.splice(to, 0, moved)
        applyOrder(next)
      }

      const toggleNodeEnabled = (name) => {
        const nextDisabled = new Set(disabledSet)
        if (nextDisabled.has(name)) nextDisabled.delete(name)
        else nextDisabled.add(name)
        setDisabledSet(nextDisabled)
        void persistConfig({ doctorEnabled, clashEnabled, selectedGroup, nodeOrder, disabledSet: nextDisabled })
      }

      const resetDefaultOrder = () => {
        const original = (clash.nodes ?? []).map((n) => n.name)
        applyOrder(original)
        setClashNotice({ kind: 'info', text: '已恢复节点默认顺序。' })
      }

      const sortNodesByDelay = () => {
        const latencyOf = (name) => {
          const tested = delayMap[name]
          if (tested) return tested.ok && typeof tested.delayMs === 'number' && tested.delayMs > 0 ? tested.delayMs : Infinity
          const meta = nodeMetaByName.get(name)
          return meta && typeof meta.delay === 'number' && meta.delay > 0 ? meta.delay : Infinity
        }
        const ranked = nodeOrder.map((name, index) => ({ name, index, ms: latencyOf(name) }))
        const hasAnyLatency = ranked.some((item) => Number.isFinite(item.ms))
        if (!hasAnyLatency) {
          setClashNotice({ kind: 'warn', text: '暂无可用延迟数据，请先点击「Google 测速」。' })
          return
        }
        ranked.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.index - b.index))
        applyOrder(ranked.map((item) => item.name))
        const fastest = ranked[0]
        setClashNotice({
          kind: 'ok',
          text: Number.isFinite(fastest.ms)
            ? `已按延迟从低到高排序（最快：「${fastest.name}」${fastest.ms}ms）。`
            : '已按延迟排序。',
        })
      }

      const handleTestAllNodes = async () => {
        setTestingNodes(true)
        setClashNotice(null)
        try {
          const res = await doctorPost('/api/agy-doctor/clash/test', { group: selectedGroup }, 'doctor')
          if (!mountedRef.current) return
          if (res.ok && Array.isArray(res.results)) {
            const next = { ...delayMap }
            for (const item of res.results) next[item.node] = item
            setDelayMap(next)
            const okItems = res.results.filter((item) => item.ok && typeof item.delayMs === 'number')
            const fastest = okItems.reduce((best, item) => (!best || item.delayMs < best.delayMs ? item : best), null)
            if (okItems.length > 0 && fastest) {
              setClashNotice({
                kind: 'ok',
                text: `测速完成：${okItems.length}/${res.results.length} 个节点可达，最快「${fastest.node}」(${fastest.delayMs}ms)。`,
              })
            } else {
              setClashNotice({
                kind: 'warn',
                text: `测速完成：当前组共 ${res.results.length} 个节点，均未能连通 Google AI 接口。`,
              })
            }
          } else {
            setClashNotice({ kind: 'error', text: res.error || '节点测速失败' })
          }
        } finally {
          if (mountedRef.current) setTestingNodes(false)
        }
      }

      const handleSelectNode = async (nodeName) => {
        setSwitchingNode(nodeName)
        setClashNotice(null)
        try {
          const res = await doctorPost('/api/agy-doctor/clash/select', { group: selectedGroup, node: nodeName }, 'doctor')
          if (!mountedRef.current) return
          if (res.ok) {
            let reenabled = false
            if (disabledSet.has(nodeName)) {
              const nextDisabled = new Set(disabledSet)
              nextDisabled.delete(nodeName)
              setDisabledSet(nextDisabled)
              reenabled = true
              await persistConfig({ doctorEnabled, clashEnabled, selectedGroup, nodeOrder, disabledSet: nextDisabled })
            }
            const reenableSuffix = reenabled ? '；已自动恢复参与故障切换' : ''
            setClashNotice({
              kind: 'ok',
              text: `已切换至「${nodeName}」（清理 ${res.closedConnections ?? 0} 条旧 Google 连接${reenableSuffix}）`,
            })
            await onReloadDoctor()
            if (typeof onRefreshQuota === 'function') void onRefreshQuota()
          } else {
            setClashNotice({ kind: 'error', text: res.error || '切换失败' })
          }
        } finally {
          if (mountedRef.current) setSwitchingNode('')
        }
      }

      const handleRunDoctor = async (mode) => {
        setRunningAction(mode)
        setDoctorNotice(null)
        try {
          const res = await doctorPost(mode === 'repair' ? '/api/agy-doctor/repair' : '/api/agy-doctor/check', {}, 'doctor')
          if (!mountedRef.current) return
          if (res && res.layers) {
            setLiveReport(res)
            setDetailsOpen(true)
            await onReloadDoctor()
            if (mode === 'repair' && res.repaired && typeof onRefreshQuota === 'function') {
              void onRefreshQuota()
            }
          } else {
            setDoctorNotice({ kind: 'error', text: res?.error || '诊断执行失败' })
          }
        } finally {
          if (mountedRef.current) setRunningAction('')
        }
      }

      const copyLoginCmd = async (cmd) => {
        if (copyTimerRef.current) {
          window.clearTimeout(copyTimerRef.current)
          copyTimerRef.current = null
        }
        let ok = false
        try {
          if (typeof navigator !== 'undefined' && navigator?.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(cmd)
            ok = true
          }
        } catch { ok = false }
        if (!ok && typeof document !== 'undefined' && document.body && typeof document.createElement === 'function' && typeof document.execCommand === 'function') {
          let ta = null
          try {
            ta = document.createElement('textarea')
            ta.value = cmd
            ta.setAttribute?.('readonly', '')
            if (ta.style) {
              ta.style.position = 'fixed'
              ta.style.opacity = '0'
              ta.style.pointerEvents = 'none'
            }
            document.body.appendChild(ta)
            ta.select?.()
            ok = Boolean(document.execCommand('copy'))
          } catch { ok = false } finally {
            try { ta?.remove?.() ?? ta?.parentNode?.removeChild?.(ta) } catch {}
          }
        }
        if (!mountedRef.current) return
        if (ok) {
          setCopiedCmd(true)
          setCopyFeedback(null)
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setCopiedCmd(false)
          }, 1800)
        } else {
          setCopiedCmd(false)
          setCopyFeedback({ kind: 'warn', text: '自动复制失败，请手动选中上方命令后按 Ctrl+C 复制。' })
        }
      }

      const handleCustomProxyUrlChange = (nextVal) => {
        setCustomProxyUrl(nextVal)
        customUrlDirtyRef.current = true
        setCustomUrlDirty(true)
        setProxyTestResult(null)
        setProxyNotice(null)
      }

      const handleProxyModeChange = async (nextMode) => {
        if (proxyBusy || proxyTestBusy) return
        const prevMode = proxyMode
        const prevModeDirty = proxyModeDirtyRef.current
        setProxyMode(nextMode)
        setProxyTestResult(null)
        if (nextMode === 'custom') {
          const clean = String(customProxyUrl || '').trim()
          if (!clean) {
            proxyModeDirtyRef.current = true
            setProxyNotice({ kind: 'info', text: '请输入代理地址后点击「保存并生效」。' })
            return
          }
          const check = validateCustomProxyUrl(clean)
          if (!check.ok) {
            proxyModeDirtyRef.current = true
            setProxyNotice({ kind: 'error', text: check.error })
            return
          }
        }
        setProxyBusy(true)
        setProxyNotice(null)
        try {
          const payload = nextMode === 'custom' ? { mode: 'custom', customUrl: customProxyUrl.trim() } : { mode: nextMode }
          const res = await doctorPost('/api/agy-doctor/proxy', payload, 'doctor')
          if (!mountedRef.current) return
          if (res.ok) {
            proxyModeDirtyRef.current = false
            if (nextMode === 'custom') {
              customUrlDirtyRef.current = false
              setCustomUrlDirty(false)
            }
            const applied = res.applied || {}
            if (applied.error) setProxyNotice({ kind: 'warn', text: `已切换模式，但尚未就绪：${applied.error}` })
            else if (applied.warning) setProxyNotice({ kind: 'warn', text: applied.warning })
            else setProxyNotice({ kind: 'ok', text: `已热切换为「${applied.label || nextMode}」，无需重启对话。` })
            setDelayMap({})
            await onReloadDoctor()
            if (typeof onRefreshQuota === 'function') void onRefreshQuota()
          } else {
            setProxyMode(prevMode)
            proxyModeDirtyRef.current = prevModeDirty
            setProxyNotice({ kind: 'error', text: res.error || '切换代理模式失败' })
          }
        } finally {
          if (mountedRef.current) setProxyBusy(false)
        }
      }

      const handleSaveCustomProxy = async () => {
        if (proxyBusy || proxyTestBusy) return
        const check = validateCustomProxyUrl(customProxyUrl)
        if (!check.ok) {
          setProxyNotice({ kind: 'error', text: check.error })
          return
        }
        setProxyBusy(true)
        setProxyNotice(null)
        try {
          const res = await doctorPost('/api/agy-doctor/proxy', { mode: 'custom', customUrl: check.clean }, 'doctor')
          if (!mountedRef.current) return
          if (res.ok) {
            setProxyMode('custom')
            setCustomProxyUrl(check.clean)
            customUrlDirtyRef.current = false
            proxyModeDirtyRef.current = false
            setCustomUrlDirty(false)
            setProxyNotice(res.applied?.error
              ? { kind: 'warn', text: `已保存，但连接异常：${res.applied.error}` }
              : { kind: 'ok', text: '自定义独立代理已保存并热生效（无需重启对话）。' })
            await onReloadDoctor()
            if (typeof onRefreshQuota === 'function') void onRefreshQuota()
          } else {
            setProxyNotice({ kind: 'error', text: res.error || '保存自定义代理失败' })
          }
        } finally {
          if (mountedRef.current) setProxyBusy(false)
        }
      }

      const handleTestCustomProxy = async (urlOverride = null) => {
        if (proxyBusy || proxyTestBusy) return null
        const target = typeof urlOverride === 'string' ? urlOverride : customProxyUrl
        const check = validateCustomProxyUrl(target)
        if (!check.ok) {
          const errRes = { ok: false, error: check.error }
          setProxyTestResult(errRes)
          return errRes
        }
        setProxyTestBusy(true)
        setProxyTestResult(null)
        try {
          const res = await doctorPost('/api/agy-doctor/proxy/test', { url: check.clean }, 'doctor')
          if (mountedRef.current) setProxyTestResult(res)
          return res
        } finally {
          if (mountedRef.current) setProxyTestBusy(false)
        }
      }

      const handleFixCustomProxyProtocol = async (detectedProtocol) => {
        if (proxyBusy || proxyTestBusy || !detectedProtocol) return
        const fixed = rewriteProxyScheme(customProxyUrl, detectedProtocol)
        setCustomProxyUrl(fixed)
        customUrlDirtyRef.current = true
        setCustomUrlDirty(true)
        setProxyTestResult(null)
        setProxyNotice({ kind: 'info', text: `已将协议前缀改为 ${detectedProtocol}://，正在重新测试连通性…` })
        const res = await handleTestCustomProxy(fixed)
        if (!mountedRef.current) return
        if (res?.ok) {
          setProxyNotice({ kind: 'ok', text: `已修正为 ${detectedProtocol}:// 并测试连通，请点击「保存并生效」。` })
        } else {
          setProxyNotice(null)
        }
      }

      const handleSyncIsolatedNodes = async () => {
        if (syncBusy) return
        setSyncBusy(true)
        setClashNotice(null)
        try {
          const res = await doctorPost('/api/agy-doctor/proxy/sync', { force: true }, 'doctor')
          if (!mountedRef.current) return
          if (res.ok) {
            setDelayMap({})
            setClashNotice({
              kind: 'ok',
              text: res.reloaded ? `已从 Clash 同步最新节点（当前：${res.activeNode || '-'}）` : '独享内核节点已是最新。',
            })
            await onReloadDoctor()
          } else {
            setClashNotice({ kind: 'error', text: res.error || '同步 Clash 节点失败' })
          }
        } finally {
          if (mountedRef.current) setSyncBusy(false)
        }
      }

      return {
        doctorEnabled, clashEnabled, stallTimeoutSec, selectedGroup, nodeOrder, disabledSet,
        saveState, saveError, dragIndex, setDragIndex, dragOverIndex, setDragOverIndex,
        testingNodes, reloadingNodes, delayMap, nodeSearch, setNodeSearch, switchingNode, runningAction,
        copiedCmd, copyFeedback, doctorNotice, clashNotice,
        proxyMode, customProxyUrl, customUrlDirty, proxyBusy, proxyNotice, proxyTestBusy, proxyTestResult, syncBusy,
        proxySettings: dsProxySettings ?? null,
        savedProxyMode: (dsProxyConfig?.mode ?? dsProxySettings?.mode ?? 'auto'),
        savedCustomUrl: (dsProxyConfig?.customUrl ?? dsProxySettings?.customUrl ?? ''),
        runtimeMode: doctorState?.runtime?.mode ?? 'local',
        detailsOpen, setDetailsOpen,
        clash, nodeMetaByName,
        report: liveReport ?? dsLastReport ?? null,
        history: Array.isArray(doctorState?.history) ? doctorState.history.slice(0, 10) : [],
        handleToggleDoctor, handleToggleClash, handleStallTimeoutChange, handleGroupChange, handleReloadNodes, moveItem,
        toggleNodeEnabled, resetDefaultOrder, sortNodesByDelay, handleTestAllNodes, handleSelectNode,
        handleCustomProxyUrlChange, handleProxyModeChange, handleSaveCustomProxy, handleTestCustomProxy,
        handleFixCustomProxyProtocol, handleSyncIsolatedNodes,
        handleRunDoctor, copyLoginCmd,
      }
    }

    /* ---------------- Top compact diagnosis card ---------------- */
    function TopDiagnosisSection({ doc, doctorState, doctorLoadError, onReloadDoctor, quotaState }) {
      const report = doc.report
      const clash = doc.clash
      const runtime = doctorState?.runtime
      const proxy = doctorState?.proxy
      const ps = doctorState?.proxySettings
      const eff = ps?.effective ?? null

      const reportAtMs = report?.at ? Date.parse(report.at) : NaN
      const quotaOkAt = quotaState?.data?.anyQuotaOk
        ? (typeof quotaState.data.fetchedAt === 'number' && Number.isFinite(quotaState.data.fetchedAt) ? quotaState.data.fetchedAt : (quotaState.at || 0))
        : 0
      const authReportStale = Boolean(report?.rootCause === 'auth_required' && Number.isFinite(reportAtMs) && quotaOkAt > reportAtMs)

      let statusTone = COLOR_MUTED
      let summaryText = '点击右侧按钮可一键检测代理、Google 连通性、登录态与 ACP 进程'
      if (report) {
        statusTone = report.ok ? COLOR_OK : (authReportStale ? COLOR_WARN : COLOR_ERR)
        summaryText = authReportStale
          ? '最近一次额度读取已成功（上次诊断的登录失效结果可能已过期，可点击「立即诊断」复核）'
          : (report.summary || (report.ok ? '全部 4 层链路检测正常' : '检测发现异常，点开详情查看原因'))
      } else if (eff || runtime || clash) {
        let proxyPart
        let proxyTone
        if (eff) {
          const baseLabel = eff.label || ps?.modeLabel || '插件代理'
          proxyPart = eff.error
            ? `${baseLabel}（异常：${eff.error}）`
            : (eff.fallbackUsed ? `${baseLabel}（已降级）` : baseLabel)
          proxyTone = eff.error ? COLOR_ERR : ((eff.fallbackUsed || eff.warning || eff.source === 'none') ? COLOR_WARN : COLOR_OK)
        } else if (clash?.available) {
          proxyPart = `Clash 当前节点：${clash.activeNode || '-'}`
          proxyTone = COLOR_OK
        } else if (proxy?.port > 0) {
          proxyPart = `代理 ${proxy.host || '127.0.0.1'}:${proxy.port}`
          proxyTone = COLOR_OK
        } else {
          proxyPart = '未检测到本地代理'
          proxyTone = COLOR_WARN
        }
        const acpPart = runtime?.linkAlive
          ? `ACP 运行中${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}`
          : 'ACP 待命（对话时自动启动）'
        statusTone = proxyTone
        summaryText = `${proxyPart} · ${acpPart}`
      }

      const layers = report ? ['l1_infra', 'l2_network', 'l3_auth', 'l4_process'].map((k) => [k, report.layers?.[k]]).filter(([, v]) => Boolean(v)) : []
      const loginCmd = report?.layers?.l3_auth?.loginCommand || 'agy login'
      const isPowerShellLoginCmd = /\$env:/i.test(loginCmd)
      const hasProxyPrefixCmd = isPowerShellLoginCmd || /HTTPS_PROXY=/i.test(loginCmd)

      return h('div', { 'data-section': 'diagnosis' },
        h(SectionTitle, {
          marginTop: '14px',
          action: h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              disabled: doc.runningAction !== '',
              onClick: () => doc.handleRunDoctor('check'),
              style: btnStyle(doc.runningAction !== ''),
            }, doc.runningAction === 'check' ? '诊断中…' : '立即诊断'),
            h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              disabled: doc.runningAction !== '',
              onClick: () => doc.handleRunDoctor('repair'),
              style: btnStyle(doc.runningAction !== ''),
            }, doc.runningAction === 'repair' ? '修复中…' : '诊断并修复')),
        }, '诊断与修复'),

        h('div', { style: { ...card, display: 'grid', gap: '8px' } },
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              gap: '10px', flexWrap: 'wrap',
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 } },
              h(StatusDot, { color: statusTone, size: 8 }),
              h('span', { style: { fontSize: '12px', opacity: 0.9, lineHeight: 1.45, minWidth: 0, overflowWrap: 'anywhere' } }, summaryText)),
            report && h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 } },
              h('span', { style: { fontSize: '11px', opacity: 0.52 } }, shortTime(report.at)),
              h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                'data-toggle': 'diagnosis-details',
                'aria-expanded': doc.detailsOpen ? 'true' : 'false',
                onClick: () => doc.setDetailsOpen((v) => !v),
                style: miniBtnStyle(false),
              }, doc.detailsOpen ? '收起详情 ▴' : '诊断详情 ▾'))),

          doctorLoadError && h(NoticeBox, {
            notice: { kind: 'warn', text: `读取诊断与代理状态失败：${doctorLoadError}` },
            action: h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              onClick: () => { void onReloadDoctor() },
              style: miniBtnStyle(false),
            }, '重试加载'),
          }),

          h(NoticeBox, { notice: doc.doctorNotice }),

          /* Critical login-expired banner stays visible directly unless superseded by a newer successful quota fetch */
          report?.rootCause === 'auth_required' && (authReportStale
            ? h('div', {
              'data-auth-stale': 'true',
              style: {
                padding: '8px 10px', borderRadius: '8px',
                border: '1px solid rgba(210,153,34,0.38)', background: 'rgba(210,153,34,0.08)',
                fontSize: '12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap',
              },
            },
              h('span', { style: { minWidth: 0, flex: '1 1 auto', overflowWrap: 'anywhere', opacity: 0.9 } },
                '此前诊断提示 agy 登录失效，但最新一次订阅额度读取已成功，说明登录态可能已恢复。可点击「立即诊断」复核。'),
              h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: doc.runningAction !== '',
                onClick: () => doc.handleRunDoctor('check'),
                style: miniBtnStyle(doc.runningAction !== ''),
              }, '立即复核'))
            : h('div', {
              'data-auth-banner': 'active',
              style: {
                padding: '9px 11px', borderRadius: '8px',
                border: '1px solid rgba(248,81,73,0.45)', background: 'rgba(248,81,73,0.08)',
                fontSize: '12px', display: 'grid', gap: '7px',
              },
            },
              h('div', { style: { fontWeight: 600, color: COLOR_ERR } }, 'agy 命令行登录状态已失效（需手动重新登录）'),
              h('div', { style: { opacity: 0.85 } },
                isPowerShellLoginCmd
                  ? '代理与 Google 接口已确认连通。请在 PowerShell 终端运行以下命令完成 Google 登录，完成后重试对话即可：'
                  : '代理与 Google 接口已确认连通。请在终端运行以下命令完成 Google 登录，完成后重试对话即可：'),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                h('code', {
                  style: {
                    padding: '3px 8px', borderRadius: '6px',
                    background: 'rgba(128,128,128,0.18)', fontSize: '12px',
                    wordBreak: 'break-all', minWidth: 0, flex: '1 1 auto',
                  },
                }, loginCmd),
                h('button', {
                  type: 'button',
                  className: 'dsh-agy-btn',
                  onClick: () => doc.copyLoginCmd(loginCmd),
                  style: miniBtnStyle(false),
                }, doc.copiedCmd ? '已复制' : '复制命令')),
              h(NoticeBox, { notice: doc.copyFeedback }),
              hasProxyPrefixCmd && h('div', { style: { fontSize: '11px', opacity: 0.68 } },
                isPowerShellLoginCmd
                  ? '请粘贴到 PowerShell（非 CMD）运行，已自动附带插件本地代理；首次授权弹出浏览器页面时，需保证浏览器能访问 Google 登录页，完成后日常使用无需系统代理。'
                  : '已自动附带插件本地代理；首次授权弹出浏览器页面时，需保证浏览器能访问 Google 登录页，完成后日常使用无需系统代理。'))),

          /* 4-layer diagnostic details — hidden by default until expanded or freshly run */
          report && doc.detailsOpen && h('div', {
            'data-panel': 'diagnosis-details',
            style: {
              paddingTop: '8px', borderTop: '1px solid rgba(128,128,128,0.14)',
              display: 'grid', gap: '6px',
            },
          },
            layers.map(([key, layer]) => h('div', {
              key,
              style: {
                display: 'grid', gridTemplateColumns: '10px 120px 1fr',
                gap: '8px', alignItems: 'baseline', fontSize: '12px',
              },
            },
              h(StatusDot, { color: statusColor(layer.status), size: 7 }),
              h('span', { style: { opacity: 0.7 } }, layer.label),
              h('span', { style: { opacity: 0.9, minWidth: 0, overflowWrap: 'anywhere' } }, layer.detail || '—'))),
            Array.isArray(report.actions) && report.actions.length > 0 && h('div', {
              'data-panel': 'diagnosis-actions',
              style: {
                marginTop: '4px', padding: '7px 10px', borderRadius: '7px',
                border: '1px solid rgba(63,185,80,0.4)', background: 'rgba(63,185,80,0.08)',
                fontSize: '12px', display: 'grid', gap: '3px',
              },
            }, report.actions.map((act, i) => h('div', { key: i, style: { overflowWrap: 'anywhere' } }, `已执行：${act}`))),
            Array.isArray(report.warnings) && report.warnings.length > 0 && h('div', {
              'data-panel': 'diagnosis-warnings',
              style: {
                marginTop: '4px', padding: '7px 10px', borderRadius: '7px',
                border: '1px solid rgba(210,153,34,0.4)', background: 'rgba(210,153,34,0.08)',
                fontSize: '12px', display: 'grid', gap: '3px',
              },
            }, report.warnings.map((w, i) => h('div', { key: i, style: { overflowWrap: 'anywhere' } }, `提示：${w}`))))))
    }

    /* ---------------- Collapsible Clash & policy details ---------------- */
    function ClashPolicyBody({ doc }) {
      const clash = doc.clash
      const ps = doc.proxySettings
      const isSsh = doc.runtimeMode === 'ssh'
      const modeOptions = [
        { id: 'clash_isolated', label: '独享节点（推荐）', desc: '插件自建轻量独立通道：不用开系统代理、不改 Clash 全局节点，关掉 Clash 也能用。' },
        { id: 'clash_shared', label: '借用后台 Clash', desc: '不用开系统代理、零额外进程，直接借用后台运行中的 Clash 混合端口。' },
        { id: 'custom', label: '自定义代理', desc: '填写 v2rayN / sing-box / 公司代理等任意 HTTP / HTTPS / SOCKS5 地址，无需系统代理。' },
        { id: 'direct', label: '直连', desc: '彻底清空插件代理环境变量，直接连网（适合软路由、全局透明代理或海外主机）。' },
        { id: 'auto', label: '自动检测', desc: '自动探测后台 Clash、环境变量或系统代理（无代理时尝试直连），可随时切回或固定上方独立模式。' },
      ]
      const currentOption = modeOptions.find((m) => m.id === doc.proxyMode) ?? modeOptions[modeOptions.length - 1]
      const sysEnabled = ps?.systemProxy?.enabled
      const proxyLocked = doc.proxyBusy || doc.proxyTestBusy
      const customNeedsSave = doc.proxyMode === 'custom' && (
        doc.customUrlDirty
        || doc.savedProxyMode !== 'custom'
        || String(doc.customProxyUrl || '').trim() !== String(doc.savedCustomUrl || '').trim()
      )
      const showNodeList = doc.proxyMode !== 'custom' && doc.proxyMode !== 'direct'
      const isIsolatedFallback = Boolean(
        clash.available
        && !clash.isolated
        && (clash.isolatedFallback || doc.proxyMode === 'clash_isolated'),
      )

      const presetStallOptions = [
        { v: '20', label: '20 秒（快速）' },
        { v: '30', label: '30 秒' },
        { v: '45', label: '45 秒（推荐）' },
        { v: '60', label: '60 秒' },
        { v: '90', label: '90 秒' },
        { v: '120', label: '120 秒' },
        { v: '0', label: '关闭（仅报错触发）' },
      ]
      const curStallStr = String(doc.stallTimeoutSec)
      const stallOptions = presetStallOptions.some((opt) => opt.v === curStallStr)
        ? presetStallOptions
        : [
          ...presetStallOptions.slice(0, -1),
          { v: curStallStr, label: `${doc.stallTimeoutSec} 秒（自定义）` },
          presetStallOptions[presetStallOptions.length - 1],
        ]

      const hasLatencyData = Object.keys(doc.delayMap).length > 0
        || (clash.nodes ?? []).some((n) => typeof n.delay === 'number' && n.delay > 0)
      const showSearch = doc.nodeOrder.length > 10
      const searchQuery = String(doc.nodeSearch || '').trim().toLowerCase()
      let rankCounter = 0
      const annotatedNodes = doc.nodeOrder.map((name, origIdx) => {
        const enabled = !doc.disabledSet.has(name)
        if (enabled) rankCounter += 1
        return { name, origIdx, enabled, rank: enabled ? rankCounter : null }
      })
      const visibleNodes = searchQuery
        ? annotatedNodes.filter((item) => item.name.toLowerCase().includes(searchQuery))
        : annotatedNodes

      const dependentRowStyle = (clickable = true) => ({
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: '12px', fontSize: '12px',
        opacity: doc.doctorEnabled ? 1 : 0.48,
        cursor: doc.doctorEnabled && clickable ? 'pointer' : 'default',
        transition: 'opacity 150ms ease',
      })

      return h('div', { style: { display: 'grid', gap: '12px' } },
        /* Standalone proxy mode selector */
        h('div', { 'data-section': 'standalone-proxy', style: { display: 'grid', gap: '8px' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '12px', fontWeight: 600, opacity: 0.8 } }, '插件独立代理（免开系统代理）'),
            ps && h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px' } },
              h('span', {
                style: {
                  padding: '2px 8px', borderRadius: '999px',
                  background: sysEnabled ? 'rgba(128,128,128,0.16)' : 'rgba(63,185,80,0.16)',
                  color: sysEnabled ? 'inherit' : COLOR_OK,
                },
              }, sysEnabled ? '系统代理：已开启' : '系统代理：已关闭'),
              h('span', {
                style: {
                  padding: '2px 8px', borderRadius: '999px',
                  background: ps.effective?.error ? 'rgba(248,81,73,0.16)' : (ps.effective?.fallbackUsed ? 'rgba(210,153,34,0.18)' : 'rgba(88,166,255,0.16)'),
                  color: ps.effective?.error ? COLOR_ERR : (ps.effective?.fallbackUsed ? COLOR_WARN : 'inherit'),
                },
              }, `插件出口：${ps.effective?.label || ps.modeLabel}`))),

          isSsh && h('div', { style: { fontSize: '11px', opacity: 0.65 } },
            '当前为远端 SSH 线路，请求由远端主机发出，以下本机代理设置仅对本机线路生效。'),

          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            modeOptions.map((opt) => {
              const active = doc.proxyMode === opt.id
              return h('button', {
                key: opt.id,
                type: 'button',
                className: 'dsh-agy-btn',
                'data-proxy-mode': opt.id,
                'aria-pressed': active ? 'true' : 'false',
                disabled: proxyLocked,
                onClick: () => { void doc.handleProxyModeChange(opt.id) },
                style: {
                  fontSize: '12px', padding: '5px 11px', borderRadius: '7px',
                  border: active ? '1px solid rgba(63,185,80,0.65)' : '1px solid rgba(128,128,128,0.28)',
                  background: active ? 'rgba(63,185,80,0.16)' : 'rgba(128,128,128,0.06)',
                  color: 'inherit', fontWeight: active ? 600 : 400,
                  cursor: proxyLocked ? 'default' : 'pointer',
                  opacity: proxyLocked ? 0.58 : 1,
                },
              }, opt.label)
            })),

          h('div', { style: { fontSize: '11px', opacity: 0.64, lineHeight: 1.45 } }, currentOption.desc),

          doc.proxyMode === 'custom' && h('div', { style: { display: 'grid', gap: '6px' } },
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                type: 'text',
                'data-input': 'custom-proxy-url',
                value: doc.customProxyUrl,
                placeholder: '例如 http://127.0.0.1:7897、https://proxy.example:443 或 socks5://127.0.0.1:10808',
                disabled: proxyLocked,
                onChange: (e) => doc.handleCustomProxyUrlChange(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' && !proxyLocked) {
                    e.preventDefault?.()
                    void doc.handleSaveCustomProxy()
                  }
                },
                style: {
                  flex: '1 1 220px', minWidth: '160px', fontSize: '12px', padding: '5px 9px',
                  borderRadius: '6px', border: '1px solid rgba(128,128,128,0.32)',
                  background: 'rgba(128,128,128,0.06)', color: 'inherit',
                },
              }),
              customNeedsSave && h('span', {
                'data-badge': 'custom-proxy-dirty',
                style: {
                  fontSize: '10px', padding: '2px 7px', borderRadius: '999px',
                  background: 'rgba(210,153,34,0.18)', color: COLOR_WARN, fontWeight: 600, whiteSpace: 'nowrap',
                },
              }, '待保存'),
              h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: proxyLocked,
                onClick: () => { void doc.handleTestCustomProxy() },
                style: miniBtnStyle(proxyLocked),
              }, doc.proxyTestBusy ? '测试中…' : '测试连通'),
              h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: proxyLocked,
                onClick: () => { void doc.handleSaveCustomProxy() },
                style: miniBtnStyle(proxyLocked),
              }, doc.proxyBusy ? '生效中…' : '保存并生效')),
            doc.proxyTestResult && h(NoticeBox, {
              notice: {
                kind: doc.proxyTestResult.ok ? 'ok' : 'error',
                text: doc.proxyTestResult.ok
                  ? `连通正常（${(doc.proxyTestResult.protocol || 'http').toUpperCase()}）· cloudcode ${doc.proxyTestResult.cloudcode?.elapsedMs ?? '-'}ms / oauth2 ${doc.proxyTestResult.oauth2?.elapsedMs ?? '-'}ms`
                  : (doc.proxyTestResult.error || '代理测试失败'),
              },
              action: (!doc.proxyTestResult.ok && doc.proxyTestResult.mismatch && doc.proxyTestResult.detectedProtocol) && h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                'data-action': 'fix-proxy-protocol',
                disabled: proxyLocked,
                onClick: () => { void doc.handleFixCustomProxyProtocol(doc.proxyTestResult.detectedProtocol) },
                style: miniBtnStyle(proxyLocked),
              }, `一键改用 ${doc.proxyTestResult.detectedProtocol}://`),
            })),

          ps?.effective?.warning && h(NoticeBox, {
            notice: { kind: 'warn', text: `提示：${ps.effective.warning}` },
          }),

          h(NoticeBox, { notice: doc.proxyNotice })),

        h('div', { style: { height: '1px', background: 'rgba(128,128,128,0.14)' } }),

        /* Policy toggles */
        h('div', { style: { display: 'grid', gap: '8px' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
            h('span', { style: { fontSize: '12px', fontWeight: 600, opacity: 0.75 } }, '自动修复策略'),
            h(SaveStatusBadge, { saveState: doc.saveState, saveError: doc.saveError })),
          h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer', fontSize: '12px' } },
            h('div', { style: { minWidth: 0 } },
              h('div', { style: { fontWeight: 500 } }, '消息无响应或报错时自动诊断修复'),
              h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } },
                '消息长时间无响应或出现连接/超时/认证/上游报错时，自动运行一次诊断修复并尝试无感重试（不做后台轮询）。')),
            h('input', {
              type: 'checkbox',
              checked: doc.doctorEnabled,
              onChange: (e) => doc.handleToggleDoctor(e.target.checked),
              style: { width: '15px', height: '15px', cursor: 'pointer', flexShrink: 0 },
            })),
          h('label', { style: dependentRowStyle(false) },
            h('div', { style: { minWidth: 0 } },
              h('div', { style: { fontWeight: 500 } }, '无响应自动触发诊断时长'),
              h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } },
                '发出消息后超过此时长未收到任何模型输出时，自动中断盲等并触发诊断修复（立即生效，无需重启）。')),
            h('select', {
              className: 'dsh-agy-select',
              value: curStallStr,
              disabled: !doc.doctorEnabled,
              onChange: (e) => doc.handleStallTimeoutChange(e.target.value),
              style: {
                fontSize: '11px', padding: '4px 8px', borderRadius: '6px',
                cursor: doc.doctorEnabled ? 'pointer' : 'default', flexShrink: 0,
              },
            }, stallOptions.map((opt) => h('option', { key: opt.v, value: opt.v }, opt.label)))),
          h('label', { style: dependentRowStyle(true) },
            h('div', { style: { minWidth: 0 } },
              h('div', { style: { fontWeight: 500 } }, '节点异常时按下方优先级自动切换 Clash 节点'),
              h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } },
                '逐个验证 Google AI 连通性，切换后自动清理旧连接并重试。')),
            h('input', {
              type: 'checkbox',
              checked: doc.clashEnabled,
              disabled: !doc.doctorEnabled,
              onChange: (e) => doc.handleToggleClash(e.target.checked),
              style: { width: '15px', height: '15px', cursor: doc.doctorEnabled ? 'pointer' : 'default', flexShrink: 0 },
            }))),

        showNodeList && h('div', { style: { height: '1px', background: 'rgba(128,128,128,0.14)' } }),

        /* Clash priority list (isolated sidecar or main Clash) */
        showNodeList && h('div', null,
          h('div', {
            style: {
              display: 'flex', justifyContent: 'space-between', alignItems: 'center',
              gap: '8px', flexWrap: 'wrap', marginBottom: '10px',
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
              h(StatusDot, { color: !clash.available ? COLOR_ERR : (isIsolatedFallback ? COLOR_WARN : COLOR_OK), size: 7 }),
              h('span', { style: { fontSize: '12px', fontWeight: 600, overflowWrap: 'anywhere' } },
                clash.available
                  ? (clash.isolated
                    ? `插件独享节点优先级（独立内核 ${clash.version || ''} · :${clash.mixedPort || '?'} · 不影响主 Clash）`
                    : `Clash 节点优先级（mihomo ${clash.version || ''} · :${clash.mixedPort || '?'}）`)
                  : (doc.proxyMode === 'clash_isolated' ? '插件独享内核未就绪' : 'Clash 控制器未连接')),
              isIsolatedFallback && h('span', {
                'data-badge': 'isolated-fallback',
                title: clash.isolatedError || ps?.effective?.warning || undefined,
                style: {
                  fontSize: '10px', padding: '2px 7px', borderRadius: '999px',
                  background: 'rgba(210,153,34,0.18)', border: '1px solid rgba(210,153,34,0.45)',
                  color: COLOR_WARN, fontWeight: 600,
                },
              }, '已降级为主 Clash（切换会影响全局）'),
              clash.available && !clash.isolated && Array.isArray(clash.groups) && clash.groups.length > 0 && h('select', {
                className: 'dsh-agy-select',
                value: doc.selectedGroup,
                disabled: doc.reloadingNodes,
                onChange: (e) => { void doc.handleGroupChange(e.target.value) },
                style: {
                  fontSize: '11px', padding: '2px 7px', borderRadius: '6px',
                  cursor: doc.reloadingNodes ? 'default' : 'pointer',
                },
              }, clash.groups.map((g) => h('option', { key: g.name, value: g.name }, `${g.name} (${g.type})`)))),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              h(SaveStatusBadge, { saveState: doc.saveState, saveError: doc.saveError }),
              doc.proxyMode === 'clash_isolated' && h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: doc.syncBusy,
                onClick: () => { void doc.handleSyncIsolatedNodes() },
                style: miniBtnStyle(doc.syncBusy),
              }, doc.syncBusy ? '同步中…' : '同步 Clash 节点'),
              clash.available && h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: doc.testingNodes || doc.reloadingNodes,
                onClick: doc.handleTestAllNodes,
                style: miniBtnStyle(doc.testingNodes || doc.reloadingNodes),
              }, doc.testingNodes ? '测速中…' : 'Google 测速'),
              clash.available && h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                'data-action': 'sort-nodes-delay',
                disabled: !hasLatencyData || doc.testingNodes || doc.reloadingNodes,
                title: hasLatencyData ? '按延迟从低到高排序' : '请先点击「Google 测速」获取延迟',
                onClick: doc.sortNodesByDelay,
                style: miniBtnStyle(!hasLatencyData || doc.testingNodes || doc.reloadingNodes),
              }, '按延迟排序'),
              clash.available && h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: doc.reloadingNodes,
                onClick: doc.resetDefaultOrder,
                style: miniBtnStyle(doc.reloadingNodes),
              }, '默认排序'),
              h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: doc.reloadingNodes,
                onClick: () => { void doc.handleReloadNodes() },
                style: miniBtnStyle(doc.reloadingNodes),
              }, doc.reloadingNodes ? '刷新中…' : '刷新节点'))),

          clash.available && showSearch && h('div', {
            style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' },
          },
            h('input', {
              type: 'text',
              'data-input': 'node-search',
              value: doc.nodeSearch,
              placeholder: `搜索节点名称（共 ${doc.nodeOrder.length} 个）…`,
              onChange: (e) => doc.setNodeSearch(e.target.value),
              style: {
                flex: '1 1 200px', minWidth: '140px', fontSize: '12px', padding: '4px 9px',
                borderRadius: '6px', border: '1px solid rgba(128,128,128,0.28)',
                background: 'rgba(128,128,128,0.06)', color: 'inherit',
              },
            }),
            searchQuery && h('span', { style: { fontSize: '11px', opacity: 0.62, whiteSpace: 'nowrap' } }, `匹配 ${visibleNodes.length}/${doc.nodeOrder.length}`),
            searchQuery && h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              onClick: () => doc.setNodeSearch(''),
              style: miniBtnStyle(false),
            }, '清空')),

          !clash.available
            ? h('div', { style: { fontSize: '12px', opacity: 0.65, overflowWrap: 'anywhere' } },
              clash.error || '未检测到运行中的 Clash 控制器；可启动 Clash，或在上方切换为「自定义代理」或「直连」模式。')
            : h('div', null,
              h('div', {
                'data-node-list': showSearch ? 'scrollable' : 'flat',
                style: {
                  display: 'grid', gap: '5px',
                  ...(showSearch ? { maxHeight: '360px', overflowY: 'auto', paddingRight: '4px' } : {}),
                },
              },
                visibleNodes.length === 0
                  ? h('div', { style: { fontSize: '12px', opacity: 0.6, padding: '8px 2px' } }, `未找到包含「${doc.nodeSearch}」的节点`)
                  : visibleNodes.map(({ name, origIdx, enabled, rank }) => {
                    const meta = doc.nodeMetaByName.get(name) ?? {}
                    const isActive = clash.activeNode === name
                    const isDragging = doc.dragIndex === origIdx
                    const isDragOver = doc.dragOverIndex === origIdx && doc.dragIndex !== origIdx
                    const tested = doc.delayMap[name]
                    const delayVal = tested ? tested.delayMs : (meta.delay || 0)
                    const delayOk = tested ? tested.ok : (meta.delay > 0 ? true : undefined)
                    const delayText = tested
                      ? (tested.ok ? `${tested.delayMs}ms` : '不可达')
                      : (meta.delay > 0 ? `${meta.delay}ms` : '—')
                    const delayTooltip = tested
                      ? `cloudcode: ${tested.cloudcode?.ok ? tested.cloudcode.delayMs + 'ms' : tested.cloudcode?.error || '失败'} | oauth2: ${tested.oauth2?.ok ? tested.oauth2.delayMs + 'ms' : tested.oauth2?.error || '失败'}`
                      : '点击上方「Google 测速」检测该节点对 Google AI 接口的延迟'
                    const canDrag = !searchQuery

                    return h('div', {
                      key: name,
                      className: 'dsh-agy-node-row',
                      'data-dragging': isDragging ? 'true' : undefined,
                      draggable: canDrag,
                      onDragStart: canDrag ? (e) => {
                        try {
                          e.dataTransfer?.setData?.('text/plain', String(origIdx))
                          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
                        } catch {}
                        doc.setDragIndex(origIdx)
                      } : undefined,
                      onDragOver: canDrag ? (e) => {
                        e.preventDefault?.()
                        if (doc.dragOverIndex !== origIdx) doc.setDragOverIndex(origIdx)
                      } : undefined,
                      onDragLeave: canDrag ? (e) => {
                        if (e.currentTarget && e.relatedTarget && typeof e.currentTarget.contains === 'function' && e.currentTarget.contains(e.relatedTarget)) return
                        if (doc.dragOverIndex === origIdx) doc.setDragOverIndex(null)
                      } : undefined,
                      onDrop: canDrag ? (e) => {
                        e.preventDefault?.()
                        let fromIdx = doc.dragIndex
                        if (fromIdx === null) {
                          const parsed = Number(e.dataTransfer?.getData?.('text/plain'))
                          if (Number.isInteger(parsed)) fromIdx = parsed
                        }
                        if (fromIdx !== null && fromIdx !== origIdx) doc.moveItem(fromIdx, origIdx)
                        doc.setDragIndex(null)
                        doc.setDragOverIndex(null)
                      } : undefined,
                      onDragEnd: canDrag ? () => { doc.setDragIndex(null); doc.setDragOverIndex(null) } : undefined,
                      style: {
                        display: 'grid',
                        gridTemplateColumns: '16px 28px 18px minmax(0, 1fr) auto auto',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '6px 9px',
                        borderRadius: '7px',
                        border: isDragging
                          ? `1px dashed ${COLOR_INFO}`
                          : isDragOver
                            ? `1px solid ${COLOR_OK}`
                            : isActive
                              ? '1px solid rgba(63,185,80,0.45)'
                              : '1px solid rgba(128,128,128,0.16)',
                        background: isDragging
                          ? 'rgba(88,166,255,0.12)'
                          : isActive
                            ? 'rgba(63,185,80,0.08)'
                            : 'rgba(128,128,128,0.04)',
                        opacity: isDragging ? 0.72 : (enabled ? 1 : 0.48),
                        cursor: canDrag ? 'grab' : 'default',
                        transition: 'border-color 120ms ease, background-color 120ms ease, opacity 120ms ease',
                      },
                    },
                      h('span', { title: canDrag ? '拖动调整优先级' : '清空搜索词后可拖动排序', style: { fontSize: '12px', opacity: canDrag ? 0.45 : 0.2, userSelect: 'none' } }, '⋮⋮'),
                      h('span', {
                        style: {
                          fontSize: '11px', fontWeight: 600, fontVariantNumeric: 'tabular-nums',
                          opacity: enabled ? 0.8 : 0.5, textAlign: 'center',
                        },
                      }, enabled ? `#${rank}` : '跳过'),
                      h('input', {
                        type: 'checkbox',
                        checked: enabled,
                        title: enabled ? '参与自动故障切换' : '已排除（不参与自动切换）',
                        onChange: () => doc.toggleNodeEnabled(name),
                        style: { cursor: 'pointer', margin: 0 },
                      }),
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
                        h('span', { title: name, style: { fontSize: '12px', fontWeight: isActive ? 600 : 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } }, name),
                        isActive && h('span', {
                          style: {
                            fontSize: '10px', padding: '1px 6px', borderRadius: '999px',
                            background: 'rgba(63,185,80,0.2)', color: COLOR_OK, fontWeight: 600, flexShrink: 0,
                          },
                        }, '当前'),
                        meta.type && h('span', {
                          style: {
                            fontSize: '10px', padding: '1px 6px', borderRadius: '999px',
                            background: 'rgba(128,128,128,0.16)', opacity: 0.72, flexShrink: 0,
                          },
                        }, meta.type)),
                      h('span', {
                        title: delayTooltip,
                        style: {
                          fontSize: '11px', fontVariantNumeric: 'tabular-nums',
                          color: delayColor(delayVal, delayOk), minWidth: '44px', textAlign: 'right',
                        },
                      }, delayText),
                      h('div', { className: 'dsh-agy-node-actions', style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                        h('button', { type: 'button', className: 'dsh-agy-btn', title: '上移', disabled: origIdx === 0, onClick: () => doc.moveItem(origIdx, origIdx - 1), style: miniBtnStyle(origIdx === 0) }, '↑'),
                        h('button', { type: 'button', className: 'dsh-agy-btn', title: '下移', disabled: origIdx === doc.nodeOrder.length - 1, onClick: () => doc.moveItem(origIdx, origIdx + 1), style: miniBtnStyle(origIdx === doc.nodeOrder.length - 1) }, '↓'),
                        h('button', { type: 'button', className: 'dsh-agy-btn', title: '置顶', disabled: origIdx === 0, onClick: () => doc.moveItem(origIdx, 0), style: miniBtnStyle(origIdx === 0) }, '顶'),
                        h('button', {
                          type: 'button',
                          className: 'dsh-agy-btn',
                          disabled: isActive || doc.switchingNode !== '',
                          onClick: () => doc.handleSelectNode(name),
                          style: { ...miniBtnStyle(isActive || doc.switchingNode !== ''), minWidth: '42px', textAlign: 'center' },
                        }, doc.switchingNode === name ? '…' : '切换')))
                  })),
              h('div', { style: { fontSize: '11px', opacity: 0.52, marginTop: '6px' } },
                searchQuery
                  ? '筛选状态下可使用 ↑/↓/顶 或切换节点；清空搜索框即可拖动排序。'
                  : '拖动条目或点 ↑/↓/顶 调整重试顺序，取消勾选则跳过该节点（默认跳过 DIRECT）。')),
          doc.clashNotice && h(NoticeBox, { notice: doc.clashNotice, style: { marginTop: '8px' } })))
    }

    /* ---------------- settings panel ---------------- */
    function Panel() {
      useMinuteTick()
      const { state, lastGood, error, attempted, refreshing, manualRefreshing } = useSubscription()
      const [busy, setBusy] = React.useState(false)
      const [modelsBusy, setModelsBusy] = React.useState(false)
      const [modelsNotice, setModelsNotice] = React.useState(null)
      const [doctorState, setDoctorState] = React.useState(null)
      const [doctorLoadError, setDoctorLoadError] = React.useState('')

      const loadDoctor = React.useCallback(async () => {
        const res = await doctorPost('/api/agy-doctor/status', {}, 'doctor')
        if (res?.ok) {
          setDoctorState(res)
          setDoctorLoadError('')
          return true
        }
        setDoctorLoadError(res?.error || '诊断服务暂不可用')
        return false
      }, [])

      React.useEffect(() => { void loadDoctor() }, [loadDoctor])

      const forceRefreshQuota = React.useCallback(async () => {
        await refresh({ force: true })
      }, [])

      const doc = useDoctorController(doctorState, loadDoctor, forceRefreshQuota)

      const data = state?.data ?? null
      const dataHasQuota = hasValidQuota(data)
      const lastGoodHasQuota = hasValidQuota(lastGood?.data)
      const usingLastGoodInPanel = !dataHasQuota && lastGoodHasQuota
      const effectiveData = dataHasQuota ? data : (lastGoodHasQuota ? lastGood.data : data)
      const loadingQuota = state === null && !error && (refreshing || !attempted)
      const hasGoodQuota = Boolean(effectiveData?.ok)
      const latestAccountErr = !dataHasQuota
        ? (data?.accounts?.find((a) => !a.ok)?.error ?? data?.error ?? null)
        : null
      const panelRefreshError = error ?? (usingLastGoodInPanel ? latestAccountErr : null)
      const staleErrorBanner = Boolean(hasGoodQuota && panelRefreshError)

      const refreshModelsNow = React.useCallback(async () => {
        setModelsBusy(true)
        setModelsNotice(null)
        try {
          const res = await doctorPost('/api/agy-doctor/models/refresh', {}, 'models')
          if (res?.ok) {
            setDoctorState((prev) => ({
              ...(prev ?? {}),
              models: Array.isArray(res.models) ? res.models : (prev?.models ?? []),
              modelsMeta: res.modelsMeta ?? prev?.modelsMeta ?? null,
            }))
            const count = Array.isArray(res.models) ? res.models.length : 0
            setModelsNotice({ kind: 'ok', text: res.changed ? `已同步 ${count} 个模型` : `已是最新（${count} 个）` })
          } else {
            setModelsNotice({
              kind: 'error',
              text: res?.error ? `拉取失败：${formatClientApiError(res.error, 'models')}` : '拉取失败，已保留现有模型列表',
            })
          }
        } finally {
          setModelsBusy(false)
        }
      }, [])

      const manualRefresh = async () => {
        setBusy(true)
        try {
          await Promise.all([refresh({ force: true }), refreshModelsNow()])
          await loadDoctor()
        } finally {
          setBusy(false)
        }
      }

      const authInfo = doctorState?.lastReport?.auth
      const runtime = doctorState?.runtime
      const clash = doc.clash
      const proxy = doctorState?.proxy
      const ps = doctorState?.proxySettings
      const isLocal = runtime?.mode === 'local' || (!runtime && effectiveData?.accounts?.[0]?.security?.transport === 'local')
      const accounts = hasGoodQuota
        ? (Array.isArray(effectiveData.accounts) && effectiveData.accounts.length > 0
          ? effectiveData.accounts
          : [{ name: 'Antigravity', ok: effectiveData.ok, error: effectiveData.error, groups: effectiveData.groups, gemini: effectiveData.gemini, account: effectiveData.account }])
        : []
      const primaryAccount = accounts[0] ?? null
      const singleRouteFailed = accounts.length === 1 && primaryAccount && !primaryAccount.ok

      let subtitle
      if (loadingQuota) {
        subtitle = authInfo?.email
          ? `已登录（${authInfo.email}）· 正在读取额度…`
          : '正在读取订阅额度…'
      } else if (!hasGoodQuota) {
        subtitle = '订阅额度暂不可用（详见下方）'
      } else if (effectiveData.account?.email) {
        subtitle = effectiveData.account.email
      } else if (singleRouteFailed) {
        subtitle = /登录|agy login|auth/i.test(String(primaryAccount.error ?? ''))
          ? 'agy 登录已失效，需重新授权'
          : '订阅额度暂不可用（详见下方）'
      } else if (authInfo?.status === 'signed_in') {
        subtitle = authInfo.email ? `已登录（${authInfo.email}）` : '已登录'
      } else if (authInfo?.status === 'logged_out') {
        subtitle = 'agy 登录已失效，需重新授权'
      } else if (isLocal) {
        subtitle = `本机 agy 通道${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}`
      } else {
        subtitle = '通道已注册'
      }

      const stamp = hasGoodQuota ? (state?.data?.ok ? state.at : lastGood?.at) : state?.at
      const headerTimeText = stamp ? ago(stamp) : (loadingQuota ? '加载中…' : (error ? '读取失败' : '尚未更新'))

      const header = h('div', {
        style: {
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          gap: '16px', flexWrap: 'wrap',
        },
      },
        h('div', { style: { minWidth: 0, flex: '1 1 220px' } },
          h('div', { style: { fontSize: '15px', fontWeight: 600 } }, (!loadingQuota && !hasGoodQuota) ? 'Antigravity（离线）' : 'Antigravity'),
          h('div', {
            style: {
              fontSize: '12px',
              opacity: authInfo?.status === 'logged_out' ? 1 : 0.65,
              color: authInfo?.status === 'logged_out' ? COLOR_ERR : 'inherit',
              marginTop: '2px',
              overflowWrap: 'anywhere',
            },
          }, subtitle)),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 } },
          h('span', { style: { fontSize: '11px', opacity: 0.55 } }, headerTimeText),
          h('button', {
            type: 'button',
            className: 'dsh-agy-btn',
            onClick: manualRefresh,
            disabled: busy || manualRefreshing,
            style: btnStyle(busy || manualRefreshing),
          }, (busy || manualRefreshing) ? '刷新中…' : '刷新')))

      const displayModels = Array.isArray(doctorState?.models) && doctorState.models.length > 0
        ? doctorState.models
        : (Array.isArray(effectiveData?.models) ? effectiveData.models : [])
      const modelsMeta = doctorState?.modelsMeta ?? runtime?.modelsMeta ?? null
      const modelsSourceLabel = {
        'live-acp': '实时拉取 · ACP',
        'live-cli': '实时拉取 · CLI',
        'live-bridge': '实时拉取 · 桥接',
        'disk-cache': '本地缓存',
        'config-seed': '配置兜底',
        'config-static': '静态配置',
        empty: '等待拉取',
      }[modelsMeta?.source] ?? ''

      const renderAccountQuota = (account) => {
        if (!account.ok) {
          return h('div', {
            style: {
              ...card, fontSize: '12px', opacity: 0.85,
              display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap',
            },
          },
            h('span', { style: { minWidth: 0, flex: '1 1 200px', overflowWrap: 'anywhere' } }, formatClientApiError(account.error ?? '这条线路暂时没有额度数据', 'quota')),
            h('button', { type: 'button', className: 'dsh-agy-btn', onClick: forceRefreshQuota, disabled: manualRefreshing, style: miniBtnStyle(manualRefreshing) }, manualRefreshing ? '刷新中…' : '重试读取'))
        }
        const groups = Array.isArray(account.groups) && account.groups.length > 0
          ? account.groups
          : (account.gemini ? [{
            name: account.gemini.name || 'Gemini 模型',
            windows: [account.gemini.fiveHour, account.gemini.weekly].filter(Boolean),
          }] : [])

        if (groups.length === 0) {
          return h('div', { style: { ...card, fontSize: '12px', opacity: 0.65 } }, '暂无额度分组数据')
        }

        return h('div', { style: { display: 'grid', gap: '12px' } },
          groups.map((group) => {
            const windows = Array.isArray(group.windows) ? group.windows : []
            const five = windows.find((w) => w.window === '5h') ?? null
            const weekly = windows.find((w) => w.window === 'weekly') ?? null
            const extras = windows.filter((w) => w !== five && w !== weekly)
            const groupTitle = formatGroupName(group.name)
            return h('div', { key: group.name || groupTitle },
              groups.length > 1 && h('div', {
                style: { fontSize: '12px', fontWeight: 500, opacity: 0.75, marginBottom: '6px' },
              }, groupTitle),
              h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' } },
                h(WindowCard, { title: '五小时额度', bucket: five }),
                h(WindowCard, { title: '周额度', bucket: weekly }),
                ...extras.map((extra, idx) => h(WindowCard, { key: extra.id ?? extra.window ?? idx, title: formatWindowLabel(extra), bucket: extra }))))
          }))
      }

      const sysTag = ps ? (ps.systemProxy?.enabled ? '系统代理已开' : '系统代理已关') : ''
      const clashSummary = ps
        ? `${ps.effective?.label || ps.modeLabel}${sysTag ? ` · ${sysTag}` : ''}`
        : (clash.available
          ? `当前：${clash.activeNode || '-'} · ${doc.doctorEnabled ? '自动修复已开' : '自动修复已关'}`
          : (doc.doctorEnabled ? 'Clash 未连接 · 自动修复已开' : '自动修复已关'))
      const logsSummary = doc.history.length > 0 ? `${doc.history.length} 条记录` : '暂无记录'
      const modelsSummary = modelsNotice?.text
        || `${displayModels.length} 个模型${modelsSourceLabel ? ` · ${modelsSourceLabel}` : ''}`
      const warningCount = Array.isArray(proxy?.warnings) ? proxy.warnings.length : 0
      const connSummary = warningCount > 0
        ? `⚠ ${warningCount} 条代理提示`
        : isLocal
          ? `本机直启${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}`
          : 'SSH 远端模式'

      const eff = ps?.effective ?? null
      const connectionProxyText = eff
        ? `${eff.label || ps.modeLabel}${eff.upstreamMaskedUrl ? `（${eff.upstreamMaskedUrl}）` : ''}${eff.isolatedFromSystemProxy ? ' · 免系统代理' : ''}${eff.fallbackUsed ? ' · 已降级为主 Clash' : ''}${eff.error ? `（异常：${eff.error}）` : ''}`
        : (clash?.available
          ? `Clash · 组 ${clash.group} · 当前 ${clash.activeNode || '-'}（${proxy?.tunDirect ? 'TUN 直通' : `端口 ${proxy?.port || clash.mixedPort || '-'}`}，自动匹配）`
          : proxy?.port > 0
            ? `${proxy.host || '127.0.0.1'}:${proxy.port}（${proxy.sourceLabel || proxy.source}）`
            : '未检测到本地代理（可在「代理与节点优先级」选择独享节点、自定义代理或直连）')

      return h('div', { style: { maxWidth: '720px' } },
        header,

        /* 1. Diagnosis stays on top (compact summary + collapsible 4-layer details) */
        h(TopDiagnosisSection, {
          doc,
          doctorState,
          doctorLoadError,
          onReloadDoctor: loadDoctor,
          quotaState: state,
        }),

        /* 2. Quota moved right below Diagnosis */
        h('div', { 'data-section': 'quota' },
          h(SectionTitle, { marginTop: '16px' }, '订阅额度'),
          staleErrorBanner && h(NoticeBox, {
            style: { marginBottom: '10px' },
            notice: {
              kind: 'warn',
              text: `最近一次刷新失败：${formatClientApiError(panelRefreshError ?? '读取失败', 'quota')}（当前展示上次缓存）`,
            },
            action: h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              onClick: forceRefreshQuota,
              disabled: manualRefreshing,
              style: miniBtnStyle(manualRefreshing),
            }, manualRefreshing ? '刷新中…' : '重试读取'),
          }),
          loadingQuota
            ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' } },
              h('div', { style: { ...card, height: '96px', opacity: 0.5, fontSize: '12px', display: 'flex', alignItems: 'center' } }, '正在读取订阅额度…'),
              h('div', { style: { ...card, height: '96px', opacity: 0.35 } }))
            : !hasGoodQuota
              ? h('div', { 'data-quota-error': 'true', style: { ...card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
                h('span', { style: { fontSize: '12px', opacity: 0.85, minWidth: 0, flex: '1 1 200px', overflowWrap: 'anywhere' } }, formatClientApiError(error ?? data?.error ?? '暂时读不到订阅额度', 'quota')),
                h('button', { type: 'button', className: 'dsh-agy-btn', onClick: forceRefreshQuota, disabled: manualRefreshing, style: miniBtnStyle(manualRefreshing) }, manualRefreshing ? '刷新中…' : '重试读取'))
              : h('div', { style: { display: 'grid', gap: '14px' } },
                accounts.map((account) => h('div', { key: account.id ?? account.provider ?? account.name },
                  (accounts.length > 1 || account.account?.email || !account.ok) && h('div', {
                    style: {
                      display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                      gap: '12px', marginBottom: '6px',
                    },
                  },
                    h('span', { style: { fontSize: '12px', fontWeight: 600, opacity: 0.85 } }, account.name ?? 'Antigravity'),
                    h('span', { style: { fontSize: '11px', opacity: 0.55, color: account.ok ? 'inherit' : COLOR_WARN } },
                      account.ok ? (account.account?.email ?? '') : '读取异常')),
                  renderAccountQuota(account))))),

        /* 3. Secondary / verbose sections collapsed by default */
        h('div', { 'data-section': 'collapsibles', style: { display: 'grid', gap: '8px', marginTop: '16px' } },
          /* Repair & diagnostic log — hidden by default */
          h(CollapsibleSection, {
            id: 'logs',
            title: '排查日志',
            summary: logsSummary,
            defaultOpen: false,
          },
            doc.history.length > 0
              ? h('div', { style: { display: 'grid', gap: '6px' } },
                doc.history.map((item, i) => h('div', {
                  key: `${item.at}-${i}`,
                  style: {
                    display: 'grid', gridTemplateColumns: '62px 10px 1fr',
                    gap: '8px', alignItems: 'baseline', fontSize: '12px',
                    paddingTop: i === 0 ? 0 : '6px',
                    borderTop: i === 0 ? 'none' : '1px solid rgba(128,128,128,0.12)',
                  },
                },
                  h('span', { style: { fontSize: '11px', opacity: 0.55, fontVariantNumeric: 'tabular-nums' } }, shortTime(item.at)),
                  h(StatusDot, { color: item.ok ? COLOR_OK : COLOR_ERR, size: 7 }),
                  h('span', { style: { opacity: 0.88, minWidth: 0, overflowWrap: 'anywhere' } }, item.summary || item.rootCause))))
              : h('div', { style: { fontSize: '12px', opacity: 0.6 } }, '暂无诊断或自动修复记录（仅在对话报错或手动点击诊断时生成）。')),

          /* Proxy, policy & Clash node priority — hidden by default */
          h(CollapsibleSection, {
            id: 'clash',
            title: '代理与节点优先级',
            summary: clashSummary,
            summaryColor: ps?.effective?.error ? COLOR_ERR : (ps?.effective?.fallbackUsed ? COLOR_WARN : undefined),
            defaultOpen: false,
          }, h(ClashPolicyBody, { doc })),

          /* Models list — hidden by default */
          h(CollapsibleSection, {
            id: 'models',
            title: '模型列表',
            summary: modelsSummary,
            summaryColor: modelsNotice?.kind === 'error' ? COLOR_ERR : undefined,
            defaultOpen: false,
            action: h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              onClick: refreshModelsNow,
              disabled: modelsBusy || busy,
              style: miniBtnStyle(modelsBusy || busy),
            }, modelsBusy ? '拉取中…' : '刷新模型'),
          },
            h('div', { style: { display: 'grid', gap: '8px' } },
              modelsNotice && h(NoticeBox, { notice: modelsNotice }),
              displayModels.length > 0
                ? h('div', { style: { display: 'grid', gap: '7px' } },
                  displayModels.map((model) => h('div', {
                    key: `${model.provider ?? ''}-${model.id}`,
                    style: {
                      display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                      gap: '10px', flexWrap: 'wrap', padding: '8px 10px',
                      borderRadius: '8px', border: '1px solid rgba(128,128,128,0.16)',
                      background: 'rgba(128,128,128,0.04)',
                    },
                  },
                    h('div', { style: { minWidth: 0 } },
                      h('div', { style: { fontSize: '12px', fontWeight: 500, overflowWrap: 'anywhere' } }, model.name),
                      h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '1px', overflowWrap: 'anywhere' } }, model.id)),
                    h('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap' } },
                      (model.efforts ?? []).length > 0
                        ? model.efforts.map((effort) => {
                          const isDefault = effort === model.defaultEffort
                          const effortText = model.effortLabels?.[effort] || effort
                          return h('span', {
                            key: effort,
                            title: isDefault ? `上游默认思考强度（${effort}）` : (effortText !== effort ? effort : undefined),
                            style: {
                              fontSize: '11px', padding: '1px 7px', borderRadius: '999px',
                              background: isDefault ? 'rgba(88,166,255,0.18)' : 'rgba(128,128,128,0.16)',
                              border: isDefault ? '1px solid rgba(88,166,255,0.45)' : '1px solid transparent',
                              opacity: isDefault ? 0.95 : 0.8,
                            },
                          }, effortText)
                        })
                        : h('span', { style: { fontSize: '11px', opacity: 0.4 } }, '无档位')))))
                : h('div', { style: { fontSize: '12px', opacity: 0.65, overflowWrap: 'anywhere' } },
                  modelsBusy
                    ? '正在从上游动态发现模型列表…'
                    : modelsMeta?.lastError
                      ? `模型拉取失败：${formatClientApiError(modelsMeta.lastError, 'models')}`
                      : (!doctorState && !effectiveData)
                        ? '正在从上游动态发现模型列表…'
                        : '暂无可用模型（可点击右上角「刷新模型」重新拉取）。'))),

          /* Connection & security details — hidden by default */
          h(CollapsibleSection, {
            id: 'connection',
            title: '连接与安全详情',
            summary: connSummary,
            summaryColor: warningCount > 0 ? COLOR_WARN : undefined,
            defaultOpen: false,
          },
            isLocal
              ? h('div', null,
                h(Line, { label: '通路' }, `本机官方 agy acp${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}${runtime?.launchKind === 'native-local' ? ' · 零配置原生直启' : runtime?.launchKind === 'command-local' ? ' · 环境变量启动' : ''}`),
                h(Line, { label: '工具' }, `本机回环 MCP 桥（127.0.0.1:${runtime?.mcpPort || '-'}）`),
                h(Line, { label: '代理' }, connectionProxyText),
                h(Line, { label: '额度' }, '复用本机常驻 agy acp 通道读取 /usage（无弹窗、无需额外部署桥接）'),
                h(Line, { label: '凭证' }, '登录态保留在本机官方 agy CLI 中，不写进插件'),
                h(Line, { label: '数据' }, '提示词不记录；每个会话使用独立 bearer'),
                warningCount > 0 && h('div', {
                  style: { marginTop: '8px', fontSize: '11px', color: COLOR_WARN, lineHeight: 1.5 },
                }, proxy.warnings.map((w, i) => h('div', { key: i }, `⚠ ${w}`))),
                h('div', { style: { fontSize: '11px', opacity: 0.48, marginTop: '8px' } },
                  '代理配置与节点优先级保存在 ~/.dsh/antigravity-acp.local.json，热切换无需重启对话。'))
              : h('div', null,
                h(Line, { label: '通路' }, 'SSH 上的官方 agy acp'),
                h(Line, { label: '工具' }, '经反向隧道回到运行 DSH 的这台机器上执行'),
                h(Line, { label: '凭证' }, '登录态只留在远端的官方进程里'),
                h(Line, { label: '认证' }, '由本机 SSH 配置决定，不写进插件'),
                h(Line, { label: '数据' }, '提示词不记录；每个会话使用独立 bearer'),
                h('div', { style: { fontSize: '11px', opacity: 0.48, marginTop: '8px' } },
                  '数据来自服务器上 Antigravity CLI 自己的 /usage 与 models 命令。')))),
      )
    }

    /* ---------------- composer badge & shared styles ---------------- */
    const BADGE_STYLE_ID = 'dsh-agy-quota-badge-style'
    const BADGE_STYLE_CSS = [
      '@keyframes dsh-agy-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }',
      '.dsh-agy-badge {',
      '  display: inline-flex; align-items: center; gap: 5px;',
      '  font-size: 12px; line-height: 1.4; padding: 2px 6px;',
      '  border-radius: 6px; border: none; background: transparent; color: inherit;',
      '  opacity: 0.72; white-space: nowrap; font-variant-numeric: tabular-nums;',
      '  cursor: pointer; transition: opacity 150ms ease, background-color 150ms ease;',
      '}',
      '.dsh-agy-badge:hover:not(:disabled) { opacity: 0.98; background: rgba(128,128,128,0.14); }',
      '.dsh-agy-badge:active:not(:disabled) { background: rgba(128,128,128,0.22); }',
      '.dsh-agy-badge:focus-visible { outline: 1px solid rgba(128,128,128,0.55); outline-offset: 1px; }',
      '.dsh-agy-badge[data-busy="true"] { cursor: progress; opacity: 0.88; }',
      '.dsh-agy-spin { animation: dsh-agy-spin 0.85s linear infinite; transform-origin: center; }',
      '.dsh-agy-icon-ok { stroke: var(--dsh-color-success, var(--dsh-success, #3fb950)); }',
      '.dsh-agy-icon-warn { stroke: var(--dsh-color-warning, var(--dsh-warning, #d29922)); }',
      '.dsh-agy-btn { transition: background-color 140ms ease, border-color 140ms ease, opacity 140ms ease; }',
      '.dsh-agy-btn:hover:not(:disabled) { background: rgba(128,128,128,0.14) !important; }',
      '.dsh-agy-btn:active:not(:disabled) { background: rgba(128,128,128,0.22) !important; }',
      '.dsh-agy-btn:focus-visible { outline: 2px solid var(--dsh-color-info, rgba(88,166,255,0.7)); outline-offset: 1px; }',
      '.dsh-agy-collapse-btn:hover { background: rgba(128,128,128,0.08) !important; }',
      '.dsh-agy-collapse-btn:focus-visible { outline: 2px solid var(--dsh-color-info, rgba(88,166,255,0.7)); outline-offset: -1px; }',
      '.dsh-agy-select {',
      '  background: var(--dsh-surface-subtle, var(--dsh-bg-secondary, rgba(128,128,128,0.12)));',
      '  color: var(--dsh-text-primary, inherit);',
      '  border: 1px solid var(--dsh-border-default, rgba(128,128,128,0.32));',
      '}',
      '.dsh-agy-select option {',
      '  background-color: var(--dsh-surface-elevated, var(--dsh-bg-primary, Canvas));',
      '  color: var(--dsh-text-primary, CanvasText);',
      '}',
      '@media (max-width: 560px) {',
      '  .dsh-agy-node-row { grid-template-columns: 14px 26px 16px minmax(0, 1fr) auto !important; }',
      '  .dsh-agy-node-actions { grid-column: 1 / -1; justify-content: flex-end; }',
      '}',
      '[class*="turnErrorMessage"] { white-space: pre-line; line-height: 1.55; }',
    ].join('\n')

    function ensureBadgeStyles() {
      if (typeof document === 'undefined' || !document.head) return null
      let style = document.getElementById(BADGE_STYLE_ID)
      if (style) {
        style.textContent = BADGE_STYLE_CSS
        return style
      }
      style = document.createElement('style')
      style.id = BADGE_STYLE_ID
      style.textContent = BADGE_STYLE_CSS
      document.head.appendChild(style)
      return style
    }

    function installBadgeStyles() {
      const style = ensureBadgeStyles()
      return () => {
        if (!style) return
        try {
          if (typeof style.remove === 'function') style.remove()
          else style.parentNode?.removeChild?.(style)
        } catch {}
      }
    }

    function RefreshIcon({ spinning = false }) {
      return h('svg', {
        width: 12,
        height: 12,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        className: spinning ? 'dsh-agy-spin' : undefined,
        style: { flexShrink: 0, opacity: spinning ? 0.95 : 0.6 },
      },
        h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.45-3.72' }),
        h('path', { d: 'M13.5 2.5v2.8h-2.8' }),
      )
    }

    function CheckIcon() {
      return h('svg', {
        width: 12,
        height: 12,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: '#3fb950',
        className: 'dsh-agy-icon-ok',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { flexShrink: 0 },
      },
        h('path', { d: 'M3.2 8.4l3.1 3.1 6.5-6.8' }),
      )
    }

    function WarnIcon() {
      return h('svg', {
        width: 12,
        height: 12,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: '#d29922',
        className: 'dsh-agy-icon-warn',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { flexShrink: 0 },
      },
        h('circle', { cx: 8, cy: 8, r: 5.8 }),
        h('path', { d: 'M8 5.2v3.3' }),
        h('path', { d: 'M8 10.9h.01' }),
      )
    }

    function pickAccount(accounts, provider) {
      if (!Array.isArray(accounts) || accounts.length === 0) return null
      return accounts.find((account) => account.provider === provider)
        ?? (provider === 'antigravity' ? accounts[0] : null)
    }

    function pickWindowPair(account, currentModel) {
      if (!account?.ok) return null
      if (/claude|gpt/i.test(currentModel) && account.claude) return account.claude
      if (currentModel && Array.isArray(account.groups)) {
        const needle = currentModel.toLowerCase()
        const matched = account.groups.find((g) => String(g?.description ?? '').toLowerCase().includes(needle))
        if (matched && /claude|gpt/i.test(String(matched.name ?? '')) && account.claude) return account.claude
      }
      return account.gemini ?? null
    }

    function isAntigravityProvider(provider, accounts) {
      if (!provider) return false
      if (provider === 'antigravity') return true
      return Array.isArray(accounts) && accounts.some((account) => account.provider === provider)
    }

    function Badge({ directory }) {
      useMinuteTick()
      const { state, lastGood, error, manualRefreshing } = useSubscription()
      const modelState = React.useSyncExternalStore(
        (listener) => directory.subscribe(listener),
        () => directory.getSnapshot(),
        () => directory.getSnapshot(),
      )
      const provider = modelState?.current?.provider
      const currentModel = String(modelState?.current?.model ?? modelState?.current?.id ?? '')
      const [feedback, setFeedback] = React.useState('idle')
      const [feedbackError, setFeedbackError] = React.useState(null)
      const mountedRef = React.useRef(true)
      const timerRef = React.useRef(null)
      const providerRef = React.useRef(provider)
      const currentModelRef = React.useRef(currentModel)
      providerRef.current = provider
      currentModelRef.current = currentModel

      React.useEffect(() => {
        ensureBadgeStyles()
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (timerRef.current) {
            window.clearTimeout(timerRef.current)
            timerRef.current = null
          }
        }
      }, [])

      React.useEffect(() => {
        setFeedback('idle')
        setFeedbackError(null)
      }, [provider])

      const data = state?.data ?? null
      const accounts = accountsOf(data)
      const fallbackAccounts = accountsOf(lastGood?.data)
      if (!isAntigravityProvider(provider, accounts) && !isAntigravityProvider(provider, fallbackAccounts)) {
        return null
      }
      if (state === null && lastGood === null && !error && !feedbackError) return null

      const liveAccount = data?.ok ? pickAccount(accounts, provider) : null
      const fallbackAccount = lastGood?.data?.ok ? pickAccount(fallbackAccounts, provider) : null
      const livePair = pickWindowPair(liveAccount, currentModel)
      const fallbackPair = pickWindowPair(fallbackAccount, currentModel)
      const activePair = (livePair?.fiveHour || livePair?.weekly) ? livePair : fallbackPair
      const usingFallback = activePair !== null && activePair !== livePair

      const latestErr = !data?.ok
        ? (error ?? data?.error ?? null)
        : (liveAccount && !liveAccount.ok ? (liveAccount.error ?? '读取失败') : (error ?? null))
      const rawDisplayErr = feedback === 'err'
        ? (feedbackError || latestErr || '刷新失败')
        : (usingFallback || !activePair || Boolean(error) ? latestErr : null)
      const displayErr = rawDisplayErr ? formatClientApiError(rawDisplayErr, 'quota') : null

      if (!activePair && !displayErr) return null

      const handleRefresh = async (event) => {
        event?.stopPropagation?.()
        if (manualRefreshing) return
        if (timerRef.current) {
          window.clearTimeout(timerRef.current)
          timerRef.current = null
        }
        setFeedback('idle')
        setFeedbackError(null)
        const result = await refresh({ force: true })
        if (!mountedRef.current) return
        const latestProvider = providerRef.current
        const latestModel = currentModelRef.current
        const nextAccounts = accountsOf(result?.data)
        const nextSelected = pickAccount(nextAccounts, latestProvider)
        const nextPair = pickWindowPair(nextSelected, latestModel)
        const succeeded = Boolean(result?.ok && nextSelected?.ok && (nextPair?.fiveHour || nextPair?.weekly))
        if (succeeded) {
          setFeedback('ok')
          timerRef.current = window.setTimeout(() => {
            if (mountedRef.current) setFeedback('idle')
            timerRef.current = null
          }, 1800)
        } else {
          setFeedback('err')
          setFeedbackError(formatClientApiError(nextSelected?.error || result?.error || '额度刷新失败', 'quota'))
        }
      }

      const five = activePair?.fiveHour ?? null
      const weekly = activePair?.weekly ?? null
      const parts = []
      if (five) parts.push(`五小时额度 ${percent(five.remaining)}`)
      if (weekly) parts.push(`周额度 ${percent(weekly.remaining)}`)
      const label = parts.length > 0 ? parts.join(' · ') : (manualRefreshing ? '刷新额度中…' : '额度异常')

      const detailLines = []
      if (activePair) {
        const groupHeading = formatGroupName(activePair.name)
        detailLines.push(`${groupHeading}${usingFallback ? '（上次缓存）' : ''}`)
      }
      for (const bucket of [five, weekly].filter(Boolean)) {
        detailLines.push(`${formatWindowLabel(bucket)}：剩余 ${percent(bucket.remaining)}，${remainingText(bucket.resetTime)}`)
      }
      const stamp = usingFallback ? lastGood?.at : state?.at
      if (manualRefreshing) detailLines.push('正在刷新额度…')
      else if (displayErr) detailLines.push(`刷新失败：${displayErr}（单击重试）`)
      else if (feedback === 'ok') detailLines.push('已刷新（刚刚更新）· 单击再次刷新')
      else detailLines.push(`${ago(stamp)} · 单击刷新额度`)

      const icon = manualRefreshing
        ? h(RefreshIcon, { spinning: true })
        : displayErr
          ? h(WarnIcon)
          : feedback === 'ok'
            ? h(CheckIcon)
            : h(RefreshIcon, { spinning: false })

      return h('button', {
        type: 'button',
        className: 'dsh-agy-badge',
        title: detailLines.join('\n'),
        disabled: manualRefreshing,
        'aria-label': `刷新 Antigravity 额度（${label}）`,
        'aria-busy': manualRefreshing ? 'true' : undefined,
        'data-busy': manualRefreshing ? 'true' : undefined,
        'data-status': manualRefreshing ? 'refreshing' : (displayErr ? 'error' : feedback),
        onMouseDown: (event) => { event.preventDefault() },
        onClick: handleRefresh,
      },
        h('span', null, label),
        icon,
      )
    }

    return {
      inject: ['slots', 'modelDirectories'],
      apply(ctx) {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => installBadgeStyles())
        } else {
          ensureBadgeStyles()
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'agy-subscription',
          order: 17,
          label: () => 'Antigravity 订阅',
        }, Panel))

        const install = (scope) => {
          let modelDirectories
          try { modelDirectories = scope.get?.('modelDirectories') ?? ctx.get?.('modelDirectories') } catch { modelDirectories = undefined }
          if (!modelDirectories?.directoryFor) return
          scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'agy-subscription-quota',
            order: 17,
            inject: (sessionId) => ({ directory: modelDirectories.directoryFor(sessionId).store }),
          }, Badge))
        }

        try {
          const remote = ctx.get?.('remote.session')
          if (remote === undefined) install(ctx)
          else ctx.inject(['remote.session'], install)
        } catch {
          install(ctx)
        }
      },
    }
  },
})
