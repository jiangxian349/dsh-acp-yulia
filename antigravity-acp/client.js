window.__ModuleLoader__.load({
  id: 'dsh-antigravity-acp',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const CACHE_KEY = 'dsh.agy.subscription.snapshot.v2'
    const FRESH_MS = 60_000
    const POLL_MS = 300_000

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

    let snapshot = readCache()
    let lastGoodSnapshot = hasValidQuota(snapshot?.data) ? snapshot : null
    let lastError = null
    let inFlight = null
    let inFlightForce = false
    let requestSeq = 0
    const listeners = new Set()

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

    function notify() {
      for (const listener of [...listeners]) {
        try { listener() } catch {}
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
      return () => { listeners.delete(listener) }
    }

    async function refresh({ force = false } = {}) {
      if (inFlight && (!force || inFlightForce)) return inFlight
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
          const err = ok ? null : formatClientQuotaError(data?.error ?? `HTTP ${response.status}`)
          lastError = err
          publish({ data, at: Date.now() })
          return { ok, data, error: err }
        } catch (error) {
          const err = formatClientQuotaError(error instanceof Error ? error.message : String(error))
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
        const timer = window.setInterval(() => {
          if (document.visibilityState === 'visible') ensureFresh()
        }, POLL_MS)
        return () => { off(); window.clearInterval(timer) }
      }, [])
      return {
        state: snapshot,
        lastGood: lastGoodSnapshot,
        error: lastError,
        refreshing: inFlight !== null,
        manualRefreshing: inFlight !== null && inFlightForce,
      }
    }

    /* ---------------- doctor & clash API helper ---------------- */
    async function doctorPost(apiPath, payload = {}) {
      const response = await fetch(apiPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
      if (!response.ok && data.ok !== false) {
        return { ok: false, error: formatClientQuotaError(data.error ?? `HTTP ${response.status}`) }
      }
      return data
    }

    /* ---------------- formatting & Chinese localization ---------------- */
    function percent(value) {
      return typeof value === 'number' ? `${Math.round(value * 100)}%` : '—'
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

    function formatClientQuotaError(rawError) {
      const text = String(rawError ?? '').trim()
      if (!text) return '读取订阅额度失败（请单击重试或在设置页点击「诊断并修复」）'
      if (/[\u4e00-\u9fff]{3,}/.test(text) && !/^HTTP\s*\d+/i.test(text) && !/^bridge\s/i.test(text) && !/^empty ACP/i.test(text)) {
        return text
      }
      if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login|\b401\b/i.test(text)) {
        return 'agy 登录状态已失效（原因：Google 授权已过期；修复：在终端运行 agy login 重新登录后重试）'
      }
      if (/empty ACP \/usage output/i.test(text)) {
        return '读取额度返回空结果（原因：底层通道尚未返回额度数据；修复：请稍后重试或点击「立即诊断」）'
      }
      if (/timed? ?out|timeout|deadline|aborted/i.test(text)) {
        return '查询额度超时（原因：代理节点延迟过高或断流；修复：单击重试或在设置页切换 Clash 节点）'
      }
      if (/failed to fetch|networkerror|econnrefused|econnreset|eof|proxy|tls|socket|HTTP\s*50[234]/i.test(text)) {
        return '额度接口连接失败（原因：本地服务或代理暂不可达；修复：确认代理正常运行后重试或点击「诊断并修复」）'
      }
      const httpMatch = /^HTTP\s*(\d{3})/i.exec(text)
      if (httpMatch) {
        return `额度接口返回异常（状态码 ${httpMatch[1]}；修复：请重试或在设置页点击「诊断并修复」）`
      }
      return '读取订阅额度失败（原因：上游返回异常；修复：单击重试或在设置页点击「诊断并修复」）'
    }

    function remainingText(iso) {
      if (!iso) return '重置时间未知'
      const diff = Date.parse(iso) - Date.now()
      if (!Number.isFinite(diff)) return iso
      if (diff <= 0) return '即将重置'
      const minutes = Math.round(diff / 60_000)
      const hours = Math.floor(minutes / 60)
      const days = Math.floor(hours / 24)
      if (days >= 1) return `${days} 天 ${hours % 24} 小时后重置`
      if (hours >= 1) return `${hours} 小时 ${minutes % 60} 分后重置`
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
      if (typeof value !== 'number') return '#8b8b8b'
      if (value > 0.5) return '#3fb950'
      if (value > 0.2) return '#d29922'
      return '#f85149'
    }

    function statusColor(status) {
      if (status === 'ok') return '#3fb950'
      if (status === 'warn') return '#d29922'
      if (status === 'error') return '#f85149'
      return '#8b8b8b'
    }

    function delayColor(ms, ok) {
      if (ok === false) return '#f85149'
      if (typeof ms !== 'number' || ms <= 0) return 'rgba(128,128,128,0.65)'
      if (ms < 220) return '#3fb950'
      if (ms < 600) return '#d29922'
      return '#f85149'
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
      border: '1px solid rgba(128,128,128,0.22)',
      background: 'rgba(128,128,128,0.06)',
      padding: '12px 14px',
    }

    const btnStyle = (disabled = false) => ({
      fontSize: '12px',
      padding: '4px 10px',
      borderRadius: '7px',
      border: '1px solid rgba(128,128,128,0.3)',
      background: 'transparent',
      color: 'inherit',
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.45 : 0.9,
      whiteSpace: 'nowrap',
    })

    const miniBtnStyle = (disabled = false) => ({
      fontSize: '11px',
      padding: '2px 7px',
      borderRadius: '5px',
      border: '1px solid rgba(128,128,128,0.26)',
      background: 'transparent',
      color: 'inherit',
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.3 : 0.85,
      lineHeight: 1.4,
      whiteSpace: 'nowrap',
    })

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
      const width = typeof fraction === 'number' ? `${Math.max(0, Math.min(100, fraction * 100))}%` : '0%'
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
        h('span', { style: { opacity: 0.6 } }, label),
        h('span', { style: mono ? { fontVariantNumeric: 'tabular-nums' } : undefined }, children))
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
          border: '1px solid rgba(128,128,128,0.22)',
          background: 'rgba(128,128,128,0.05)',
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
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '13px', fontWeight: 600 } },
              h('span', { style: { fontSize: '11px', opacity: 0.65, width: '10px', display: 'inline-block' } }, open ? '▾' : '▸'),
              h('span', null, title)),
            summary && h('span', {
              style: {
                fontSize: '11px', opacity: summaryColor ? 0.95 : 0.62,
                color: summaryColor || 'inherit',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              },
            }, summary)),
          action && h('div', {
            style: { display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 },
            onClick: (e) => { e.stopPropagation() },
          }, action)),
        open && h('div', {
          style: {
            borderTop: '1px solid rgba(128,128,128,0.14)',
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
      const [delayMap, setDelayMap] = React.useState({})
      const [switchingNode, setSwitchingNode] = React.useState('')
      const [runningAction, setRunningAction] = React.useState('')
      const [liveReport, setLiveReport] = React.useState(null)
      const [detailsOpen, setDetailsOpen] = React.useState(false)
      const [copiedCmd, setCopiedCmd] = React.useState(false)
      const [doctorNotice, setDoctorNotice] = React.useState('')
      const [clashNotice, setClashNotice] = React.useState('')
      const [proxyMode, setProxyMode] = React.useState('auto')
      const [customProxyUrl, setCustomProxyUrl] = React.useState('')
      const [proxyBusy, setProxyBusy] = React.useState(false)
      const [proxyNotice, setProxyNotice] = React.useState('')
      const [proxyTestBusy, setProxyTestBusy] = React.useState(false)
      const [proxyTestResult, setProxyTestResult] = React.useState(null)
      const [syncBusy, setSyncBusy] = React.useState(false)

      React.useEffect(() => {
        if (!doctorState) return
        const cfg = doctorState.config ?? {}
        const clashCfg = cfg.clash ?? {}
        const clash = doctorState.clash ?? {}
        const pCfg = doctorState.proxyConfig ?? doctorState.proxySettings ?? {}
        setDoctorEnabled(cfg.enabled !== false)
        setClashEnabled(clashCfg.enabled !== false)
        if (cfg.stallTimeoutSec !== undefined && Number.isFinite(Number(cfg.stallTimeoutSec))) {
          setStallTimeoutSec(Number(cfg.stallTimeoutSec))
        }
        const grp = clash.group || clashCfg.group || 'PROXY'
        setSelectedGroup(grp)
        const rawDisabled = Array.isArray(clash.disabledNodes)
          ? clash.disabledNodes
          : (Array.isArray(clashCfg.disabledNodes) ? clashCfg.disabledNodes : ['DIRECT', 'REJECT'])
        const disabled = new Set(rawDisabled)
        setDisabledSet(disabled)
        const rawPriority = Array.isArray(clash.orderedNames) && clash.orderedNames.length > 0
          ? clash.orderedNames
          : clashCfg.nodePriority
        setNodeOrder(mergeOrderedNodes(clash.nodes, rawPriority))
        if (pCfg.mode) setProxyMode(pCfg.mode)
        if (typeof pCfg.customUrl === 'string') setCustomProxyUrl(pCfg.customUrl)
        if (doctorState.lastReport) setLiveReport(doctorState.lastReport)
      }, [doctorState])

      const clash = doctorState?.clash ?? { available: false, groups: [], nodes: [] }
      const nodeMetaByName = React.useMemo(() => {
        const map = new Map()
        for (const n of clash.nodes ?? []) map.set(n.name, n)
        return map
      }, [clash.nodes])

      const persistConfig = async (next) => {
        setSaveState('saving')
        setSaveError('')
        const res = await doctorPost('/api/agy-doctor/config', {
          enabled: next.doctorEnabled,
          stallTimeoutSec: next.stallTimeoutSec !== undefined ? next.stallTimeoutSec : stallTimeoutSec,
          clash: {
            enabled: next.clashEnabled,
            group: next.selectedGroup,
            nodePriority: next.nodeOrder,
            disabledNodes: [...next.disabledSet],
          },
        })
        if (res.ok) {
          setSaveState('saved')
          window.setTimeout(() => setSaveState((cur) => (cur === 'saved' ? 'idle' : cur)), 1800)
        } else {
          setSaveState('error')
          setSaveError(res.error || '保存失败')
        }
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
        const grpObj = (clash.groups ?? []).find((g) => g.name === nextGroup)
        const nextOrder = grpObj ? mergeOrderedNodes(grpObj.all.map((name) => ({ name })), nodeOrder) : []
        setNodeOrder(nextOrder)
        await persistConfig({ doctorEnabled, clashEnabled, selectedGroup: nextGroup, nodeOrder: nextOrder, disabledSet })
        await onReloadDoctor()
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
      }

      const handleTestAllNodes = async () => {
        setTestingNodes(true)
        setClashNotice('')
        try {
          const res = await doctorPost('/api/agy-doctor/clash/test', { group: selectedGroup })
          if (res.ok && Array.isArray(res.results)) {
            const next = { ...delayMap }
            for (const item of res.results) next[item.node] = item
            setDelayMap(next)
          } else {
            setClashNotice(res.error || '节点测速失败')
          }
        } finally {
          setTestingNodes(false)
        }
      }

      const handleSelectNode = async (nodeName) => {
        setSwitchingNode(nodeName)
        setClashNotice('')
        try {
          const res = await doctorPost('/api/agy-doctor/clash/select', { group: selectedGroup, node: nodeName })
          if (res.ok) {
            setClashNotice(`已切换至「${nodeName}」（清理 ${res.closedConnections ?? 0} 条旧 Google 连接）`)
            await onReloadDoctor()
            if (typeof onRefreshQuota === 'function') void onRefreshQuota()
          } else {
            setClashNotice(res.error || '切换失败')
          }
        } finally {
          setSwitchingNode('')
        }
      }

      const handleRunDoctor = async (mode) => {
        setRunningAction(mode)
        setDoctorNotice('')
        try {
          const res = await doctorPost(mode === 'repair' ? '/api/agy-doctor/repair' : '/api/agy-doctor/check', {})
          if (res && res.layers) {
            setLiveReport(res)
            setDetailsOpen(true)
            await onReloadDoctor()
            if (mode === 'repair' && res.repaired && typeof onRefreshQuota === 'function') {
              void onRefreshQuota()
            }
          } else {
            setDoctorNotice(res?.error || '诊断执行失败')
          }
        } finally {
          setRunningAction('')
        }
      }

      const copyLoginCmd = async (cmd) => {
        try {
          await navigator.clipboard.writeText(cmd)
          setCopiedCmd(true)
          window.setTimeout(() => setCopiedCmd(false), 1800)
        } catch {}
      }

      const handleProxyModeChange = async (nextMode) => {
        if (proxyBusy) return
        setProxyMode(nextMode)
        setProxyTestResult(null)
        if (nextMode === 'custom' && !String(customProxyUrl || '').trim()) {
          setProxyNotice('请输入代理地址后点击「保存并生效」。')
          return
        }
        setProxyBusy(true)
        setProxyNotice('')
        try {
          const payload = nextMode === 'custom' ? { mode: 'custom', customUrl: customProxyUrl.trim() } : { mode: nextMode }
          const res = await doctorPost('/api/agy-doctor/proxy', payload)
          if (res.ok) {
            const applied = res.applied || {}
            if (applied.error) setProxyNotice(`已切换模式，但尚未就绪：${applied.error}`)
            else if (applied.warning) setProxyNotice(applied.warning)
            else setProxyNotice(`已热切换为「${applied.label || nextMode}」，无需重启对话。`)
            await onReloadDoctor()
            if (typeof onRefreshQuota === 'function') void onRefreshQuota()
          } else {
            setProxyNotice(res.error || '切换代理模式失败')
          }
        } finally {
          setProxyBusy(false)
        }
      }

      const handleSaveCustomProxy = async () => {
        const clean = String(customProxyUrl || '').trim()
        if (!clean) {
          setProxyNotice('请先填写代理地址（例如 http://127.0.0.1:7897 或 socks5://127.0.0.1:10808）')
          return
        }
        setProxyBusy(true)
        setProxyNotice('')
        try {
          const res = await doctorPost('/api/agy-doctor/proxy', { mode: 'custom', customUrl: clean })
          if (res.ok) {
            setProxyMode('custom')
            setProxyNotice(res.applied?.error ? `已保存，但连接异常：${res.applied.error}` : '自定义独立代理已保存并热生效（无需重启对话）。')
            await onReloadDoctor()
            if (typeof onRefreshQuota === 'function') void onRefreshQuota()
          } else {
            setProxyNotice(res.error || '保存自定义代理失败')
          }
        } finally {
          setProxyBusy(false)
        }
      }

      const handleTestCustomProxy = async () => {
        const clean = String(customProxyUrl || '').trim()
        if (!clean) {
          setProxyTestResult({ ok: false, error: '请先输入代理地址再测试' })
          return
        }
        setProxyTestBusy(true)
        setProxyTestResult(null)
        try {
          const res = await doctorPost('/api/agy-doctor/proxy/test', { url: clean })
          setProxyTestResult(res)
        } finally {
          setProxyTestBusy(false)
        }
      }

      const handleSyncIsolatedNodes = async () => {
        if (syncBusy) return
        setSyncBusy(true)
        setClashNotice('')
        try {
          const res = await doctorPost('/api/agy-doctor/proxy/sync', { force: true })
          if (res.ok) {
            setClashNotice(res.reloaded ? `已从 Clash 同步最新节点（当前：${res.activeNode || '-'}）` : '独享内核节点已是最新。')
            await onReloadDoctor()
          } else {
            setClashNotice(res.error || '同步 Clash 节点失败')
          }
        } finally {
          setSyncBusy(false)
        }
      }

      return {
        doctorEnabled, clashEnabled, stallTimeoutSec, selectedGroup, nodeOrder, disabledSet,
        saveState, saveError, dragIndex, setDragIndex, dragOverIndex, setDragOverIndex,
        testingNodes, delayMap, switchingNode, runningAction, copiedCmd, doctorNotice, clashNotice,
        proxyMode, customProxyUrl, setCustomProxyUrl, proxyBusy, proxyNotice, proxyTestBusy, proxyTestResult, syncBusy,
        proxySettings: doctorState?.proxySettings ?? null,
        runtimeMode: doctorState?.runtime?.mode ?? 'local',
        detailsOpen, setDetailsOpen,
        clash, nodeMetaByName,
        report: liveReport ?? doctorState?.lastReport ?? null,
        history: Array.isArray(doctorState?.history) ? doctorState.history.slice(0, 10) : [],
        handleToggleDoctor, handleToggleClash, handleStallTimeoutChange, handleGroupChange, moveItem,
        toggleNodeEnabled, resetDefaultOrder, handleTestAllNodes, handleSelectNode,
        handleProxyModeChange, handleSaveCustomProxy, handleTestCustomProxy, handleSyncIsolatedNodes,
        handleRunDoctor, copyLoginCmd,
      }
    }

    /* ---------------- Top compact diagnosis card ---------------- */
    function TopDiagnosisSection({ doc, doctorState }) {
      const report = doc.report
      const clash = doc.clash
      const runtime = doctorState?.runtime
      const proxy = doctorState?.proxy

      let statusTone = '#8b8b8b'
      let summaryText = '点击右侧按钮可一键检测代理、Google 连通性、登录态与 ACP 进程'
      if (report) {
        statusTone = report.ok ? '#3fb950' : '#f85149'
        summaryText = report.summary || (report.ok ? '全部 4 层链路检测正常' : '检测发现异常，点开详情查看原因')
      } else if (runtime || clash) {
        const proxyPart = clash?.available
          ? `Clash 当前节点：${clash.activeNode || '-'}`
          : proxy?.port > 0
            ? `代理 ${proxy.host || '127.0.0.1'}:${proxy.port}`
            : '未检测到本地代理'
        const acpPart = runtime?.linkAlive
          ? `ACP 运行中${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}`
          : 'ACP 待命（对话时自动启动）'
        statusTone = (clash?.available || proxy?.port > 0) ? '#3fb950' : '#d29922'
        summaryText = `${proxyPart} · ${acpPart}`
      }

      const layers = report ? ['l1_infra', 'l2_network', 'l3_auth', 'l4_process'].map((k) => [k, report.layers?.[k]]).filter(([, v]) => Boolean(v)) : []

      return h('div', { 'data-section': 'diagnosis' },
        h(SectionTitle, {
          marginTop: '14px',
          action: h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('button', {
              type: 'button',
              disabled: doc.runningAction !== '',
              onClick: () => doc.handleRunDoctor('check'),
              style: btnStyle(doc.runningAction !== ''),
            }, doc.runningAction === 'check' ? '诊断中…' : '立即诊断'),
            h('button', {
              type: 'button',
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
              h('span', { style: { fontSize: '12px', opacity: 0.9, lineHeight: 1.45 } }, summaryText)),
            report && h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 } },
              h('span', { style: { fontSize: '11px', opacity: 0.52 } }, shortTime(report.at)),
              h('button', {
                type: 'button',
                'data-toggle': 'diagnosis-details',
                'aria-expanded': doc.detailsOpen ? 'true' : 'false',
                onClick: () => doc.setDetailsOpen((v) => !v),
                style: miniBtnStyle(false),
              }, doc.detailsOpen ? '收起详情 ▴' : '诊断详情 ▾'))),

          doc.doctorNotice && h('div', { style: { fontSize: '12px', opacity: 0.82 } }, doc.doctorNotice),

          /* Critical login-expired banner stays visible directly without hiding inside a collapse */
          report?.rootCause === 'auth_required' && h('div', {
            style: {
              padding: '9px 11px', borderRadius: '8px',
              border: '1px solid rgba(248,81,73,0.45)', background: 'rgba(248,81,73,0.08)',
              fontSize: '12px', display: 'grid', gap: '7px',
            },
          },
            h('div', { style: { fontWeight: 600, color: '#f85149' } }, 'agy 命令行登录状态已失效（需手动重新登录）'),
            h('div', { style: { opacity: 0.85 } }, '代理与 Google 接口已确认连通。请在终端运行以下命令完成 Google 登录，完成后重试对话即可：'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              h('code', {
                style: {
                  padding: '3px 8px', borderRadius: '6px',
                  background: 'rgba(128,128,128,0.18)', fontSize: '12px', wordBreak: 'break-all',
                },
              }, report.layers?.l3_auth?.loginCommand || 'agy login'),
              h('button', {
                type: 'button',
                onClick: () => doc.copyLoginCmd(report.layers?.l3_auth?.loginCommand || 'agy login'),
                style: miniBtnStyle(false),
              }, doc.copiedCmd ? '已复制' : '复制命令')),
            /HTTPS_PROXY=/i.test(report.layers?.l3_auth?.loginCommand || '') && h('div', { style: { fontSize: '11px', opacity: 0.68 } },
              '已自动附带插件本地代理；首次授权弹出浏览器页面时，需保证浏览器能访问 Google 登录页，完成后日常使用无需系统代理。')),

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
              h('span', { style: { opacity: 0.9 } }, layer.detail || '—'))),
            Array.isArray(report.warnings) && report.warnings.length > 0 && h('div', {
              style: {
                marginTop: '4px', padding: '7px 10px', borderRadius: '7px',
                border: '1px solid rgba(210,153,34,0.4)', background: 'rgba(210,153,34,0.08)',
                fontSize: '12px',
              },
            }, report.warnings.map((w, i) => h('div', { key: i }, `提示：${w}`))))))
    }

    /* ---------------- Collapsible Clash & policy details ---------------- */
    function ClashPolicyBody({ doc, onReloadDoctor }) {
      const clash = doc.clash
      const ps = doc.proxySettings
      const isSsh = doc.runtimeMode === 'ssh'
      const modeOptions = [
        { id: 'clash_isolated', label: '独享节点（推荐）', desc: '插件自建轻量独立通道：不用开系统代理、不改 Clash 全局节点，关掉 Clash 也能用。' },
        { id: 'clash_shared', label: '借用后台 Clash', desc: '不用开系统代理、零额外进程，直接借用后台运行中的 Clash 混合端口。' },
        { id: 'custom', label: '自定义代理', desc: '填写 v2rayN / sing-box / 公司代理等任意 HTTP 或 SOCKS5 地址，无需系统代理。' },
        { id: 'direct', label: '直连', desc: '彻底清空插件代理环境变量，直接连网（适合软路由、全局透明代理或海外主机）。' },
      ]
      const currentOption = modeOptions.find((m) => m.id === doc.proxyMode) ?? null
      const sysEnabled = ps?.systemProxy?.enabled
      const showNodeList = doc.proxyMode !== 'custom' && doc.proxyMode !== 'direct'
      let rankCounter = 0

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
                  color: sysEnabled ? 'inherit' : '#3fb950',
                },
              }, sysEnabled ? '系统代理：已开启' : '系统代理：已关闭'),
              h('span', {
                style: {
                  padding: '2px 8px', borderRadius: '999px',
                  background: ps.effective?.error ? 'rgba(248,81,73,0.16)' : 'rgba(88,166,255,0.16)',
                  color: ps.effective?.error ? '#f85149' : 'inherit',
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
                'data-proxy-mode': opt.id,
                'aria-pressed': active ? 'true' : 'false',
                disabled: doc.proxyBusy,
                onClick: () => { void doc.handleProxyModeChange(opt.id) },
                style: {
                  fontSize: '12px', padding: '5px 11px', borderRadius: '7px',
                  border: active ? '1px solid rgba(63,185,80,0.65)' : '1px solid rgba(128,128,128,0.28)',
                  background: active ? 'rgba(63,185,80,0.16)' : 'rgba(128,128,128,0.06)',
                  color: 'inherit', fontWeight: active ? 600 : 400,
                  cursor: doc.proxyBusy ? 'default' : 'pointer',
                  opacity: doc.proxyBusy ? 0.6 : 1,
                },
              }, opt.label)
            })),

          h('div', { style: { fontSize: '11px', opacity: 0.62 } },
            currentOption ? currentOption.desc : '当前为自动检测模式：自动匹配后台 Clash 或配置代理，点击上方按钮可固定独立模式（热切换不打断聊天）。'),

          doc.proxyMode === 'custom' && h('div', { style: { display: 'grid', gap: '6px' } },
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                type: 'text',
                'data-input': 'custom-proxy-url',
                value: doc.customProxyUrl,
                placeholder: '例如 http://127.0.0.1:7897 或 socks5://127.0.0.1:10808',
                onChange: (e) => doc.setCustomProxyUrl(e.target.value),
                style: {
                  flex: '1 1 240px', minWidth: '180px', fontSize: '12px', padding: '5px 9px',
                  borderRadius: '6px', border: '1px solid rgba(128,128,128,0.32)',
                  background: 'rgba(128,128,128,0.06)', color: 'inherit',
                },
              }),
              h('button', {
                type: 'button',
                disabled: doc.proxyTestBusy,
                onClick: () => { void doc.handleTestCustomProxy() },
                style: miniBtnStyle(doc.proxyTestBusy),
              }, doc.proxyTestBusy ? '测试中…' : '测试连通'),
              h('button', {
                type: 'button',
                disabled: doc.proxyBusy,
                onClick: () => { void doc.handleSaveCustomProxy() },
                style: miniBtnStyle(doc.proxyBusy),
              }, doc.proxyBusy ? '生效中…' : '保存并生效')),
            doc.proxyTestResult && h('div', {
              style: {
                fontSize: '11px', padding: '6px 9px', borderRadius: '6px',
                border: doc.proxyTestResult.ok ? '1px solid rgba(63,185,80,0.45)' : '1px solid rgba(248,81,73,0.45)',
                background: doc.proxyTestResult.ok ? 'rgba(63,185,80,0.08)' : 'rgba(248,81,73,0.08)',
                color: doc.proxyTestResult.ok ? '#3fb950' : '#f85149',
              },
            }, doc.proxyTestResult.ok
              ? `连通正常（${(doc.proxyTestResult.protocol || 'http').toUpperCase()}）· cloudcode ${doc.proxyTestResult.cloudcode?.elapsedMs ?? '-'}ms / oauth2 ${doc.proxyTestResult.oauth2?.elapsedMs ?? '-'}ms`
              : (doc.proxyTestResult.error || '代理测试失败'))),

          ps?.effective?.warning && h('div', {
            style: {
              fontSize: '11px', padding: '6px 9px', borderRadius: '6px',
              border: '1px solid rgba(210,153,34,0.4)', background: 'rgba(210,153,34,0.08)',
            },
          }, `提示：${ps.effective.warning}`),

          doc.proxyNotice && h('div', { style: { fontSize: '11px', opacity: 0.85 } }, doc.proxyNotice)),

        h('div', { style: { height: '1px', background: 'rgba(128,128,128,0.14)' } }),

        /* Policy toggles */
        h('div', { style: { display: 'grid', gap: '8px' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
            h('span', { style: { fontSize: '12px', fontWeight: 600, opacity: 0.75 } }, '自动修复策略'),
            h('div', { style: { fontSize: '11px' } },
              doc.saveState === 'saving' && h('span', { style: { opacity: 0.6 } }, '保存中…'),
              doc.saveState === 'saved' && h('span', { style: { color: '#3fb950' } }, '已保存'),
              doc.saveState === 'error' && h('span', { style: { color: '#f85149' } }, doc.saveError || '保存失败'))),
          h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer', fontSize: '12px' } },
            h('div', null,
              h('div', { style: { fontWeight: 500 } }, '消息无响应或报错时自动诊断修复'),
              h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } },
                '消息长时间无响应或出现连接/超时/认证/上游报错时，自动运行一次诊断修复并尝试无感重试（不做后台轮询）。')),
            h('input', {
              type: 'checkbox',
              checked: doc.doctorEnabled,
              onChange: (e) => doc.handleToggleDoctor(e.target.checked),
              style: { width: '15px', height: '15px', cursor: 'pointer', flexShrink: 0 },
            })),
          h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', fontSize: '12px' } },
            h('div', null,
              h('div', { style: { fontWeight: 500 } }, '无响应自动触发诊断时长'),
              h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } },
                '发出消息后超过此时长未收到任何模型输出时，自动中断盲等并触发诊断修复（立即生效，无需重启）。')),
            h('select', {
              value: String(doc.stallTimeoutSec),
              disabled: !doc.doctorEnabled,
              onChange: (e) => doc.handleStallTimeoutChange(e.target.value),
              style: {
                fontSize: '11px', padding: '4px 8px', borderRadius: '6px',
                border: '1px solid rgba(128,128,128,0.3)', background: 'rgba(128,128,128,0.1)',
                color: 'inherit', cursor: doc.doctorEnabled ? 'pointer' : 'default', flexShrink: 0,
              },
            }, [
              { v: '20', label: '20 秒（快速）' },
              { v: '30', label: '30 秒' },
              { v: '45', label: '45 秒（推荐）' },
              { v: '60', label: '60 秒' },
              { v: '90', label: '90 秒' },
              { v: '120', label: '120 秒' },
              { v: '0', label: '关闭（仅报错触发）' },
            ].map((opt) => h('option', { key: opt.v, value: opt.v, style: { color: '#111' } }, opt.label)))),
          h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer', fontSize: '12px' } },
            h('div', null,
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
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h(StatusDot, { color: clash.available ? '#3fb950' : '#f85149', size: 7 }),
              h('span', { style: { fontSize: '12px', fontWeight: 600 } },
                clash.available
                  ? (clash.isolated
                    ? `插件独享节点优先级（独立内核 ${clash.version || ''} · :${clash.mixedPort || '?'} · 不影响主 Clash）`
                    : `Clash 节点优先级（mihomo ${clash.version || ''} · :${clash.mixedPort || '?'}）`)
                  : (doc.proxyMode === 'clash_isolated' ? '插件独享内核未就绪' : 'Clash 控制器未连接')),
              clash.available && !clash.isolated && Array.isArray(clash.groups) && clash.groups.length > 0 && h('select', {
                value: doc.selectedGroup,
                onChange: (e) => { void doc.handleGroupChange(e.target.value) },
                style: {
                  fontSize: '11px', padding: '2px 7px', borderRadius: '6px',
                  border: '1px solid rgba(128,128,128,0.3)', background: 'rgba(128,128,128,0.1)',
                  color: 'inherit', cursor: 'pointer',
                },
              }, clash.groups.map((g) => h('option', { key: g.name, value: g.name, style: { color: '#111' } }, `${g.name} (${g.type})`)))),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              doc.proxyMode === 'clash_isolated' && h('button', {
                type: 'button',
                disabled: doc.syncBusy,
                onClick: () => { void doc.handleSyncIsolatedNodes() },
                style: miniBtnStyle(doc.syncBusy),
              }, doc.syncBusy ? '同步中…' : '同步 Clash 节点'),
              clash.available && h('button', {
                type: 'button',
                disabled: doc.testingNodes,
                onClick: doc.handleTestAllNodes,
                style: miniBtnStyle(doc.testingNodes),
              }, doc.testingNodes ? '测速中…' : 'Google 测速'),
              clash.available && h('button', {
                type: 'button',
                onClick: doc.resetDefaultOrder,
                style: miniBtnStyle(false),
              }, '默认排序'),
              h('button', {
                type: 'button',
                onClick: () => { void onReloadDoctor() },
                style: miniBtnStyle(false),
              }, '刷新节点'))),

          !clash.available
            ? h('div', { style: { fontSize: '12px', opacity: 0.65 } },
              clash.error || '请确认 Clash Verge 正在运行（自动探测本机 Mihomo 管道或 HTTP 控制器）。')
            : h('div', { style: { display: 'grid', gap: '5px' } },
              doc.nodeOrder.map((name, idx) => {
                const meta = doc.nodeMetaByName.get(name) ?? {}
                const enabled = !doc.disabledSet.has(name)
                if (enabled) rankCounter += 1
                const rank = enabled ? rankCounter : null
                const isActive = clash.activeNode === name
                const tested = doc.delayMap[name]
                const delayVal = tested ? tested.delayMs : (meta.delay || 0)
                const delayOk = tested ? tested.ok : (meta.delay > 0 ? true : undefined)
                const delayText = tested
                  ? (tested.ok ? `${tested.delayMs}ms` : '不可达')
                  : (meta.delay > 0 ? `${meta.delay}ms` : '—')
                const delayTooltip = tested
                  ? `cloudcode: ${tested.cloudcode?.ok ? tested.cloudcode.delayMs + 'ms' : tested.cloudcode?.error || '失败'} | oauth2: ${tested.oauth2?.ok ? tested.oauth2.delayMs + 'ms' : tested.oauth2?.error || '失败'}`
                  : '点击上方「Google 测速」检测该节点对 Google AI 接口的延迟'

                return h('div', {
                  key: name,
                  draggable: true,
                  onDragStart: () => doc.setDragIndex(idx),
                  onDragOver: (e) => { e.preventDefault(); if (doc.dragOverIndex !== idx) doc.setDragOverIndex(idx) },
                  onDragLeave: () => { if (doc.dragOverIndex === idx) doc.setDragOverIndex(null) },
                  onDrop: (e) => {
                    e.preventDefault()
                    if (doc.dragIndex !== null && doc.dragIndex !== idx) doc.moveItem(doc.dragIndex, idx)
                    doc.setDragIndex(null)
                    doc.setDragOverIndex(null)
                  },
                  onDragEnd: () => { doc.setDragIndex(null); doc.setDragOverIndex(null) },
                  style: {
                    display: 'grid',
                    gridTemplateColumns: '16px 28px 18px 1fr auto auto',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 9px',
                    borderRadius: '7px',
                    border: doc.dragOverIndex === idx
                      ? '1px solid #3fb950'
                      : isActive
                        ? '1px solid rgba(63,185,80,0.45)'
                        : '1px solid rgba(128,128,128,0.16)',
                    background: isActive ? 'rgba(63,185,80,0.08)' : 'rgba(128,128,128,0.04)',
                    opacity: enabled ? 1 : 0.48,
                    cursor: 'grab',
                    transition: 'border-color 120ms ease',
                  },
                },
                  h('span', { title: '拖动调整优先级', style: { fontSize: '12px', opacity: 0.45, userSelect: 'none' } }, '⋮⋮'),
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
                    h('span', { style: { fontSize: '12px', fontWeight: isActive ? 600 : 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
                    isActive && h('span', {
                      style: {
                        fontSize: '10px', padding: '1px 6px', borderRadius: '999px',
                        background: 'rgba(63,185,80,0.2)', color: '#3fb950', fontWeight: 600,
                      },
                    }, '当前'),
                    meta.type && h('span', {
                      style: {
                        fontSize: '10px', padding: '1px 6px', borderRadius: '999px',
                        background: 'rgba(128,128,128,0.16)', opacity: 0.72,
                      },
                    }, meta.type)),
                  h('span', {
                    title: delayTooltip,
                    style: {
                      fontSize: '11px', fontVariantNumeric: 'tabular-nums',
                      color: delayColor(delayVal, delayOk), minWidth: '44px', textAlign: 'right',
                    },
                  }, delayText),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                    h('button', { type: 'button', title: '上移', disabled: idx === 0, onClick: () => doc.moveItem(idx, idx - 1), style: miniBtnStyle(idx === 0) }, '↑'),
                    h('button', { type: 'button', title: '下移', disabled: idx === doc.nodeOrder.length - 1, onClick: () => doc.moveItem(idx, idx + 1), style: miniBtnStyle(idx === doc.nodeOrder.length - 1) }, '↓'),
                    h('button', { type: 'button', title: '置顶', disabled: idx === 0, onClick: () => doc.moveItem(idx, 0), style: miniBtnStyle(idx === 0) }, '顶'),
                    h('button', {
                      type: 'button',
                      disabled: isActive || doc.switchingNode !== '',
                      onClick: () => doc.handleSelectNode(name),
                      style: miniBtnStyle(isActive || doc.switchingNode !== ''),
                    }, doc.switchingNode === name ? '…' : '切换')))
              }),
              h('div', { style: { fontSize: '11px', opacity: 0.52, marginTop: '4px' } },
                '拖动条目或点 ↑/↓/顶 调整重试顺序，取消勾选则跳过该节点（默认跳过 DIRECT）。')),
          doc.clashNotice && h('div', { style: { fontSize: '12px', opacity: 0.85, marginTop: '8px' } }, doc.clashNotice)))
    }

    /* ---------------- settings panel ---------------- */
    function Panel() {
      const { state, error, manualRefreshing } = useSubscription()
      const [busy, setBusy] = React.useState(false)
      const [modelsBusy, setModelsBusy] = React.useState(false)
      const [modelsMessage, setModelsMessage] = React.useState('')
      const [doctorState, setDoctorState] = React.useState(null)

      const loadDoctor = React.useCallback(async () => {
        try {
          const res = await doctorPost('/api/agy-doctor/status', {})
          if (res?.ok) setDoctorState(res)
        } catch {}
      }, [])

      React.useEffect(() => { void loadDoctor() }, [loadDoctor])

      const forceRefreshQuota = React.useCallback(async () => {
        await refresh({ force: true })
      }, [])

      const doc = useDoctorController(doctorState, loadDoctor, forceRefreshQuota)

      const data = state?.data ?? null
      const loadingQuota = state === null

      const refreshModelsNow = React.useCallback(async () => {
        setModelsBusy(true)
        setModelsMessage('')
        try {
          const res = await doctorPost('/api/agy-doctor/models/refresh', {})
          if (res?.ok) {
            setDoctorState((prev) => ({
              ...(prev ?? {}),
              models: Array.isArray(res.models) ? res.models : (prev?.models ?? []),
              modelsMeta: res.modelsMeta ?? prev?.modelsMeta ?? null,
            }))
            const count = Array.isArray(res.models) ? res.models.length : 0
            setModelsMessage(res.changed ? `已同步 ${count} 个模型` : `已是最新（${count} 个）`)
          } else {
            setModelsMessage(res?.error ? `拉取失败：${formatClientQuotaError(res.error)}` : '拉取失败，已保留现有模型列表')
          }
        } catch (err) {
          setModelsMessage(`拉取失败：${formatClientQuotaError(err instanceof Error ? err.message : String(err))}`)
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
      const isLocal = runtime?.mode === 'local' || (!runtime && data?.accounts?.[0]?.security?.transport === 'local')
      const primaryAccount = data?.accounts?.[0] ?? null

      let subtitle
      if (loadingQuota) {
        subtitle = authInfo?.email
          ? `已登录（${authInfo.email}）· 正在读取额度…`
          : '正在读取订阅额度…'
      } else if (!data.ok) {
        subtitle = formatClientQuotaError(error ?? data.error ?? '读取失败')
      } else if (data.account?.email) {
        subtitle = data.account.email
      } else if (primaryAccount && !primaryAccount.ok) {
        subtitle = formatClientQuotaError(primaryAccount.error ?? '订阅额度读取异常')
      } else if (authInfo?.status === 'signed_in') {
        subtitle = authInfo.email ? `已登录（${authInfo.email}）` : '已登录'
      } else if (authInfo?.status === 'logged_out') {
        subtitle = 'agy 登录已失效，需重新授权'
      } else if (isLocal) {
        subtitle = `本机 agy 通道${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}`
      } else {
        subtitle = '通道已注册'
      }

      const header = h('div', {
        style: {
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          gap: '16px', flexWrap: 'wrap',
        },
      },
        h('div', null,
          h('div', { style: { fontSize: '15px', fontWeight: 600 } }, (!loadingQuota && !data.ok) ? 'Antigravity（离线）' : 'Antigravity'),
          h('div', {
            style: {
              fontSize: '12px',
              opacity: authInfo?.status === 'logged_out' ? 1 : 0.65,
              color: authInfo?.status === 'logged_out' ? '#f85149' : 'inherit',
              marginTop: '2px',
            },
          }, subtitle)),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
          h('span', { style: { fontSize: '11px', opacity: 0.55 } }, state ? ago(state.at) : '加载中…'),
          h('button', {
            type: 'button',
            onClick: manualRefresh,
            disabled: busy || manualRefreshing,
            style: btnStyle(busy || manualRefreshing),
          }, (busy || manualRefreshing) ? '刷新中…' : '刷新')))

      const accounts = data?.ok
        ? (Array.isArray(data.accounts) && data.accounts.length > 0
          ? data.accounts
          : [{ name: 'Antigravity', ok: data.ok, error: data.error, groups: data.groups, gemini: data.gemini, account: data.account }])
        : []

      const displayModels = Array.isArray(doctorState?.models) && doctorState.models.length > 0
        ? doctorState.models
        : (Array.isArray(data?.models) ? data.models : [])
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
              ...card, fontSize: '12px', opacity: 0.82,
              display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap',
            },
          },
            h('span', null, formatClientQuotaError(account.error ?? '这条线路暂时没有额度数据')),
            h('button', { type: 'button', onClick: forceRefreshQuota, disabled: manualRefreshing, style: miniBtnStyle(manualRefreshing) }, manualRefreshing ? '刷新中…' : '重试读取'))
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

      const ps = doctorState?.proxySettings
      const sysTag = ps ? (ps.systemProxy?.enabled ? '系统代理已开' : '系统代理已关') : ''
      const clashSummary = ps
        ? `${ps.effective?.label || ps.modeLabel}${sysTag ? ` · ${sysTag}` : ''}`
        : (clash.available
          ? `当前：${clash.activeNode || '-'} · ${doc.doctorEnabled ? '自动修复已开' : '自动修复已关'}`
          : (doc.doctorEnabled ? 'Clash 未连接 · 自动修复已开' : '自动修复已关'))
      const logsSummary = doc.history.length > 0 ? `${doc.history.length} 条记录` : '暂无记录'
      const modelsSummary = modelsMessage
        || `${displayModels.length} 个模型${modelsSourceLabel ? ` · ${modelsSourceLabel}` : ''}`
      const warningCount = Array.isArray(proxy?.warnings) ? proxy.warnings.length : 0
      const connSummary = warningCount > 0
        ? `⚠ ${warningCount} 条代理提示`
        : isLocal
          ? `本机直启${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}`
          : 'SSH 远端模式'

      return h('div', { style: { maxWidth: '720px' } },
        header,

        /* 1. Diagnosis stays on top (compact summary + collapsible 4-layer details) */
        h(TopDiagnosisSection, { doc, doctorState }),

        /* 2. Quota moved right below Diagnosis */
        h('div', { 'data-section': 'quota' },
          h(SectionTitle, { marginTop: '16px' }, '订阅额度'),
          loadingQuota
            ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' } },
              h('div', { style: { ...card, height: '96px', opacity: 0.5, fontSize: '12px', display: 'flex', alignItems: 'center' } }, '正在读取订阅额度…'),
              h('div', { style: { ...card, height: '96px', opacity: 0.35 } }))
            : !data.ok
              ? h('div', { style: { ...card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
                h('span', { style: { fontSize: '12px', opacity: 0.8 } }, formatClientQuotaError(error ?? data.error ?? '暂时读不到订阅额度')),
                h('button', { type: 'button', onClick: forceRefreshQuota, disabled: manualRefreshing, style: miniBtnStyle(manualRefreshing) }, manualRefreshing ? '刷新中…' : '重试读取'))
              : h('div', { style: { display: 'grid', gap: '14px' } },
                accounts.map((account) => h('div', { key: account.id ?? account.provider ?? account.name },
                  (accounts.length > 1 || account.account?.email || !account.ok) && h('div', {
                    style: {
                      display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                      gap: '12px', marginBottom: '6px',
                    },
                  },
                    h('span', { style: { fontSize: '12px', fontWeight: 600, opacity: 0.85 } }, account.name ?? 'Antigravity'),
                    h('span', { style: { fontSize: '11px', opacity: 0.55 } },
                      account.ok ? (account.account?.email ?? '') : formatClientQuotaError(account.error ?? '读取失败'))),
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
                  h(StatusDot, { color: item.ok ? '#3fb950' : '#f85149', size: 7 }),
                  h('span', { style: { opacity: 0.88 } }, item.summary || item.rootCause))))
              : h('div', { style: { fontSize: '12px', opacity: 0.6 } }, '暂无诊断或自动修复记录（仅在对话报错或手动点击诊断时生成）。')),

          /* Proxy, policy & Clash node priority — hidden by default */
          h(CollapsibleSection, {
            id: 'clash',
            title: '代理与节点优先级',
            summary: clashSummary,
            defaultOpen: false,
          }, h(ClashPolicyBody, { doc, onReloadDoctor: loadDoctor })),

          /* Models list — hidden by default */
          h(CollapsibleSection, {
            id: 'models',
            title: '模型列表',
            summary: modelsSummary,
            defaultOpen: false,
            action: h('button', {
              type: 'button',
              onClick: refreshModelsNow,
              disabled: modelsBusy || busy,
              style: miniBtnStyle(modelsBusy || busy),
            }, modelsBusy ? '拉取中…' : '刷新模型'),
          },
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
                  h('div', null,
                    h('div', { style: { fontSize: '12px', fontWeight: 500 } }, model.name),
                    h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '1px' } }, model.id)),
                  h('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap' } },
                    (model.efforts ?? []).length > 0
                      ? model.efforts.map((effort) => {
                        const isDefault = effort === model.defaultEffort
                        return h('span', {
                          key: effort,
                          title: isDefault ? '上游默认思考强度' : undefined,
                          style: {
                            fontSize: '11px', padding: '1px 7px', borderRadius: '999px',
                            background: isDefault ? 'rgba(88,166,255,0.18)' : 'rgba(128,128,128,0.16)',
                            border: isDefault ? '1px solid rgba(88,166,255,0.45)' : '1px solid transparent',
                            opacity: isDefault ? 0.95 : 0.8,
                          },
                        }, effort)
                      })
                      : h('span', { style: { fontSize: '11px', opacity: 0.4 } }, '无档位')))))
              : h('div', { style: { fontSize: '12px', opacity: 0.65 } }, modelsMeta?.lastError ? `模型拉取失败：${formatClientQuotaError(modelsMeta.lastError)}` : '正在从上游动态发现模型列表…')),

          /* Connection & security details — hidden by default */
          h(CollapsibleSection, {
            id: 'connection',
            title: '连接与安全详情',
            summary: connSummary,
            summaryColor: warningCount > 0 ? '#d29922' : undefined,
            defaultOpen: false,
          },
            isLocal
              ? h('div', null,
                h(Line, { label: '通路' }, `本机官方 agy acp${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}${runtime?.launchKind === 'native-local' ? ' · 零配置原生直启' : runtime?.launchKind === 'command-local' ? ' · 环境变量启动' : ''}`),
                h(Line, { label: '工具' }, `本机回环 MCP 桥（127.0.0.1:${runtime?.mcpPort || '-'}）`),
                h(Line, { label: '代理' }, clash?.available
                  ? `Clash · 组 ${clash.group} · 当前 ${clash.activeNode || '-'}（${proxy?.tunDirect ? 'TUN 直通' : `端口 ${proxy?.port || clash.mixedPort || '-'}`}，自动匹配）`
                  : proxy?.port > 0
                    ? `${proxy.host || '127.0.0.1'}:${proxy.port}（${proxy.sourceLabel || proxy.source}）`
                    : '未检测到本地代理（请启动代理客户端或设置系统代理）'),
                h(Line, { label: '额度' }, '复用本机常驻 agy acp 通道读取 /usage（无弹窗、无需额外部署桥接）'),
                h(Line, { label: '凭证' }, '登录态保留在本机官方 agy CLI 中，不写进插件'),
                h(Line, { label: '数据' }, '提示词不记录；每个会话使用独立 bearer'),
                warningCount > 0 && h('div', {
                  style: { marginTop: '8px', fontSize: '11px', color: '#d29922', lineHeight: 1.5 },
                }, proxy.warnings.map((w, i) => h('div', { key: i }, `⚠ ${w}`))),
                h('div', { style: { fontSize: '11px', opacity: 0.48, marginTop: '8px' } },
                  '代理端口与 Clash 控制器自动匹配；节点优先级保存在 ~/.dsh/antigravity-acp.local.json。'))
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

    /* ---------------- composer badge ---------------- */
    const BADGE_STYLE_ID = 'dsh-agy-quota-badge-style'
    function ensureBadgeStyles() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById(BADGE_STYLE_ID)) return
      const style = document.createElement('style')
      style.id = BADGE_STYLE_ID
      style.textContent = [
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
        '.dsh-agy-collapse-btn:hover { background: rgba(128,128,128,0.08) !important; }',
        '[class*="turnErrorMessage"] { white-space: pre-line; line-height: 1.55; }',
      ].join('\n')
      document.head.appendChild(style)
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
        ?? (provider === 'antigravity' || provider === 'gemini' ? accounts[0] : null)
    }

    function pickWindowPair(account, currentModel) {
      if (!account?.ok) return null
      if (/claude|gpt/i.test(currentModel) && account.claude) return account.claude
      if (currentModel && Array.isArray(account.groups)) {
        const needle = currentModel.toLowerCase()
        const matched = account.groups.find((g) => String(g?.description ?? '').toLowerCase().includes(needle))
        if (matched && /claude|gpt/i.test(String(matched.name ?? '')) && account.claude) return account.claude
      }
      return account.gemini
    }

    function isAntigravityProvider(provider, accounts) {
      if (!provider) return false
      if (provider === 'antigravity' || provider === 'gemini') return true
      return Array.isArray(accounts) && accounts.some((account) => account.provider === provider)
    }

    function Badge({ directory }) {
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
      if (state === null && lastGood === null) return null

      const liveAccount = data?.ok ? pickAccount(accounts, provider) : null
      const fallbackAccount = lastGood?.data?.ok ? pickAccount(fallbackAccounts, provider) : null
      const livePair = pickWindowPair(liveAccount, currentModel)
      const fallbackPair = pickWindowPair(fallbackAccount, currentModel)
      const activePair = (livePair?.fiveHour || livePair?.weekly) ? livePair : fallbackPair
      const usingFallback = activePair !== null && activePair !== livePair

      const latestErr = !data?.ok
        ? (error ?? data?.error ?? null)
        : (liveAccount && !liveAccount.ok ? (liveAccount.error ?? '读取失败') : null)
      const rawDisplayErr = feedback === 'err'
        ? (feedbackError || latestErr || '刷新失败')
        : (usingFallback || !activePair ? latestErr : null)
      const displayErr = rawDisplayErr ? formatClientQuotaError(rawDisplayErr) : null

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
        const nextAccounts = accountsOf(result?.data)
        const nextSelected = pickAccount(nextAccounts, provider)
        const nextPair = pickWindowPair(nextSelected, currentModel)
        const succeeded = Boolean(result?.ok && nextSelected?.ok && (nextPair?.fiveHour || nextPair?.weekly))
        if (succeeded) {
          setFeedback('ok')
          timerRef.current = window.setTimeout(() => {
            if (mountedRef.current) setFeedback('idle')
            timerRef.current = null
          }, 1800)
        } else {
          setFeedback('err')
          setFeedbackError(formatClientQuotaError(nextSelected?.error || result?.error || '额度刷新失败'))
        }
      }

      const five = activePair?.fiveHour ?? null
      const weekly = activePair?.weekly ?? null
      const parts = []
      if (five) parts.push(`五小时额度 ${percent(five.remaining)}`)
      if (weekly) parts.push(`周额度 ${percent(weekly.remaining)}`)
      const label = parts.length > 0 ? parts.join(' · ') : (manualRefreshing ? '刷新额度中…' : '额度异常')

      const detailLines = [five, weekly].filter(Boolean)
        .map((bucket) => `${formatWindowLabel(bucket)}：剩余 ${percent(bucket.remaining)}，${remainingText(bucket.resetTime)}`)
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
        ensureBadgeStyles()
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
