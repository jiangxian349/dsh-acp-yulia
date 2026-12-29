window.__ModuleLoader__.load({
  id: 'dsh-acp-yulia',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // This small client-side history survives an unresponsive backend. Record
    // timing and fixed operation names only, never a body or error message.
    const recentReads = []
    function traceRead(operation) {
      const started = Date.now()
      const item = { at: new Date(started).toISOString(), operation, state: 'pending' }
      recentReads.push(item)
      if (recentReads.length > 32) recentReads.shift()
      return (ok, status) => {
        item.state = ok ? 'ok' : 'failed'
        item.elapsedMs = Math.max(0, Date.now() - started)
        if (Number.isInteger(status)) item.http = status
      }
    }

    const LOG_PLUGIN = 'dsh-acp-yulia'
    async function collectLogs(controller) {
      const { signal } = controller
      let interrupt
      const cancelled = new Promise(resolve => {
        interrupt = () => resolve({ unavailable: 'timeout' })
        signal.addEventListener('abort', interrupt, { once: true })
      })
      const timer = window.setTimeout(() => controller.abort(), 5000)
      const read = async () => {
        const response = await fetch('/api/agy-doctor/logs', {
          method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
          cache: 'no-store', signal,
        })
        if (!response.ok) return { unavailable: 'http', http: response.status }
        const data = await response.json().catch(() => null)
        if (!data?.ok || data.report?.schema !== 1 || data.report.plugin !== LOG_PLUGIN) {
          return { unavailable: 'invalid_response' }
        }
        return { server: data.report }
      }
      try {
        return await Promise.race([read().catch(() => ({ unavailable: 'network' })), cancelled])
      } finally {
        window.clearTimeout(timer)
        signal.removeEventListener('abort', interrupt)
      }
    }

    async function downloadLogs(data) {
      const exportedAt = new Date().toISOString()
      const name = LOG_PLUGIN + '-logs-' + exportedAt.replace(/[:.]/g, '-') + '.json'
      const requests = recentReads.map(item => item.state === 'pending'
        ? { ...item, elapsedMs: Math.max(0, Date.parse(exportedAt) - Date.parse(item.at)) } : item)
      const contents = { plugin: LOG_PLUGIN, exportedAt, client: { requests }, ...data }
      const mediaType = 'application/json'
      const blob = new window.Blob([JSON.stringify(contents, null, 2) + '\n'], { type: mediaType })
      const url = window.URL.createObjectURL(blob)
      const desktop = window.dshDesktop?.fileActions
      if (typeof desktop?.save === 'function') {
        try {
          const result = await desktop.save({ url, name, mediaType, mode: 'download' })
          if (result?.status === 'cancelled') return '已取消导出'
          if (result?.status !== 'saved') throw new Error('save')
          const filename = result.path?.split(/[\\/]/).pop() || name
          return '已保存到下载文件夹 · ' + filename
        } finally {
          window.URL.revokeObjectURL(url)
        }
      }
      // Web clients have no access to the Desktop save bridge.
      try {
        const a = document.createElement('a')
        a.href = url
        a.download = name
        document.body.appendChild(a)
        try { a.click() } finally { a.remove() }
        return '已请求下载 · ' + name
      } finally {
        window.setTimeout(() => window.URL.revokeObjectURL(url), 1000)
      }
    }

    function useLogExport() {
      const active = React.useRef(null)
      const [state, setState] = React.useState(null)
      React.useEffect(() => () => {
        const pending = active.current
        active.current = null
        pending?.abort()
      }, [])
      const save = async () => {
        if (active.current) return
        const controller = new window.AbortController()
        active.current = controller
        setState({ busy: true })
        try {
          const data = await collectLogs(controller)
          if (active.current !== controller) return
          const result = await downloadLogs(data)
          if (active.current === controller) {
            const partial = data.unavailable && result !== '已取消导出'
            setState({ text: (partial ? '插件接口不可用，仅含界面请求记录。' : '') + result, partial })
          }
        } catch {
          if (active.current === controller) setState({ error: true, text: '导出失败，请检查下载权限或磁盘空间后重试。' })
        } finally {
          if (active.current === controller) active.current = null
        }
      }
      return {
        button: h('button', {
          type: 'button', className: 'dsh-agy-btn', 'data-action': 'export-logs',
          title: '保存本机诊断与连接记录。排除聊天内容、工具参数、账号和节点地址。',
          disabled: !!state?.busy, 'aria-busy': !!state?.busy, onClick: save,
        }, state?.busy ? '导出中…' : '导出详细日志'),
        notice: state?.text && h('div', {
          role: state.error ? 'alert' : 'status', 'data-log-notice': true,
          style: { fontSize: '12px', marginBottom: '8px', overflowWrap: 'anywhere',
            color: state.error ? COLOR_ERR : state.partial ? COLOR_WARN : COLOR_MUTED },
        }, state.text),
      }
    }

    const CACHE_KEY = 'dsh.agy.subscription.snapshot.v2'
    const FRESH_MS = 60_000
    const POLL_MS = 300_000
    const MINUTE_TICK_MS = 60_000
    const STALE_RESYNC_MS = 1_500
    const MAX_STALE_RESYNC_PER_STAMP = 2

    /* ---------------- semantic theme tokens ---------------- */
    const COLOR_OK = 'var(--ya-ok, var(--dsh-color-success, #3fb950))'
    const COLOR_WARN = 'var(--ya-warn, var(--dsh-color-warning, #d29922))'
    const COLOR_ERR = 'var(--ya-err, var(--dsh-color-danger, #f85149))'
    const COLOR_INFO = 'var(--ya-info, #58a6ff)'
    const COLOR_MUTED = 'var(--ya-dim, var(--dsh-text-muted, #8b8b8b))'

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
    const requests = new Set()
    const quotaRead = {}
    let disposed = false

    // A bridge may ignore AbortSignal or stall while streaming a JSON body.
    // Bound both phases and release the caller even with such a bridge.
    async function post(path, payload, budget, owner) {
      if (disposed) throw new Error('插件已卸载')
      owner?.cancel?.()
      const done = traceRead(path.slice('/api/'.length))
      const controller = window.AbortController ? new window.AbortController() : null
      let cancel
      const cancelled = new Promise((_, reject) => {
        cancel = (message = '请求已取消') => {
          const error = new Error(message)
          if (message.startsWith('请求超时')) error.name = 'TimeoutError'
          reject(error)
          controller?.abort()
        }
      })
      if (owner) owner.cancel = cancel
      requests.add(cancel)
      const timer = window.setTimeout(() => cancel('请求超时，请稍后刷新状态'), budget)
      try {
        const read = (async () => {
          const response = await fetch(path, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload), signal: controller?.signal,
          })
          const data = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
          return { response, data }
        })()
        const result = await Promise.race([read, cancelled])
        done(result.response.ok && result.data?.ok !== false, result.response.status)
        return result
      } catch (error) {
        done(false)
        throw error
      } finally {
        window.clearTimeout(timer)
        requests.delete(cancel)
        if (owner?.cancel === cancel) owner.cancel = null
      }
    }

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

    function useMinuteTick(enabled = true) {
      const [, tick] = React.useReducer((x) => x + 1, 0)
      React.useEffect(() => enabled ? subscribeMinuteTick(tick) : undefined, [enabled])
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
      if (inFlight) {
        requestSeq++
        quotaRead.cancel?.()
        inFlight = null
        inFlightForce = false
      }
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

    async function refresh({ force = false, routeChanged = false } = {}) {
      if (disposed) return { ok: false, stale: true }
      if (!routeChanged && inFlight && (!force || inFlightForce)) return inFlight
      clearStaleSync()
      const seq = ++requestSeq
      const task = (async () => {
        try {
          const { response, data } = await post('/api/agy-subscription/status', force ? { force: true } : {}, 150_000, quotaRead)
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
          return { ok: false, data: null, error: err, stale: seq !== requestSeq }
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

    function useSubscription(enabled = true, provider) {
      const [, bump] = React.useReducer((x) => x + 1, 0)
      React.useEffect(() => {
        if (!enabled) return
        const off = subscribe(bump)
        // A restored browser snapshot may predate a newly added account.
        // Ask the server once for that provider even when the snapshot is fresh.
        if (provider && snapshot?.data?.ok && !pickAccount(accountsOf(snapshot.data), provider)) void refresh()
        else ensureFresh()
        return off
      }, [enabled, provider])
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
    async function doctorPost(apiPath, payload = {}, subject = 'doctor', owner) {
      try {
        const budget = apiPath.endsWith('/providers') ? 5_000
          : apiPath.endsWith('/status') ? 20_000
          : apiPath.endsWith('/clash/test') && !payload.nodes ? 1_200_000
          : /\/(check|repair|refresh|sync)$/.test(apiPath) ? 150_000 : 30_000
        const { response, data } = await post(apiPath, payload, budget, owner)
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
          timedOut: error?.name === 'TimeoutError',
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
        if (!Number.isFinite(d.getTime())) return ''
        return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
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
        role: obj.kind === 'error' ? 'alert' : 'status',
        'data-notice-kind': obj.kind || 'info',
        style: {
          fontSize: '12px',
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
      return h('span', { 'data-save-state': saveState, role: 'status', style: { fontSize: '12px', overflowWrap: 'anywhere' } },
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

    const icons = {
      logs: 'M4 12a8 8 0 1 0 2.3-5.7L4 9m0-5v5h5m3-1v4l3 2',
      clash: 'M4.7 9A8 8 0 1 0 20 12a8 8 0 0 0-8-8m-5.7 2.3 4.2 4.2M6.3 6.3 6 3m.3 3.3L3 6M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
      models: 'm12 3 9 4.5-9 4.4-9-4.4L12 3Zm-9 9 9 4.4 9-4.4M3 16.5l9 4.4 9-4.4',
      connection: 'm12 3 8 3v5c0 4.8-3.3 8-8 10-4.7-2-8-5.2-8-10V6l8-3Zm-3.3 8.5 2.3 2.3 4.6-4.5',
      chevron: 'm9 5 7 7-7 7',
    }
    function Icon({ name, size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
      h('path', { d: icons[name] }))
    }

    function Meter({ fraction, label }) {
      const value = Number.isFinite(fraction) ? Math.round(Math.max(0, Math.min(1, fraction)) * 100) : undefined
      return h('div', { className: 'ya-meter', role: value == null ? undefined : 'meter',
        'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': value },
      h('div', { style: { width: (value ?? 0) + '%', background: accent(fraction) } }))
    }

    function WindowCard({ bucket }) {
      const title = formatWindowLabel(bucket)
      return h('div', { className: 'ya-window' },
        h('span', { className: 'ya-period' }, title),
        h('strong', { className: 'ya-value' }, percent(bucket.remaining)),
        h(Meter, { fraction: bucket.remaining, label: title + '剩余' }),
        h('span', { className: 'ya-reset', title: bucket.resetTime }, remainingText(bucket.resetTime)))
    }

    function Line({ label, children }) {
      return h('div', { className: 'ya-pair' },
        h('span', null, label), h('span', null, children))
    }

    function SectionTitle({ children, action }) {
      return h('div', { className: 'ya-section-title' },
        h('h3', null, children), action ?? null)
    }

    function CollapsibleSection({ id, title, summary, summaryColor, action, render, children }) {
      const [open, setOpen] = React.useState(false)
      const detailId = React.useId?.()
      return h('div', { 'data-collapsible': id, 'data-open': String(open) },
        h('div', { className: 'ya-disclosure' },
          h('button', {
            type: 'button', className: 'dsh-agy-collapse-btn', 'aria-expanded': String(open), 'aria-controls': open ? detailId : undefined,
            onClick: () => setOpen(prev => !prev),
          },
          h(Icon, { name: id }),
          h('span', { className: 'ya-disclosure-label' }, title),
          summary && h('span', { className: 'ya-disclosure-summary', title: typeof summary === 'string' ? summary : undefined,
            style: summaryColor ? { color: summaryColor } : undefined }, summary),
          h(Icon, { name: 'chevron', size: 14 })),
          action && h('div', { className: 'ya-side-action' }, action)),
        open && h('div', { className: 'ya-detail', id: detailId }, render ? render() : children))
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
      const [dragName, setDragName] = React.useState(null)
      const [dragOverIndex, setDragOverIndex] = React.useState(null)
      const [testingNodes, setTestingNodes] = React.useState(false)
      const [reloadingNodes, setReloadingNodes] = React.useState(false)
      const [delayMap, setDelayMap] = React.useState({})
      const [testingNode, setTestingNode] = React.useState('')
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
        setLiveReport(dsLastReport ?? null)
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

      const handleTestAllNodes = async (node = '') => {
        if (typeof node !== 'string') node = ''
        setTestingNode(node)
        setTestingNodes(true)
        setClashNotice(null)
        try {
          const res = await doctorPost('/api/agy-doctor/clash/test', { group: selectedGroup, nodes: node ? [node] : undefined }, 'doctor')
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
          if (mountedRef.current) {
            setTestingNode('')
            setTestingNodes(false)
          }
        }
      }

      const handleSelectNode = async (nodeName) => {
        setSwitchingNode(nodeName)
        setClashNotice(null)
        try {
          const res = await doctorPost('/api/agy-doctor/clash/select', { group: selectedGroup, node: nodeName }, 'doctor')
          if (!mountedRef.current) return
          if (res.ok) {
            const warnings = res.warning ? [res.warning] : []
            let reenabled = false
            if (disabledSet.has(nodeName)) {
              const nextDisabled = new Set(disabledSet)
              nextDisabled.delete(nodeName)
              const saved = await persistConfig({ doctorEnabled, clashEnabled, selectedGroup, nodeOrder, disabledSet: nextDisabled })
              if (!mountedRef.current) return
              if (saved?.ok) {
                setDisabledSet(nextDisabled)
                reenabled = true
              } else warnings.push('自动切换设置未保存，请检查该节点是否仍被跳过')
            }
            setLiveReport(null)
            onRefreshQuota?.()
            if (!await onReloadDoctor({ switchedTo: nodeName })) warnings.push('未能确认最新节点状态，请刷新节点')
            if (!mountedRef.current) return
            const reenableSuffix = reenabled ? '；已自动恢复参与故障切换' : ''
            setClashNotice({
              kind: warnings.length ? 'warn' : 'ok',
              text: [`已切换至「${nodeName}」（清理 ${res.closedConnections ?? 0} 条旧 Google 连接${reenableSuffix}）`, ...warnings].join('。'),
            })
          } else {
            setClashNotice({ kind: 'error', text: res.error || '切换失败' })
            if (res.timedOut) await onReloadDoctor()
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
            if (res.timedOut) await onReloadDoctor()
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
            if (res.timedOut) await onReloadDoctor()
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
        networkBusy: Boolean(proxyBusy || syncBusy || runningAction || proxyTestBusy || reloadingNodes || testingNodes || switchingNode || saveState === 'saving'),
        saveState, saveError, dragName, setDragName, dragOverIndex, setDragOverIndex,
        testingNodes, reloadingNodes, delayMap, testingNode, switchingNode, runningAction,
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

      const logExport = useLogExport()
      return h('div', { 'data-section': 'diagnosis' },
        h(SectionTitle, {
          action: h('div', { className: 'ya-diagnosis-actions' },
            logExport.button,
            h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              disabled: doc.networkBusy,
              onClick: () => doc.handleRunDoctor('check'),
            }, doc.runningAction === 'check' ? '诊断中…' : '立即诊断'),
            h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              disabled: doc.networkBusy,
              onClick: () => doc.handleRunDoctor('repair'),
            }, doc.runningAction === 'repair' ? '修复中…' : '诊断并修复')),
        }, '诊断与修复'),
        logExport.notice,

        h('div', { className: 'ya-diagnosis' },
          h('div', { className: 'ya-health' },
            h('div', { role: 'status' }, h(StatusDot, { color: statusTone }), h('span', null, summaryText)),
            report && h('div', null,
              h('span', { className: 'ya-updated' }, shortTime(report.at)),
              h('button', {
                type: 'button', className: 'dsh-agy-btn', 'data-toggle': 'diagnosis-details',
                'aria-expanded': String(doc.detailsOpen),
                onClick: () => doc.setDetailsOpen(v => !v),
              }, doc.detailsOpen ? '收起详情' : '诊断详情'))),

          doctorLoadError && h(NoticeBox, {
            notice: { kind: 'warn', text: `读取诊断与代理状态失败：${doctorLoadError}` },
            action: h('button', {
              type: 'button',
              className: 'dsh-agy-btn',
              onClick: () => { void onReloadDoctor() },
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
                disabled: doc.networkBusy,
                onClick: () => doc.handleRunDoctor('check'),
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
              key, className: 'ya-layer',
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

    const useLayout = React.useLayoutEffect ?? React.useEffect

    // Only build the rows in or near the viewport. The scroll area still
    // represents every result, and ranks always refer to the unfiltered list.
    function NodeTable({ doc, matches, ranks, searchQuery, showSearch }) {
      const viewport = React.useRef(null)
      const [first, setFirst] = React.useState(0)
      const [compact, setCompact] = React.useState(false)
      const count = matches?.length ?? doc.nodeOrder.length
      const windowed = count > 48
      const stride = compact ? 76 : 46
      // Eight full-size rows fit a 360px viewport, plus three on each side.
      const start = windowed ? Math.max(0, Math.min(first - 3, count - 14)) : 0
      const end = windowed ? Math.min(start + 14, count) : count
      useLayout(() => {
        const list = viewport.current
        if (!list) return
        const measure = () => setCompact(list.clientWidth < 436)
        measure()
        if (!window.ResizeObserver) return
        const observer = new window.ResizeObserver(measure)
        observer.observe(list)
        return () => observer.disconnect()
      }, [])
      // A narrow panel puts actions on a second line. Keep the same node
      // anchored when row height changes, not the old pixel offset.
      useLayout(() => {
        if (viewport.current && windowed) viewport.current.scrollTop = first * stride
      }, [stride, windowed])
      useLayout(() => {
        if (viewport.current) viewport.current.scrollTop = 0
        setFirst(0)
      }, [searchQuery])
      const rows = []
      for (let i = start; i < end; i++) {
        const origIdx = matches?.[i] ?? i
        const name = doc.nodeOrder[origIdx]
        const rank = ranks[origIdx]
        rows.push(h(NodeRow, {
          key: name, doc, row: { name, origIdx, rank, enabled: rank !== 0 }, searchQuery, count, position: i + 1,
          height: windowed ? stride - 5 : undefined,
        }))
      }
      const empty = h('div', { style: { fontSize: '12px', opacity: 0.7, padding: '8px 2px' } },
        '未找到包含「' + searchQuery + '」的节点')
      return h('div', {
        ref: viewport, 'data-node-list': showSearch ? 'scrollable' : 'flat',
        'data-compact': compact ? 'true' : undefined, role: 'list', 'aria-label': '节点优先级', tabIndex: showSearch ? 0 : undefined,
        onScroll: windowed ? e => setFirst(Math.floor(e.currentTarget.scrollTop / stride)) : undefined,
        style: showSearch ? { maxHeight: '360px', overflowY: 'auto', overflowAnchor: 'none', paddingRight: '4px' } : undefined,
      }, h('div', { style: {
        display: 'grid', gap: '5px', minWidth: 0,
        paddingTop: start * stride, paddingBottom: (count - end) * stride,
      } }, count ? rows : empty))
    }

    function NodeRow({ doc, row, searchQuery, position, count, height }) {
      const { name, origIdx, enabled, rank } = row
      const meta = doc.nodeMetaByName.get(name) ?? {}
      const proxyLocked = doc.networkBusy
      const isActive = doc.clash.activeNode === name
      const isDragging = doc.dragName === name
      const isDragOver = doc.dragOverIndex === origIdx && !isDragging
      const tested = doc.delayMap[name]
      const delayVal = tested ? tested.delayMs : meta.delay
      const delayOk = tested ? tested.ok : meta.failed ? false : delayVal > 0 ? true : undefined
      const delayText = delayOk === false ? '不可达' : delayVal ? delayVal + 'ms' : '—'
      const service = probe => probe?.ok ? probe.delayMs + 'ms' : probe?.error || '失败'
      const delayTooltip = tested
        ? 'cloudcode: ' + service(tested.cloudcode) + ' | oauth2: ' + service(tested.oauth2)
        : '测试 ' + name + ' 到 Google AI 的延迟'
      const moveButton = (title, direction, to) => h('button', {
        type: 'button', title, className: 'dsh-agy-btn', 'data-move': direction, 'aria-label': title + ' ' + name,
        disabled: proxyLocked || to < 0 || to === origIdx || to >= doc.nodeOrder.length,
        onClick: () => doc.moveItem(origIdx, to),
      })
      const canDrag = !searchQuery && !proxyLocked

      return h('div', {
        role: 'listitem', 'aria-posinset': position, 'aria-setsize': count,
        className: 'dsh-agy-node-row',
        'data-dragging': isDragging ? 'true' : undefined,
        draggable: canDrag,
        onDragStart: canDrag ? (e) => {
          try {
            e.dataTransfer?.setData?.('text/plain', name)
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
          } catch {}
          doc.setDragName(name)
        } : undefined,
        onDragOver: canDrag ? (e) => {
          if (doc.dragName === null) return
          e.preventDefault?.()
          if (doc.dragOverIndex !== origIdx) doc.setDragOverIndex(origIdx)
        } : undefined,
        onDragLeave: canDrag ? (e) => {
          if (e.currentTarget && e.relatedTarget && typeof e.currentTarget.contains === 'function' && e.currentTarget.contains(e.relatedTarget)) return
          if (doc.dragOverIndex === origIdx) doc.setDragOverIndex(null)
        } : undefined,
        onDrop: canDrag ? (e) => {
          e.preventDefault?.()
          // A drop from another window must never reorder the list.
          const fromIdx = doc.nodeOrder.indexOf(doc.dragName)
          if (fromIdx >= 0 && fromIdx !== origIdx) doc.moveItem(fromIdx, origIdx)
          doc.setDragName(null)
          doc.setDragOverIndex(null)
        } : undefined,
        onDragEnd: () => { doc.setDragName(null); doc.setDragOverIndex(null) },
        'data-active': isActive || undefined,
        'data-drag-over': isDragOver || undefined,
        'data-skipped': !enabled || undefined,
        style: height ? { height } : undefined,
      },
        h('span', { className: 'ya-grip', 'aria-hidden': true,
          title: searchQuery ? '清空搜索词后可拖动排序' : '拖动调整优先级' }),
        h('span', { className: 'ya-rank' }, enabled ? '#' + rank : '跳过'),
        h('input', {
          type: 'checkbox', checked: enabled,
          disabled: proxyLocked, 'aria-label': '自动切换 ' + name,
          title: enabled ? '参与自动故障切换' : '已排除（不参与自动切换）',
          onChange: () => doc.toggleNodeEnabled(name),
        }),
        h('div', { className: 'ya-node-name' },
          h('span', { title: name }, name),
          isActive && h('span', { className: 'ya-current' }, '当前'),
          meta.type && h('span', { className: 'dsh-agy-node-type' }, meta.type)),
        h('button', {
          type: 'button', disabled: proxyLocked, 'aria-label': '测速 ' + name + '，' + delayText,
          onClick: () => doc.handleTestAllNodes(name), className: 'ya-latency', title: delayTooltip,
          style: { color: delayColor(delayVal, delayOk) },
        }, doc.testingNode === name ? '测速中' : delayText),
        h('div', { className: 'dsh-agy-node-actions' },
          moveButton('上移', 'up', origIdx - 1),
          moveButton('下移', 'down', origIdx + 1),
          moveButton('置顶', 'top', 0),
          h('button', {
            type: 'button', className: 'dsh-agy-btn', 'aria-label': '切换到 ' + name,
            disabled: isActive || proxyLocked, title: enabled ? undefined : '切换并恢复参与故障切换', onClick: () => doc.handleSelectNode(name),
          }, doc.switchingNode === name ? '切换中' : '切换')))
    }

    const stallPresets = [
      ['20', '20 秒（快速）'], ['30', '30 秒'], ['45', '45 秒（推荐）'],
      ['60', '60 秒'], ['90', '90 秒'], ['120', '120 秒'], ['0', '关闭（仅报错触发）'],
    ]

    function PolicySwitch({ title, help, checked, disabled, onChange }) {
      return h('label', { className: 'ya-setting', 'data-disabled': disabled || undefined },
        h('span', null, title, h('span', { className: 'ya-help' }, help)),
        h('input', { className: 'ya-switch', type: 'checkbox', role: 'switch', 'aria-label': title,
          checked, disabled, onChange: e => onChange(e.target.checked) }))
    }
    function RepairPolicy({ doc }) {
      const value = String(doc.stallTimeoutSec)
      const choices = stallPresets.some(([v]) => v === value) ? stallPresets
        : [...stallPresets, [value, value + ' 秒（自定义）']]
      const disabled = doc.networkBusy || !doc.doctorEnabled
      return h('div', { className: 'ya-policy' },
        h('div', { className: 'ya-subtitle' }, h('strong', null, '自动修复'),
          h(SaveStatusBadge, { saveState: doc.saveState, saveError: doc.saveError })),
        h(PolicySwitch, { title: '无响应或报错时修复连接', help: '自动诊断一次，尚未输出时可重试。',
          disabled: doc.networkBusy, checked: doc.doctorEnabled, onChange: doc.handleToggleDoctor }),
        h('label', { className: 'ya-setting', 'data-disabled': disabled || undefined },
          h('span', null, '无响应自动触发诊断时长'),
          h('select', { className: 'dsh-agy-select', 'aria-label': '无响应自动触发诊断时长', value, disabled,
            onChange: e => doc.handleStallTimeoutChange(e.target.value) },
          choices.map(([v, label]) => h('option', { key: v, value: v }, label)))),
        h(PolicySwitch, { title: '节点异常时自动切换', help: '按优先级验证 Google AI 连通性，切换后清理旧连接。',
          checked: doc.clashEnabled, disabled, onChange: doc.handleToggleClash }))
    }

    const proxyModes = [
      ['clash_isolated', '独享节点（推荐）', '独立运行，不依赖系统代理，也不会改动主 Clash 节点。'],
      ['clash_shared', '借用后台 Clash', '使用正在运行的 Clash，切换节点会影响该策略组的其他应用。'],
      ['custom', '自定义代理', '支持 HTTP、HTTPS 和 SOCKS5。测试连通后再保存。'],
      ['direct', '直连', '清除插件进程的代理环境变量，直接连接。'],
      ['auto', '自动检测', '从 Clash、环境变量和系统代理中查找可用出口。'],
    ]

    function ClashPolicyBody({ doc }) {
      const ps = doc.proxySettings
      const proxyLocked = doc.networkBusy
      const selected = proxyModes.find(([mode]) => mode === doc.proxyMode) ?? proxyModes.at(-1)
      const customNeedsSave = doc.customUrlDirty || doc.savedProxyMode !== 'custom'
        || doc.customProxyUrl.trim() !== doc.savedCustomUrl.trim()
      return h('div', { style: { display: 'grid', gap: 15 } },
        h('div', { 'data-section': 'standalone-proxy' },
          h('div', { className: 'ya-subtitle' }, h('strong', null, '插件代理'),
            ps && h('span', { className: 'ya-help' }, ps.systemProxy?.enabled ? '系统代理：已开启' : '系统代理：已关闭')),
          doc.runtimeMode === 'ssh' && h('div', { className: 'ya-caption' }, '当前为远端 SSH 线路，代理设置仅对本机线路生效。'),
          h('div', { className: 'ya-modes', role: 'group', 'aria-label': '代理模式' },
            proxyModes.map(([mode, label]) => h('button', { key: mode, type: 'button',
              'data-proxy-mode': mode, 'aria-pressed': String(mode === doc.proxyMode), disabled: proxyLocked,
              onClick: () => doc.handleProxyModeChange(mode) }, label))),
          h('div', { className: 'ya-caption' }, selected[2]),
          doc.proxyMode === 'custom' && h('div', { style: { display: 'grid', gap: '6px' } },
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                type: 'text', 'aria-label': '自定义代理地址', spellCheck: false, autoComplete: 'off',
                'data-input': 'custom-proxy-url',
                value: doc.customProxyUrl,
                placeholder: '例如 http://127.0.0.1:7897',
                disabled: proxyLocked,
                onChange: (e) => doc.handleCustomProxyUrlChange(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' && !e.nativeEvent?.isComposing && !proxyLocked) {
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
              }, doc.proxyTestBusy ? '测试中…' : '测试连通'),
              h('button', {
                type: 'button',
                className: 'dsh-agy-btn',
                disabled: proxyLocked,
                onClick: () => { void doc.handleSaveCustomProxy() },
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
              }, `一键改用 ${doc.proxyTestResult.detectedProtocol}://`),
            })),

          ps?.effective?.warning && h(NoticeBox, {
            notice: { kind: 'warn', text: `提示：${ps.effective.warning}` },
          }),

          h(NoticeBox, { notice: doc.proxyNotice })),
        h(RepairPolicy, { doc }),
        !['custom', 'direct'].includes(doc.proxyMode) && h(NodePriority, { key: doc.selectedGroup, doc }))
    }

    function NodePriority({ doc }) {
      const { clash, proxySettings: ps } = doc
      const [nodeSearch, setNodeSearch] = React.useState('')
      const showSearch = doc.nodeOrder.length > 10 || Boolean(nodeSearch)
      const searchQuery = nodeSearch.trim().toLowerCase()
      const { ranks, hasLatencyData } = React.useMemo(() => {
        const ranks = new Uint32Array(doc.nodeOrder.length)
        let hasLatencyData = false
        let rank = 0
        doc.nodeOrder.forEach((name, i) => {
          if (!doc.disabledSet.has(name)) ranks[i] = ++rank
          if (hasLatencyData) return
          const result = doc.delayMap[name]
          hasLatencyData = result ? result.ok && result.delayMs > 0 : doc.nodeMetaByName.get(name)?.delay > 0
        })
        return { ranks, hasLatencyData }
      }, [doc.nodeOrder, doc.disabledSet, doc.delayMap, doc.nodeMetaByName])
      const matches = React.useMemo(() => {
        if (!searchQuery) return null
        const indices = []
        doc.nodeOrder.forEach((name, i) => { if (name.toLowerCase().includes(searchQuery)) indices.push(i) })
        return indices
      }, [doc.nodeOrder, searchQuery])
      const isIsolatedFallback = clash.available && !clash.isolated && (clash.isolatedFallback || doc.proxyMode === 'clash_isolated')
      return h('div', { className: 'ya-priority' },
        h('div', { className: 'ya-subtitle' },
          h('strong', null, clash.available
            ? (clash.isolated ? '独享节点优先级' : 'Clash 节点优先级') + ' · ' + doc.nodeOrder.length
            : doc.proxyMode === 'clash_isolated' ? '插件独享内核未就绪' : 'Clash 控制器未连接'),
          clash.available && h('span', { className: 'ya-help' },
            [clash.version, clash.mixedPort ? ':' + clash.mixedPort : '', clash.isolated ? '不影响主 Clash' : ''].filter(Boolean).join(' · ')),
          clash.available && !clash.isolated && clash.groups?.length > 0 && h('select', {
            className: 'dsh-agy-select', 'aria-label': '策略组', value: doc.selectedGroup, disabled: doc.networkBusy,
            onChange: e => doc.handleGroupChange(e.target.value),
          }, clash.groups.map(g => h('option', { key: g.name, value: g.name }, g.name + (g.type ? ' (' + g.type + ')' : ''))))),
        isIsolatedFallback && h('div', { 'data-badge': 'isolated-fallback', role: 'alert', style: { color: COLOR_WARN },
          title: clash.isolatedError || ps?.effective?.warning }, '独享内核不可用，当前借用主 Clash。切换节点会影响其他应用。'),
        h('div', { className: 'ya-tools' },
          doc.proxyMode === 'clash_isolated' && h('button', {
            type: 'button', className: 'dsh-agy-btn', disabled: doc.networkBusy,
            onClick: doc.handleSyncIsolatedNodes }, doc.syncBusy ? '同步中…' : '同步 Clash 节点'),
          clash.available && h('button', {
            type: 'button', className: 'dsh-agy-btn', disabled: doc.networkBusy,
            onClick: () => doc.handleTestAllNodes() }, doc.testingNodes && !doc.testingNode ? '测速中…' : 'Google 测速'),
          clash.available && h('button', {
            type: 'button', className: 'dsh-agy-btn', 'data-action': 'sort-nodes-delay',
            disabled: !hasLatencyData || doc.networkBusy, title: hasLatencyData ? '将低延迟节点排在前面并保存' : '请先测速',
            onClick: doc.sortNodesByDelay }, '按延迟排序'),
          clash.available && h('button', {
            type: 'button', className: 'dsh-agy-btn', disabled: doc.networkBusy, onClick: doc.resetDefaultOrder }, '默认排序'),
          h('button', { type: 'button', className: 'dsh-agy-btn', disabled: doc.networkBusy,
            onClick: doc.handleReloadNodes }, doc.reloadingNodes ? '刷新中…' : '刷新节点')),
        doc.clashNotice && h(NoticeBox, { notice: doc.clashNotice }),
        clash.available && showSearch && h('div', { className: 'ya-tools' },
          h('input', { type: 'search', 'data-input': 'node-search', 'aria-label': '搜索节点', value: nodeSearch,
            placeholder: '搜索节点名称', onChange: e => setNodeSearch(e.target.value),
            onKeyDown: e => { if (e.key === 'Escape' && nodeSearch) { e.stopPropagation(); setNodeSearch('') } } }),
          searchQuery && h('span', { className: 'ya-help', role: 'status' }, '匹配 ' + matches.length + '/' + doc.nodeOrder.length),
          searchQuery && h('button', { type: 'button', className: 'dsh-agy-btn', onClick: () => setNodeSearch('') }, '清空')),
        !clash.available || !doc.nodeOrder.length
          ? h('div', { className: 'ya-help' }, clash.error || '尚未读取到节点，请刷新节点或检查代理模式。')
          : h('div', null, h(NodeTable, { doc, matches, ranks, searchQuery, showSearch }),
            h('div', { className: 'ya-help', style: { marginTop: 8 } },
              searchQuery ? '清空搜索后可拖动排序。移动按钮调整全列表顺序。' : '拖动或点击箭头排序。取消勾选后自动切换会跳过该节点。')))
    }

    function QuotaGroups({ accounts, disabled, onRetry, showEmail }) {
      return h('div', { className: 'ya-accounts' }, accounts.map((account, index) => {
        const groups = Array.isArray(account.groups) && account.groups.length ? account.groups
          : [account.gemini, account.claude].filter(Boolean).map(pair => ({
            name: pair.name, windows: [pair.fiveHour, pair.weekly].filter(Boolean),
          }))
        return h('div', { key: account.id ?? account.provider ?? index, className: 'ya-groups' },
          (accounts.length > 1 || showEmail) && h('div', { className: 'ya-subtitle' },
            h('strong', null, account.name || 'Antigravity'),
            h('span', { className: 'ya-help' }, account.account?.email ?? '')),
          !account.ok ? h('div', { className: 'ya-quota-note', 'data-quota-error': true },
            h('span', null, formatClientApiError(account.error ?? '这条线路暂时没有额度数据', 'quota')),
            h('button', { type: 'button', className: 'dsh-agy-btn', onClick: onRetry, disabled }, '重试读取'))
            : !groups.length ? h('div', { className: 'ya-quota-note' }, '暂无额度分组数据')
              : groups.map((group, i) => {
                const windows = Array.isArray(group.windows) ? group.windows.filter(Boolean) : []
                const title = formatGroupName(group.name)
                return h('div', { key: i },
                  groups.length > 1 && h('div', { className: 'ya-caption' }, title),
                  windows.length ? h('div', { 'data-quota-windows': windows.length, role: 'group', 'aria-label': title },
                    windows.map((bucket, j) => h(WindowCard, { key: bucket.id ?? j, bucket })))
                    : h('div', { className: 'ya-quota-note' }, '暂无额度数据'))
              }))
      }))
    }

    let modelDirectoriesForPanel
    const mainSession = state => Object.values(state?.byId ?? {}).find(s => s.retainedBy?.mainView > 0)?.id
    const noSession = () => undefined
    function Models({ models, useSessions = noSession, visibility }) {
      const sessionId = useSessions(mainSession)
      let store
      try { if (sessionId) store = modelDirectoriesForPanel?.directoryFor(sessionId)?.store } catch {}
      const subscribe = React.useCallback(fn => store?.subscribe(fn) ?? (() => {}), [store])
      const read = () => selectionKey(store)
      const current = React.useSyncExternalStore(subscribe, read, read)
      const multiple = new Set(models.map(modelProvider)).size > 1
      return h('div', null, h(ModelActions, { visibility }), models.map(model => h(ModelRow, {
        key: JSON.stringify([modelProvider(model), model.id]), model, visibility, multiple,
        active: current === modelProvider(model) + '\u0000' + model.id,
      })))
    }

    // Serialize writes across panel mounts. Replay pending clicks over the last
    // acknowledgement so a slow response cannot undo a newer selection.
    const modelListeners = new Set()
    let modelState = { saved: null, pending: [], error: '' }
    const modelSnapshot = () => modelState
    const subscribeModels = fn => { modelListeners.add(fn); return () => modelListeners.delete(fn) }
    function publishModels(patch) {
      modelState = { ...modelState, ...patch }
      for (const fn of modelListeners) fn()
    }
    function editModels(edit) {
      const idle = !modelState.pending.length
      publishModels({ pending: [...modelState.pending, edit], ...(idle ? { error: '' } : {}) })
      if (idle) void saveModels()
    }
    const requestModels = edit => doctorPost('/api/agy-doctor/models/visibility', edit, 'models')
    function selectionMatches(edit, selected) {
      if (edit.action === 'set') {
        const ids = Object.hasOwn(selected, edit.provider) ? selected[edit.provider] : null
        return (ids?.includes(edit.id) ?? true) === edit.visible
      }
      const lists = Object.values(selected)
      return edit.action === 'all' ? !lists.length : lists.length > 0 && lists.every(ids => !ids.length)
    }
    async function saveModels() {
      while (modelState.pending.length) {
        const edit = modelState.pending[0]
        let patch
        try {
          const res = await requestModels(edit)
          if (!res?.ok || !res.modelVisibility) throw new Error(res?.error || '请热重载插件后重试。')
          patch = { saved: res.modelVisibility }
        } catch (error) {
          const message = edit.action === 'read' ? '读取模型选择失败。' : '模型选择保存失败，请刷新确认。'
          patch = { error: message + (error?.message || '') }
          if (edit.action !== 'read') {
            // A lost acknowledgement can still mean the write succeeded.
            const latest = await requestModels({ action: 'read' }).catch(() => null)
            if (latest?.ok && latest.modelVisibility) {
              patch.saved = latest.modelVisibility
              if (selectionMatches(edit, patch.saved.selected)) delete patch.error
            }
          }
        }
        publishModels({ ...patch, pending: modelState.pending.slice(1) })
      }
    }

    const modelProvider = model => model.provider ?? 'antigravity'
    function useModelVisibility(models, remote) {
      const { saved, pending, error } = React.useSyncExternalStore(subscribeModels, modelSnapshot, modelSnapshot)
      const current = remote && (!saved || remote.revision >= saved.revision) ? remote : saved
      const allowed = new Map(Object.entries(current?.selected ?? {}).map(([key, ids]) => [key, new Set(ids)]))
      const checked = model => {
        const provider = modelProvider(model)
        let shown = allowed.get(provider)?.has(model.id) ?? true
        for (const edit of pending) {
          if (edit.action === 'all' || edit.action === 'none') shown = edit.action === 'all'
          else if (edit.action === 'set' && edit.provider === provider && edit.id === model.id) shown = edit.visible
        }
        return shown
      }
      const count = models.filter(checked).length
      return {
        count, checked, error, saving: pending.some(edit => edit.action !== 'read'), ready: !!current,
        summary: count === models.length ? models.length + ' 个模型' : '显示 ' + count + '/' + models.length + ' 个模型',
      }
    }

    function ModelActions({ visibility }) {
      // Only read separately if the expanded panel lacks selection data.
      React.useEffect(() => {
        if (!visibility.ready && !modelState.pending.length && !modelState.error) editModels({ action: 'read' })
      }, [visibility.ready])
      const button = (action, text) => h('button', {
        type: 'button', className: 'dsh-agy-btn', style: { fontSize: '12px', padding: '2px 7px' },
        key: action, title: action === 'all' ? '自动显示现有模型和以后新增的模型' : '仅从菜单中隐藏，保留当前对话',
        disabled: !visibility.ready, onClick: () => editModels({ action }),
      }, text)
      return h('div', null,
        h('div', { className: 'ya-model-actions' },
          h('span', { role: 'status' }, !visibility.ready
            ? visibility.error ? '模型菜单设置不可用' : '正在读取模型菜单设置…'
            : visibility.saving ? '正在保存…'
            : visibility.count === 0 ? '已全部隐藏，重新勾选即可恢复。' : '勾选后显示在 DSH 模型菜单，自动保存。'),
          !visibility.ready && visibility.error
            ? h('button', { type: 'button', className: 'dsh-agy-btn', onClick: () => editModels({ action: 'read' }) }, '重试')
            : [button('all', '全选'), button('none', '清空')]),
        visibility.error && h(NoticeBox, { notice: { kind: 'error', text: visibility.error } }))
    }

    const effortLabels = { xhigh: 'Extra', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', none: 'None' }
    function ModelRow({ model, active, visibility, multiple }) {
      const checked = visibility.checked(model)
      const provider = modelProvider(model)
      const label = multiple ? (model.providerName || provider) + ' · ' + model.name : model.name
      return h('div', { className: 'ya-model', 'data-hidden': !checked || undefined },
        h('label', { className: 'ya-model-choice' },
          h('input', { type: 'checkbox', checked, disabled: !visibility.ready,
            'aria-label': '在模型菜单中显示 ' + label,
            onChange: e => editModels({ action: 'set', provider, id: model.id, visible: e.target.checked }) }),
          h('span', null,
            h('strong', null, model.name),
            active && h('span', { 'data-current-model': model.id }, checked ? '当前' : '当前 · 已隐藏'),
            (multiple || model.id !== model.name) && h('span', { className: 'ya-model-id', style: { display: 'block' } },
              (multiple ? (model.providerName || provider) + ' · ' : '') + model.id))),
        h('div', { className: 'ya-effort' }, model.efforts?.length ? model.efforts.map(effort => {
          const isDefault = effort === model.defaultEffort
          const label = model.effortLabels?.[effort] || (Object.hasOwn(effortLabels, effort) ? effortLabels[effort] : effort)
          return h('span', { key: effort, 'data-default': isDefault || undefined,
            title: isDefault ? '上游默认思考强度（' + effort + '）' : label !== effort ? effort : undefined },
          isDefault ? label + ' · 默认' : label)
        }) : '无档位'))
    }

    /* ---------------- settings panel ---------------- */
    function Panel({ useSessions } = {}) {
      useMinuteTick()
      const { state, lastGood, error, attempted, refreshing, manualRefreshing } = useSubscription()
      const [busy, setBusy] = React.useState(false)
      const [modelsBusy, setModelsBusy] = React.useState(false)
      const [modelsNotice, setModelsNotice] = React.useState(null)
      const [doctorState, setDoctorState] = React.useState(null)
      const [doctorLoadError, setDoctorLoadError] = React.useState('')

      const statusRead = React.useRef({ sequence: 0, active: true })
      const loadDoctor = React.useCallback(async ({ switchedTo } = {}) => {
        const owner = statusRead.current
        if (!owner.active) return false
        const sequence = ++owner.sequence
        if (switchedTo) {
          setDoctorState(prev => prev && ({
            ...prev, lastReport: null, clash: { ...prev.clash, activeNode: switchedTo },
          }))
        }
        const res = await doctorPost('/api/agy-doctor/status', {}, 'doctor', owner)
        if (sequence !== owner.sequence || !owner.active) return false
        if (res?.ok) {
          setDoctorState(res)
          setDoctorLoadError('')
          return true
        }
        setDoctorLoadError(res?.error || '诊断服务暂不可用')
        return false
      }, [])

      React.useEffect(() => {
        const owner = statusRead.current
        owner.active = true
        void loadDoctor()
        return () => {
          owner.active = false
          owner.sequence++
          owner.cancel?.()
        }
      }, [loadDoctor])

      const forceRefreshQuota = React.useCallback(async () => {
        await refresh({ force: true })
      }, [])

      const doc = useDoctorController(doctorState, loadDoctor, () => {
        if (statusRead.current.active) void refresh({ force: true, routeChanged: true })
      })
      doc.networkBusy ||= busy || modelsBusy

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
              modelVisibility: res.modelVisibility ?? prev?.modelVisibility,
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
      const kernelLine = runtime?.engine && h(Line, { label: '插件内核' }, runtime.engine === 'rust' ? 'Rust · Node-API' : 'JavaScript · 兼容模式')
      const isLocal = runtime?.mode === 'local' || (!runtime && effectiveData?.accounts?.[0]?.security?.transport === 'local')
      const accounts = hasGoodQuota
        ? (Array.isArray(effectiveData.accounts) && effectiveData.accounts.length > 0
          ? effectiveData.accounts
          : [{ name: 'Antigravity', ok: effectiveData.ok, error: effectiveData.error, groups: effectiveData.groups, gemini: effectiveData.gemini, claude: effectiveData.claude, account: effectiveData.account }])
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
      const header = h('header', { className: 'ya-header' },
        h('div', null,
          h('h2', null, 'Antigravity', h('span', { className: 'ya-byline' }, 'Yulia')),
          h('span', { className: 'ya-login', role: 'status', style: authInfo?.status === 'logged_out' ? { color: COLOR_ERR } : undefined }, subtitle)),
        h('div', { className: 'ya-actions' },
          h('span', { className: 'ya-updated' }, headerTimeText),
          h('button', { type: 'button', className: 'dsh-agy-btn', onClick: manualRefresh, disabled: doc.networkBusy || manualRefreshing },
            h(RefreshIcon, { spinning: busy || manualRefreshing }), (busy || manualRefreshing) ? '刷新中…' : '刷新')))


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

      const sysTag = ps ? (ps.systemProxy?.enabled ? '系统代理已开' : '系统代理已关') : ''
      const clashSummary = ps
        ? `${ps.effective?.label || ps.modeLabel}${sysTag ? ` · ${sysTag}` : ''}`
        : (clash.available
          ? `当前：${clash.activeNode || '-'} · ${doc.doctorEnabled ? '自动修复已开' : '自动修复已关'}`
          : (doc.doctorEnabled ? 'Clash 未连接 · 自动修复已开' : '自动修复已关'))
      const logsSummary = doc.history.length > 0 ? `${doc.history.length} 条记录` : '暂无记录'
      const visibility = useModelVisibility(displayModels, doctorState?.modelVisibility)
      const modelsSummary = modelsNotice?.kind === 'error' ? modelsNotice.text
        : visibility.summary + (modelsSourceLabel ? ' · ' + modelsSourceLabel : '')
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

      return h('div', { className: 'dsh-agy-panel' },
        header,
        h(TopDiagnosisSection, { doc, doctorState, doctorLoadError, onReloadDoctor: loadDoctor, quotaState: state }),
        h('div', { 'data-section': 'quota', 'aria-busy': refreshing },
          h(SectionTitle, null, '剩余额度'),
          staleErrorBanner && h(NoticeBox, { style: { marginBottom: '10px' },
            notice: { kind: 'warn', text: '最近刷新失败，当前展示上次缓存。' + formatClientApiError(panelRefreshError, 'quota') },
            action: h('button', { type: 'button', className: 'dsh-agy-btn', disabled: manualRefreshing, onClick: forceRefreshQuota }, '重试读取') }),
          loadingQuota ? h('div', { className: 'ya-quota-note', role: 'status' }, '正在读取订阅额度…')
            : !hasGoodQuota ? h('div', { className: 'ya-quota-note', 'data-quota-error': true, role: 'alert' },
              h('span', null, formatClientApiError(error ?? data?.error ?? '暂时读不到订阅额度', 'quota')),
              h('button', { type: 'button', className: 'dsh-agy-btn', disabled: manualRefreshing,
                onClick: forceRefreshQuota }, manualRefreshing ? '刷新中…' : '重试读取'))
              : h(QuotaGroups, { accounts, disabled: manualRefreshing, onRetry: forceRefreshQuota,
                showEmail: primaryAccount?.account?.email && !subtitle.includes(primaryAccount.account.email) })),
        h('div', { 'data-section': 'collapsibles' },
          h(CollapsibleSection, { id: 'logs', title: '排查日志', summary: logsSummary,
            render: () => doc.history.length > 0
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
              : h('div', { style: { fontSize: '12px', opacity: 0.6 } }, '暂无诊断或自动修复记录。') }),
          h(CollapsibleSection, {
            id: 'clash', title: '代理与节点优先级', summary: doctorState ? clashSummary : (doctorLoadError ? '读取失败' : '读取中…'),
            summaryColor: ps?.effective?.error ? COLOR_ERR : (ps?.effective?.fallbackUsed ? COLOR_WARN : undefined),
          }, doctorState ? h(ClashPolicyBody, { doc }) : h(NoticeBox, { notice: doctorLoadError || '正在读取代理设置…' })),
          h(CollapsibleSection, {
            id: 'models', title: '模型列表', summary: modelsSummary,
            summaryColor: modelsNotice?.kind === 'error' ? COLOR_ERR : undefined,
            action: h('button', { type: 'button', className: 'dsh-agy-btn', onClick: refreshModelsNow,
              disabled: doc.networkBusy }, modelsBusy ? '拉取中…' : '刷新模型'),
          }, h(NoticeBox, { notice: modelsNotice }),
          displayModels.length ? h(Models, { models: displayModels, useSessions, visibility })
            : h('div', { className: 'ya-help' }, modelsBusy ? '正在读取上游模型…' :
              modelsMeta?.lastError ? formatClientApiError(modelsMeta.lastError, 'models') : '尚未获取模型，请刷新模型列表。')),
          h(CollapsibleSection, {
            id: 'connection', title: '连接与安全详情', summary: runtime ? connSummary : '等待连接信息',
            summaryColor: warningCount > 0 ? COLOR_WARN : undefined,
            render: () => !runtime && !effectiveData ? '连接信息暂不可用' : isLocal
              ? h('div', null,
                h(Line, { label: '通路' }, `本机官方 agy acp${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}${runtime?.launchKind === 'native-local' ? ' · 零配置原生直启' : runtime?.launchKind === 'command-local' ? ' · 环境变量启动' : ''}`),
                kernelLine,
                h(Line, { label: '工具' }, runtime?.mcpDeferred ? '首次对话时启动本机回环 MCP 桥' : `本机回环 MCP 桥（127.0.0.1:${runtime?.mcpPort || '-'}）`),
                h(Line, { label: '代理' }, connectionProxyText),
                h(Line, { label: '额度' }, '复用本机常驻 agy acp 通道读取 /usage（无弹窗、无需额外部署桥接）'),
                h(Line, { label: '凭证' }, '登录态保留在本机官方 agy CLI 中，不写进插件'),
                h(Line, { label: '数据' }, '提示词不记录；每个会话使用独立 bearer'),
                warningCount > 0 && h('div', {
                  style: { marginTop: '8px', fontSize: '12px', color: COLOR_WARN, lineHeight: 1.5 },
                }, proxy.warnings.map((w, i) => h('div', { key: i }, `⚠ ${w}`))),
                h('div', { style: { fontSize: '12px', color: COLOR_MUTED, marginTop: '8px' } },
                  '代理配置与节点优先级保存在 ~/.dsh/antigravity-acp.local.json，热切换无需重启对话。'))
              : h('div', null,
                h(Line, { label: '通路' }, 'SSH 上的官方 agy acp'),
                kernelLine,
                h(Line, { label: '工具' }, '经反向隧道回到运行 DSH 的这台机器上执行'),
                h(Line, { label: '凭证' }, '登录态只留在远端的官方进程里'),
                h(Line, { label: '认证' }, '由本机 SSH 配置决定，不写进插件'),
                h(Line, { label: '数据' }, '提示词不记录；每个会话使用独立 bearer'),
                h('div', { style: { fontSize: '12px', color: COLOR_MUTED, marginTop: '8px' } },
                  '数据来自服务器上 Antigravity CLI 自己的 /usage 与 models 命令。')) })))
    }

    const STYLE_ID = 'dsh-agy-quota-badge-style'
    const STYLE_CSS = `
@keyframes dsh-agy-spin { to { transform: rotate(360deg) } }
.dsh-agy-badge {
  display: inline-flex; align-items: center; gap: 5px; font-size: 12px; line-height: 1.4; padding: 2px 6px;
  border-radius: 6px; border: none; background: transparent; color: inherit;
  opacity: .8; white-space: nowrap; font-variant-numeric: tabular-nums; cursor: pointer;
}
.dsh-agy-badge:hover:not(:disabled) { opacity: 1; background: #80808024 }
.dsh-agy-badge[data-busy="true"] { cursor: progress }
.dsh-agy-spin { animation: dsh-agy-spin .85s linear infinite; transform-origin: center }
.dsh-agy-panel {
  container-type: inline-size; width: 100%; max-width: 720px; min-width: 0;
  font: 13px/1.5 "Microsoft YaHei UI",system-ui,sans-serif;
  font-variant-numeric: tabular-nums; color: inherit; text-align: start;
  --ya-dim: color-mix(in srgb, currentColor 71%, transparent);
  --ya-line: color-mix(in srgb, currentColor 10%, transparent);
  --ya-hover: color-mix(in srgb, currentColor 6%, transparent);
  --ya-tint: color-mix(in srgb, currentColor 3%, transparent);
  --ya-ok: var(--dsh-color-success, light-dark(#007458,#5edbb3));
  --ya-warn: var(--dsh-color-warning, light-dark(#925200,#f8be66));
  --ya-err: var(--dsh-color-danger, light-dark(#b83430,#ff958c));
  --ya-info: var(--dsh-color-info, light-dark(#185ca4,#93c5ff));
}
.dsh-agy-panel *, .dsh-agy-panel *::before, .dsh-agy-panel *::after { box-sizing: border-box }
.dsh-agy-panel :where(button, input, select) { font: inherit; color: inherit; margin: 0 }
.dsh-agy-panel button:not(:disabled), .dsh-agy-panel select:not(:disabled) { cursor: pointer }
.dsh-agy-panel :is(button,input,select):focus-visible, .dsh-agy-badge:focus-visible {
  outline: 2px solid var(--ya-info, Highlight); outline-offset: 2px
}
.dsh-agy-panel .dsh-agy-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  font-size: 12px; line-height: 1.5; white-space: nowrap; padding: 5px 11px;
  color: inherit; background: var(--ya-hover); border: 1px solid transparent; border-radius: 8px;
}
.dsh-agy-panel .dsh-agy-btn:hover:not(:disabled) { background-color: color-mix(in srgb, currentColor 11%, transparent) }
.dsh-agy-panel .dsh-agy-btn:active:not(:disabled) { background-color: color-mix(in srgb, currentColor 17%, transparent) }
.dsh-agy-panel .dsh-agy-btn:disabled { cursor: default; opacity: .44 }
.dsh-agy-panel .dsh-agy-select {
  background: var(--ya-tint); color: inherit; border: 1px solid var(--ya-line); min-height: 30px;
}
.dsh-agy-panel .dsh-agy-select option { background: var(--dsh-surface-elevated, Canvas); color: var(--dsh-text-primary, CanvasText) }
.dsh-agy-panel .ya-header, .dsh-agy-panel .ya-section-title, .dsh-agy-panel .ya-quota-note,
.dsh-agy-panel .ya-model { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap }
.dsh-agy-panel .ya-header > :first-child { flex: 1 1 140px; min-width: 0 }
.dsh-agy-panel h2, .dsh-agy-panel h3 { color: inherit; line-height: 1.35; margin: 0; font-weight: 600 }
.dsh-agy-panel h2 { font-size: 21px; letter-spacing: -.035em }
.dsh-agy-panel .ya-byline { font-size: 14px; letter-spacing: -.015em; margin-left: 8px; color: var(--ya-dim); font-weight: 400 }
.dsh-agy-panel .ya-login { display: block; margin-top: 3px; color: var(--ya-dim); font-size: 12px; overflow-wrap: anywhere }
.dsh-agy-panel .ya-updated { font-size: 12px; color: var(--ya-dim) }
.dsh-agy-panel .ya-actions { display: flex; align-items: center; gap: 10px }
.dsh-agy-panel .ya-section-title { margin: 20px 0 9px }
.dsh-agy-panel .ya-diagnosis-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap }
.dsh-agy-panel h3 { font-size: 14px }
.dsh-agy-panel .ya-diagnosis, .dsh-agy-panel .ya-window, .dsh-agy-panel .ya-quota-note,
.dsh-agy-panel [data-section=collapsibles] { background: var(--ya-tint); border: 1px solid var(--ya-line); border-radius: 13px }
.dsh-agy-panel .ya-diagnosis { display: grid; gap: 10px; padding: 11px 14px }
.dsh-agy-panel .ya-health { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 12px }
.dsh-agy-panel .ya-health > :first-child { flex: 1 1 170px; display: flex; align-items: center; gap: 9px; min-width: 0; overflow-wrap: anywhere }
.dsh-agy-panel .ya-health > :last-child:not(:first-child) { display: flex; align-items: center; gap: 10px; margin-left: auto }
.dsh-agy-panel .ya-health button, .dsh-agy-panel .ya-side-action button { background: transparent; color: var(--ya-info) }
.dsh-agy-panel .ya-layer { display: grid; grid-template-columns: 8px minmax(70px, 24%) 1fr; gap: 10px; align-items: baseline; font-size: 12px; overflow-wrap: anywhere }
.dsh-agy-panel .ya-quota-note { padding: 14px 16px; font-size: 12px }
.dsh-agy-panel [data-quota-windows] { display: grid; gap: 10px }
.dsh-agy-panel .ya-window {
  padding: 15px 17px; display: grid; align-items: center;
  grid-template-columns: minmax(0, 1fr) auto; gap: 4px 12px; font-size: 12px
}
.dsh-agy-panel .ya-period { color: var(--ya-dim); font-size: 13px }
.dsh-agy-panel .ya-value { grid-area: 1 / 2 / 3; font-size: 31px; font-weight: 600; line-height: 1.1; letter-spacing: -.045em }
.dsh-agy-panel .ya-reset { grid-area: 2 / 1; color: var(--ya-dim); overflow-wrap: anywhere }
.dsh-agy-panel .ya-meter { height: 5px; background: var(--ya-line); border-radius: 9px; overflow: hidden }
.dsh-agy-panel .ya-meter > div { height: 100%; border-radius: inherit }
.dsh-agy-panel .ya-window .ya-meter { grid-column: 1 / -1; margin-top: 10px }
.dsh-agy-panel :not([data-quota-windows="1"])[data-quota-windows] .ya-value { grid-row: 1; font-size: 26px }
.dsh-agy-panel :not([data-quota-windows="1"])[data-quota-windows] .ya-reset { grid-column: 1 / -1 }
.dsh-agy-panel [data-section=collapsibles] { margin-top: 20px }
.dsh-agy-panel [data-collapsible] + [data-collapsible] { border-top: 1px solid var(--ya-line) }
.dsh-agy-panel .ya-disclosure { display: flex; align-items: center; border-radius: 10px; position: relative; padding-right: 33px }
.dsh-agy-panel .ya-disclosure:hover { background: var(--ya-tint) }
.dsh-agy-panel .dsh-agy-collapse-btn {
  flex: 1; min-width: 0; min-height: 49px; display: grid;
  grid-template-columns: 18px auto minmax(0, 1fr); align-items: center; gap: 10px;
  color: inherit; border: 0; background: transparent; text-align: left;
  padding: 10px 4px 10px 15px; border-radius: 10px; font-size: 13px;
}
.dsh-agy-panel .dsh-agy-collapse-btn:focus-visible { outline-offset: -2px }
.dsh-agy-panel .dsh-agy-collapse-btn > svg { opacity: .8 }
.dsh-agy-panel .dsh-agy-collapse-btn > svg:last-child { opacity: .52 }
.dsh-agy-panel .dsh-agy-collapse-btn[aria-expanded=true] > svg:last-child { transform: rotate(90deg) }
.dsh-agy-panel .ya-disclosure-label { font-weight: 600 }
.dsh-agy-panel .ya-disclosure-summary { min-width: 0; text-align: right; color: var(--ya-dim);
  font-size: 12px; text-overflow: ellipsis; overflow: hidden; white-space: nowrap }
.dsh-agy-panel .ya-detail { padding: 2px 15px 16px; overflow-wrap: anywhere; font-size: 12px }
.dsh-agy-panel .ya-pair { display: grid; grid-template-columns: min(27%, 82px) minmax(0,1fr); gap: 10px; padding: 5px 0; font-size: 12px }
.dsh-agy-panel .ya-pair > span:first-child, .dsh-agy-panel .ya-caption,
.dsh-agy-panel .ya-model-id { color: var(--ya-dim) }
.dsh-agy-panel .ya-caption { margin-bottom: 7px }
.dsh-agy-panel .ya-model-actions { display: flex; align-items: center; gap: 6px; margin-bottom: 8px }
.dsh-agy-panel .ya-model-actions > span { flex: 1; min-width: 0; color: var(--ya-dim); overflow-wrap: anywhere }
.dsh-agy-panel .ya-model-actions button { flex: none; white-space: nowrap }
.dsh-agy-panel .ya-model-choice { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 158px; cursor: pointer; overflow-wrap: anywhere }
.dsh-agy-panel .ya-model-choice input { margin: 0; flex: none; width: 15px; height: 15px; cursor: pointer; accent-color: var(--ya-info) }
.dsh-agy-panel .ya-model-choice input:focus-visible { outline: 2px solid var(--ya-info); outline-offset: 3px }
.dsh-agy-panel .ya-model[data-hidden] strong, .dsh-agy-panel .ya-model[data-hidden] .ya-effort { color: var(--ya-dim) }
.dsh-agy-panel .ya-model { padding: 10px 0; border-top: 1px solid var(--ya-line) }
.dsh-agy-panel .ya-model:last-child { padding-bottom: 0 }
.dsh-agy-panel .ya-model strong { font-size: 13px; font-weight: 600 }
.dsh-agy-panel [data-current-model] { margin-left: 8px; font-weight: 600; color: var(--ya-ok) }
.dsh-agy-panel .ya-effort { display: flex; flex-wrap: wrap; gap: 4px; font-size: 12px }
.dsh-agy-panel .ya-effort > span { padding: 2px 7px; background: var(--ya-hover); border-radius: 6px }
.dsh-agy-panel .ya-effort [data-default] { color: var(--ya-info); background: color-mix(in srgb, currentColor 11%, transparent) }
.dsh-agy-panel .dsh-agy-node-row {
  display: grid; grid-template-columns: 12px 32px 14px minmax(0, 1fr) auto auto;
  align-items: center; gap: 7px; padding: 5px 7px; border-radius: 8px; border: 1px solid transparent;
  min-width: 0; min-height: 41px; font-size: 12px; background: var(--ya-tint);
}
.dsh-agy-panel .dsh-agy-node-row[draggable=true] { cursor: grab }
.dsh-agy-panel .dsh-agy-node-row:hover { background: var(--ya-hover) }
.dsh-agy-panel .dsh-agy-node-row[data-skipped] { opacity: .64 }
.dsh-agy-panel .dsh-agy-node-row[data-active] {
  background: color-mix(in srgb, var(--ya-ok) 9%, transparent); border-color: color-mix(in srgb, var(--ya-ok) 33%, transparent)
}
.dsh-agy-panel .dsh-agy-node-row[data-drag-over] { border-color: var(--ya-ok) }
.dsh-agy-panel .dsh-agy-node-row[data-dragging] { border: 1px dashed var(--ya-info); opacity: .7 }
.dsh-agy-panel .ya-grip {
  width: 10px; height: 15px; background: radial-gradient(currentColor 1px, transparent 1.3px) 0 0 / 5px 5px;
  opacity: .42; user-select: none
}
.dsh-agy-panel [draggable=false] .ya-grip { visibility: hidden }
.dsh-agy-panel .ya-rank { color: var(--ya-dim); font-size: 12px; text-align: center }
.dsh-agy-panel .dsh-agy-node-row input { accent-color: var(--ya-ok); margin: 0 }
.dsh-agy-panel .ya-node-name { display: flex; align-items: center; gap: 6px; min-width: 0 }
.dsh-agy-panel .ya-node-name > :first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.dsh-agy-panel .ya-current { color: var(--ya-ok); font-size: 12px; font-weight: 600; flex: none }
.dsh-agy-panel .dsh-agy-node-type { white-space: nowrap; font-size: 12px; color: var(--ya-dim); max-width: 75px;
  overflow: hidden; text-overflow: ellipsis; flex: none }
.dsh-agy-panel .ya-latency { font-size: 12px; background: transparent; border: 0; text-align: right; min-width: 44px; padding: 4px 0 }
.dsh-agy-panel .ya-latency:not(:disabled):hover { text-decoration: underline }
.dsh-agy-panel .dsh-agy-node-actions { display: flex; align-items: center; gap: 3px }
.dsh-agy-panel .dsh-agy-node-actions button { padding: 3px 7px; min-height: 26px; border-radius: 6px }
.dsh-agy-panel .dsh-agy-node-actions button[data-move] { position: relative; padding: 0; width: 25px; color: inherit; background: transparent }
.dsh-agy-panel .dsh-agy-node-actions [data-move]::before {
  content: ""; width: 7px; height: 7px; border-top: 1.5px solid; border-left: 1.5px solid;
  transform: translateY(2px) rotate(45deg);
}
.dsh-agy-panel .dsh-agy-node-actions [data-move=down]::before { transform: translateY(-2px) rotate(225deg) }
.dsh-agy-panel .dsh-agy-node-actions [data-move=top]::after { content: ""; position: absolute; width: 10px; top: 6px; border-top: 1.5px solid }
.dsh-agy-panel [data-node-list][data-compact] .dsh-agy-node-row { grid-template-columns: 12px 32px 14px minmax(0, 1fr) auto; gap: 4px; min-height: 71px }
.dsh-agy-panel [data-node-list][data-compact] .dsh-agy-node-actions { grid-column: 1 / -1; justify-content: flex-end }
.dsh-agy-panel [data-node-list][data-compact] .dsh-agy-node-type { display: none }

@container (max-width: 445px) {
  .dsh-agy-panel .ya-diagnosis-actions { width: 100% }
  .dsh-agy-panel .ya-diagnosis-actions button { flex: 1 0 auto; padding-inline: 7px }
  .dsh-agy-panel .dsh-agy-collapse-btn { grid-template-columns: 18px minmax(0, 1fr); gap: 2px 9px; padding-left: 12px }
  .dsh-agy-panel .ya-disclosure-summary { grid-area: 2 / 2; text-align: left; white-space: normal; overflow-wrap: anywhere }
  .dsh-agy-panel .ya-detail { padding: 2px 12px 14px }
  .dsh-agy-panel .ya-actions { flex-direction: column-reverse; align-items: end; gap: 3px }
  .dsh-agy-panel .ya-layer { grid-template-columns: 8px minmax(0,1fr); gap: 2px 8px }
  .dsh-agy-panel .ya-layer > :last-child { grid-column: 2 }
  .dsh-agy-panel .ya-diagnosis { padding: 10px 12px }
  .dsh-agy-panel .ya-window { padding: 12px }
  .dsh-agy-panel .ya-value { grid-row: 1; font-size: 26px }
  .dsh-agy-panel .ya-reset { grid-column: 1 / -1 }
}
.dsh-agy-panel .dsh-agy-collapse-btn > svg:last-child { position: absolute; top: calc(50% - 7px); right: 14px }
.dsh-agy-panel [data-section=standalone-proxy], .dsh-agy-panel .ya-policy { display: grid; gap: 10px }
.dsh-agy-panel .ya-subtitle { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap }
.dsh-agy-panel .ya-modes { display: flex; flex-wrap: wrap; gap: 3px; background: var(--ya-hover); padding: 3px; border-radius: 10px }
.dsh-agy-panel [data-proxy-mode] {
  color: var(--ya-dim); background: transparent; border: none; border-radius: 7px;
  font-size: 12px; min-height: 30px; padding: 4px 7px; flex: 1 0 auto;
}
.dsh-agy-panel [data-proxy-mode]:hover { color: inherit; background: var(--ya-hover) }
.dsh-agy-panel [data-proxy-mode][aria-pressed=true] {
  color: inherit; background: light-dark(#fff,#595a60); box-shadow: 0 1px 3px #0001; font-weight: 600
}
.dsh-agy-panel fieldset:disabled .ya-modes { opacity: .65 }
.dsh-agy-panel [data-section=standalone-proxy] .ya-caption { margin-bottom: 0 }
.dsh-agy-panel .ya-policy, .dsh-agy-panel .ya-priority { border-top: 1px solid var(--ya-line); padding-top: 14px }
.dsh-agy-panel .ya-setting { display: flex; align-items: center; justify-content: space-between; gap: 14px; cursor: pointer }
.dsh-agy-panel .ya-help { display: block; color: var(--ya-dim); font-size: 12px; margin-top: 1px }
.dsh-agy-panel .ya-setting select { font-size: 12px; padding: 3px 6px; border-radius: 7px }
.dsh-agy-panel .ya-setting[data-disabled] { opacity: .58; cursor: default }
.dsh-agy-panel .ya-switch {
  flex: none; appearance: none; border-radius: 12px; width: 33px; height: 20px; cursor: pointer;
  background: color-mix(in srgb, currentColor 25%, transparent); margin: 0; padding: 3px; border: none;
}
.dsh-agy-panel .ya-switch:checked { background: light-dark(#078466,#34b795) }
.dsh-agy-panel .ya-switch::before { content: ""; display: block; width: 14px; height: 14px; border-radius: 50%; background: white; box-shadow: 0 1px 2px #0002 }
.dsh-agy-panel .ya-switch:checked::before { transform: translateX(13px) }
.dsh-agy-panel .ya-switch:disabled { cursor: default }
@media (forced-colors: active) {
  .dsh-agy-panel .ya-switch { appearance: auto }
  .dsh-agy-panel .ya-switch::before { display: none }
  .dsh-agy-panel [data-proxy-mode][aria-pressed=true] { outline: 2px solid Highlight }
}
@container (max-width: 390px) {
  .dsh-agy-panel .ya-modes { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)) }
  .dsh-agy-panel [data-proxy-mode]:last-child { grid-column: 1 / -1 }
}
.dsh-agy-panel .ya-accounts, .dsh-agy-panel .ya-groups { display: grid; gap: 12px; overflow-wrap: anywhere }
.dsh-agy-panel .ya-accounts > div + div { padding-top: 12px; border-top: 1px solid var(--ya-line) }
.dsh-agy-panel [data-quota-windows] { grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr)) }
.dsh-agy-panel .ya-priority { display: grid; min-width: 0; gap: 10px }
.dsh-agy-panel .ya-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px }
.dsh-agy-panel .ya-tools button { padding: 4px 8px }
.dsh-agy-panel .ya-tools input { flex: 1 1 160px; min-width: 0; padding: 6px 9px; border-radius: 8px;
  border: 1px solid var(--ya-line); background: var(--ya-tint); font-size: 12px }
.dsh-agy-panel .dsh-agy-select { max-width: 100%; font-size: 12px; padding: 4px 7px; border-radius: 7px }
.dsh-agy-panel .ya-subtitle { overflow-wrap: anywhere }
.dsh-agy-panel .ya-quota-note > span { min-width: 0; flex: 1 1 190px; overflow-wrap: anywhere }
.dsh-agy-panel .ya-setting select { max-width: 52% }
.dsh-agy-panel .ya-setting input:disabled { opacity: .6 }
.dsh-agy-panel .ya-modes button:disabled { opacity: .65 }
.dsh-agy-panel [role=list]:focus-visible { outline: 2px solid var(--ya-info); outline-offset: 2px }
.dsh-agy-panel [role=list] button:focus-visible { outline-offset: -1px }
.dsh-agy-panel .ya-rank { font-size: 11px }
.dsh-agy-panel .ya-caption { overflow-wrap: anywhere }
.dsh-agy-panel [data-notice-kind], .dsh-agy-panel [data-quota-error],
:where([data-provider^="antigravity"], [data-provider-id^="antigravity"]) [class*="turnErrorMessage"] {
  white-space: pre-line; line-height: 1.55
}
@container (max-width: 365px) {
  .dsh-agy-panel .ya-setting:has(select) { flex-wrap: wrap }
  .dsh-agy-panel .ya-setting select { flex: 1 1 100%; max-width: 100% }
}
.dsh-agy-icon-ok { stroke: var(--dsh-color-success, #3fb950) }
.dsh-agy-icon-warn { stroke: var(--dsh-color-warning, #d29922) }
@media (max-width: 560px) {
  .dsh-agy-panel .ya-setting { gap: 8px }
  .dsh-agy-panel .ya-tools button { padding: 5px 8px }
}
@media (prefers-reduced-motion:no-preference) {
  .dsh-agy-panel button, .dsh-agy-panel .ya-disclosure { transition: background-color 110ms ease }
  .dsh-agy-panel .dsh-agy-collapse-btn > svg:last-child { transition: transform 130ms ease }
  .dsh-agy-panel .ya-meter > div { transition: width 160ms ease }
}
@media (prefers-reduced-motion:reduce) { .dsh-agy-spin { animation: none } }
`

    // Hot reload can install the replacement before disposing the old scope.
    // Share a single style element until both the panel and badge are retired.
    const styleOwners = Symbol.for('dsh-acp-yulia.styleOwners')
    function installStyles() {
      if (typeof document === 'undefined' || !document.head) return () => {}
      let style = document.getElementById(STYLE_ID)
      if (!style?.[styleOwners]) {
        // Older clients remove their own element unconditionally on unload.
        style?.remove()
        style = document.createElement('style')
        style.id = STYLE_ID
        style[styleOwners] = new Set()
        document.head.appendChild(style)
      }
      if (style.textContent !== STYLE_CSS) style.textContent = STYLE_CSS
      const owner = Symbol()
      style[styleOwners].add(owner)
      return () => {
        if (style[styleOwners].delete(owner) && !style[styleOwners].size) {
          if (typeof style.remove === 'function') style.remove()
          else style.parentNode?.removeChild?.(style)
        }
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

    let providers, providerRead
    const aliasRead = { users: 0 }
    function useProvider(provider) {
      const [, bump] = React.useReducer(n => n + 1, 0)
      const known = provider && (provider === 'antigravity' || provider.startsWith('antigravity-')
        || providers?.has(provider) || accountsOf(snapshot?.data).some(a => a.provider === provider)
        || accountsOf(lastGoodSnapshot?.data).some(a => a.provider === provider))
      React.useEffect(() => {
        if (!provider || known || providers || provider === 'chatgpt-yulia' || provider === 'deepseek') return
        // An arbitrary route alias needs just the local provider IDs, never
        // a live quota read, proxy startup, or a full diagnostics request.
        let active = true
        aliasRead.users++
        const read = providerRead ??= doctorPost('/api/agy-doctor/providers', {}, 'doctor', aliasRead)
        read.then(res => {
          if (providerRead === read) {
            if (Array.isArray(res?.providers)) providers = new Set(res.providers)
            providerRead = null
          }
          if (active) bump()
        })
        return () => {
          active = false
          if (--aliasRead.users === 0 && providerRead === read) {
            providerRead = null
            aliasRead.cancel?.()
          }
        }
      }, [provider, known])
      return Boolean(known)
    }

    function selectionKey(directory) {
      const current = directory?.getSnapshot()?.current
      return (current?.provider ?? '') + '\u0000' + (current?.model ?? current?.id ?? '')
    }

    function Badge({ directory }) {
      const subscribe = React.useCallback(fn => directory.subscribe(fn), [directory])
      const read = () => selectionKey(directory)
      const selection = React.useSyncExternalStore(subscribe, read, read)
      const [provider, currentModel] = selection.split('\u0000')
      const enabled = useProvider(provider)
      useMinuteTick(enabled)
      const { state, lastGood, error, manualRefreshing } = useSubscription(enabled, provider)
      const [feedback, setFeedback] = React.useState('idle')
      const [feedbackError, setFeedbackError] = React.useState(null)
      const mountedRef = React.useRef(true)
      const timerRef = React.useRef(null)
      const providerRef = React.useRef(provider)
      const currentModelRef = React.useRef(currentModel)
      providerRef.current = provider
      currentModelRef.current = currentModel

      React.useEffect(() => {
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
      if (!enabled) {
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
        if (!mountedRef.current || result?.stale || providerRef.current !== provider) return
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
        disposed = false
        try { modelDirectoriesForPanel = ctx.get?.('modelDirectories') } catch {}
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => {
            const remove = installStyles()
            return () => {
              disposed = true
              remove()
              stopPolling()
              for (const cancel of requests) cancel()
              listeners.clear()
              minuteListeners.clear()
              if (minuteTimer) window.clearInterval(minuteTimer)
              minuteTimer = null
              providers = providerRead = undefined
              modelDirectoriesForPanel = undefined
            }
          })
        } else installStyles()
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

        // Scoped services use a colon in DSH 0.4. Keep the 0.3 alias as fallback.
        const remote = ['remote:session', 'remote.session'].find(key => {
          try { return ctx.get?.(key) !== undefined } catch { return false }
        })
        if (remote && ctx.inject) ctx.inject([remote], install)
        else install(ctx)
      },
    }
  },
})
