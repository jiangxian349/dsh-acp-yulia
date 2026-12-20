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
          const err = ok ? null : (data?.error ?? `HTTP ${response.status}`)
          lastError = err
          publish({ data, at: Date.now() })
          return { ok, data, error: err }
        } catch (error) {
          const err = error instanceof Error ? error.message : String(error)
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
        return { ok: false, error: data.error ?? `HTTP ${response.status}` }
      }
      return data
    }

    /* ---------------- formatting ---------------- */
    function percent(value) {
      return typeof value === 'number' ? `${Math.round(value * 100)}%` : '—'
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
      padding: '14px 16px',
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
        h('div', { style: { fontSize: '12px', opacity: 0.65, marginBottom: '6px' } }, title),
        h('div', {
          style: {
            fontSize: '28px', fontWeight: 600, letterSpacing: '-0.02em',
            fontVariantNumeric: 'tabular-nums', marginBottom: '10px',
            color: accent(bucket.remaining),
          },
        }, percent(bucket.remaining)),
        h(Meter, { fraction: bucket.remaining }),
        h('div', { style: { fontSize: '11px', opacity: 0.6, marginTop: '8px' } }, remainingText(bucket.resetTime)),
      )
    }

    function Line({ label, children, mono }) {
      return h('div', {
        style: {
          display: 'grid', gridTemplateColumns: '104px 1fr', gap: '12px',
          padding: '5px 0', alignItems: 'baseline', fontSize: '13px',
        },
      },
        h('span', { style: { opacity: 0.6 } }, label),
        h('span', { style: mono ? { fontVariantNumeric: 'tabular-nums' } : undefined }, children))
    }

    function SectionTitle({ children, action }) {
      return h('div', {
        style: {
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          gap: '12px', flexWrap: 'wrap', margin: '22px 0 10px',
        },
      },
        h('h3', { style: { margin: 0, fontSize: '13px', fontWeight: 600, letterSpacing: '0.02em', opacity: 0.85 } }, children),
        action ?? null)
    }

    function Skeleton() {
      return h('div', { style: { display: 'grid', gap: '12px', maxWidth: '720px' } },
        h('div', { style: { ...card, height: '64px', opacity: 0.5 } }),
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' } },
          h('div', { style: { ...card, height: '132px', opacity: 0.5 } }),
          h('div', { style: { ...card, height: '132px', opacity: 0.5 } })),
        h('div', { style: { fontSize: '12px', opacity: 0.5 } }, '第一次读取订阅信息…'))
    }

    /* ---------------- Clash Priority & Doctor Section ---------------- */
    function DoctorSection({ doctorState, onReloadDoctor, onRefreshQuota }) {
      const [doctorEnabled, setDoctorEnabled] = React.useState(true)
      const [clashEnabled, setClashEnabled] = React.useState(true)
      const [selectedGroup, setSelectedGroup] = React.useState('PROXY')
      const [nodeOrder, setNodeOrder] = React.useState([])
      const [disabledSet, setDisabledSet] = React.useState(() => new Set(['DIRECT', 'REJECT']))
      const [saveState, setSaveState] = React.useState('idle') // idle | saving | saved | error
      const [saveError, setSaveError] = React.useState('')
      const [dragIndex, setDragIndex] = React.useState(null)
      const [dragOverIndex, setDragOverIndex] = React.useState(null)
      const [testingNodes, setTestingNodes] = React.useState(false)
      const [delayMap, setDelayMap] = React.useState({})
      const [switchingNode, setSwitchingNode] = React.useState('')
      const [runningAction, setRunningAction] = React.useState('') // '' | 'check' | 'repair'
      const [liveReport, setLiveReport] = React.useState(null)
      const [copiedCmd, setCopiedCmd] = React.useState(false)
      const [notice, setNotice] = React.useState('')

      React.useEffect(() => {
        if (!doctorState) return
        const cfg = doctorState.config ?? {}
        const clashCfg = cfg.clash ?? {}
        const clash = doctorState.clash ?? {}
        setDoctorEnabled(cfg.enabled !== false)
        setClashEnabled(clashCfg.enabled !== false)
        const grp = clash.group || clashCfg.group || 'PROXY'
        setSelectedGroup(grp)
        const disabled = new Set(Array.isArray(clashCfg.disabledNodes) ? clashCfg.disabledNodes : ['DIRECT', 'REJECT'])
        setDisabledSet(disabled)
        setNodeOrder(mergeOrderedNodes(clash.nodes, clashCfg.nodePriority))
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
        void persistConfig({ doctorEnabled: checked, clashEnabled, selectedGroup, nodeOrder, disabledSet })
      }

      const handleToggleClash = (checked) => {
        setClashEnabled(checked)
        void persistConfig({ doctorEnabled, clashEnabled: checked, selectedGroup, nodeOrder, disabledSet })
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
        setNotice('')
        try {
          const res = await doctorPost('/api/agy-doctor/clash/test', { group: selectedGroup })
          if (res.ok && Array.isArray(res.results)) {
            const next = { ...delayMap }
            for (const item of res.results) next[item.node] = item
            setDelayMap(next)
          } else {
            setNotice(res.error || '节点测速失败')
          }
        } finally {
          setTestingNodes(false)
        }
      }

      const handleSelectNode = async (nodeName) => {
        setSwitchingNode(nodeName)
        setNotice('')
        try {
          const res = await doctorPost('/api/agy-doctor/clash/select', { group: selectedGroup, node: nodeName })
          if (res.ok) {
            setNotice(`已切换至「${nodeName}」（清理 ${res.closedConnections ?? 0} 条旧 Google 连接）`)
            await onReloadDoctor()
            if (typeof onRefreshQuota === 'function') void onRefreshQuota()
          } else {
            setNotice(res.error || '切换失败')
          }
        } finally {
          setSwitchingNode('')
        }
      }

      const handleRunDoctor = async (mode) => {
        setRunningAction(mode)
        setNotice('')
        try {
          const res = await doctorPost(mode === 'repair' ? '/api/agy-doctor/repair' : '/api/agy-doctor/check', {})
          if (res && res.layers) {
            setLiveReport(res)
            await onReloadDoctor()
            if (mode === 'repair' && res.repaired && typeof onRefreshQuota === 'function') {
              void onRefreshQuota()
            }
          } else {
            setNotice(res?.error || '诊断执行失败')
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

      let rankCounter = 0
      const report = liveReport ?? doctorState?.lastReport ?? null
      const history = Array.isArray(doctorState?.history) ? doctorState.history.slice(0, 5) : []

      return h('div', null,
        h(SectionTitle, {
          action: h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            saveState === 'saving' && h('span', { style: { fontSize: '11px', opacity: 0.6 } }, '保存中…'),
            saveState === 'saved' && h('span', { style: { fontSize: '11px', color: '#3fb950' } }, '已保存'),
            saveState === 'error' && h('span', { style: { fontSize: '11px', color: '#f85149' } }, saveError || '保存失败'),
            h('button', {
              type: 'button',
              disabled: runningAction !== '',
              onClick: () => handleRunDoctor('check'),
              style: btnStyle(runningAction !== ''),
            }, runningAction === 'check' ? '诊断中…' : '立即诊断'),
            h('button', {
              type: 'button',
              disabled: runningAction !== '',
              onClick: () => handleRunDoctor('repair'),
              style: btnStyle(runningAction !== ''),
            }, runningAction === 'repair' ? '修复中…' : '诊断并修复')),
        }, '自动查错与 Clash 节点优先级'),

        /* Policy toggles */
        h('div', { style: { ...card, display: 'grid', gap: '10px', marginBottom: '12px' } },
          h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer', fontSize: '13px' } },
            h('div', null,
              h('div', { style: { fontWeight: 500 } }, '对话报错时自动排查与修复'),
              h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } },
                '仅在实际对话发生连接/超时/认证异常后触发，不做后台定时轮询；登录失效时仅提示，不自动弹窗。')),
            h('input', {
              type: 'checkbox',
              checked: doctorEnabled,
              onChange: (e) => handleToggleDoctor(e.target.checked),
              style: { width: '16px', height: '16px', cursor: 'pointer', flexShrink: 0 },
            })),

          h('div', { style: { height: '1px', background: 'rgba(128,128,128,0.14)' } }),

          h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer', fontSize: '13px' } },
            h('div', null,
              h('div', { style: { fontWeight: 500 } }, '节点异常时按下方优先级依次切换 Clash 节点'),
              h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } },
                '逐个验证 Google AI（cloudcode + oauth2）连通性，切换后自动清理旧连接并重试。')),
            h('input', {
              type: 'checkbox',
              checked: clashEnabled,
              disabled: !doctorEnabled,
              onChange: (e) => handleToggleClash(e.target.checked),
              style: { width: '16px', height: '16px', cursor: doctorEnabled ? 'pointer' : 'default', flexShrink: 0 },
            }))),

        /* Clash priority card */
        h('div', { style: { ...card, marginBottom: '12px' } },
          h('div', {
            style: {
              display: 'flex', justifyContent: 'space-between', alignItems: 'center',
              gap: '10px', flexWrap: 'wrap', marginBottom: '12px',
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h(StatusDot, { color: clash.available ? '#3fb950' : '#f85149' }),
              h('span', { style: { fontSize: '13px', fontWeight: 600 } },
                clash.available
                  ? `Clash 节点优先级（mihomo ${clash.version || ''} · :${clash.mixedPort || '?'}）`
                  : 'Clash 控制器未连接'),
              clash.available && Array.isArray(clash.groups) && clash.groups.length > 0 && h('select', {
                value: selectedGroup,
                onChange: (e) => { void handleGroupChange(e.target.value) },
                style: {
                  fontSize: '12px', padding: '3px 8px', borderRadius: '6px',
                  border: '1px solid rgba(128,128,128,0.3)', background: 'rgba(128,128,128,0.1)',
                  color: 'inherit', cursor: 'pointer',
                },
              }, clash.groups.map((g) => h('option', { key: g.name, value: g.name, style: { color: '#111' } }, `${g.name} (${g.type})`)))),

            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              clash.available && h('button', {
                type: 'button',
                disabled: testingNodes,
                onClick: handleTestAllNodes,
                style: miniBtnStyle(testingNodes),
              }, testingNodes ? '测速中…' : 'Google 测速'),
              clash.available && h('button', {
                type: 'button',
                onClick: resetDefaultOrder,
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
            : h('div', { style: { display: 'grid', gap: '6px' } },
              nodeOrder.map((name, idx) => {
                const meta = nodeMetaByName.get(name) ?? {}
                const enabled = !disabledSet.has(name)
                if (enabled) rankCounter += 1
                const rank = enabled ? rankCounter : null
                const isActive = clash.activeNode === name
                const tested = delayMap[name]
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
                  onDragStart: () => setDragIndex(idx),
                  onDragOver: (e) => { e.preventDefault(); if (dragOverIndex !== idx) setDragOverIndex(idx) },
                  onDragLeave: () => { if (dragOverIndex === idx) setDragOverIndex(null) },
                  onDrop: (e) => {
                    e.preventDefault()
                    if (dragIndex !== null && dragIndex !== idx) moveItem(dragIndex, idx)
                    setDragIndex(null)
                    setDragOverIndex(null)
                  },
                  onDragEnd: () => { setDragIndex(null); setDragOverIndex(null) },
                  style: {
                    display: 'grid',
                    gridTemplateColumns: '16px 28px 18px 1fr auto auto',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '7px 10px',
                    borderRadius: '8px',
                    border: dragOverIndex === idx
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
                    onChange: () => toggleNodeEnabled(name),
                    style: { cursor: 'pointer', margin: 0 },
                  }),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
                    h('span', { style: { fontSize: '13px', fontWeight: isActive ? 600 : 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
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
                      color: delayColor(delayVal, delayOk), minWidth: '46px', textAlign: 'right',
                    },
                  }, delayText),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                    h('button', { type: 'button', title: '上移', disabled: idx === 0, onClick: () => moveItem(idx, idx - 1), style: miniBtnStyle(idx === 0) }, '↑'),
                    h('button', { type: 'button', title: '下移', disabled: idx === nodeOrder.length - 1, onClick: () => moveItem(idx, idx + 1), style: miniBtnStyle(idx === nodeOrder.length - 1) }, '↓'),
                    h('button', { type: 'button', title: '置顶', disabled: idx === 0, onClick: () => moveItem(idx, 0), style: miniBtnStyle(idx === 0) }, '顶'),
                    h('button', {
                      type: 'button',
                      disabled: isActive || switchingNode !== '',
                      onClick: () => handleSelectNode(name),
                      style: miniBtnStyle(isActive || switchingNode !== ''),
                    }, switchingNode === name ? '…' : '切换')))
              }),
              h('div', { style: { fontSize: '11px', opacity: 0.52, marginTop: '4px' } },
                '可拖动条目或点 ↑/↓/顶 调整重试顺序，取消勾选则跳过该节点（默认跳过 DIRECT）。')),

          notice && h('div', { style: { fontSize: '12px', opacity: 0.8, marginTop: '10px' } }, notice)),

        /* Layered diagnostic result card */
        report && h('div', { style: { ...card, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', gap: '8px' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600 } },
              h(StatusDot, { color: report.ok ? '#3fb950' : '#f85149' }),
              h('span', null, report.mode === 'repair' ? '最近一次自动修复结果' : '最近一次诊断结果')),
            h('span', { style: { fontSize: '11px', opacity: 0.55 } }, shortTime(report.at))),

          h('div', { style: { display: 'grid', gap: '6px' } },
            ['l1_infra', 'l2_network', 'l3_auth', 'l4_process'].map((key) => {
              const layer = report.layers?.[key]
              if (!layer) return null
              return h('div', {
                key,
                style: {
                  display: 'grid', gridTemplateColumns: '10px 128px 1fr',
                  gap: '10px', alignItems: 'baseline', fontSize: '12px',
                },
              },
                h(StatusDot, { color: statusColor(layer.status), size: 7 }),
                h('span', { style: { opacity: 0.72 } }, layer.label),
                h('span', { style: { opacity: 0.9 } }, layer.detail || '—'))
            })),

          Array.isArray(report.warnings) && report.warnings.length > 0 && h('div', {
            style: {
              marginTop: '10px', padding: '8px 10px', borderRadius: '7px',
              border: '1px solid rgba(210,153,34,0.4)', background: 'rgba(210,153,34,0.08)',
              fontSize: '12px',
            },
          }, report.warnings.map((w, i) => h('div', { key: i }, `提示：${w}`))),

          report.rootCause === 'auth_required' && h('div', {
            style: {
              marginTop: '10px', padding: '10px 12px', borderRadius: '8px',
              border: '1px solid rgba(248,81,73,0.45)', background: 'rgba(248,81,73,0.08)',
              fontSize: '12px', display: 'grid', gap: '8px',
            },
          },
            h('div', { style: { fontWeight: 600, color: '#f85149' } }, 'agy 命令行登录状态已失效（需手动登录）'),
            h('div', { style: { opacity: 0.85 } }, '当前代理与 Google 接口已确认连通。请在终端运行以下命令完成 Google 登录，登录后直接重试对话即可：'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              h('code', {
                style: {
                  padding: '4px 8px', borderRadius: '6px',
                  background: 'rgba(128,128,128,0.18)', fontSize: '12px',
                },
              }, report.layers?.l3_auth?.loginCommand || 'agy login'),
              h('button', {
                type: 'button',
                onClick: () => copyLoginCmd(report.layers?.l3_auth?.loginCommand || 'agy login'),
                style: miniBtnStyle(false),
              }, copiedCmd ? '已复制' : '复制命令')))),

        /* Recent repair log */
        history.length > 0 && h('div', { style: { ...card, marginBottom: '4px' } },
          h('div', { style: { fontSize: '12px', fontWeight: 600, opacity: 0.78, marginBottom: '8px' } }, '最近排查记录'),
          h('div', { style: { display: 'grid', gap: '6px' } },
            history.map((item, i) => h('div', {
              key: `${item.at}-${i}`,
              style: {
                display: 'grid', gridTemplateColumns: '64px 10px 1fr',
                gap: '8px', alignItems: 'baseline', fontSize: '12px',
                paddingTop: i === 0 ? 0 : '6px',
                borderTop: i === 0 ? 'none' : '1px solid rgba(128,128,128,0.12)',
              },
            },
              h('span', { style: { fontSize: '11px', opacity: 0.55, fontVariantNumeric: 'tabular-nums' } }, shortTime(item.at)),
              h(StatusDot, { color: item.ok ? '#3fb950' : '#f85149', size: 7 }),
              h('span', { style: { opacity: 0.88 } }, item.summary || item.rootCause))))))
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

      const data = state?.data ?? null
      const loadingQuota = state === null

      const forceRefreshQuota = React.useCallback(async () => {
        await refresh({ force: true })
      }, [])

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
            setModelsMessage(res.changed ? `已同步 ${count} 个最新上游模型` : `已是最新（${count} 个模型）`)
          } else {
            setModelsMessage(res?.error ? `拉取失败：${res.error}` : '拉取失败，已保留现有模型列表')
          }
        } catch (err) {
          setModelsMessage(`拉取失败：${err instanceof Error ? err.message : String(err)}`)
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
      const clash = doctorState?.clash
      const proxy = doctorState?.proxy
      const isLocal = runtime?.mode === 'local' || (!runtime && data?.accounts?.[0]?.security?.transport === 'local')

      let subtitle
      if (loadingQuota) {
        subtitle = authInfo?.email
          ? `已登录（${authInfo.email}）· 正在读取额度…`
          : '正在读取订阅额度…'
      } else if (!data.ok) {
        subtitle = error ?? data.error ?? '读取失败'
      } else if (data.account?.email) {
        subtitle = data.account.email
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
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } },
          h('span', { style: { fontSize: '11px', opacity: 0.55 } }, state ? ago(state.at) : '加载中…'),
          h('button', {
            type: 'button',
            onClick: manualRefresh,
            disabled: busy || manualRefreshing,
            style: btnStyle(busy || manualRefreshing),
          }, (busy || manualRefreshing) ? '刷新中…' : '刷新')))

      if (!loadingQuota && !data.ok) {
        return h('div', { style: { maxWidth: '720px' } }, header,
          h('p', { style: { fontSize: '13px', opacity: 0.7, marginTop: '16px' } },
            '暂时读不到订阅。桥接或代理可能未就绪，点刷新或下方诊断重试。'),
          h(DoctorSection, { doctorState, onReloadDoctor: loadDoctor, onRefreshQuota: forceRefreshQuota }))
      }

      const accounts = data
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
        'live-bridge': '实时拉取 · Bridge',
        'disk-cache': '本地缓存（后台同步）',
        'config-seed': '配置兜底（等待拉取）',
        'config-static': '静态锁定配置',
        empty: '等待拉取',
      }[modelsMeta?.source] ?? ''

      const renderAccountQuota = (account) => {
        if (!account.ok) {
          return h('div', { style: { ...card, fontSize: '12px', opacity: 0.72 } },
            account.error ?? '这条线路暂时没有额度数据')
        }
        const groups = Array.isArray(account.groups) && account.groups.length > 0
          ? account.groups
          : (account.gemini ? [{
            name: account.gemini.name || 'Gemini Models',
            windows: [account.gemini.fiveHour, account.gemini.weekly].filter(Boolean),
          }] : [])

        if (groups.length === 0) {
          return h('div', { style: { ...card, fontSize: '12px', opacity: 0.65 } }, '暂无额度分组数据')
        }

        return h('div', { style: { display: 'grid', gap: '12px' } },
          groups.map((group) => {
            const five = group.windows?.find((w) => w.window === '5h') ?? group.windows?.[0] ?? null
            const weekly = group.windows?.find((w) => w.window === 'weekly') ?? group.windows?.[1] ?? null
            return h('div', { key: group.name },
              groups.length > 1 && h('div', {
                style: { fontSize: '12px', fontWeight: 500, opacity: 0.75, marginBottom: '6px' },
              }, group.name),
              h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' } },
                h(WindowCard, { title: '5 小时窗口', bucket: five }),
                h(WindowCard, { title: '每周窗口', bucket: weekly })))
          }))
      }

      return h('div', { style: { maxWidth: '720px' } },
        header,

        h(DoctorSection, { doctorState, onReloadDoctor: loadDoctor, onRefreshQuota: forceRefreshQuota }),

        h(SectionTitle, null, '额度'),
        loadingQuota
          ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' } },
            h('div', { style: { ...card, height: '104px', opacity: 0.5, fontSize: '12px', display: 'flex', alignItems: 'center' } }, '正在读取本机 agy 订阅额度…'),
            h('div', { style: { ...card, height: '104px', opacity: 0.35 } }))
          : h('div', { style: { display: 'grid', gap: '16px' } },
            accounts.map((account) => h('div', { key: account.id ?? account.provider ?? account.name },
              h('div', {
                style: {
                  display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                  gap: '12px', marginBottom: '8px',
                },
              },
                h('span', { style: { fontSize: '13px', fontWeight: 600 } }, account.name ?? 'Antigravity'),
                h('span', { style: { fontSize: '11px', opacity: 0.55 } },
                  account.ok ? (account.account?.email ?? '') : (account.error ?? '读取失败'))),
              renderAccountQuota(account)))),

        h('div', {
          style: {
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            gap: '12px', flexWrap: 'wrap', margin: '20px 0 8px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('div', { style: { fontSize: '12px', fontWeight: 600, opacity: 0.65, letterSpacing: '0.02em' } }, '模型'),
            modelsSourceLabel && h('span', {
              style: {
                fontSize: '11px', padding: '1px 7px', borderRadius: '999px',
                background: 'rgba(128,128,128,0.14)', opacity: 0.72,
              },
            }, `${modelsSourceLabel}${displayModels.length > 0 ? ` · ${displayModels.length}` : ''}`),
            modelsMessage && h('span', { style: { fontSize: '11px', opacity: 0.65 } }, modelsMessage)),
          h('button', {
            type: 'button',
            onClick: refreshModelsNow,
            disabled: modelsBusy || busy,
            style: btnStyle(modelsBusy || busy),
          }, modelsBusy ? '拉取中…' : '刷新模型')),
        displayModels.length > 0
          ? h('div', { style: { display: 'grid', gap: '8px' } },
            displayModels.map((model) => h('div', {
              key: `${model.provider ?? ''}-${model.id}`,
              style: {
                ...card,
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                gap: '12px', flexWrap: 'wrap', padding: '10px 14px',
              },
            },
              h('div', null,
                h('div', { style: { fontSize: '13px', fontWeight: 500 } }, model.name),
                h('div', { style: { fontSize: '11px', opacity: 0.55, marginTop: '2px' } }, model.id)),
              h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                (model.efforts ?? []).length > 0
                  ? model.efforts.map((effort) => {
                    const isDefault = effort === model.defaultEffort
                    return h('span', {
                      key: effort,
                      title: isDefault ? '上游默认思考强度' : undefined,
                      style: {
                        fontSize: '11px', padding: '2px 8px', borderRadius: '999px',
                        background: isDefault ? 'rgba(88,166,255,0.18)' : 'rgba(128,128,128,0.16)',
                        border: isDefault ? '1px solid rgba(88,166,255,0.45)' : '1px solid transparent',
                        opacity: isDefault ? 0.95 : 0.8,
                      },
                    }, effort)
                  })
                  : h('span', { style: { fontSize: '11px', opacity: 0.4 } }, '无档位')))))
          : h('div', { style: { ...card, fontSize: '12px', opacity: 0.6 } }, modelsMeta?.lastError ? `模型拉取失败：${modelsMeta.lastError}` : '正在从上游动态发现模型列表…'),

        h(SectionTitle, null, '连接'),
        isLocal
          ? h('div', { style: card },
            h(Line, { label: '通路' }, `本机官方 agy acp${runtime?.agentVersion ? ` (v${runtime.agentVersion})` : ''}${runtime?.launchKind === 'native-local' ? ' · 零配置原生直启' : runtime?.launchKind === 'command-local' ? ' · 环境变量启动' : ''}`),
            h(Line, { label: '工具' }, `本机回环 MCP 桥（127.0.0.1:${runtime?.mcpPort || '-'}）`),
            h(Line, { label: '代理' }, clash?.available
              ? `Clash · 组 ${clash.group} · 当前 ${clash.activeNode || '-'}（${proxy?.tunDirect ? 'TUN 直通' : `端口 ${proxy?.port || clash.mixedPort || '-'}`}，自动匹配）`
              : proxy?.port > 0
                ? `${proxy.host || '127.0.0.1'}:${proxy.port}（${proxy.sourceLabel || proxy.source}）`
                : '未检测到本地代理（请启动代理客户端或设置系统代理）'),
            h(Line, { label: '额度' }, '直接读取本机 agy /usage（无需单独部署额度桥）'),
            h(Line, { label: '凭证' }, '登录态保留在本机官方 agy CLI 中，不写进插件'),
            h(Line, { label: '数据' }, '提示词不记录；每个会话使用独立 bearer'),
            Array.isArray(proxy?.warnings) && proxy.warnings.length > 0 && h('div', {
              style: { marginTop: '8px', fontSize: '11px', color: '#d29922', lineHeight: 1.5 },
            }, proxy.warnings.map((w, i) => h('div', { key: i }, `⚠ ${w}`))))
          : h('div', { style: card },
            h(Line, { label: '通路' }, 'SSH 上的官方 agy acp'),
            h(Line, { label: '工具' }, '经反向隧道回到运行 DSH 的这台机器上执行'),
            h(Line, { label: '凭证' }, '登录态只留在远端的官方进程里'),
            h(Line, { label: '认证' }, '由本机 SSH 配置决定，不写进插件'),
            h(Line, { label: '数据' }, '提示词不记录；每个会话使用独立 bearer')),

        h('div', { style: { fontSize: '11px', opacity: 0.45, marginTop: '14px' } },
          isLocal
            ? '代理端口与 Clash 控制器均自动匹配；节点优先级保存在 ~/.dsh/antigravity-acp.local.json；故障诊断仅在对话报错或手动点击时执行。'
            : '数据来自服务器上 Antigravity CLI 自己的 /usage 与 models 命令。'),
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
      const displayErr = feedback === 'err'
        ? (feedbackError || latestErr || '刷新失败')
        : (usingFallback || !activePair ? latestErr : null)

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
          setFeedbackError(nextSelected?.error || result?.error || '额度刷新失败')
        }
      }

      const five = activePair?.fiveHour ?? null
      const weekly = activePair?.weekly ?? null
      const parts = []
      if (five) parts.push(`5h ${percent(five.remaining)}`)
      if (weekly) parts.push(`周 ${percent(weekly.remaining)}`)
      const label = parts.length > 0 ? parts.join(' · ') : (manualRefreshing ? '刷新额度中…' : '额度异常')

      const detailLines = [five, weekly].filter(Boolean)
        .map((bucket) => `${bucket.label ?? bucket.window}：${percent(bucket.remaining)}，${remainingText(bucket.resetTime)}`)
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
